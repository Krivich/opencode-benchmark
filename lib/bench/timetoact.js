// lib/bench/timetoact.js
// TIMETOACT LLM Benchmark parser — a standalone controller: it discovers ALL monthly
// issues from the index page, parses every one into a normalized JSON and caches them
// under docs/benchmarks/timetoact/<month>-<year>.json. Caching the whole history is
// what lets the aggregator backfill models that the newest issue no longer measures
// (e.g. "MiMo V2.5" without "Pro" — it exists in older issues).
//
// Library interface:  findBenchIssues(indexHtml) → [{url, info}],
//                     ensureBenchCache(dir, {fetch, minRows, all}) → {issues, latest}
//                     (issues = [{slug, url, file, rank, rows, generatedAt}])
// CLI interface:      node lib/bench/timetoact.js        → refresh docs/benchmarks/timetoact/
//                     node lib/bench/timetoact.js --all   → re-fetch every issue
//                     node lib/bench/timetoact.js --dir <path>

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cheerioLoad, extractTableFragments, fetchText } from '../core/fetch.js';
import { jsonEqualsDisk, writeJsonIfChanged } from '../core/write.js';

const BENCH_INDEX_URL = 'https://www.timetoact-group.at/en/insights/llm-benchmarks';

const BENCH_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december'];

// The issue slug is the only place an issue's date lives, and the site spells the month in
// the language of the page — long or abbreviated (`oktober-2026`, `llm-benchmarks-july-2026`,
// `benchmarks-llm-august-24`, `llm-benchmarks-feb-2025`). Every spelling maps to one canonical
// English month: cache file names (`october-2026.json`), ranking and the "from Month YYYY"
// notes are keyed on it, so an upstream relabelling must not renumber the history.
const MONTH_ALIAS = {
  january: 'january', jan: 'january', januar: 'january', jaenner: 'january', 'jänner': 'january',
  february: 'february', feb: 'february', februar: 'february', feber: 'february',
  march: 'march', mar: 'march', maerz: 'march', 'märz': 'march',
  april: 'april', apr: 'april',
  may: 'may', mai: 'may',
  june: 'june', jun: 'june', juni: 'june',
  july: 'july', jul: 'july', juli: 'july',
  august: 'august', aug: 'august',
  september: 'september', sep: 'september', sept: 'september',
  october: 'october', oct: 'october', oktober: 'october', okt: 'october',
  november: 'november', nov: 'november',
  december: 'december', dec: 'december', dezember: 'december', dez: 'december',
};

// Legacy issues the index page does not (or no longer) link — discovered by probing the
// stable URL pattern; kept here so a fresh clone back-fills them too. They are treated
// exactly like index issues (cached forever, newest-wins pooling). The month word follows
// the site's current spelling; an archive URL that rots no longer kills the run (a failed
// fetch keeps the cached copy and warns).
const BENCH_ARCHIVES = [
  'https://www.timetoact-group.at/en/insights/llm-benchmarks/jaenner-2024',
  'https://www.timetoact-group.at/en/insights/llm-benchmarks/februar-2024',
];

const IS_CLI = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

// The llm-benchmarks index links every monthly benchmark of the form
// /…/llm-benchmarks/<month>-<year>, …/llm-benchmarks/llm-benchmarks-<month>-<year> or
// …/llm-benchmarks/benchmarks-llm-<month>-<2-digit year>. Neither the month spelling nor
// whether the href is absolute is stable, so both are resolved here.
function parseBenchMonth(urlPath) {
  const segment = String(urlPath).split(/[?#]/)[0].split('/').filter(Boolean).pop() || '';
  const m = /([a-zä]+)-(\d{2,4})$/i.exec(segment);
  if (!m) return null;
  const month = MONTH_ALIAS[m[1].toLowerCase()];
  if (!month) return null;
  const monthIdx = BENCH_MONTHS.indexOf(month);
  const digits = m[2];
  const year = digits.length <= 2 ? 2000 + parseInt(digits, 10) : parseInt(digits, 10);
  return { year, monthIdx, rank: year * 12 + monthIdx };
}

function slugOf(info) {
  return `${BENCH_MONTHS[info.monthIdx]}-${info.year}`;
}

// Enumerate ALL monthly benchmark issues: those linked from the index page plus the curated
// legacy archives the index no longer links (not just the newest issue). Hrefs are resolved
// against the index URL, because the site links them relatively, and issues are deduped by
// slug — the same issue is reachable under several URLs.
function findBenchIssues(indexHtml, indexUrl = BENCH_INDEX_URL) {
  const linked = [];
  for (const m of indexHtml.matchAll(/href="([^"]*\/llm-benchmarks\/[^"]*)"/gi)) {
    const href = m[1].replace(/&amp;/g, '&');
    if (href.includes('content-share')) continue; // old blog links, not the table
    try {
      linked.push(new URL(href, indexUrl).href);
    } catch {
      // not a URL — cannot be an issue page
    }
  }
  // The archives alone must never pass for a working index: a redesign that drops every
  // issue link has to fail loudly here instead of silently reporting 2024 scores.
  if (!linked.some((url) => parseBenchMonth(url))) {
    throw new Error(`No monthly benchmark issue is linked from ${indexUrl} — the index page changed`);
  }

  const seenSlugs = new Set();
  const issues = [];
  for (const url of [...linked, ...BENCH_ARCHIVES]) {
    const info = parseBenchMonth(url);
    if (!info) continue;
    const slug = slugOf(info);
    if (seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    issues.push({ url, info });
  }
  issues.sort((a, b) => a.info.rank - b.info.rank);
  return issues;
}

// Column meaning comes from the table's own header, never from fixed positions: the table has
// changed shape repeatedly (Model | Code+Eng | … | final | Cost | Speed → Model | Overall |
// Documents | RAG | Orders | Reasoning | Cost | Answer time, plus per-issue variants that label
// the aggregate "Ergebnis" or ship no cost/time columns at all), and only the header knows which
// cell carries the score. `data-type` is what the current markup offers; header text covers the
// older ones.
const SCORE_HEADER = /overall|final|ergebnis|score|total/;

function readBenchColumns($, table) {
  const headers = $(table).find('thead th, tr:first-child th').toArray();
  if (headers.length < 4) return null;
  const text = (th) => $(th).text().trim().toLowerCase();
  const type = (th) => ($(th).attr('data-type') || '').toLowerCase();
  const columnOf = (test) => headers.findIndex((th) => test(th));

  const modelIdx = Math.max(columnOf((th) => type(th) === 'model'), 0);
  let scoreIdx = columnOf((th) => type(th) === 'final');
  if (scoreIdx <= modelIdx) scoreIdx = columnOf((th) => SCORE_HEADER.test(text(th)));
  if (scoreIdx <= modelIdx) {
    // Category columns carry `data-type="score"` too; the aggregate is the last of them.
    const scoreColumns = headers.map((th, i) => i).filter((i) => i > modelIdx && type(headers[i]) === 'score');
    scoreIdx = scoreColumns.length ? scoreColumns[scoreColumns.length - 1] : -1;
  }
  if (scoreIdx <= modelIdx) return null; // no score column — not the benchmark table

  const costIdx = columnOf((th) => /^cost/.test(text(th)));
  const speedIdx = columnOf((th) => /speed|time/.test(text(th)));
  return { modelIdx, scoreIdx, costIdx, speedIdx };
}

// Cells carry currency symbols, thousands separators and approximation markers
// ("≈ $18", "≥ 0.53", "-" for a missing value) — the number is what we keep.
function parseBenchNumber(s) {
  const cleaned = String(s).replace(/[€$\s,]/g, '').replace(/^[≈≥≤~<>]+/, '').replace(/^-$/, '0');
  const n = parseFloat(cleaned);
  return isNaN(n) ? null : n;
}

// Columns: Model | … | Overall/final | … | Cost | Answer time/Speed
function parseBenchmarkTable(html) {
  for (const frag of extractTableFragments(html)) {
    const $ = cheerioLoad(frag);

    // Older issues have no cost/time columns, so a table carrying them is the stronger
    // candidate when a page happens to hold more than one.
    const candidates = $('table').toArray()
      .map((table) => ({ table, cols: readBenchColumns($, table) }))
      .filter((c) => c.cols);
    if (!candidates.length) continue;

    const { table, cols } = candidates.find((c) => c.cols.costIdx > 0 || c.cols.speedIdx > 0) || candidates[0];
    const rows = [];

    $(table).find('tbody tr, tr').slice(1).each((__, tr) => {
      const cells = $(tr).find('td').toArray();
      const cellText = (i) => (i >= 0 && i < cells.length ? $(cells[i]).text().trim() : '');
      const model = cellText(cols.modelIdx);
      if (!model || model.includes('Model')) return;

      const score = parseBenchNumber(cellText(cols.scoreIdx));
      if (score == null) return;

      rows.push({
        model,
        score,
        costEuro: parseBenchNumber(cellText(cols.costIdx)),
        speed: parseBenchNumber(cellText(cols.speedIdx)),
      });
    });

    return rows;
  }

  return [];
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// Make sure every issue from the index has a parsed JSON copy in the cache, then return
// all of them. Rules:
//   - a cached issue is reused as-is, EXCEPT the newest one which is always re-fetched
//     (mid-month updates and mid-measurements on the canvas);
//   - `all:true` re-fetches every issue;
//   - an issue whose fresh parse looks broken (< minRows) keeps its old copy if one exists,
//     otherwise it is skipped with a warning — the newest issue still needs its rows for the
//     sanity check, so a broken newest issue falls through to the callers' fatal error (an
//     issue page that cannot be fetched at all is handled the same way: cached copy + warning).
async function ensureBenchCache(dir, opts = {}) {
  const fetchFn = opts.fetch || fetchText;
  const minRows = opts.minRows ?? 10;
  const forceAll = !!opts.all;
  const indexHtml = await fetchFn(BENCH_INDEX_URL);
  const found = findBenchIssues(indexHtml);
  const maxRank = found[found.length - 1].info.rank;

  fs.mkdirSync(dir, { recursive: true });
  const issues = [];
  for (const { url, info } of found) {
    const slug = slugOf(info);
    const file = path.join(dir, `${slug}.json`);
    const isLatest = info.rank === maxRank;
    const cached = readJsonSafe(file);

    if (cached && !isLatest && !forceAll) {
      issues.push({
        slug, url, file, rank: info.rank,
        rows: cached.rows || [], generatedAt: cached.generatedAt || null,
      });
      continue;
    }

    let html;
    try {
      html = await fetchFn(url);
    } catch (e) {
      // One unreachable issue page must not take the whole run down: keep its cached rows
      // (the newest issue included) and let the sanity check judge what is left.
      if (!cached) throw new Error(`${slug}: ${e.message}`);
      console.error(`[bench] ${slug}: fetch failed (${e.message}) — keeping cached copy.`);
      issues.push({
        slug, url, file, rank: info.rank,
        rows: cached.rows || [], generatedAt: cached.generatedAt || null,
      });
      continue;
    }
    const rows = parseBenchmarkTable(html);
    if (rows.length < minRows) {
      if (cached) {
        console.error(`[bench] ${slug}: fresh parse looks off (${rows.length} rows) — keeping cached copy.`);
        issues.push({
          slug, url, file, rank: info.rank,
          rows: cached.rows || [], generatedAt: cached.generatedAt || null,
        });
      } else {
        console.error(`[bench] ${slug}: skip — parse looks broken (${rows.length} rows < ${minRows}).`);
      }
      continue;
    }

    // Idempotent cache: the newest issue is re-fetched on every run, but the JSON is
    // rewritten only when the measurements actually changed (the volatile
    // generatedAt never triggers a diff by itself).
    const source = {
      title: 'TIMETOACT GROUP — LLM Benchmark',
      url,
      indexUrl: BENCH_INDEX_URL,
      publisher: 'TIMETOACT GROUP',
      copyright: 'Copyright © TIMETOACT GROUP. All benchmark rights belong to their owners.',
    };
    const draft = { series: 'timetoact', source, issue: slug, generatedAt: null, rows };
    if (jsonEqualsDisk(file, draft)) {
      console.log(`[skip] ${file} (unchanged)`);
      issues.push({
        slug, url, file, rank: info.rank,
        rows, generatedAt: cached ? cached.generatedAt : null,
      });
      continue;
    }
    const doc = { ...draft, generatedAt: new Date().toISOString() };
    writeJsonIfChanged(file, doc);
    issues.push({ slug, url, file, rank: info.rank, rows, generatedAt: doc.generatedAt });
  }

  const latest = issues[issues.length - 1];
  return { issues, latest, indexUrl: BENCH_INDEX_URL };
}

// ──────────────────────────────────────────────
// CLI: refresh the benchmark history without touching the rest of the pipeline.
//   node lib/bench/timetoact.js [--dir docs/benchmarks/timetoact] [--all]
// ──────────────────────────────────────────────
async function mainCli() {
  const args = process.argv.slice(2);
  const dirFlag = args.indexOf('--dir');
  const dir = dirFlag === -1 ? path.join('docs', 'benchmarks', 'timetoact') : args[dirFlag + 1];
  const { issues, latest } = await ensureBenchCache(dir, { all: args.includes('--all') });
  console.log(`[bench] ${issues.length} issues cached in ${path.resolve(dir)}`);
  console.log(`[bench] latest: ${latest.slug} (${latest.rows.length} rows)`);

  // Per-series manifest so consumers can list every issue without crawling the site.
  const manifest = {
    series: 'timetoact',
    name: 'TIMETOACT GROUP — LLM Benchmark',
    indexUrl: BENCH_INDEX_URL,
    updated: new Date().toISOString(),
    issues: [...issues].reverse().map((it) => ({
      issue: it.slug,
      file: `benchmarks/timetoact/${it.slug}.json`,
      url: it.url,
      rows: it.rows.length,
      generatedAt: it.generatedAt,
    })),
  };
  writeJsonIfChanged(path.join(dir, 'index.json'), manifest);
}

if (IS_CLI) {
  mainCli().catch((e) => {
    console.error('FATAL:', e.message);
    process.exit(1);
  });
}

export { BENCH_INDEX_URL, BENCH_MONTHS, BENCH_ARCHIVES, parseBenchMonth, findBenchIssues, parseBenchmarkTable, ensureBenchCache };
// lib/core/pipeline.js
// Shared data pipeline for the aggregator (opencode-benchmark.js): session math,
// sanity checks, report building from pooled benchmark rows, report JSON + schema
// serialization, and the daily-history machinery (snapshots + change detection).
// Pure data functions — no HTTP, no rendering; the aggregator wires parsers in.

import fs from 'node:fs';
import path from 'node:path';
import { benchDisplay, join } from './match.js';
import { readJsonSafe, stripMeta, writeJsonIfChanged } from './write.js';

// Measured session profile (method + sample: docs/profiles/measured.json).
// One "task" is a full autonomous root session, NOT a single turn: cache reuse and the
// growing context only emerge across the turns, so the cost is turns × per-turn buckets.
// Formerly a fixed 7,750 input + 147,250 cache-read + 300 output "session" (which was
// really one steady-state turn, and had no source). Measured (median root session):
//   turns      = 147
//   input      = 5,649  fresh tokens / turn
//   cache_read = 120,424 cache-served tokens / turn (94.9% of processed tokens)
//   cache_write=   137 tokens written to cache / turn
//   output     =   728 tokens / turn (output + reasoning — both bill at the output rate)
const PROFILES = {
  agentic: {
    name: 'agentic',
    turns: 147,
    perTurn: {
      input: 5_649,
      cacheRead: 120_424,
      cacheWrite: 137,
      output: 728,
    },
  },
};

const DEFAULT_PROFILE = PROFILES.agentic;

const POOL = 60; // virtual monthly quota pool in USD — OpenCode's accounting unit, NOT the price
// What the card is actually charged per month (author-reported, Sept 2026). Not scraped from the
// price page: the page only ever shows quotas/multipliers. Kept here so the report can state the
// real charge next to the virtual pool — mp is a share of the pool, i.e. the same % of this charge.
const SUBSCRIPTION_USD = 10;
// Promised refresh cadence in hours. The workflow's cron is hourly at :17 for resilience, but
// GitHub's scheduler coalesces/delays it to ~4-5 runs a day (~every 6h). This value drives the
// page's freshness thresholds and "next check" grid, so it must match what GitHub actually
// delivers, not the nominal cron expression — promising 1h made the indicator amber/red almost
// constantly even though the pipeline was healthy.
const UPDATE_EVERY_HOURS = 6;
// UTC hour and minute at which the schedule anchors: the hourly cron fires at :17 and GitHub's
// delayed runs land near those slots, so "in N minutes" anchors to the same wall-clock grid.
const UPDATE_ANCHOR_HOUR = 0;
const UPDATE_ANCHOR_MINUTE = 17;

function sessionPrice(go, profile = DEFAULT_PROFILE) {
  const p = profile.perTurn;
  return (
    (p.input     * go.inputPerM     +
     p.cacheRead * go.cacheReadPerM +
     p.cacheWrite * go.cacheWritePerM +
     p.output    * go.outputPerM) / 1_000_000
  ) * profile.turns;
}

// Tokens processed per turn = the context size at a mid-session turn.
function contextTokensPerTurn(profile = DEFAULT_PROFILE) {
  const p = profile.perTurn;
  return p.input + p.cacheRead + p.cacheWrite + p.output;
}

// Cost decomposition of one session: which token class actually drives the bill.
// This is the project's thesis made per-row: a tariff can look cheap on input/output
// while its cache-read price (94.9% of the tokens) quietly dominates a long session.
function sessionCostSplit(go, profile = DEFAULT_PROFILE) {
  const p = profile.perTurn;
  const parts = {
    input:      p.input      * go.inputPerM,
    cacheRead:  p.cacheRead  * go.cacheReadPerM,
    cacheWrite: p.cacheWrite * go.cacheWritePerM,
    output:     p.output     * go.outputPerM,
  };
  const total = parts.input + parts.cacheRead + parts.cacheWrite + parts.output;
  if (!total) return null;
  return {
    input: parts.input / total,
    cacheRead: parts.cacheRead / total,
    cacheWrite: parts.cacheWrite / total,
    output: parts.output / total,
  };
}

function milliPercents(price, usage) {
  // usage = model quota in $ (e.g. 30)
  // mp = price / usage × 100_000
  if (!usage) return null;
  return (price / usage) * 100_000;
}

// Sanity-validation of the parsed data BEFORE building the report. The point is not to
// catch a captcha per se, but to make sure that from the fresh pages we got
// "roughly what we wanted" (a full benchmark table with numbers),
// and didn't join garbage with garbage. Any anomaly — a clean failure without
// overwriting the previous good index.html.
function sanityCheck(goRows, benchRows) {
  // Minimum expected row count (historically: Go 35, benchmark 46–225 — the issue lists one
  // row per measured model, so the count follows how many vendors ship). A buffer below the
  // real minimum, but high enough that a captcha page (usually 1–10 rows or no table at all)
  // fails.
  if (goRows.length < 10) {
    throw new Error(`Go table looks wrong: only ${goRows.length} models (expected >= 10). Aborting.`);
  }
  if (benchRows.length < 20) {
    throw new Error(`Benchmark table looks wrong: only ${benchRows.length} rows (expected >= 20). Aborting.`);
  }

  // Every Go row must have a name and all numeric rates (not NaN/Infinity).
  for (const r of goRows) {
    if (!r.model) throw new Error('Go table: empty model name. Aborting.');
    const nums = [r.inputPerM, r.outputPerM, r.cacheReadPerM, r.cacheWritePerM];
    if (nums.some((n) => !Number.isFinite(n) || n < 0)) {
      throw new Error(`Go table: bad numeric value for "${r.model}". Aborting.`);
    }
  }

  // Benchmark: every row must have a name and a finite numeric score; at least some
  // rows must have cost/speed (otherwise this isn't the right table).
  let withCost = 0;
  for (const r of benchRows) {
    if (!r.model) throw new Error('Benchmark: empty model name. Aborting.');
    if (!Number.isFinite(r.score)) throw new Error(`Benchmark: bad score for "${r.model}". Aborting.`);
    if (r.costEuro != null || r.speed != null) withCost++;
  }
  if (benchRows.length > 0 && withCost === 0) {
    throw new Error('Benchmark: no rows carry Cost/Speed — looks like the wrong table. Aborting.');
  }

  return true;
}

// Build the merged report from fresh Go tariffs and the EFFECTIVE benchmark pool
// (pop = [{ row, issue }], see buildBenchPool). `latestSlug` is the issue slug of the
// newest issue; a row matched from an older issue is flagged as a backfill.
function buildReport(goRows, pool, latestSlug) {
  const joined = join(goRows, pool);

  // Sort: first by score DESC, then by mp ASC
  joined.sort((a, b) => {
    const as = a.bench?.score ?? -1;
    const bs = b.bench?.score ?? -1;
    if (as !== bs) return bs - as;
    const am = a.go.usage ? sessionPrice(a.go) / a.go.usage : Infinity;
    const bm = b.go.usage ? sessionPrice(b.go) / b.go.usage : Infinity;
    return am - bm;
  });

  const rows = joined.map(({ go, bench, issue, sim, tier }) => {
    const price = sessionPrice(go);
    const mp = milliPercents(price, go.usage);
    const multiplier = go.usage ? POOL / go.usage : null;
    // Wallet view — how far the ACTUAL monthly charge stretches in list-price work.
    // This is the number a subscriber cares about; `multiplier` above is the vendor's scale.
    const walletMultiplier = go.usage ? go.usage / SUBSCRIPTION_USD : null;
    const sessionsPerMonth = go.usage ? Math.floor(go.usage / price) : null;
    return {
      model: go.model,
      provider: go.provider ?? null,
      modelId: go.modelId ?? null,
      peak: go.peak || null,
      score: bench ? bench.score : null,
      price,
      mp,
      usage: go.usage,
      multiplier,
      walletMultiplier,
      sessionsPerMonth,
      inputPerM: go.inputPerM,
      outputPerM: go.outputPerM,
      cacheReadPerM: go.cacheReadPerM,
      cacheWritePerM: go.cacheWritePerM,
      costSplit: sessionCostSplit(go),
      matchedName: bench ? benchDisplay(bench.model) : null,
      sim,
      tier,
      benchIssue: issue ? issue.slug : null,
      benchFallback: !!issue && latestSlug && issue.slug !== latestSlug,
    };
  });

  const ranked = joined
    .filter(x => x.bench && x.go.usage > 0 && x.tier === 'OK')
    .map(x => ({
      model: x.go.model,
      score: x.bench.score,
      mp: milliPercents(sessionPrice(x.go), x.go.usage),
    }))
    .map(x => ({ ...x, ratio: x.score / x.mp }))
    .sort((a, b) => b.ratio - a.ratio)
    .slice(0, 15);

  return { rows, ranked };
}

// Machine-readable JSON twin of the report (docs/report.json). Same data as the
// page, for anyone who wants to consume it programmatically instead of scraping HTML.
const round = (v, d) => (v == null ? null : +v.toFixed(d));

function reportToJson(report, sources, siteUrl) {
  return {
    $schema: siteUrl ? `${siteUrl}/report.schema.json` : 'report.schema.json',
    generatedAt: new Date().toISOString(),
    generator: {
      name: 'opencode-benchmark',
      page: siteUrl ? `${siteUrl}/` : null,
      source: 'https://github.com/krivich/opencode-benchmark',
      license: 'MIT',
    },
    sources,
    legal: {
      trademarks: 'Model names and trademarks belong to their respective owners and are used for identification only.',
      disclaimer: 'Unofficial, independent aggregation of public data; not affiliated with or endorsed by OpenCode, TIMETOACT GROUP or any model vendor. All figures are rough estimates and may change without notice — verify before use.',
    },
    session: {
      profile: DEFAULT_PROFILE.name,
      turns: DEFAULT_PROFILE.turns,
      perTurn: {
        inputTokens: DEFAULT_PROFILE.perTurn.input,
        cacheReadTokens: DEFAULT_PROFILE.perTurn.cacheRead,
        cacheWriteTokens: DEFAULT_PROFILE.perTurn.cacheWrite,
        outputTokens: DEFAULT_PROFILE.perTurn.output,
      },
      contextTokensPerTurn: contextTokensPerTurn(DEFAULT_PROFILE),
      cacheReadShare: round(DEFAULT_PROFILE.perTurn.cacheRead / contextTokensPerTurn(DEFAULT_PROFILE), 4),
      monthlySubscriptionUsd: SUBSCRIPTION_USD,
      monthlyPoolUsd: POOL,
    },
    refresh: {
      everyHours: UPDATE_EVERY_HOURS,
      anchorHourUtc: UPDATE_ANCHOR_HOUR,
      anchorMinuteUtc: UPDATE_ANCHOR_MINUTE,
    },
    rows: report.rows.map((r) => ({
      model: r.model,
      provider: r.provider ?? null,
      modelId: r.modelId ?? null,
      score: r.score,
      priceUsdPerSession: round(r.price, 6),
      mpPerSession: round(r.mp, 2),
      quotaUsd: r.usage,
      multiplier: round(r.multiplier, 4),
      walletMultiplier: r.walletMultiplier == null ? null : round(r.walletMultiplier, 4),
      sessionsPerMonth: r.sessionsPerMonth,
      inputPerM: r.inputPerM,
      outputPerM: r.outputPerM,
      cacheReadPerM: r.cacheReadPerM,
      cacheWritePerM: r.cacheWritePerM,
      costSplit: r.costSplit
        ? {
            input: round(r.costSplit.input, 4),
            cacheRead: round(r.costSplit.cacheRead, 4),
            cacheWrite: round(r.costSplit.cacheWrite, 4),
            output: round(r.costSplit.output, 4),
          }
        : null,
      matchedBenchmarkName: r.matchedName,
      similarity: round(r.sim, 3),
      tier: r.tier,
      benchmarkIssue: r.benchIssue || null,
      benchmarkFallback: r.benchFallback || false,
      peakHours: r.peak
        ? { tz: r.peak.tz, days: r.peak.days, ranges: r.peak.ranges }
        : null,
    })),
    ranked: report.ranked.map((x) => ({
      model: x.model,
      score: x.score,
      mpPerSession: round(x.mp, 1),
      scorePerMp: round(x.ratio, 3),
    })),
  };
}

// ──────────────────────────────────────────────
// History: daily snapshots + change detection
// ──────────────────────────────────────────────
// Every run stores a dated snapshot (docs/history/YYYY-MM-DD.json, same schema as
// report.json) and diffs it against the previous snapshot. The page then shows
// "what changed" and a history table — the site becomes a time series, not just
// a table for today.

function loadPrevSnapshot(outDir, excludeDate = null) {
  const manifestPath = path.join(outDir, 'history', 'index.json');
  if (!fs.existsSync(manifestPath)) return null;
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return null;
  }
  const list = manifest.snapshots || [];
  // A same-day re-run must diff against the previous DAY, never against the snapshot
  // this run is about to rewrite — otherwise the second run of the day computes a
  // self-diff (0 changes vs itself) and erases the day's real change events.
  const last = excludeDate
    ? [...list].reverse().find((s) => s.date !== excludeDate)
    : list[list.length - 1];
  if (!last) return null;
  const file = path.join(outDir, last.file);
  if (!fs.existsSync(file)) return null;
  try {
    return { manifest, prev: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    return null;
  }
}

function detectChanges(json, prev) {
  if (!prev || !Array.isArray(prev.rows)) {
    return { vs: null, benchmarkIssueChanged: false, items: [] };
  }
  const prevByModel = new Map(prev.rows.map((r) => [r.model, r]));
  const curNames = new Set();
  const KIND_ORDER = { score: 0, price: 1, quota: 2, added: 3, removed: 4 };
  const items = [];

  for (const r of json.rows) {
    curNames.add(r.model);
    const p = prevByModel.get(r.model);
    if (!p) {
      items.push({ kind: 'added', model: r.model, from: null, to: null });
      continue;
    }
    if ((p.score ?? null) !== (r.score ?? null)) {
      items.push({ kind: 'score', model: r.model, from: p.score ?? null, to: r.score ?? null });
    }
    if (p.priceUsdPerSession != null && r.priceUsdPerSession != null
      && Math.abs(p.priceUsdPerSession - r.priceUsdPerSession) > 1e-9) {
      items.push({ kind: 'price', model: r.model, from: p.priceUsdPerSession, to: r.priceUsdPerSession });
    }
    if ((p.quotaUsd ?? null) !== (r.quotaUsd ?? null)) {
      items.push({ kind: 'quota', model: r.model, from: p.quotaUsd ?? null, to: r.quotaUsd ?? null });
    }
  }
  for (const p of prev.rows) {
    if (!curNames.has(p.model)) items.push({ kind: 'removed', model: p.model, from: null, to: null });
  }
  items.sort((a, b) => (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]) || a.model.localeCompare(b.model, 'en'));

  return {
    vs: prev.generatedAt ? String(prev.generatedAt).slice(0, 10) : null,
    benchmarkIssueChanged: !!(prev.sources?.benchmark?.url && json.sources.benchmark.url !== prev.sources.benchmark.url),
    items,
  };
}

function writeSnapshot(outDir, full, changesCount) {
  const historyDir = path.join(outDir, 'history');
  const manifestPath = path.join(historyDir, 'index.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    manifest = { updated: null, snapshots: [] };
  }
  const date = full.generatedAt.slice(0, 10);
  const top = full.ranked[0];
  const entry = {
    date,
    file: `history/${date}.json`,
    generatedAt: full.generatedAt,
    models: full.rows.length,
    best: top ? `${top.model} · ${top.scorePerMp.toFixed(3)}` : null,
    changes: changesCount,
  };
  const snapFile = path.join(historyDir, `${date}.json`);

  // Idempotent history: if the report carries exactly the same data as the previous
  // snapshot, do NOT write a new day file (sparse time series) — the log makes it
  // obvious the file is absent because nothing changed, not because we broke.
  const prevSnap = manifest.snapshots[manifest.snapshots.length - 1];
  if (prevSnap) {
    const prevRaw = readJsonSafe(path.join(outDir, prevSnap.file));
    if (prevRaw && JSON.stringify(stripMeta(prevRaw)) === JSON.stringify(stripMeta(full))) {
      console.log(`[skip] ${snapFile} (no changes since snapshot ${prevSnap.date})`);
      return { snapshots: manifest.snapshots };
    }
  }

  manifest.snapshots = (manifest.snapshots || []).filter((e) => e.date !== entry.date);
  manifest.snapshots.push(entry);
  manifest.snapshots.sort((a, b) => a.date.localeCompare(b.date));
  manifest.updated = full.generatedAt;
  writeJsonIfChanged(snapFile, full);
  writeJsonIfChanged(manifestPath, manifest);
  return { snapshots: manifest.snapshots };
}

// Recent change events for the page's "Recent changes" timeline: the newest snapshots
// that actually carried changes, newest first. Daily snapshots are sparse, so this
// surfaces a critical event (a removed model, a price jump) even when the visitor was
// not around the day it happened — it stays until newer changes push it out.
function loadRecentChanges(outDir, snapshots, limit = 5) {
  const events = [];
  for (let i = snapshots.length - 1; i >= 0 && events.length < limit; i--) {
    const s = snapshots[i];
    if (!s.changes) continue; // manifest tracks the change count per snapshot
    const doc = readJsonSafe(path.join(outDir, s.file));
    const items = doc?.changes?.items;
    if (!items || !items.length) continue;
    events.push({ date: s.date, vs: doc.changes.vs || null, items });
  }
  return events;
}

// ──────────────────────────────────────────────
// Refresh heartbeat (docs/refresh.json)
// ──────────────────────────────────────────────
// The page sells "fresh data"; generatedAt only moves when the NUMBERS change, so a
// week without price edits would read as "stale" even though CI checked minutes ago.
// This file is the one deliberate exception to the idempotent-write contract: it is
// rewritten on EVERY run (like a heartbeat), so the page can honestly say
// "checked N ago · numbers unchanged for M · next check in T" — and a stopped
// pipeline is visible as a stale heartbeat, no separate failure signal needed.
// It carries NO report data: writing it never marks the DATA as changed, so CI can
// commit it separately while the data diff stays [skip]-clean.
function writeRefreshState(outDir, extra = {}) {
  const file = path.join(outDir, 'refresh.json');
  const doc = {
    checkedAt: new Date().toISOString(),
    everyHours: UPDATE_EVERY_HOURS,
    anchorHourUtc: UPDATE_ANCHOR_HOUR,
    anchorMinuteUtc: UPDATE_ANCHOR_MINUTE,
    ...extra,
  };
  // Deliberately NOT writeJsonIfChanged: the timestamp must advance every run.
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  console.log(`[write] ${file} (heartbeat)`);
  return doc;
}

export {
  PROFILES,
  DEFAULT_PROFILE,
  POOL,
  SUBSCRIPTION_USD,
  UPDATE_EVERY_HOURS,
  UPDATE_ANCHOR_HOUR,
  UPDATE_ANCHOR_MINUTE,
  sessionPrice,
  sessionCostSplit,
  contextTokensPerTurn,
  milliPercents,
  sanityCheck,
  buildReport,
  round,
  reportToJson,
  loadPrevSnapshot,
  detectChanges,
  writeSnapshot,
  loadRecentChanges,
  writeRefreshState,
};

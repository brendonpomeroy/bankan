// Run history (one JSON line per run in runs/<PROJECT>.jsonl) and the
// Runner's own state (state.json), both inside BanKan's git-backed data folder.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { isPreparationFailure } from "./failures.mjs";

export function recordRun(dir, run) {
  mkdirSync(join(dir, "runs"), { recursive: true });
  appendFileSync(join(dir, "runs", `${run.project}.jsonl`), JSON.stringify(run) + "\n");
}

export function readRuns(dir) {
  const runsDir = join(dir, "runs");
  if (!existsSync(runsDir)) return [];
  const out = [];
  for (const f of readdirSync(runsDir).filter((f) => f.endsWith(".jsonl"))) {
    for (const line of readFileSync(join(runsDir, f), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {}
    }
  }
  return out.sort((a, b) => a.started.localeCompare(b.started));
}

/** Neutral metric retained for legacy Agent tokens fields and configured daily caps. */
export const nonCached = (u) => (u?.input ?? 0) + (u?.output ?? 0) + (u?.cache_write ?? 0);
export const total = (u) => nonCached(u) + (u?.cache_read ?? 0);

const day = (iso) => iso.slice(0, 10);

export function usageSummary(runs, now = new Date()) {
  const days = [];
  for (let i = 13; i >= 0; i--) days.push(day(new Date(now.getTime() - i * 864e5).toISOString()));
  const perDay = Object.fromEntries(days.map((d) => [d, { tokens: 0, cache_read: 0, runs: 0, cost_usd: 0 }]));
  const perTicket = {};
  const perComplexity = {};
  const cohorts = {};
  let all = 0;
  let cacheRead = 0;
  for (const r of runs) {
    const d = perDay[day(r.started)];
    if (d) {
      d.tokens += nonCached(r.usage);
      d.cache_read += r.usage?.cache_read ?? 0;
      d.runs += 1;
      d.cost_usd += r.cost_usd ?? 0;
    }
    const t = (perTicket[r.ticket] ??= { ticket: r.ticket, title: r.title, runs: 0, tokens: 0, cost_usd: 0 });
    t.runs += 1;
    t.tokens += total(r.usage);
    t.cache_read = (t.cache_read ?? 0) + (r.usage?.cache_read ?? 0);
    t.success = (t.success ?? 0) + (r.outcome === 'success' ? 1 : 0);
    t.repairs = (t.repairs ?? 0) + (r.repairs ?? 0);
    t.duration_ms = (t.duration_ms ?? 0) + (r.duration_ms ?? 0);
    t.cost_usd += r.cost_usd ?? 0;
    // Keep every attempt in history, ticket/day usage and daily limits. Only
    // attempts that got past preparation belong in model/complexity comparisons.
    all += total(r.usage);
    cacheRead += r.usage?.cache_read ?? 0;
    if (isPreparationFailure(r)) continue;
    const c = (perComplexity[r.complexity] ??= { complexity: r.complexity, runs: 0, success: 0, tokens: 0, cost_usd: 0 });
    c.runs += 1;
    c.success += r.outcome === "success" ? 1 : 0;
    c.tokens += total(r.usage);
    const key = `${r.model ?? 'unknown'}/${r.complexity ?? 'unknown'}`;
    const cohort = (cohorts[key] ??= { model: r.model, complexity: r.complexity, runs: 0, success: 0, tokens: 0, cost_usd: 0, validation_failures: 0, repairs: 0, assistant_messages: 0, context_samples: 0, first_context_tokens: 0, context_growth_tokens: 0 });
    cohort.runs++;
    cohort.success += r.outcome === 'success' ? 1 : 0;
    cohort.tokens += total(r.usage);
    cohort.cost_usd += r.cost_usd ?? 0;
    cohort.validation_failures += r.validation?.status === 'failed' ? 1 : 0;
    cohort.repairs += r.repairs ?? 0;
    cohort.assistant_messages += r.assistant_messages ?? 0;
    if (r.first_context_tokens != null) { cohort.context_samples++; cohort.first_context_tokens += r.first_context_tokens; cohort.context_growth_tokens += r.context_growth_tokens ?? 0; }
    c.cost_usd += r.cost_usd ?? 0;
  }
  return {
    cohorts: Object.values(cohorts),
    today_total_tokens: (perDay[day(now.toISOString())]?.tokens ?? 0) + (perDay[day(now.toISOString())]?.cache_read ?? 0),
    per_day: days.map((d) => ({ day: d, ...perDay[d] })),
    per_ticket: Object.values(perTicket)
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 15),
    per_complexity: Object.values(perComplexity).sort((a, b) => a.complexity.localeCompare(b.complexity)),
    cache_read_share: all ? cacheRead / all : 0,
    today_tokens: perDay[day(now.toISOString())]?.tokens ?? 0,
  };
}

export function loadState(dir) {
  const f = join(dir, "state.json");
  // `playing` lists the projects you've pressed Play on; every other project is stopped.
  const base = { paused: false, pause_reason: null, limit_until: null, limit_reason: null, failures: {}, playing: [] };
  if (!existsSync(f)) return base;
  try {
    return { ...base, ...JSON.parse(readFileSync(f, "utf8")) };
  } catch {
    return base;
  }
}

export function saveState(dir, state) {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, "state.json");
  writeFileSync(f + ".tmp", JSON.stringify(state, null, 2) + "\n");
  renameSync(f + ".tmp", f);
}

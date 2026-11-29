// Retrospectives: checking what an agent submits, storing it (one JSON line per
// retro in retros/<PROJECT>.jsonl, inside BanKan's git-backed data folder) and
// adding it up for the page.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { CATEGORIES, CATEGORY_KEYS, EFFORTS } from "./taxonomy.mjs";
import { tokens } from "./usage.mjs";

const FIELDS = ["ticket", "avoidable_effort", "friction", "went_well", "suggestions", "summary", "model"];
const MAX_ITEMS = 12;
const MAX_NOTE = 600;

export class Invalid extends Error {}

const text = (v, name, max) => {
  if (typeof v !== "string" || !v.trim()) throw new Invalid(`${name} must be a non-empty string`);
  const t = v.trim();
  if (t.length > max) throw new Invalid(`${name} is ${t.length} characters; keep it under ${max}`);
  return t;
};

const texts = (v, name) => {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new Invalid(`${name} must be a list of strings`);
  if (v.length > MAX_ITEMS) throw new Invalid(`${name} has ${v.length} items; keep the ${MAX_ITEMS} that matter most`);
  return v.map((x, i) => text(x, `${name}[${i}]`, MAX_NOTE));
};

/** Checks a submission and returns it in stored form (without the ticket's own details). Throws `Invalid`. */
export function normalize(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Invalid("Arguments must be an object");
  const unknown = Object.keys(input).filter((k) => !FIELDS.includes(k));
  if (unknown.length) throw new Invalid(`Unknown argument ${unknown.map((k) => `'${k}'`).join(", ")}. Valid: ${FIELDS.join(", ")}`);

  const ticket = text(input.ticket, "ticket", 40).toUpperCase();
  if (!/^[A-Z][A-Z0-9]*-\d+$/.test(ticket)) throw new Invalid(`ticket '${ticket}' isn't a ticket key such as RES-12`);

  if (!EFFORTS.includes(input.avoidable_effort)) throw new Invalid(`avoidable_effort must be one of: ${EFFORTS.join(", ")}`);

  const raw = input.friction ?? [];
  if (!Array.isArray(raw)) throw new Invalid("friction must be a list of {category, note}");
  if (raw.length > MAX_ITEMS) throw new Invalid(`friction has ${raw.length} items; keep the ${MAX_ITEMS} that cost the most`);
  const friction = raw.map((f, i) => {
    if (!f || typeof f !== "object" || Array.isArray(f)) throw new Invalid(`friction[${i}] must be {category, note}`);
    const extra = Object.keys(f).filter((k) => k !== "category" && k !== "note");
    if (extra.length) throw new Invalid(`friction[${i}]: unknown key '${extra[0]}'. Valid: category, note`);
    if (!CATEGORY_KEYS.includes(f.category)) throw new Invalid(`friction[${i}].category must be one of: ${CATEGORY_KEYS.join(", ")}`);
    return { category: f.category, note: text(f.note, `friction[${i}].note`, MAX_NOTE) };
  });
  if (input.avoidable_effort !== "none" && !friction.length) {
    throw new Invalid(`avoidable_effort is ${input.avoidable_effort} but friction is empty: list what caused the avoidable effort`);
  }

  const out = {
    ticket,
    avoidable_effort: input.avoidable_effort,
    friction,
    went_well: texts(input.went_well, "went_well"),
    suggestions: texts(input.suggestions, "suggestions"),
  };
  if (input.summary != null) out.summary = text(input.summary, "summary", 300);
  if (input.model != null) out.model = text(input.model, "model", 80);
  return out;
}

/** The stored record: the submission plus who sent it and what the ticket looked like at the time. */
export function build(retro, { ticket, agent, component, usage, now = new Date() }) {
  const project = retro.ticket.split("-")[0];
  const record = {
    id: randomUUID().slice(0, 8),
    submitted: now.toISOString(),
    project,
    ...retro,
    title: ticket?.title ?? "",
    agent: agent || "agent",
  };
  for (const [k, v] of [["type", ticket?.type], ["status", ticket?.status], ["complexity", ticket?.fields?.Complexity], ["component", ticket?.component ?? component]]) {
    if (v != null && v !== "") record[k] = v;
  }
  if (usage) {
    record.usage = usage;
    // The transcript knows the model better than the agent does.
    if (usage.models?.[0]) record.model = usage.models[0];
  }
  return record;
}

export function record(dir, retro) {
  mkdirSync(join(dir, "retros"), { recursive: true });
  appendFileSync(join(dir, "retros", `${retro.project}.jsonl`), JSON.stringify(retro) + "\n");
}

export function readAll(dir) {
  const folder = join(dir, "retros");
  if (!existsSync(folder)) return [];
  const out = [];
  for (const f of readdirSync(folder).filter((f) => f.endsWith(".jsonl"))) {
    for (const line of readFileSync(join(folder, f), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {}
    }
  }
  return out.sort((a, b) => a.submitted.localeCompare(b.submitted));
}

/** One line telling the agent what was stored. */
export function confirmation(r) {
  const cats = [...new Set(r.friction.map((f) => f.category))];
  const points = r.friction.length ? `${r.friction.length} friction point${r.friction.length === 1 ? "" : "s"} (${cats.join(", ")})` : "no friction";
  const u = r.usage;
  const usage = u ? ` Usage attached from this session: ${tokens(u.output)} output tokens, ${u.tool_calls} tool calls.` : "";
  return `Recorded retro for ${r.ticket}: ${points}, avoidable effort ${r.avoidable_effort}.${usage}`;
}

/** Monday of the retro's week (UTC), as YYYY-MM-DD. */
function weekOf(iso) {
  const d = new Date(iso);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

const median = (values) => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2);
};
const USAGE_MEASURES = ["output", "fresh_input", "cache_read", "tool_calls", "repeated_reads", "compactions", "seconds"];
// Input that was not served from the cache: what the session had to take in anew.
const measureOf = (u, k) => (k === "fresh_input" ? (u.input ?? 0) + (u.cache_write ?? 0) : u[k] ?? 0);

/** Typical (median) usage of the retros that have it, overall and for each level of avoidable effort. */
function usageSummary(retros) {
  const row = (list) => ({ retros: list.length, ...Object.fromEntries(USAGE_MEASURES.map((k) => [k, median(list.map((r) => measureOf(r.usage, k)))])) });
  const withUsage = retros.filter((r) => r.usage);
  return {
    retros: withUsage.length,
    all: row(withUsage),
    by_effort: EFFORTS.map((e) => ({ effort: e, ...row(withUsage.filter((r) => r.avoidable_effort === e)) })),
  };
}

/** Everything the page shows, for one project (or all) over the last `days` days (or all time). */
export function summarize(all, { project = null, days = null, now = new Date() } = {}) {
  const projects = [...new Set(all.map((r) => r.project))].sort();
  const since = days ? new Date(now.getTime() - days * 864e5).toISOString() : "";
  const retros = all.filter((r) => (!project || r.project === project) && r.submitted >= since);

  const effort = Object.fromEntries(EFFORTS.map((e) => [e, 0]));
  const byCategory = Object.fromEntries(CATEGORY_KEYS.map((k) => [k, { points: 0, retros: 0, notes: [] }]));
  const weeks = {};
  const wentWell = [];
  const suggestions = [];
  let points = 0;
  for (const r of retros) {
    effort[r.avoidable_effort] = (effort[r.avoidable_effort] ?? 0) + 1;
    const w = (weeks[weekOf(r.submitted)] ??= { week: weekOf(r.submitted), retros: 0, avoidable: 0 });
    w.retros += 1;
    w.avoidable += r.avoidable_effort === "medium" || r.avoidable_effort === "high" ? 1 : 0;
    const seen = new Set();
    for (const f of r.friction ?? []) {
      const c = byCategory[f.category];
      if (!c) continue;
      points += 1;
      c.points += 1;
      if (!seen.has(f.category)) c.retros += 1;
      seen.add(f.category);
      c.notes.push({ ticket: r.ticket, note: f.note, submitted: r.submitted });
    }
    for (const t of r.went_well ?? []) wentWell.push({ ticket: r.ticket, text: t, submitted: r.submitted });
    for (const t of r.suggestions ?? []) suggestions.push({ ticket: r.ticket, text: t, submitted: r.submitted });
  }
  const newest = (list, n) => list.reverse().slice(0, n);
  return {
    projects,
    project,
    days,
    retros: retros.length,
    tickets: new Set(retros.map((r) => r.ticket)).size,
    friction_points: points,
    effort,
    categories: CATEGORIES.map((c) => ({
      ...c,
      points: byCategory[c.key].points,
      retros: byCategory[c.key].retros,
      share: points ? byCategory[c.key].points / points : 0,
      notes: newest(byCategory[c.key].notes, 5),
    })).sort((a, b) => b.points - a.points),
    usage: usageSummary(retros),
    weeks: Object.values(weeks).sort((a, b) => a.week.localeCompare(b.week)).slice(-12),
    went_well: newest(wentWell, 30),
    suggestions: newest(suggestions, 30),
    recent: newest([...retros], 50),
  };
}

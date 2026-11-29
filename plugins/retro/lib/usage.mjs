// Claude Code usage for a retro, read from the session's own transcript
// (~/.claude/projects/<folder>/<session>.jsonl) so the agent doesn't have to
// report numbers it can't see. Only totals are kept; nothing from the
// conversation itself is stored.
//
// The numbers cover the session up to the retro, or since the previous retro
// in the same session when one session finishes several tickets.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const RETRO_TOOL = /(^|__)submit_retro$/;
const READ_TOOLS = new Set(["Read", "NotebookRead"]);

export const validSession = (id) => typeof id === "string" && SESSION_ID.test(id);

function lines(file) {
  const out = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}

/** The session's transcript and its subagents' transcripts, or null when there is none. */
export function findTranscript(session, { claudeDir = join(homedir(), ".claude") } = {}) {
  if (!validSession(session)) return null;
  const projects = join(claudeDir, "projects");
  if (!existsSync(projects)) return null;
  for (const folder of readdirSync(projects)) {
    const file = join(projects, folder, `${session}.jsonl`);
    if (!existsSync(file)) continue;
    const sub = join(projects, folder, session, "subagents");
    const subagents = existsSync(sub) ? readdirSync(sub).filter((f) => f.endsWith(".jsonl")).map((f) => join(sub, f)) : [];
    return { file, subagents };
  }
  return null;
}

const blocks = (entry) => (Array.isArray(entry.message?.content) ? entry.message.content : []);

/** A message a person typed, as opposed to tool results and what the harness adds. */
function isPrompt(entry) {
  if (entry.type !== "user" || entry.isMeta || entry.isCompactSummary || entry.isSidechain) return false;
  const c = entry.message?.content;
  const text = typeof c === "string" ? c : blocks(entry).some((b) => b.type === "tool_result") ? null : blocks(entry).find((b) => b.type === "text")?.text;
  return typeof text === "string" && text.trim() !== "" && !text.trimStart().startsWith("<");
}

/**
 * Adds up transcript entries. `main` is the session's own entries, `subagents`
 * a list of entry lists. Returns null when the window holds no model responses.
 */
export function measure(main, subagents = []) {
  // The window opens after the last retro that already got its answer; the
  // call being handled now has no result yet, so it never closes the window on itself.
  const answered = new Set(main.flatMap((e) => (e.type === "user" ? blocks(e).filter((b) => b.type === "tool_result").map((b) => b.tool_use_id) : [])));
  let start = 0;
  main.forEach((e, i) => {
    if (e.type === "assistant" && blocks(e).some((b) => b.type === "tool_use" && RETRO_TOOL.test(b.name) && answered.has(b.id))) start = i + 1;
  });
  const window = main.slice(start);
  const since = window.find((e) => e.timestamp)?.timestamp ?? null;
  const all = [...window, ...subagents.flat().filter((e) => !since || !e.timestamp || e.timestamp >= since)];

  // One model response is written as several lines (one per content block) that repeat its usage.
  const responses = new Map();
  const tools = new Map();
  const reads = new Map();
  let compactions = 0;
  let prompts = 0;
  let until = since;
  for (const e of all) {
    if (e.timestamp && (!until || e.timestamp > until)) until = e.timestamp;
    if (e.type === "system" && e.subtype === "compact_boundary") compactions += 1;
    if (isPrompt(e)) prompts += 1;
    if (e.type !== "assistant" || !e.message?.usage) continue;
    const id = e.message.id ?? e.uuid;
    if (e.message.model === "<synthetic>") continue;
    responses.set(id, { model: e.message.model, usage: e.message.usage });
    for (const b of blocks(e)) {
      if (b.type !== "tool_use" || tools.has(b.id)) continue;
      tools.set(b.id, b.name);
      const path = READ_TOOLS.has(b.name) ? b.input?.file_path ?? b.input?.notebook_path : null;
      if (path) reads.set(path, (reads.get(path) ?? 0) + 1);
    }
  }
  if (!responses.size) return null;

  const total = { input: 0, output: 0, cache_write: 0, cache_read: 0 };
  const models = new Map();
  for (const { model, usage: u } of responses.values()) {
    total.input += u.input_tokens ?? 0;
    total.output += u.output_tokens ?? 0;
    total.cache_write += u.cache_creation_input_tokens ?? 0;
    total.cache_read += u.cache_read_input_tokens ?? 0;
    if (model) models.set(model, (models.get(model) ?? 0) + (u.output_tokens ?? 0));
  }
  const usage = {
    source: "claude-code",
    since,
    until,
    seconds: since && until ? Math.max(0, Math.round((Date.parse(until) - Date.parse(since)) / 1000)) : 0,
    ...total,
    responses: responses.size,
    tool_calls: tools.size,
    // Reads of a file that had already been read: a sign of repeated discovery.
    repeated_reads: [...reads.values()].reduce((n, c) => n + c - 1, 0),
    compactions,
    prompts,
    subagents: subagents.filter((s) => s.some((e) => e.type === "assistant" && (!since || !e.timestamp || e.timestamp >= since))).length,
    // Most-used first, by output tokens.
    models: [...models.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m),
  };
  return usage;
}

/** Usage for a session, or null when it has no readable transcript. Never throws: a retro is worth keeping without it. */
export function sessionUsage(session, opts) {
  try {
    const found = findTranscript(session, opts);
    if (!found) return null;
    const usage = measure(lines(found.file), found.subagents.map(lines));
    return usage && { ...usage, session };
  } catch (e) {
    console.error(`retro: couldn't read usage for session ${session}: ${e.message}`);
    return null;
  }
}

/** "412k tokens": compact enough for one line. */
export function tokens(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
}

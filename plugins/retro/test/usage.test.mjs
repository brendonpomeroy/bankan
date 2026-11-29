import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findTranscript, measure, sessionUsage, tokens, validSession } from "../lib/usage.mjs";
import { callTool } from "../lib/tools.mjs";
import { readAll, summarize } from "../lib/retros.mjs";

const SESSION = "0b08795d-8098-41c9-a0ef-7d216ee740ff";
let clock = Date.parse("2026-11-29T05:00:00Z");
const at = () => new Date((clock += 60_000)).toISOString();
const usage = (input, output, cache_write = 0, cache_read = 0) => ({ input_tokens: input, output_tokens: output, cache_creation_input_tokens: cache_write, cache_read_input_tokens: cache_read });
const prompt = (text) => ({ type: "user", timestamp: at(), message: { role: "user", content: text } });
const reply = (id, u, ...content) => ({ type: "assistant", timestamp: at(), message: { id, model: "claude-sonnet-5-5", usage: u, content } });
const use = (id, name, input = {}) => ({ type: "tool_use", id, name, input });
const result = (id) => ({ type: "user", timestamp: at(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });

const firstTicket = [
  prompt("Do RES-12"),
  // One response written as two lines: its usage must count once.
  reply("m1", usage(10, 100, 2000, 0), { type: "text", text: "Reading." }),
  reply("m1", usage(10, 100, 2000, 0), use("t1", "Read", { file_path: "/repo/a.rs" })),
  result("t1"),
  reply("m2", usage(5, 50, 0, 2000), use("t2", "Read", { file_path: "/repo/a.rs" }), use("t3", "Bash", { command: "cargo test" })),
  result("t2"),
  result("t3"),
  { type: "system", subtype: "compact_boundary", timestamp: at() },
  { type: "user", isCompactSummary: true, timestamp: at(), message: { role: "user", content: "Summary of the session so far" } },
  { type: "user", isMeta: true, timestamp: at(), message: { role: "user", content: "<system-reminder>…</system-reminder>" } },
  prompt("Also handle inherited permissions"),
  reply("m3", usage(1, 30, 0, 500), use("t4", "mcp__bankan__submit_retro", { ticket: "RES-12" })),
];

test("a session's usage is added up once per response", () => {
  const u = measure(firstTicket);
  assert.deepEqual(
    { input: u.input, output: u.output, cache_write: u.cache_write, cache_read: u.cache_read, responses: u.responses, tool_calls: u.tool_calls },
    { input: 16, output: 180, cache_write: 2000, cache_read: 2500, responses: 3, tool_calls: 4 },
  );
  assert.deepEqual([u.repeated_reads, u.compactions, u.prompts, u.subagents], [1, 1, 2, 0]);
  assert.deepEqual(u.models, ["claude-sonnet-5-5"]);
  assert.equal(u.since, firstTicket[0].timestamp);
  assert.equal(u.seconds, 11 * 60);
});

test("a second retro in the same session covers only the work since the first", () => {
  const second = [...firstTicket, result("t4"), prompt("Now RES-13"), reply("m4", usage(2, 40), use("t5", "Edit", { file_path: "/repo/b.rs" })), result("t5"),
    reply("m5", usage(1, 10), use("t6", "submit_retro", { ticket: "RES-13" }))];
  const u = measure(second);
  assert.deepEqual([u.input, u.output, u.responses, u.tool_calls, u.prompts, u.compactions], [3, 50, 2, 2, 1, 0]);
  assert.equal(u.since, second[firstTicket.length].timestamp);
});

test("subagents count, but only for the period the retro covers", () => {
  const early = [{ ...reply("s1", usage(100, 1000), use("s-t1", "Grep")), isSidechain: true, timestamp: "2026-11-01T00:00:00Z" }];
  const during = [{ ...prompt("Find the permission code"), isSidechain: true }, { ...reply("s2", usage(7, 70), use("s-t2", "Read", { file_path: "/repo/a.rs" })), isSidechain: true, timestamp: firstTicket[4].timestamp }];
  const u = measure(firstTicket, [early, during]);
  assert.deepEqual([u.input, u.output, u.tool_calls, u.repeated_reads, u.subagents, u.prompts], [23, 250, 5, 2, 1, 2]);
});

test("nothing to measure gives null, and odd session ids are refused", () => {
  assert.equal(measure([prompt("hello")]), null);
  assert.equal(measure([]), null);
  assert.ok(validSession(SESSION));
  for (const bad of ["../../etc/passwd", "", null, `${SESSION}/x`, 12]) assert.equal(validSession(bad), false, String(bad));
  assert.equal(findTranscript("../../etc/passwd", { claudeDir: tmpdir() }), null);
  assert.deepEqual([tokens(950), tokens(41_600), tokens(2_340_000), tokens(23_400_000)], ["950", "42k", "2.3M", "23M"]);
});

function claudeDirWith(entries, subagent) {
  const claudeDir = mkdtempSync(join(tmpdir(), "retro-claude-"));
  const folder = join(claudeDir, "projects", "-repo");
  mkdirSync(join(folder, SESSION, "subagents"), { recursive: true });
  writeFileSync(join(folder, `${SESSION}.jsonl`), entries.map((e) => JSON.stringify(e)).join("\n") + "\n{half a line");
  if (subagent) writeFileSync(join(folder, SESSION, "subagents", "agent-1.jsonl"), subagent.map((e) => JSON.stringify(e)).join("\n"));
  return claudeDir;
}

test("usage is read from the session's transcript and stored with the retro", async () => {
  const claudeDir = claudeDirWith(firstTicket, [{ ...reply("s2", usage(7, 70), use("s-t2", "Grep")), isSidechain: true }]);
  assert.equal(sessionUsage(SESSION, { claudeDir }).output, 250);
  assert.equal(sessionUsage("11111111-2222-3333-4444-555555555555", { claudeDir }), null);

  const dataDir = mkdtempSync(join(tmpdir(), "retro-"));
  const api = { ticket: async (id) => ({ id, title: "Org permissions" }) };
  const args = { ticket: "RES-12", avoidable_effort: "low", friction: [{ category: "scope", note: "Unclear criteria." }], model: "sonnet, I think" };
  const text = await callTool({ api, dataDir, claudeDir }, { name: "submit_retro", arguments: args, agent: "claude", session: { claude_code: SESSION } });
  assert.match(text, /avoidable effort low\. Usage attached from this session: 250 output tokens, 5 tool calls\.$/);
  const [stored] = readAll(dataDir);
  assert.deepEqual([stored.usage.session, stored.usage.subagents, stored.model], [SESSION, 1, "claude-sonnet-5-5"]);

  // No session, or one that isn't on this machine: the retro is kept without usage.
  await callTool({ api, dataDir, claudeDir }, { name: "submit_retro", arguments: { ...args, ticket: "RES-13" }, session: { claude_code: null } });
  await callTool({ api, dataDir, claudeDir }, { name: "submit_retro", arguments: { ...args, ticket: "RES-14" }, session: { claude_code: "nope" } });
  const all = readAll(dataDir);
  assert.deepEqual(all.map((r) => "usage" in r), [true, false, false]);
  assert.equal(all[1].model, "sonnet, I think");
});

test("the summary gives median usage for each level of avoidable effort", () => {
  const retro = (effort, output, tool_calls) => ({ submitted: "2026-11-10T10:00:00Z", project: "RES", ticket: "RES-1", avoidable_effort: effort, friction: [],
    usage: output == null ? undefined : { input: 10, cache_write: 90, cache_read: 1000, output, tool_calls, repeated_reads: 0, compactions: 0, seconds: 60 } });
  const s = summarize([retro("high", 900, 40), retro("high", 100, 10), retro("high", 500, 30), retro("none", 50, 4), retro("none", 70, 6), retro("low", null)]);
  assert.equal(s.usage.retros, 5);
  const row = (e) => s.usage.by_effort.find((r) => r.effort === e);
  assert.deepEqual([row("high").retros, row("high").output, row("high").tool_calls, row("high").fresh_input], [3, 500, 30, 100]);
  assert.deepEqual([row("none").output, row("none").tool_calls], [60, 5]);
  assert.deepEqual([row("low").retros, row("low").output], [0, null]);
  assert.equal(s.usage.all.output, 100);
});

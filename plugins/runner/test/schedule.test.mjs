import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze, pick, waves, lint, overlap, FAILED_LABEL } from "../lib/schedule.mjs";
import { StreamStats } from "../lib/worker.mjs";
import { DEFAULTS } from "../lib/config.mjs";

const statuses = [
  { name: "Backlog", category: "backlog" },
  { name: "Todo", category: "unstarted" },
  { name: "In Progress", category: "started" },
  { name: "In Review", category: "started" },
  { name: "Done", category: "completed" },
  { name: "Canceled", category: "canceled" },
];
const projects = { RES: { key: "RES", statuses, fields: [] } };
const cfg = { ...DEFAULTS, projects: { RES: { repo: "/repo", main: "main" } } };
let order = 0;
const T = (n, extra = {}) => ({ id: `RES-${n}`, title: `t${n}`, status: "Todo", priority: "none", order: ++order, ...extra, fields: { Complexity: "M", ...extra.fields } });
const ids = (list) => list.map((e) => e.ticket.id);

test("only Todo tickets whose blockers are Done are ready", () => {
  const tickets = [
    T(1, { status: "Done", blocks: ["RES-2"] }),
    T(2),
    T(3, { status: "In Review", blocks: ["RES-4"] }),
    T(4),
    T(5, { status: "Backlog" }),
  ];
  const r = analyze(projects, tickets, cfg);
  assert.deepEqual(ids(r.ready), ["RES-2"]);
  assert.deepEqual(ids(r.waiting), ["RES-4"]);
  assert.match(r.waiting[0].reasons[0], /RES-3/);
});

test("parents, no-agent, XL and canceled blockers never run", () => {
  const tickets = [
    T(1),
    T(2, { parent: "RES-1" }),
    T(3, { labels: ["no-agent"] }),
    T(4, { fields: { Complexity: "XL" } }),
    T(5, { status: "Canceled", blocks: ["RES-6"] }),
    T(6),
  ];
  const r = analyze(projects, tickets, cfg);
  assert.deepEqual(ids(r.ready), ["RES-2"]);
  assert.deepEqual(ids(r.needsYou).sort(), ["RES-4", "RES-6"]);
});

test("ready order: priority, then how much it unblocks", () => {
  const tickets = [T(1), T(2, { blocks: ["RES-4"] }), T(3, { priority: "high" }), T(4, { blocks: ["RES-5"] }), T(5)];
  const r = analyze(projects, tickets, cfg);
  assert.deepEqual(ids(r.ready), ["RES-3", "RES-2", "RES-1"]);
  assert.equal(r.ready[1].unblocks, 2);
});

test("a failed ticket retries once on the next size up, then needs you", () => {
  const tickets = [T(1, { labels: [FAILED_LABEL], fields: { Complexity: "S" } }), T(2, { labels: [FAILED_LABEL], fields: { Complexity: "L" } })];
  let r = analyze(projects, tickets, cfg, { failures: { "RES-1": 1, "RES-2": 1 } });
  assert.deepEqual(ids(r.ready), ["RES-1"]);
  assert.equal(r.ready[0].tier, "M");
  assert.equal(r.ready[0].attempt, 2);
  assert.deepEqual(ids(r.needsYou), ["RES-2"]);
  r = analyze(projects, tickets, cfg, { failures: { "RES-1": 2 } });
  assert.deepEqual(ids(r.needsYou).sort(), ["RES-1", "RES-2"]);
});

test("components need a repo folder", () => {
  const r = analyze(projects, [T(1, { component: "apps" })], cfg);
  assert.match(r.needsYou[0].reasons[0], /component "apps"/);
});

test("pick respects worker limits and Touches overlaps", () => {
  const tickets = [T(1, { fields: { Touches: "api/auth" } }), T(2, { fields: { Touches: "api" } }), T(3, { fields: { Touches: "web" } }), T(4)];
  const { ready } = analyze(projects, tickets, cfg);
  const { start, deferred } = pick(ready, [], { ...cfg, workers: 3, per_component: 3 });
  assert.deepEqual(ids(start), ["RES-1", "RES-3", "RES-4"]);
  assert.match(deferred[0][1], /touches api/);
  const busy = pick(ready, [{ id: "RES-9", project: "RES", touches: ["web"] }, { id: "RES-8", project: "RES", touches: [] }], cfg);
  assert.deepEqual(ids(busy.start), []);
  assert.equal(overlap(["api/auth"], ["api/authz"]), null);
});

test("waves follow blocks; cycles are reported", () => {
  const tickets = [T(1, { blocks: ["RES-2", "RES-3"] }), T(2, { blocks: ["RES-4"] }), T(3, { blocks: ["RES-4"] }), T(4), T(5, { blocks: ["RES-6"] }), T(6, { blocks: ["RES-5"] })];
  const { waves: w, cycles } = waves(projects, tickets);
  assert.deepEqual(w.map((x) => x.map((t) => t.id)), [["RES-1"], ["RES-2", "RES-3"], ["RES-4"]]);
  assert.equal(cycles.length, 1);
});

test("lint flags missing criteria and unlinked Touches overlaps", () => {
  const tickets = [
    T(1, { description: "## Acceptance\n- [ ] works\n\nTest: `cargo test`", fields: { Touches: "api" } }),
    T(2, { fields: { Touches: "api/x", Complexity: undefined } }),
  ];
  tickets[1].fields.Complexity = undefined;
  const msgs = lint(projects, tickets, cfg).map((p) => `${p.id} ${p.message}`);
  assert.ok(!msgs.some((m) => m.startsWith("RES-1 no")));
  assert.ok(msgs.some((m) => m.startsWith("RES-2 no Complexity")));
  assert.ok(msgs.some((m) => m.includes("shares Touches")));
});

test("StreamStats treats an expired sign-in as a pause, not a ticket failure", () => {
  const s = new StreamStats();
  s.line(JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Failed to authenticate: OAuth session expired and could not be refreshed" }] } }));
  s.line(JSON.stringify({ type: "result", subtype: "success", is_error: true, terminal_reason: "api_error", session_id: "abc" }));
  assert.match(s.limitHit("").reason, /sign-in expired/);
});

test("StreamStats totals usage, counts turns and spots a hard limit", () => {
  const s = new StreamStats();
  s.line(JSON.stringify({ type: "system", subtype: "init", session_id: "abc" }));
  s.line(JSON.stringify({ type: "assistant", message: { id: "m1", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 }, content: [{ type: "text", text: "hi" }] } }));
  s.line(JSON.stringify({ type: "assistant", message: { id: "m2", usage: { input_tokens: 1, output_tokens: 2 }, content: [] } }));
  assert.equal(s.turns, 2);
  assert.deepEqual(s.usage, { input: 11, output: 7, cache_write: 0, cache_read: 100 });
  assert.equal(s.lastText, "hi");
  assert.equal(s.limitHit(""), null);
  s.line(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1800000000, rateLimitType: "five_hour" } }));
  assert.equal(s.limitHit("").until.getTime(), 1800000000000);
  s.line(JSON.stringify({ type: "result", subtype: "success", num_turns: 3, usage: { input_tokens: 20, output_tokens: 8 }, session_id: "abc" }));
  assert.equal(s.turns, 3);
  assert.equal(s.usage.input, 20);
  assert.equal(s.sessionId, "abc");
});

test("the per-component limit holds back a third ticket", () => {
  const { ready } = analyze(projects, [T(1), T(2), T(3)], cfg);
  const { start, deferred } = pick(ready, [], { ...cfg, workers: 3 });
  assert.equal(start.length, 2);
  assert.match(deferred[0][1], /component limit/);
});

test("a custom field can pick each ticket's repo", () => {
  const multi = { ...cfg, projects: { RES: { main: "main", component_field: "Repo", components: { "app-a": "/a", "app-b": "/b" } } } };
  const r = analyze(projects, [T(1, { fields: { Repo: "app-a" } }), T(2, { fields: { Repo: "app-c" } }), T(3), T(4, { component: "app-b", fields: { Repo: "app-a" } })], multi);
  assert.deepEqual(r.ready.map((e) => [e.ticket.id, e.repo]), [["RES-1", "/a"], ["RES-4", "/b"]]);
  assert.match(r.needsYou.find((e) => e.ticket.id === "RES-2").reasons[0], /Repo "app-c"/);
  assert.match(r.needsYou.find((e) => e.ticket.id === "RES-3").reasons[0], /no Repo set/);
  // Per-component limits count by the field's value.
  const { start } = pick(analyze(projects, [T(5, { fields: { Repo: "app-a" } }), T(6, { fields: { Repo: "app-a" } })], multi).ready, [], { ...multi, per_component: 1 });
  assert.equal(start.length, 1);
});

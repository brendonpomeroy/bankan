import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Invalid, build, confirmation, normalize, readAll, record, summarize } from "../lib/retros.mjs";
import { TOOLS, callTool } from "../lib/tools.mjs";
import { installSkill } from "../lib/skill.mjs";
import { CATEGORY_KEYS } from "../lib/taxonomy.mjs";

const good = {
  ticket: "res-12",
  avoidable_effort: "medium",
  friction: [{ category: "scope", note: " Criteria didn't cover inherited permissions. " }, { category: "scope", note: "Too big." }, { category: "tooling", note: "Slow tests." }],
  went_well: ["Test command was on the ticket."],
  suggestions: ["Document inheritance."],
};
const rejects = (input, pattern) => assert.throws(() => normalize(input), (e) => e instanceof Invalid && pattern.test(e.message), JSON.stringify(input));

test("a retro is trimmed and its ticket key upper-cased", () => {
  const r = normalize(good);
  assert.equal(r.ticket, "RES-12");
  assert.equal(r.friction[0].note, "Criteria didn't cover inherited permissions.");
  assert.deepEqual(normalize({ ticket: "RES-1", avoidable_effort: "none" }), { ticket: "RES-1", avoidable_effort: "none", friction: [], went_well: [], suggestions: [] });
});

test("mistakes are refused with the valid values named", () => {
  rejects({ ...good, avoidable: "low" }, /Unknown argument 'avoidable'. Valid: ticket, avoidable_effort/);
  rejects({ ...good, ticket: "twelve" }, /isn't a ticket key/);
  rejects({ ...good, avoidable_effort: "lots" }, /none, low, medium, high/);
  rejects({ ...good, friction: [{ category: "vibes", note: "x" }] }, /discovery, context, scope/);
  rejects({ ...good, friction: [{ category: "scope", note: "" }] }, /friction\[0\].note/);
  rejects({ ...good, friction: [{ category: "scope", note: "x", cost: 3 }] }, /unknown key 'cost'/);
  rejects({ ...good, friction: [] }, /avoidable_effort is medium but friction is empty/);
  rejects({ ...good, went_well: "fine" }, /went_well must be a list/);
  rejects({ ...good, summary: "x".repeat(301) }, /under 300/);
});

test("the tool schema matches the taxonomy", () => {
  const schema = TOOLS[0].inputSchema;
  assert.deepEqual(schema.properties.friction.items.properties.category.enum, CATEGORY_KEYS);
  assert.deepEqual(schema.required, ["ticket", "avoidable_effort"]);
});

test("submitting stores the retro with the ticket's details and confirms in one line", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "retro-"));
  const api = { ticket: async (id) => (id === "RES-12" ? { id, title: "Org permissions", type: "Feature", status: "In Review", fields: { Complexity: "M" } } : Promise.reject(Object.assign(new Error("nope"), { status: 404 }))) };
  const text = await callTool({ api, dataDir }, { name: "submit_retro", arguments: good, agent: "claude", component: "api" });
  assert.equal(text, "Recorded retro for RES-12: 3 friction points (scope, tooling), avoidable effort medium.");
  const [stored] = readAll(dataDir);
  assert.deepEqual({ project: stored.project, title: stored.title, complexity: stored.complexity, agent: stored.agent, component: stored.component }, { project: "RES", title: "Org permissions", complexity: "M", agent: "claude", component: "api" });
  await assert.rejects(callTool({ api, dataDir }, { name: "submit_retro", arguments: { ...good, ticket: "RES-99" } }), /Ticket RES-99 not found/);
  await assert.rejects(callTool({ api, dataDir }, { name: "other", arguments: {} }), /Unknown tool/);
  assert.equal(readAll(dataDir).length, 1);
});

test("the summary counts friction by category, effort and week", () => {
  const at = (iso, r) => build(normalize(r), { ticket: { title: r.ticket }, agent: "claude", now: new Date(iso) });
  const all = [
    at("2026-11-02T10:00:00Z", good),
    at("2026-11-10T10:00:00Z", { ticket: "RES-13", avoidable_effort: "none", went_well: ["Clear ticket."] }),
    at("2026-11-11T10:00:00Z", { ticket: "OTH-1", avoidable_effort: "high", friction: [{ category: "discovery", note: "Searched everywhere." }] }),
  ];
  const s = summarize(all, { now: new Date("2026-11-12T00:00:00Z") });
  assert.deepEqual([s.retros, s.tickets, s.friction_points], [3, 3, 4]);
  assert.deepEqual(s.projects, ["OTH", "RES"]);
  assert.deepEqual(s.effort, { none: 1, low: 0, medium: 1, high: 1 });
  const scope = s.categories[0];
  assert.deepEqual([scope.key, scope.points, scope.retros, scope.share], ["scope", 2, 1, 0.5]);
  assert.equal(s.categories.length, CATEGORY_KEYS.length);
  assert.deepEqual(s.weeks, [{ week: "2026-11-02", retros: 1, avoidable: 1 }, { week: "2026-11-09", retros: 2, avoidable: 1 }]);
  assert.equal(s.recent[0].ticket, "OTH-1");

  const res = summarize(all, { project: "RES", days: 7, now: new Date("2026-11-12T00:00:00Z") });
  assert.deepEqual([res.retros, res.friction_points, res.went_well[0].text], [1, 0, "Clear ticket."]);
});

test("a damaged line doesn't hide the other retros", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "retro-"));
  record(dataDir, build(normalize(good), { ticket: {}, agent: "a" }));
  writeFileSync(join(dataDir, "retros", "RES.jsonl"), readFileSync(join(dataDir, "retros", "RES.jsonl"), "utf8") + "{broken\n");
  assert.equal(readAll(dataDir).length, 1);
  assert.match(confirmation(normalize({ ticket: "RES-1", avoidable_effort: "none" })), /no friction, avoidable effort none/);
});

test("the skill is copied into a repo and never overwritten by accident", () => {
  const repo = mkdtempSync(join(tmpdir(), "retro-repo-"));
  const target = installSkill(repo);
  assert.ok(existsSync(target) && target.endsWith(".claude/skills/bankan-retro/SKILL.md"));
  for (const key of CATEGORY_KEYS) assert.ok(readFileSync(target, "utf8").includes(`\`${key}\``), key);
  assert.throws(() => installSkill(repo), /already exists/);
  installSkill(repo, { force: true });
});

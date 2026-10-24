import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionLaunch, checkSession, BANKAN_TOOLS } from "../lib/session.mjs";
import { worktreeRoot } from "../lib/worker.mjs";
import { workflow } from "../lib/workflow.mjs";
import { DEFAULTS } from "../lib/config.mjs";
import { analyze, NEEDS_LABEL } from "../lib/schedule.mjs";

const dir = () => mkdtempSync(join(tmpdir(), "runner-session-"));
const after = (args, flag) => args[args.indexOf(flag) + 1];

test("project-only sessions load only BanKan's MCP server, project settings and the listed tools", () => {
  const d = dir();
  const { args, env } = sessionLaunch({ ...DEFAULTS.session, keep_user_hooks: [] }, d);
  assert.ok(args.includes("--strict-mcp-config"));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(after(args, "--mcp-config"), "utf8")).mcpServers), ["bankan"]);
  assert.equal(after(args, "--setting-sources"), "project,local");
  assert.equal(after(args, "--tools"), DEFAULTS.session.tools.join(","));
  const denied = after(args, "--disallowedTools").split(",");
  for (const t of DEFAULTS.session.bankan_tools) assert.ok(!denied.includes(`mcp__bankan__${t}`), t);
  assert.equal(denied.length, BANKAN_TOOLS.length - DEFAULTS.session.bankan_tools.length);
  assert.equal(env.BASH_MAX_OUTPUT_LENGTH, "10000");
});

test("switching project-only off adds no flags, and a null output limit leaves Claude's default", () => {
  const { args, env } = sessionLaunch({ ...DEFAULTS.session, project_only: false, bash_max_output: null }, dir());
  assert.deepEqual(args, []);
  assert.deepEqual(env, {});
});

test("session settings are checked", () => {
  assert.throws(() => checkSession({ bankan_tools: ["get_ticket", "drop_database"] }), /unknown drop_database/);
  assert.throws(() => checkSession({ bash_max_output: 10 }), /1000–500000/);
  assert.throws(() => checkSession({ tools: "Bash" }), /list of names/);
  assert.deepEqual(checkSession({ project_only: 0, bash_max_output: null }), { project_only: false, bash_max_output: null });
});

test("a project's agent_profile.session overrides the global session", () => {
  const w = workflow({ agent_profile: { session: { project_only: false } } });
  assert.deepEqual({ ...DEFAULTS.session, ...w.agent_profile.session }.project_only, false);
  assert.deepEqual(workflow({}).agent_profile.session, {});
});

test("worktrees beside the repo keep the repo's depth, so ../../ paths resolve the same", () => {
  const cfg = { worktrees: "/runner/worktrees", projects: { HH: { worktrees: "beside" }, BAN: {} } };
  assert.equal(worktreeRoot(cfg, { project: "HH", repo: "/code/hellohouse/apps" }), "/code/hellohouse/.worktrees");
  assert.equal(worktreeRoot(cfg, { project: "BAN", repo: "/code/bankan" }), "/runner/worktrees");
});

test("a ticket the agent handed back waits for you and isn't retried on a bigger model", () => {
  const statuses = [{ name: "Todo", category: "unstarted" }, { name: "Done", category: "completed" }];
  const projects = { RES: { key: "RES", statuses, fields: [] } };
  const cfg = { ...DEFAULTS, projects: { RES: { repo: "/repo", main: "main" } } };
  const t = { id: "RES-1", title: "t", status: "Todo", priority: "none", order: 1, labels: [NEEDS_LABEL], fields: { Complexity: "M" } };
  const { ready, needsYou } = analyze(projects, [t], cfg);
  assert.equal(ready.length, 0);
  assert.equal(needsYou[0].ticket.id, "RES-1");
});

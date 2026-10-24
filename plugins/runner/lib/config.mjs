// Runner settings: config.json in the plugin folder, merged over these defaults.
// Re-read on every scheduler tick, so edits apply without a restart.

import { readFileSync, existsSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const DEFAULTS = {
  /** Projects the Runner may work on. Nothing runs until a project is listed here. */
  projects: {
    // "BAN": { "repo": "~/code/bankan", "main": "main", "workers": 2, "components": { "apps": "~/code/apps" } }
    // Optional "merge": { "mode": "merge" | "pr", "target": "main" } merges a passed run into target, or opens a pull request to it.
  },
  /** Agents running at once, across all projects. */
  workers: 2,
  /** Agents running at once in one project component (or one project without components). */
  per_component: 2,
  poll_seconds: 30,
  lease_seconds: 600,
  /** A run is stopped after this long, whatever its turn count. */
  max_minutes: 90,
  worktrees: "~/.bankan/worktrees",
  claude: "claude",
  /** GitHub CLI, for projects whose merge mode is "pr". */
  gh: "gh",
  permission_mode: "auto",
  extra_args: [],
  /**
   * What each worker session loads (see lib/session.mjs). A project or component overrides keys
   * with `workflow.agent_profile.session`.
   */
  session: {
    /** Only BanKan's MCP server and the repo's own settings, skills and agents; none of the user's. */
    project_only: true,
    /** Built-in tools workers get. Task runs the repo's agents (e.g. a UI reviewer); Skill its skills. */
    tools: ["Bash", "Read", "Edit", "Write", "Task", "Skill", "WebFetch", "WebSearch"],
    bankan_tools: ["get_ticket", "update_ticket", "add_comment", "create_ticket"],
    /** User hooks still worth running (matched against the hook's command), e.g. RTK's output condenser. */
    keep_user_hooks: ["rtk hook"],
    /** Bash output above this many characters goes to a file, and the agent gets a preview and the path. null = Claude's default. */
    bash_max_output: 10000,
  },
  /** Complexity → model and limits. `retry` is the complexity whose settings a failed run retries with; null stops. */
  complexity: {
    S: { model: "haiku", max_turns: 20, retry: "M" },
    M: { model: "sonnet", max_turns: 60, retry: "L" },
    L: { model: "opus", max_turns: 100, retry: null },
    XL: null,
  },
  default_complexity: "M",
  /** Custom field names the Runner reads and writes. */
  fields: { complexity: "Complexity", touches: "Touches", runs: "Agent runs", tokens: "Agent tokens" },
  /** Stop starting runs once today's tokens (excluding cache reads) pass this. null = no cap. */
  daily_token_cap: null,
  /** Stop starting runs while Claude reports this share of a usage window used (0–1). null = only on a hard limit. */
  pause_above_utilization: 0.99,
};

export const expandHome = (p) => (typeof p === "string" && p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

export function pluginDir() {
  return process.env.BANKAN_PLUGIN_DIR ?? new URL("..", import.meta.url).pathname.replace(/\/$/, "");
}

export function dataDir() {
  return process.env.BANKAN_PLUGIN_DATA ?? join(homedir(), ".bankan", "data", "plugins", "runner");
}

export function baseUrl() {
  if (process.env.BANKAN_URL) return process.env.BANKAN_URL;
  const cfg = join(process.env.BANKAN_HOME ?? join(homedir(), ".bankan"), "config.toml");
  const port = existsSync(cfg) ? /^port\s*=\s*(\d+)/m.exec(readFileSync(cfg, "utf8"))?.[1] : null;
  return `http://127.0.0.1:${port ?? 7777}`;
}

const configFile = () => process.env.RUNNER_CONFIG ?? join(pluginDir(), "config.json");

/** config.json as written, without defaults or expanded paths. */
export function readUserConfig() {
  const file = configFile();
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

export function writeUserConfig(user) {
  const file = configFile();
  writeFileSync(file + ".tmp", JSON.stringify(user, null, 2) + "\n");
  renameSync(file + ".tmp", file);
}

export function loadConfig() {
  const user = readUserConfig();
  const cfg = { ...DEFAULTS, ...user };
  cfg.complexity = { ...DEFAULTS.complexity, ...user.complexity };
  cfg.fields = { ...DEFAULTS.fields, ...user.fields };
  cfg.session = { ...DEFAULTS.session, ...user.session };
  cfg.worktrees = expandHome(cfg.worktrees);
  cfg.projects = Object.fromEntries(
    Object.entries(cfg.projects ?? {}).map(([k, v]) => [
      k.toUpperCase(),
      { main: "main", ...v, repo: expandHome(v.repo), components: Object.fromEntries(Object.entries(v.components ?? {}).map(([c, p]) => [c, expandHome(p)])) },
    ]),
  );
  return cfg;
}

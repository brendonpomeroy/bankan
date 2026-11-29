// The scheduler: wakes on ticket events or a timer, works out the ready set
// and starts workers while there's room.

import { runnerRoot, verifyRelease, activateRelease, markReleaseReady } from './releases.mjs';
import { workflow } from './workflow.mjs';
import { PREPARATION_FAILURE_LABELS } from './failures.mjs';
import { mergePolicy } from './merge.mjs';
import { checkSession } from './session.mjs';
import { listWorktrees, measureWorktrees, removeWorktree, mergedBranches, deleteMergedBranch, saveWork } from './worktrees.mjs';
import { untrusted, trust } from './trust.mjs';
import { randomUUID } from 'node:crypto';
import { analyze, pick, categoryOf, FAILED_LABEL } from "./schedule.mjs";
import { loadConfig, readUserConfig, writeUserConfig, expandHome, DEFAULTS } from "./config.mjs";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { runJob } from "./worker.mjs";
import { loadState, saveState, readRuns, usageSummary } from "./runs.mjs";

const NAME = process.env.BANKAN_PLUGIN_NAME || "runner";

export class Runner {
  constructor({ api, dataDir, onUpdateReady = () => {} }) {
    this.onUpdateReady = onUpdateReady;
    this.api = api;
    this.dataDir = dataDir;
    this.state = loadState(dataDir);
    this.running = new Map(); // ticket id → live info
    this.last = null; // the latest scheduling picture, for the page
    this.rateInfo = null;
    this.recovered = false;
    this.fieldsEnsured = new Set();
    this.stopper = new AbortController();
    this.ticking = null;
    this.again = false;
  }

  save() {
    saveState(this.dataDir, this.state);
  }

  async start() {
    const cfg = loadConfig();
    this.api.follow(["ticket", "project"], (e) => {
      // Our own heartbeats don't emit events, but our claims and comments do; those never make new work ready.
      if (e.actor === NAME && e.action !== "released") return;
      this.soon();
    }, this.stopper.signal);
    this.timer = setInterval(() => this.tick(), cfg.poll_seconds * 1000);
    await this.tick();
    // Startup must succeed while paused before the new process can accept work.
    if (this.last?.error) throw new Error(this.last.error);
    if (this.state.update?.status === 'starting' && this.state.update.release === process.env.BANKAN_RUNNER_RELEASE) {
      this.state.paused = this.state.update.was_paused;
      this.state.pause_reason = this.state.update.pause_reason;
      this.state.update = { ...this.state.update, status: 'complete', completed_at: new Date().toISOString() };
      this.save(); this.soon();
    }
    markReleaseReady(runnerRoot(), process.env.BANKAN_RUNNER_RELEASE);
  }

  /** Runs a tick shortly, so a burst of events causes one. */
  soon() {
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => this.tick(), 500);
  }

  tick() {
    if (this.stopper.signal.aborted) return Promise.resolve();
    if (this.ticking) {
      this.again = true;
      return this.ticking;
    }
    this.ticking = this.schedule()
      .catch((e) => {
        this.last = { ...(this.last ?? {}), at: new Date().toISOString(), error: e.message };
        console.error(`tick failed: ${e.message}`);
      })
      .finally(() => {
        this.ticking = null;
        if (this.again) {
          this.again = false;
          this.soon();
        }
      });
    return this.ticking;
  }

  /** Adds the custom fields the Runner reads and writes to a project, once. */
  async ensureFields(key, project, cfg) {
    if (this.fieldsEnsured.has(key)) return project;
    const want = [
      { name: cfg.fields.complexity, kind: "select", options: Object.keys(cfg.complexity) },
      { name: cfg.fields.touches, kind: "text" },
      { name: cfg.fields.runs, kind: "number" },
      { name: cfg.fields.tokens, kind: "number" },
    ];
    const missing = want.filter((f) => !project.fields.some((x) => x.name === f.name));
    if (missing.length) {
      project = await this.api.updateProject(key, { fields: [...project.fields, ...missing], expected_updated: project.updated });
      console.log(`added fields to ${key}: ${missing.map((f) => f.name).join(", ")}`);
    }
    this.fieldsEnsured.add(key);
    return project;
  }

  /** Tickets the Runner held when it last stopped go back to Todo; nothing of ours is running now. */
  async recover(projects, tickets) {
    for (const t of tickets.filter((t) => t.lease?.holder === NAME && !this.running.has(t.id))) {
      const key = t.id.slice(0, t.id.lastIndexOf("-"));
      const todo = projects[key].statuses.find((s) => s.category === "unstarted")?.name;
      await this.api.release(t.id, todo).catch(() => {});
      await this.api.comment(t.id, `**Runner restarted** while this was running, so it went back to ${todo}.${t.branch ? ` The branch \`${t.branch}\` and its worktree are kept.` : ""}`).catch(() => {});
      t.status = todo;
      delete t.lease;
    }
    // Work a crashed or restarted run left uncommitted goes onto its branch, so no worktree holds the only copy.
    const busy = new Set([...this.running.values()].map((r) => r.worktree).filter(Boolean));
    for (const w of await listWorktrees(loadConfig(), this.api, busy, { sizes: false }).catch(() => [])) {
      if (w.kind !== "dirty" || !w.ticket?.startsWith(w.project + "-")) continue;
      const n = await saveWork(w.path, w.ticket, "Runner restarted").catch((e) => (console.error(`couldn't save ${w.path}: ${e.message}`), 0));
      if (n) console.log(`saved ${n} uncommitted files in ${w.path} to ${w.branch}`);
    }
    this.recovered = true;
  }

  /** The Runner's branches main already has and no worktree uses: safe to delete. */
  mergedBranches() {
    return mergedBranches(loadConfig());
  }

  /** Why new runs can't start right now, or null. */
  holdReason(cfg, usage) {
    if (this.state.paused) return `paused${this.state.pause_reason ? `: ${this.state.pause_reason}` : ""}`;
    if (this.state.limit_until && new Date(this.state.limit_until) > new Date()) return `${this.state.limit_reason} until ${new Date(this.state.limit_until).toLocaleString()}`;
    if (cfg.daily_token_cap != null && usage.today_tokens >= cfg.daily_token_cap) return `today's token cap (${cfg.daily_token_cap.toLocaleString()}) is used up`;
    return null;
  }

  async schedule() {
    if (this.state.update?.status === 'draining' && !this.running.size) {
      activateRelease(runnerRoot(), this.state.update.release);
      this.state.update.status = 'starting'; this.save();
      this.onUpdateReady();
      return;
    }
    const cfg = loadConfig();
    const projects = {};
    const tickets = [];
    for (const key of Object.keys(cfg.projects)) {
      projects[key] = await this.ensureFields(key, await this.api.project(key), cfg);
      tickets.push(...(await this.api.tickets(key)));
    }
    if (!this.recovered) await this.recover(projects, tickets);

    // Forget removed gates and legacy preparation counts; preparation is not a model attempt.
    for (const id of Object.keys(this.state.failures)) {
      const t = tickets.find((x) => x.id === id);
      if (!t || !(t.labels ?? []).includes(FAILED_LABEL) || PREPARATION_FAILURE_LABELS.some(l => (t.labels ?? []).includes(l))) delete this.state.failures[id];
    }
    this.save();

    const running = [...this.running.values()];
    const { ready, waiting, needsYou } = analyze(projects, tickets, cfg, { running, failures: this.state.failures });

    // Tickets in review that hold others up: merging them unblocks the queue.
    const keyOf = (id) => id.slice(0, id.lastIndexOf("-"));
    const cat = (t) => categoryOf(projects[keyOf(t.id)], t.status);
    const reviewing = [];
    for (const t of tickets) {
      if (cat(t) !== "started" || t.lease) continue;
      const held = (t.blocks ?? []).filter((b) => {
        const bt = tickets.find((x) => x.id === b);
        return bt && ["unstarted", "backlog"].includes(cat(bt));
      });
      if (held.length) reviewing.push({ ticket: t, project: keyOf(t.id), reasons: [`${t.status}, holding up ${held.join(", ")}`] });
    }

    const usage = usageSummary(readRuns(this.dataDir));
    const hold = this.holdReason(cfg, usage);
    // Only projects you've pressed Play on run; the rest are shown but left alone.
    const playing = ready.filter((e) => this.isPlaying(e.project));
    const stopped = ready.filter((e) => !this.isPlaying(e.project)).map((e) => [e, `${e.project} is stopped`]);
    const picked = hold ? { start: [], deferred: playing.map((e) => [e, hold]) } : pick(playing, running, cfg);
    const start = picked.start;
    const deferred = [...picked.deferred, ...stopped];

    this.last = {
      at: new Date().toISOString(),
      error: null,
      hold,
      projects: Object.keys(cfg.projects).map((key) => ({ key, playing: this.isPlaying(key), running: running.filter((r) => r.project === key).length })),
      ready: [...start.map((e) => [e, "starting"]), ...deferred].map(([e, why]) => ({ ...brief(e), reasons: [why] })),
      waiting: waiting.map(brief),
      needs_you: [...needsYou.map(brief), ...reviewing.map(brief)],
    };

    for (const e of start) await this.launch(e, projects[e.project], cfg);
  }

  async launch(e, project, cfg) {
    if (this.state.paused || this.state.update?.status === 'draining') return;
    const t = e.ticket;
    let claimed;
    try {
      claimed = await this.api.claim(t.id, cfg.lease_seconds);
    } catch (err) {
      console.log(`couldn't claim ${t.id}: ${err.message}`);
      return;
    }
    // An update request can arrive while the claim request is in flight.
    if (this.state.paused || this.state.update?.status === 'draining') {
      await this.api.release(t.id, t.status).catch(() => {}); return;
    }
    const tier = cfg.complexity[e.tier];
    const live = {
      run_id: randomUUID(),
      id: t.id,
      title: t.title,
      project: e.project,
      component: e.component,
      touches: e.touches,
      complexity: e.complexity,
      tier: e.tier,
      model: tier.model,
      attempt: e.attempt,
      started: new Date().toISOString(),
      claimedStatus: claimed.status,
      phase: "starting",
      turns: 0,
      tokens: 0,
      cache_read: 0,
    };
    this.running.set(t.id, live);
    console.log(`started ${t.id} on ${tier.model} (attempt ${e.attempt})`);
    const hooks = {
      onFailure: (id, { terminal = false } = {}) => {
        this.state.failures[id] = terminal ? 2 : (this.state.failures[id] ?? 0) + 1;
        this.save();
        return this.state.failures[id];
      },
      onLimit: (limit) => this.limit(limit.until, limit.reason),
      onRateLimitInfo: (info) => this.usageReport(info, cfg),
    };
    runJob({ api: this.api, cfg, project, entry: e, dataDir: this.dataDir, live, hooks, stopSignal: this.stopper.signal })
      .then((record) => {
        console.log(`${t.id}: ${record.outcome}${record.reason ? ` (${record.reason})` : ""}`);
        if (["success", "no_changes"].includes(record.outcome)) {
          delete this.state.failures[t.id];
          this.save();
        }
      })
      .catch((err) => console.error(`${t.id}: worker crashed: ${err.stack ?? err}`))
      .finally(() => {
        this.running.delete(t.id);
        this.soon();
      });
  }

  limit(until, reason) {
    // Without a reset time, wait half an hour before trying again.
    this.state.limit_until = (until ?? new Date(Date.now() + 30 * 60_000)).toISOString();
    this.state.limit_reason = reason;
    this.save();
  }

  /** Claude reports usage with every run; stop starting new ones when a window is nearly used up. */
  usageReport(info, cfg) {
    if (!info) return;
    this.rateInfo = { ...info, at: new Date().toISOString() };
    if (info.status === "rejected") return this.limit(info.resetsAt ? new Date(info.resetsAt * 1000) : null, `${info.rateLimitType ?? "usage"} limit reached`);
    const max = cfg.pause_above_utilization;
    if (max == null) return;
    for (const [name, w] of Object.entries(info.unifiedWindows ?? {})) {
      if (w.utilization >= max && w.resetsAt) {
        const until = new Date(w.resetsAt * 1000);
        if (!this.state.limit_until || new Date(this.state.limit_until) < until) this.limit(until, `${name.replace("_", "-")} usage at ${Math.round(w.utilization * 100)}%`);
      }
    }
  }

  isPlaying(key) {
    return this.state.playing.includes(key);
  }

  /** Starts (or stops) taking Todo tickets in one project. Stopping lets running agents finish their ticket. */
  setPlaying(key, on) {
    key = key.toUpperCase();
    if (!(key in loadConfig().projects)) throw new Error(`${key} isn't in the Runner's config.json`);
    this.state.playing = on ? [...new Set([...this.state.playing, key])] : this.state.playing.filter((k) => k !== key);
    this.save();
    console.log(`${on ? "playing" : "stopped"} ${key}`);
    this.tick();
  }

  /** Adds or updates a project from the page. Checks the repo and branch so a typo fails here, not mid-run. */
  async saveProject(key, input) {
    key = key.toUpperCase();
    await this.api.project(key).catch(() => {
      throw new Error(`BanKan has no project ${key}`);
    });
    const checkRepo = (path, what) => {
      const dir = expandHome(String(path ?? "").trim());
      if (!dir) throw new Error(`${what}: enter a folder`);
      if (!existsSync(dir)) throw new Error(`${what}: ${dir} doesn't exist`);
      try {
        execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { stdio: "pipe" });
      } catch {
        throw new Error(`${what}: ${dir} isn't a git repository`);
      }
      return dir;
    };
    const main = String(input.main ?? "").trim() || "main";
    const hasBranch = (dir) => {
      try {
        execFileSync("git", ["-C", dir, "rev-parse", "--verify", "--quiet", `refs/heads/${main}`], { stdio: "pipe" });
        return true;
      } catch {
        return false;
      }
    };
    const existing = readUserConfig().projects?.[key] ?? {};
    const out = { ...existing, main };
    delete out.repo; delete out.components; delete out.component_field; delete out.workers;
    if ('workflow' in input) out.workflow = workflow(input.workflow);
    if ('component_workflows' in input) {
      if (!input.component_workflows || typeof input.component_workflows !== 'object' || Array.isArray(input.component_workflows)) throw new Error('component_workflows must be an object');
      out.component_workflows = Object.fromEntries(Object.entries(input.component_workflows).map(([k, v]) => { workflow(v); workflow({ ...out.workflow, ...v }); return [k, v]; }));
    }
    if (String(input.repo ?? "").trim()) {
      const dir = checkRepo(input.repo, "Repo folder");
      if (!hasBranch(dir)) throw new Error(`Repo folder: there's no branch "${main}" in ${dir}`);
      out.repo = String(input.repo).trim();
    }
    const components = {};
    for (const [name, path] of Object.entries(input.components ?? {})) {
      const n = name.trim();
      if (!n) continue;
      if (!/^[A-Za-z0-9._-]{1,40}$/.test(n)) throw new Error(`Component "${n}": use letters, digits, '-', '_' or '.'`);
      const dir = checkRepo(path, `Component ${n}`);
      if (!hasBranch(dir)) throw new Error(`Component ${n}: there's no branch "${main}" in ${dir}`);
      components[n] = String(path).trim();
    }
    if (Object.keys(components).length) out.components = components;
    if (!out.repo && !out.components) throw new Error("Set a repo folder, or at least one component folder");
    if ("worktrees" in input) {
      if (input.worktrees === "beside") out.worktrees = "beside";
      else delete out.worktrees;
    }
    if ("merge" in input) {
      const policy = mergePolicy(input.merge?.mode ? { draft: existing.merge?.draft, ...input.merge } : null, main);
      if (!policy) delete out.merge;
      else {
        const repos = [...(out.repo ? [["Repo folder", expandHome(out.repo)]] : []), ...Object.entries(out.components ?? {}).map(([n, p]) => [`Component ${n}`, expandHome(p)])];
        for (const [what, dir] of repos) {
          const has = (args) => { try { execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" }); return true; } catch { return false; } };
          if (policy.mode === "merge" && !has(["rev-parse", "--verify", "--quiet", `refs/heads/${policy.target}`])) throw new Error(`${what}: there's no branch "${policy.target}" to merge into in ${dir}`);
          if (policy.mode === "pr" && !has(["remote", "get-url", policy.remote])) throw new Error(`${what}: there's no remote "${policy.remote}" in ${dir}`);
        }
        // Store only what differs from the defaults, so a later change of main branch carries over.
        out.merge = { mode: policy.mode, ...(policy.target !== main ? { target: policy.target } : {}), ...(policy.remote !== "origin" ? { remote: policy.remote } : {}),
          ...(policy.resolve_conflicts ? {} : { resolve_conflicts: false }), ...(policy.draft ? { draft: true } : {}) };
      }
    }
    const field = String(input.component_field ?? "").trim();
    if (field) {
      const project = await this.api.project(key);
      if (!project.fields.some((f) => f.name === field)) throw new Error(`Component field: ${key} has no custom field "${field}"`);
      out.component_field = field;
    }
    if (input.workers != null && input.workers !== "") {
      const w = Number(input.workers);
      if (!Number.isInteger(w) || w < 1 || w > 20) throw new Error("Max workers must be a whole number from 1 to 20");
      out.workers = w;
    }
    const user = readUserConfig();
    user.projects = { ...(user.projects ?? {}), [key]: out };
    writeUserConfig(user);
    console.log(`saved project ${key}`);
    this.tick();
  }

  /** The repo folders a project's agents work in, as Claude Code sees them. */
  projectFolders(key) {
    const p = loadConfig().projects[key.toUpperCase()];
    if (!p) throw new Error(`${key} isn't set up in the Runner`);
    return [p.repo, ...Object.values(p.components ?? {})].filter(Boolean);
  }

  /** Trusts a project's folders in Claude Code so its agents load the repo's settings. Returns the folders changed. */
  trustProject(key) {
    const done = trust(this.projectFolders(key));
    console.log(`trusted ${done.length} folder(s) for ${key.toUpperCase()}`);
    return done;
  }

  removeProject(key) {
    key = key.toUpperCase();
    const user = readUserConfig();
    const entry = Object.keys(user.projects ?? {}).find((k) => k.toUpperCase() === key);
    if (!entry) throw new Error(`${key} isn't set up in the Runner`);
    delete user.projects[entry];
    writeUserConfig(user);
    this.state.playing = this.state.playing.filter((k) => k !== key);
    this.save();
    console.log(`removed project ${key}`);
    this.tick();
  }

  /** The Runner's worktrees, sorted by what removing each would lose (see lib/worktrees.mjs). */
  worktrees() {
    const busy = new Set([...this.running.values()].map((r) => r.worktree).filter(Boolean));
    return listWorktrees(loadConfig(), this.api, busy);
  }

  startWorktreeScan() {
    if (this.worktreeScan) return;
    this.worktreeError = null; this.worktreeStage = 'metadata';
    this.worktreeScan = (async () => {
      const busy = new Set([...this.running.values()].map(r => r.worktree).filter(Boolean));
      this.lastWorktrees = await listWorktrees(loadConfig(), this.api, busy, { sizes: false });
      this.lastMergedBranches = await this.mergedBranches();
      this.worktreeStage = 'sizes';
      await measureWorktrees(this.lastWorktrees);
    })().catch(e => { this.worktreeError = e.message; }).finally(() => { this.worktreeScan = null; this.worktreeStage = null; });
  }

  worktreeSnapshot() {
    return { worktrees: this.lastWorktrees ?? [], merged_branches: this.lastMergedBranches ?? [], checking: Boolean(this.worktreeScan), stage: this.worktreeStage, error: this.worktreeError };
  }

  /**
   * Removes worktrees; uncommitted changes are committed to their branch first, and a branch goes
   * only once main has it. With no paths: every safe worktree, every entry whose folder is gone, and
   * every merged Runner branch. With paths: those, re-checked now so a run that started meanwhile is skipped.
   */
  async cleanWorktrees({ paths = null } = {}) {
    const cfg = loadConfig();
    const busy = new Set([...this.running.values()].map((r) => r.worktree).filter(Boolean));
    const now = await listWorktrees(cfg, this.api, busy, { sizes: false });
    const sizes = new Map((this.lastWorktrees ?? []).map((w) => [w.path, w.size_kb]));
    const targets = paths ? now.filter((w) => paths.includes(w.path)) : now.filter((w) => w.kind === "safe" || w.kind === "missing");
    const removed = [], failed = [];
    for (const path of paths ?? []) if (!now.some((w) => w.path === path)) failed.push({ path, error: "not one of the Runner's worktrees" });
    for (const w of targets) {
      try {
        removed.push(await removeWorktree({ ...w, size_kb: sizes.get(w.path) }, cfg.projects[w.project].main));
      } catch (e) {
        failed.push({ path: w.path, error: e.message });
      }
    }
    const branches = [];
    if (!paths) {
      for (const b of await mergedBranches(cfg)) {
        if (await deleteMergedBranch(b.repo, b.branch, b.main).catch(() => false)) branches.push(b.branch);
      }
    }
    if (removed.length || branches.length) console.log(`removed ${removed.length} worktrees and ${branches.length} merged branches`);
    return { removed, failed, branches_deleted: branches };
  }

  /** Saves the general settings from the page. Only known keys, each checked. */
  saveSettings(input) {
    const num = (v, name, min, max, { int = false, nullable = false } = {}) => {
      if (nullable && (v === null || v === "")) return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) throw new Error(`${name} must be ${int ? "a whole number" : "a number"} from ${min} to ${max}`);
      return n;
    };
    const user = readUserConfig();
    if ("workers" in input) user.workers = num(input.workers, "Workers", 1, 20, { int: true });
    if ("per_component" in input) user.per_component = num(input.per_component, "Workers per component", 1, 20, { int: true });
    if ("max_minutes" in input) user.max_minutes = num(input.max_minutes, "Max minutes per run", 5, 600, { int: true });
    if ("daily_token_cap" in input) user.daily_token_cap = num(input.daily_token_cap, "Daily token cap", 1000, 1e10, { int: true, nullable: true });
    if ("pause_above_utilization" in input) {
      const pct = num(input.pause_above_utilization, "Pause above usage", 1, 100, { nullable: true });
      user.pause_above_utilization = pct == null ? null : pct / 100;
    }
    if ("complexity" in input) {
      const sizes = Object.keys(DEFAULTS.complexity);
      const out = {};
      for (const size of sizes) {
        const c = input.complexity?.[size];
        if (!c || c.enabled === false) {
          out[size] = null;
          continue;
        }
        const model = String(c.model ?? "").trim();
        if (!model) throw new Error(`${size}: choose a model`);
        const retry = c.retry ? String(c.retry) : null;
        if (retry && !sizes.includes(retry)) throw new Error(`${size}: unknown retry size ${retry}`);
        out[size] = { model, max_turns: num(c.max_turns, `${size} max turns`, 1, 1000, { int: true }), retry };
      }
      user.complexity = out;
    }
    if ("session" in input) {
      // Only the switches the page shows; tool lists stay in config.json.
      const s = input.session ?? {};
      const next = { ...user.session };
      if ("project_only" in s) next.project_only = Boolean(s.project_only);
      if ("bash_max_output" in s) next.bash_max_output = num(s.bash_max_output, "Bash output limit", 1000, 500000, { int: true, nullable: true });
      user.session = { ...next, ...checkSession(next) };
    }
    if ("default_complexity" in input) {
      if (!(input.default_complexity in DEFAULTS.complexity)) throw new Error("Default size must be one of " + Object.keys(DEFAULTS.complexity).join(", "));
      user.default_complexity = input.default_complexity;
    }
    writeUserConfig(user);
    console.log("saved settings");
    this.tick();
  }

  pause(reason = null) {
    this.state.paused = true;
    this.state.pause_reason = reason;
    this.save();
    this.tick();
  }

  resume() {
    if (['draining', 'starting'].includes(this.state.update?.status)) throw new Error('An update is draining; it resumes automatically after startup');
    this.state.paused = false;
    this.state.pause_reason = null;
    this.state.limit_until = null;
    this.state.limit_reason = null;
    this.save();
    this.tick();
  }

  requestUpdate(release) {
    if (['draining', 'starting'].includes(this.state.update?.status)) throw new Error('An update is already pending');
    verifyRelease(runnerRoot(), release);
    this.state.update = { release, status: 'draining', requested_at: new Date().toISOString(), was_paused: this.state.paused, pause_reason: this.state.pause_reason };
    this.state.paused = true; this.state.pause_reason = 'Updating Runner: waiting for active agents to finish';
    this.save(); this.soon();
    return { update: this.state.update, active_workers: this.running.size };
  }

  snapshot() {
    const runs = readRuns(this.dataDir);
    const cfg = loadConfig();
    const raw = readUserConfig().projects ?? {};
    const running = [...this.running.values()];
    return {
      update: this.state.update ?? null,
      runtime: { release: process.env.BANKAN_RUNNER_RELEASE ?? 'source', root: runnerRoot(), pid: process.pid },
      state: { paused: this.state.paused, pause_reason: this.state.pause_reason, limit_until: this.state.limit_until, limit_reason: this.state.limit_reason },
      // Paths as you typed them (with ~), for editing.
      projects: Object.entries(raw).map(([k, v]) => ({
        key: k.toUpperCase(),
        repo: v.repo ?? "",
        main: v.main ?? "main",
        workers: v.workers ?? null,
        components: v.components ?? {},
        component_field: v.component_field ?? "",
        workflow: v.workflow ?? {},
        component_workflows: v.component_workflows ?? {},
        merge: v.merge ?? null,
        worktrees: v.worktrees ?? null,
        untrusted: (() => { try { return untrusted(this.projectFolders(k)); } catch { return []; } })(),
        playing: this.isPlaying(k.toUpperCase()),
        running: running.filter((r) => r.project === k.toUpperCase()).length,
      })),
      settings: (({ workers, per_component, max_minutes, daily_token_cap, pause_above_utilization, complexity, default_complexity, session }) => ({ workers, per_component, max_minutes, daily_token_cap, pause_above_utilization, complexity, default_complexity, session }))(cfg),
      rate: this.rateInfo,
      schedule: this.last,
      running: [...this.running.values()].map(({ child, ...rest }) => rest),
      recent: runs.slice(-20).reverse(),
      usage: usageSummary(runs),
    };
  }

  /** On SIGTERM: stop the agents (their workers release the tickets), then exit. */
  async stop() {
    this.stopper.abort();
    clearInterval(this.timer);
    clearTimeout(this.debounce);
    const deadline = Date.now() + 6000;
    while (this.running.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  }
}

function brief(e) {
  return {
    id: e.ticket.id,
    title: e.ticket.title,
    project: e.project,
    priority: e.ticket.priority,
    complexity: e.complexity,
    tier: e.tier,
    attempt: e.attempt,
    unblocks: e.unblocks,
    touches: e.touches,
    reasons: e.reasons,
  };
}

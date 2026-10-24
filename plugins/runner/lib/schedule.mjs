// Pure scheduling logic: which tickets may run now, in what order, and the
// waves and lint that `bankan-runner plan` prints. No I/O, so it's testable.

const PRIORITY_RANK = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 };

export const FAILED_LABEL = "runner:failed";
/** The agent handed the ticket back with a question or a missing dependency; a person decides what's next. */
export const NEEDS_LABEL = "runner:needs-you";
export const SKIP_LABEL = "no-agent";

export function categoryOf(project, status) {
  return project.statuses.find((s) => s.name === status)?.category ?? "backlog";
}

export const isClosed = (cat) => cat === "completed" || cat === "canceled";

export function complexityOf(t, cfg) {
  const v = t.fields?.[cfg.fields.complexity];
  return typeof v === "string" && v ? v : null;
}

export function touchesOf(t, cfg) {
  const v = t.fields?.[cfg.fields.touches];
  if (typeof v !== "string") return [];
  return v
    .split(/[,\n]/)
    .map((x) => x.trim().toLowerCase().replace(/\/+$/, ""))
    .filter(Boolean);
}

/** Two areas overlap when they're equal or one is inside the other (`api` and `api/auth`). */
export function overlap(a, b) {
  for (const x of a) for (const y of b) if (x === y || x.startsWith(y + "/") || y.startsWith(x + "/")) return `${x}`;
  return null;
}

/**
 * Which part of a multi-repo project a ticket belongs to: its `component`, or,
 * when the project names a `component_field` (e.g. a "Repo" select), that field's value.
 */
export function componentOf(t, projectKey, cfg) {
  const field = cfg.projects[projectKey]?.component_field;
  const v = t.component || (field ? t.fields?.[field] : null);
  return typeof v === "string" && v ? v : null;
}

/** The repo folder a ticket runs in, from the runner config, or null. */
export function repoFor(t, projectKey, cfg) {
  const pc = cfg.projects[projectKey];
  if (!pc) return null;
  const comp = componentOf(t, projectKey, cfg);
  if (comp) return pc.components?.[comp] ?? null;
  return pc.repo ?? null;
}

/**
 * Indexes tickets from one or more projects. `projects` is { KEY: project }.
 * Returns lookups shared by `analyze`, `waves` and `lint`.
 */
export function graph(projects, tickets) {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const blockedBy = new Map();
  const children = new Map();
  for (const t of tickets) {
    for (const b of t.blocks ?? []) {
      if (!blockedBy.has(b)) blockedBy.set(b, []);
      blockedBy.get(b).push(t.id);
    }
    if (t.parent) {
      if (!children.has(t.parent)) children.set(t.parent, []);
      children.get(t.parent).push(t.id);
    }
  }
  const keyOf = (id) => id.slice(0, id.lastIndexOf("-"));
  const cat = (t) => (projects[keyOf(t.id)] ? categoryOf(projects[keyOf(t.id)], t.status) : "backlog");
  // How many open tickets wait on this one, directly or through others: the critical path goes first.
  const unblockMemo = new Map();
  const unblocks = (id, seen = new Set()) => {
    if (unblockMemo.has(id)) return unblockMemo.get(id);
    const out = new Set();
    for (const d of byId.get(id)?.blocks ?? []) {
      if (seen.has(d)) continue;
      const dt = byId.get(d);
      if (!dt || isClosed(cat(dt))) continue;
      out.add(d);
      seen.add(d);
      for (const x of unblocks(d, seen)) out.add(x);
    }
    unblockMemo.set(id, out);
    return out;
  };
  return { byId, blockedBy, children, keyOf, cat, unblocks };
}

/**
 * Decides, for every Todo ticket in the given projects, whether it is ready.
 *
 * @param projects { KEY: project }
 * @param tickets  all tickets of those projects
 * @param cfg      runner config
 * @param opts     { running: [{id, touches, component, project}], failures: {id: n} }
 * @returns {{ ready: Entry[], waiting: Entry[], needsYou: Entry[] }} where
 *          Entry = { ticket, project, complexity, tier, attempt, repo, touches, reasons, unblocks }
 */
export function analyze(projects, tickets, cfg, { running = [], failures = {} } = {}) {
  const g = graph(projects, tickets);
  const ready = [];
  const waiting = [];
  const needsYou = [];

  for (const t of tickets) {
    const key = g.keyOf(t.id);
    const project = projects[key];
    if (!project || g.cat(t) !== "unstarted") continue;
    if (g.children.has(t.id)) continue; // a parent closes when its children do
    if ((t.labels ?? []).includes(SKIP_LABEL)) continue;
    if (running.some((r) => r.id === t.id)) continue;

    const e = {
      ticket: t,
      project: key,
      component: componentOf(t, key, cfg),
      complexity: complexityOf(t, cfg) ?? cfg.default_complexity,
      tier: null,
      attempt: 1,
      repo: repoFor(t, key, cfg),
      touches: touchesOf(t, cfg),
      reasons: [],
      unblocks: g.unblocks(t.id).size,
    };
    e.tier = e.complexity;

    if (t.lease) {
      e.reasons.push(`claimed by ${t.lease.holder}`);
      waiting.push(e);
      continue;
    }
    if (!(e.complexity in cfg.complexity)) {
      e.reasons.push(`unknown complexity "${e.complexity}"`);
      needsYou.push(e);
      continue;
    }
    if (!cfg.complexity[e.complexity]) {
      e.reasons.push(`${e.complexity} is too big to run: split it`);
      needsYou.push(e);
      continue;
    }

    const canceled = [];
    const open = [];
    for (const b of g.blockedBy.get(t.id) ?? []) {
      const bt = g.byId.get(b);
      if (!bt) open.push(`${b} (not in a runner project)`);
      else if (g.cat(bt) === "canceled") canceled.push(b);
      else if (g.cat(bt) !== "completed") open.push(b);
    }
    if (canceled.length) {
      e.reasons.push(`blocker ${canceled.join(", ")} was canceled: re-plan`);
      needsYou.push(e);
      continue;
    }

    if ((t.labels ?? []).includes(NEEDS_LABEL)) {
      e.reasons.push("the agent handed it back: read its comment", `remove the ${NEEDS_LABEL} label to run it again`);
      needsYou.push(e);
      continue;
    }

    if ((t.labels ?? []).includes(FAILED_LABEL)) {
      const detail = (t.labels ?? []).find(l => /^runner:(?:worktree|setup|validation|agent|infrastructure)-failed$/.test(l));
      const n = failures[t.id] ?? 1;
      if (detail && detail !== 'runner:agent-failed') {
        e.reasons.push(`${detail.slice(7).replace('-failed', '')} failed; fix the recorded cause`, `remove the ${FAILED_LABEL} label to try again`);
        needsYou.push(e);
        continue;
      }
      const retry = cfg.complexity[e.complexity]?.retry;
      if (n >= 2 || !retry || !cfg.complexity[retry]) {
        e.reasons.push(n >= 2 ? "failed twice" : `failed on ${e.complexity} with nothing bigger to retry on`);
        e.reasons.push(`remove the ${FAILED_LABEL} label to try again`);
        needsYou.push(e);
        continue;
      }
      e.tier = retry;
      e.attempt = n + 1;
    }

    if (!e.repo) {
      const field = cfg.projects[key]?.component_field;
      e.reasons.push(e.component ? `no repo folder for ${field ?? "component"} "${e.component}"` : field ? `no ${field} set` : `no repo folder for ${key}`);
      needsYou.push(e);
      continue;
    }
    if (open.length) {
      e.reasons.push(`waiting on ${open.join(", ")}`);
      waiting.push(e);
      continue;
    }
    ready.push(e);
  }

  ready.sort(
    (a, b) =>
      (PRIORITY_RANK[a.ticket.priority] ?? 4) - (PRIORITY_RANK[b.ticket.priority] ?? 4) ||
      b.unblocks - a.unblocks ||
      a.ticket.order - b.ticket.order ||
      a.ticket.id.localeCompare(b.ticket.id, undefined, { numeric: true }),
  );
  return { ready, waiting, needsYou };
}

/**
 * Picks which ready tickets to start now: in order, while there is room in
 * the global and per-component limits, skipping any that touch the same area
 * as a running (or just-picked) ticket.
 */
export function pick(ready, running, cfg) {
  const busy = [...running];
  const out = [];
  const deferred = [];
  for (const e of ready) {
    if (busy.length >= cfg.workers) {
      deferred.push([e, "all workers busy"]);
      continue;
    }
    const comp = `${e.project}/${e.component ?? ""}`;
    const perProject = cfg.projects[e.project]?.workers ?? cfg.workers;
    if (busy.filter((r) => r.project === e.project).length >= perProject) {
      deferred.push([e, `${e.project} worker limit reached`]);
      continue;
    }
    if (busy.filter((r) => `${r.project}/${r.component ?? ""}` === comp).length >= cfg.per_component) {
      deferred.push([e, `component limit reached for ${e.component ?? e.project}`]);
      continue;
    }
    const clash = busy.find((r) => overlap(e.touches, r.touches ?? []));
    if (clash) {
      deferred.push([e, `touches ${overlap(e.touches, clash.touches)} like ${clash.id}, which is running`]);
      continue;
    }
    out.push(e);
    busy.push({ id: e.ticket.id, project: e.project, component: e.component, touches: e.touches });
  }
  return { start: out, deferred };
}

/**
 * Groups open tickets into waves: wave 1 can start now (its blockers are done
 * or already in flight), wave 2 once wave 1 is done, and so on. Tickets in a
 * dependency cycle get no wave and are listed in `cycles`.
 */
export function waves(projects, tickets) {
  const g = graph(projects, tickets);
  const plan = tickets.filter((t) => ["backlog", "unstarted"].includes(g.cat(t)) && !g.children.has(t.id));
  const inPlan = new Set(plan.map((t) => t.id));
  const level = new Map();
  const state = new Map(); // 1 = visiting, 2 = done
  const cycles = [];
  const visit = (id, stack) => {
    if (state.get(id) === 2) return level.get(id);
    if (state.get(id) === 1) {
      cycles.push(stack.slice(stack.indexOf(id)).concat(id));
      return Infinity;
    }
    state.set(id, 1);
    let lv = 1;
    for (const b of g.blockedBy.get(id) ?? []) {
      if (!inPlan.has(b)) continue; // done, in flight, or outside: doesn't push this later
      lv = Math.max(lv, visit(b, [...stack, id]) + 1);
    }
    state.set(id, 2);
    level.set(id, lv);
    return lv;
  };
  for (const t of plan) visit(t.id, []);
  const out = [];
  for (const t of plan) {
    const lv = level.get(t.id);
    if (!Number.isFinite(lv)) continue;
    (out[lv - 1] ??= []).push(t);
  }
  return { waves: out.filter(Boolean), cycles };
}

/** Is there a `blocks` path from a to b? */
function reaches(g, a, b, seen = new Set()) {
  if (a === b) return true;
  seen.add(a);
  for (const n of g.byId.get(a)?.blocks ?? []) if (!seen.has(n) && reaches(g, n, b, seen)) return true;
  return false;
}

/**
 * Problems that would make the Runner do the wrong thing, as
 * [{ level: "error" | "warn", id, message }].
 */
export function lint(projects, tickets, cfg) {
  const g = graph(projects, tickets);
  const out = [];
  const plan = tickets.filter((t) => ["backlog", "unstarted"].includes(g.cat(t)) && !g.children.has(t.id) && !(t.labels ?? []).includes(SKIP_LABEL));

  for (const cycle of waves(projects, tickets).cycles) out.push({ level: "error", id: cycle[0], message: `dependency cycle: ${cycle.join(" → ")}` });

  for (const t of plan) {
    const c = complexityOf(t, cfg);
    if (!c) out.push({ level: "warn", id: t.id, message: `no ${cfg.fields.complexity} (would run as ${cfg.default_complexity})` });
    else if (!(c in cfg.complexity)) out.push({ level: "error", id: t.id, message: `unknown ${cfg.fields.complexity} "${c}"` });
    else if (!cfg.complexity[c]) out.push({ level: "error", id: t.id, message: `${c} is too big to run: split it` });
    const d = t.description ?? "";
    if (!/acceptance|done when|- \[ \]/i.test(d)) out.push({ level: "warn", id: t.id, message: "no acceptance criteria" });
    if (!/`[^`\n]*\b(test|check|spec|lint|cargo|pytest|jest|vitest|make)\b[^`\n]*`|^\s*(#+\s*)?(tests?|verify|verification)\b/im.test(d)) out.push({ level: "warn", id: t.id, message: "no test command" });
    if (!touchesOf(t, cfg).length) out.push({ level: "warn", id: t.id, message: `no ${cfg.fields.touches}` });
    if (!repoFor(t, g.keyOf(t.id), cfg)) {
      const comp = componentOf(t, g.keyOf(t.id), cfg);
      out.push({ level: "warn", id: t.id, message: !cfg.projects[g.keyOf(t.id)] ? "project not in runner config" : comp ? `no repo folder for "${comp}"` : "no repo folder (set its component)" });
    }
    for (const b of g.blockedBy.get(t.id) ?? []) {
      const bt = g.byId.get(b);
      if (bt && g.cat(bt) === "canceled") out.push({ level: "error", id: t.id, message: `blocked by canceled ${b}` });
    }
  }

  for (let i = 0; i < plan.length; i++) {
    for (let j = i + 1; j < plan.length; j++) {
      const [a, b] = [plan[i], plan[j]];
      const area = overlap(touchesOf(a, cfg), touchesOf(b, cfg));
      if (area && !reaches(g, a.id, b.id) && !reaches(g, b.id, a.id)) {
        out.push({ level: "warn", id: a.id, message: `shares ${cfg.fields.touches} "${area}" with ${b.id} but neither blocks the other (they won't run together)` });
      }
    }
  }
  return out;
}

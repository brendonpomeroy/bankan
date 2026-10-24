// One ticket: worktree → deterministic setup → model → queued validation → bounded repair → handoff → optional merge or PR.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFileSync, existsSync, mkdirSync, appendFileSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { categoryOf, isClosed, FAILED_LABEL } from './schedule.mjs';
import { nonCached, total, recordRun } from './runs.mjs';
import { StreamStats, sumUsage } from './telemetry.mjs';
import { execute, terminate, ValidationQueue } from './process.mjs';
import { workflowFor, inside } from './workflow.mjs';
import { validate } from './helpers.mjs';
import { mergePolicy, startPoint, mergeBranch, openPullRequest } from './merge.mjs';
import { sessionLaunch } from './session.mjs';
import { saveWork, deleteMergedBranch } from './worktrees.mjs';
import { git, gitOk } from './git.mjs';
import { commandFailure, failureInfo, outcomeLabels } from './failures.mjs';
export { StreamStats } from './telemetry.mjs';

const run = promisify(execFile);
const clip = (s, n) => s?.length > n ? s.slice(0, n - 1) + '…' : s ?? '';
const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
const queue = new ValidationQueue();
// Only one checkout/dependency install at a time across all repositories.
const preparations = new ValidationQueue();
// One merge into a given target at a time, so each merge sees the last one.
const merges = new ValidationQueue();
const helperPath = fileURLToPath(new URL('../runner.mjs', import.meta.url));
export const fmtTokens = n => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);
const todoStatus = p => p.statuses.find(s => s.category === 'unstarted')?.name ?? 'Todo';
const doneStatus = p => p.statuses.find(s => s.category === 'completed')?.name ?? 'Done';
function reviewStatus(p, claimed) {
  const started = p.statuses.filter(s => s.category === 'started').map(s => s.name);
  return started.slice(started.indexOf(claimed) + 1)[0] ?? p.statuses.find(s => s.category === 'completed')?.name ?? claimed;
}

export function prompt(t, { branch, todo, packet, setup, repair }) {
  const helper = `${JSON.stringify(process.execPath)} ${JSON.stringify(helperPath)}`;
  return `You are an unattended worker for BanKan ticket ${t.id}. Work only on this ticket in branch ${branch}. Nobody can answer questions; note assumptions in your final handoff.

Task packet (description contains acceptance criteria and references):
${JSON.stringify({ id: t.id, title: t.title, description: t.description, component: t.component, fields: t.fields, links: t.links, parent: t.parent }, null, 2)}

Read relevant repository instructions and only the docs/proposals linked by this ticket. Fetch the ticket with Bankan MCP only if you need information missing from this packet. Do not rediscover unrelated architecture.
Setup: ${setup ? (setup.ok ? 'passed; dependency preparation is already complete. Do not repeat installation.' : 'not passed') : 'no setup configured'}.
Task packet on disk: ${packet}.
Use these bounded helpers for verbose operations; full logs remain on disk:
- ${helper} validate: run configured validation, returning bounded reports.
- ${helper} command <executable> [args...]: tests, build, typecheck, install, screenshot harness or other verbose commands.
- ${helper} search <literal> or inspect-symbol <literal>: bounded repository excerpts (textual approximation).
Retrieve targeted excerpts from full logs only if needed. Do not dump complete logs or transcripts into context.

Every turn re-reads this whole conversation, so keep it small:
- Find, then read: locate code with grep -n (or rg -n) and Read only that line range. Don't cat whole files or several files at once. For a long doc, list its headings with grep -n '^#' and read only the section you need.
- Batch independent lookups into one command, and don't re-read files you have already seen.
- Check only what you changed, in the foreground: the scoped checks for the packages you touched (a single package, e.g. --filter=<pkg>, not its dependents or the whole repo). The Runner validates dependents and everything else after you exit. Don't start checks in the background and wait on them.

Implement the acceptance criteria, run the ticket's additional checks as needed, and commit work with messages starting "${t.id}:". Do not push, merge, rebase, switch branches, or modify another ticket's status.
Runner independently runs configured validation after you exit. Leave this ticket In Progress; Runner moves it to review only after validation passes (or records that no checks are configured). Finish with what changed, checks performed and remaining concerns.
If blocked by work outside this ticket (another ticket's unmerged branch, a missing prerequisite), record the dependency so the Runner waits for it: if a ticket for that work exists, add "${t.id}" to its blocks list (the only change you may make to another ticket); otherwise create a scoped follow-up with blocks: ["${t.id}"]. Then move this ticket to "${todo}" with a comment and stop. If unclear or too big, move this ticket to "${todo}" with a comment saying what a person needs to decide, and stop.
If the acceptance criteria are already met on ${branch}, make no commits; begin your final message with "Already done:" and list the evidence (files, tests) for each criterion.
${repair ? `\nThis is a fresh repair session. Preserve existing implementation commits. Fix only the validation failures below, commit the repair, and finish. Full implementation history is in git and logs, not injected into your context.\n${JSON.stringify(repair, null, 2)}` : ''}`;
}

export function conflictPrompt(t, { branch, target, files, packet }) {
  const helper = `${JSON.stringify(process.execPath)} ${JSON.stringify(helperPath)}`;
  return `You are an unattended merge worker for BanKan ticket ${t.id} ("${t.title}"), in branch ${branch}. Its work is finished and validated. Merging ${target} into this branch stopped with conflicts in:
${files.map(f => `- ${f}`).join('\n')}

Resolve every conflict so that this ticket's changes and the changes already on ${target} both keep working. Read both sides (git log, git diff ${target}...HEAD) before editing, and change only what the conflicts need.
Then git add the resolved files and run git commit --no-edit to finish the merge. Do not push, rebase, reset, abort the merge, switch branches, or change any ticket's status.
Task packet on disk: ${packet}. ${helper} validate runs the configured checks; Runner runs them again after you exit and only merges if they pass.
If a conflict can't be resolved safely, stop without committing and explain why. Finish with what you resolved and any concerns.`;
}

/**
 * Where a project's worktrees go. "beside" puts them in a .worktrees folder next to the repo, at
 * the repo's own depth, so paths the repo's docs give relative to it (../../other-repo) still resolve.
 */
export const worktreeRoot = (cfg, entry) => cfg.projects[entry.project]?.worktrees === 'beside' ? join(dirname(entry.repo), '.worktrees') : cfg.worktrees;

async function freshBranch(repo, worktrees, t, attempt) {
  const base = `${t.id.toLowerCase()}-${slug(t.title)}`.replace(/-$/, '') + (attempt > 1 ? `-a${attempt}` : '');
  for (let i = 1; ; i++) {
    const branch = i === 1 ? base : `${base}-${i}`;
    const dir = join(worktrees, branch);
    if (!existsSync(dir) && !(await gitOk(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`))) return { branch, dir };
  }
}

async function modelSession({ cfg, tier, workflow, cwd, text, signal, stats, artifacts, index, live, hooks, packet, previous = [] }) {
  const extraArgs = [...cfg.extra_args, ...workflow.agent_profile.extra_args];
  if (extraArgs.some(a => /^(?:--(?:resume|continue|fork-session|session-id|bare)|-[cr])(?:=|$)/.test(a))) throw new Error('Runner requires fresh sessions with repository instructions; resume/continue/bare flags are not supported');
  const launch = sessionLaunch({ ...cfg.session, ...workflow.agent_profile.session }, artifacts);
  const args = ['-p', text, '--model', tier.model, '--max-turns', String(tier.max_turns), '--permission-mode', cfg.permission_mode,
    '--permission-prompts', 'none', '--output-format', 'stream-json', '--verbose', ...launch.args, ...extraArgs];
  const transcript = join(artifacts, `session-${index}.jsonl`);
  live.transcript = `session-${index}.jsonl`;
  appendFileSync(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n', { mode: 0o600 });
  let stderr = '', error = null;
  const exit = await new Promise(resolve => {
    const child = spawn(cfg.claude, args, { cwd, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...launch.env, BANKAN_PLUGIN_TOKEN: '', BANKAN_RUN_PACKET: packet } });
    live.child = child;
    let force;
    const stop = () => { terminate(child); force ??= setTimeout(() => terminate(child, 'SIGKILL'), 1000); };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    let buf = '';
    const decoder = new StringDecoder('utf8');
    const line = l => {
      const m = stats.line(l);
      if (m?.type === 'rate_limit_event') hooks.onRateLimitInfo?.(m.rate_limit_info);
      const usage = sumUsage([...previous.map(s => s.usage), stats.usage]);
      const sessions = [...previous, stats], costs = sessions.map(s => s.result?.total_cost_usd);
      Object.assign(live, { usage, cost_usd: costs.length && costs.every(c => typeof c === 'number') ? costs.reduce((a,b) => a+b,0) : null,
        first_context_tokens: sessions[0]?.summary.first_context_tokens ?? null, context_growth_tokens: sessions[0]?.summary.context_growth_tokens ?? null,
        compactions: sessions.reduce((n,s) => n+s.compactions,0), turns: previous.reduce((n, s) => n + s.turns, 0) + stats.turns, assistant_messages: previous.reduce((n, s) => n + s.messages.size, 0) + stats.messages.size, tokens: total(usage), cache_read: usage.cache_read, last: clip(stats.lastText, 300) });
    };
    child.stdout.on('data', d => {
      appendFileSync(transcript, d, { mode: 0o600 });
      buf += decoder.write(d);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { line(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    child.stderr.on('data', d => { appendFileSync(join(artifacts, `session-${index}.stderr.log`), d, { mode: 0o600 }); stderr = (stderr + d).slice(-8000); });
    child.on('error', e => { error = `could not start ${cfg.claude}: ${e.message}`; });
    child.on('close', (code, sig) => {
      buf += decoder.end();
      if (buf.trim()) line(buf);
      clearTimeout(force); signal.removeEventListener('abort', stop); live.child = null;
      resolve({ code, signal: sig, error });
    });
  });
  stats.emit({ type: 'session_closed', exit, ...stats.summary });
  return { ...exit, limit: stats.limitHit(stderr) };
}

const short = sha => sha?.slice(0, 10);
export function deliveryLine(d) {
  if (d.status === 'merged') return `Merged into ${d.target} as ${short(d.commit)}${d.resolved ? ` (an agent resolved conflicts in ${d.conflicts.join(', ')})` : ''}.`;
  if (d.status === 'pr_opened') return `Pull request into ${d.target}: ${d.url ?? '(no URL reported)'}`;
  return `Not ${d.mode === 'pr' ? 'opened as a pull request' : `merged into ${d.target}`}: ${d.reason}`;
}

/** After a passed run: merge into the target or open a pull request. Problems leave the ticket in review. */
async function deliver({ api, cfg, project, t, entry, policy, wt, branch, packet, packetPath, signal, live, hooks, tier, workflow, sessions, artifacts, runId, phase, handoff }) {
  let d;
  if (policy.mode === 'pr') {
    phase('pull_request');
    const body = `BanKan ticket ${t.id}: ${t.title}\n\n${clip(handoff, 6000)}`;
    d = await openPullRequest({ wt, branch, title: `${t.id}: ${t.title}`, body, policy, gh: cfg.gh });
    if (d.url) {
      const now = await api.ticket(t.id);
      await api.update(t.id, { links: [...(now.links ?? []), { url: d.url, title: 'Pull request' }] });
    }
  } else {
    phase('merge_queued');
    d = await merges.run(`${entry.repo}\0${policy.target}`, signal, () => {
      phase('merge');
      return mergeBranch({
        repo: entry.repo, wt, branch, title: `${t.id} ${t.title}`, policy,
        resolve: async files => {
          phase('merge_conflict');
          const stats = new StreamStats({ path: join(artifacts, 'telemetry.jsonl'), runId, ticket: t.id, phase: 'merge_conflict' });
          sessions.push(stats);
          const exit = await modelSession({ cfg, tier, workflow, cwd: wt, text: conflictPrompt(t, { branch, target: policy.target, files, packet: packetPath }), signal, stats, artifacts, index: sessions.length - 1, live, hooks, packet: packetPath, previous: sessions.slice(0, -1) });
          if (signal.aborted) return { error: 'run stopped' };
          if (exit.limit) return { error: exit.limit.reason };
          if (exit.error || exit.code !== 0 || !stats.result || stats.result.is_error) return { error: exit.error ?? stats.result?.subtype ?? `agent exited ${exit.code ?? exit.signal}` };
          return {};
        },
        revalidate: () => queue.run(workflow.resource ?? entry.repo, signal, async () => {
          phase('merge_validation');
          const report = await validate(packet, { signal, prefix: 'validation-merge', onChild: c => { live.child = c; } });
          writeFileSync(join(artifacts, 'validation-merge.json'), JSON.stringify(report, null, 2));
          return report;
        }),
      });
    }).catch(e => ({ mode: 'merge', target: policy.target, status: 'failed', reason: e.message }));
  }
  const now = await api.ticket(t.id).catch(() => null);
  // Done only if the ticket is still where the Runner left it; you may have moved it meanwhile.
  const done = d.status === 'merged' && now && categoryOf(project, now.status) === 'started';
  // The HTTP API takes comments separately; only the MCP tool accepts `comment` on an update.
  if (done) await api.update(t.id, { status: doneStatus(project) });
  await api.comment(t.id, `**Runner:** ${deliveryLine(d)}${['merged', 'pr_opened'].includes(d.status) ? '' : d.mode === 'pr' ? ' It stays in review; open the pull request yourself.' : ' It stays in review with the branch as the agent left it; merge it yourself.'}`);
  return d;
}

export async function runJob({ api, cfg, project, entry, dataDir, live, hooks, stopSignal }) {
  const t = entry.ticket, tier = cfg.complexity[entry.tier];
  const started = new Date(), runId = live.run_id ?? randomUUID();
  const artifacts = join(dataDir, 'artifacts', runId);
  mkdirSync(artifacts, { recursive: true, mode: 0o700 });
  Object.assign(live, { run_id: runId, artifacts });
  const controller = new AbortController();
  let aborted = null;
  const stop = () => { aborted = 'Runner stopped'; controller.abort(); };
  stopSignal.addEventListener('abort', stop, { once: true });
  if (stopSignal.aborted) stop();
  const timer = setTimeout(() => { aborted = `ran past ${cfg.max_minutes} minutes`; controller.abort(); }, cfg.max_minutes * 60000);
  const signal = controller.signal;
  const todo = todoStatus(project), review = reviewStatus(project, live.claimedStatus);
  let wt = null, branch = null, base = null, commits = 0, setup = null, validation = { status: 'unconfigured', checks: [] }, repairs = 0;
  let outcome = 'error', reason = null, limit = null, workflow, recorded = null, policy = null, delivery = null, tip = null, saved = 0;
  const sessions = [];
  const phases = [];
  const phase = name => { Object.assign(live, { phase: name, setup, validation, repairs, commits }); phases.push({ phase: name, at: new Date().toISOString() }); };
  const packetPath = join(artifacts, 'packet.json');
  const record = () => {
    if (recorded) return recorded;
    const usage = sumUsage(sessions.map(s => s.usage));
    const costs = sessions.map(s => s.result?.total_cost_usd);
    recorded = { schema_version: 2, run_id: runId, ticket: t.id, project: entry.project, title: t.title, complexity: entry.complexity,
      tier: entry.tier, model: tier?.model, attempt: entry.attempt, started: started.toISOString(), ended: new Date().toISOString(),
      duration_ms: Date.now() - started.getTime(), turns: sessions.reduce((n, s) => n + s.turns, 0), usage,
      cost_usd: costs.length && costs.every(c => typeof c === 'number') ? costs.reduce((a, b) => a + b, 0) : null,
      session_id: sessions[0]?.sessionId ?? null,
      sessions: sessions.map(s => ({ session_id: s.sessionId, phase: s.phase, usage: s.usage, model_usage: s.result?.modelUsage ?? null, ...s.summary })),
      assistant_messages: sessions.reduce((n, s) => n + s.messages.size, 0), api_requests: null,
      first_context_tokens: sessions[0]?.summary.first_context_tokens ?? null,
      context_growth_tokens: sessions[0]?.summary.context_growth_tokens ?? null,
      compactions: sessions.reduce((n, s) => n + s.compactions, 0), phases, setup, validation, repairs,
      branch, base_commit: base, worktree: wt, artifacts, commits, outcome, reason, delivery, saved_files: saved,
      ...failureInfo({ outcome, reason, setup, phases, validation }),
      permission_denials: sessions.reduce((n, s) => n + (s.result?.permission_denials?.length ?? 0), 0) };
    recordRun(dataDir, recorded);
    writeFileSync(join(artifacts, 'run.json'), JSON.stringify(recorded, null, 2), { mode: 0o600 });
    return recorded;
  };
  const heartbeat = setInterval(async () => {
    try { await api.heartbeat(t.id, cfg.lease_seconds); }
    catch (e) {
      if (e.status !== 409 && e.status !== 404) return;
      const now = await api.ticket(t.id).catch(() => null);
      const cat = now ? categoryOf(project, now.status) : 'canceled';
      if (cat !== 'started' && cat !== 'completed') { aborted = `ticket moved to ${now?.status ?? 'deleted'}`; controller.abort(); }
    }
  }, Math.max(10, cfg.lease_seconds / 3) * 1000);

  try {
    workflow = workflowFor(cfg, entry);
    policy = mergePolicy(cfg.projects[entry.project].merge, cfg.projects[entry.project].main);
    if (signal.aborted) throw new Error(aborted);
    phase('preparation_queued');
    await preparations.run('disk', signal, () => queue.run(workflow.resource ?? entry.repo, signal, async () => {
      phase('worktree');
      const root = worktreeRoot(cfg, entry);
      mkdirSync(root, { recursive: true });
      ({ branch, dir: wt } = await freshBranch(entry.repo, root, t, entry.attempt));
      base = (await startPoint(entry.repo, policy, cfg.projects[entry.project].main)).commit;
      try { await git(entry.repo, 'worktree', 'add', '-b', branch, wt, base); }
      catch (e) {
        writeFileSync(join(artifacts, 'worktree-error.json'), JSON.stringify({ message: e.message, code: e.code, signal: e.signal, killed: e.killed, timed_out: e.timed_out, timeout_ms: e.timeout_ms, stdout: e.stdout, stderr: e.stderr }, null, 2));
        // A checkout cut short leaves a half-written folder and a fresh branch; neither holds any work yet.
        await git(entry.repo, 'worktree', 'remove', '--force', wt).catch(() => {});
        await git(entry.repo, 'worktree', 'prune').catch(() => {});
        await deleteMergedBranch(entry.repo, branch, cfg.projects[entry.project].main).catch(() => {});
        wt = null;
        throw e;
      }
      if (!existsSync(join(wt, '.bankan')) && existsSync(join(entry.repo, '.bankan'))) copyFileSync(join(entry.repo, '.bankan'), join(wt, '.bankan'));
      Object.assign(live, { branch, worktree: wt, base_commit: base });
      await api.update(t.id, { branch });
      const packet = { schema_version: 1, run_id: runId, ticket: t.id, worktree: wt, artifacts, validation: workflow.validation };
      writeFileSync(packetPath, JSON.stringify(packet, null, 2), { mode: 0o600 });
      if (workflow.setup) {
        phase('setup');
        setup = await execute(workflow.setup, { cwd: inside(wt, workflow.setup.cwd), log: join(artifacts, 'setup.log'), signal, onChild: c => { live.child = c; }, env: { BANKAN_RUN_PACKET: packetPath } });
        if (!setup.ok) { outcome = signal.aborted ? 'aborted' : 'setup_failed'; reason = aborted ?? commandFailure(setup, workflow.setup.timeout_seconds); }
      }
    }));
    if (outcome === 'setup_failed' || signal.aborted) {
      if (signal.aborted) throw new Error(aborted);
      throw Object.assign(new Error(reason), { setupFailure: true });
    }
    const packet = JSON.parse(readFileSync(packetPath, 'utf8'));
    let repair = null;
    for (let index = 0; ; index++) {
      if (signal.aborted) throw new Error(aborted);
      phase(index ? 'repair' : 'implementation');
      const stats = new StreamStats({ path: join(artifacts, 'telemetry.jsonl'), runId, ticket: t.id, phase: live.phase });
      sessions.push(stats);
      const exit = await modelSession({ cfg, tier, workflow, cwd: wt, text: prompt(t, { branch, todo, packet: packetPath, setup, repair }), signal, stats, artifacts, index, live, hooks, packet: packetPath, previous: sessions.slice(0, -1) });
      if (signal.aborted) { outcome = 'aborted'; reason = aborted; break; }
      if (exit.limit) { limit = exit.limit; outcome = 'rate_limited'; reason = limit.reason; break; }
      if (!stats.result || exit.error || exit.code !== 0 || exit.signal || stats.result?.is_error || (stats.result?.subtype && stats.result.subtype !== 'success')) {
        outcome = 'failed'; reason = exit.error ?? (!stats.result ? 'agent exited without a final result' : null) ?? (stats.result?.subtype === 'error_max_turns' ? `agent reached its ${tier.max_turns}-turn limit (error_max_turns)` : stats.result?.subtype) ?? `agent exited ${exit.code ?? exit.signal}`; break;
      }
      const now = await api.ticket(t.id);
      if (categoryOf(project, now.status) === 'unstarted') {
        const blockers = await Promise.all((now.blocked_by ?? []).map(id => api.ticket(id).catch(() => null)));
        if (blockers.some(b => b && !isClosed(categoryOf(project, b.status)))) { outcome = 'blocked'; reason = 'open blockers'; break; }
        // A deliberate hand-back, not a failure: a bigger model would only reach the same answer.
        outcome = 'returned'; reason = `agent handed it back: ${clip(stats.lastText, 300)}`; break;
      }
      if (['backlog', 'canceled'].includes(categoryOf(project, now.status))) { outcome = 'aborted'; reason = `ticket moved to ${now.status}`; break; }
      phase('validation_queued');
      validation = await queue.run(workflow.resource ?? entry.repo, signal, async () => {
        phase('validation');
        const report = await validate(packet, { signal, prefix: `validation-${index}`, onChild: c => { live.child = c; } });
        writeFileSync(join(artifacts, `validation-${index}.json`), JSON.stringify(report, null, 2));
        return report;
      });
      Object.assign(live, { validation, repairs });
      if (signal.aborted) throw new Error(aborted);
      if (validation.status !== 'failed') {
        commits = Number(await git(wt, 'rev-list', '--count', `${base}..HEAD`));
        const dirty = await git(wt, 'status', '--porcelain');
        // An untracked local .bankan copy isn't implementation work.
        const changes = dirty.split('\n').filter(l => l && !l.endsWith(' .bankan'));
        if (changes.length) { outcome = 'failed'; reason = 'uncommitted changes remain after validation'; break; }
        if (!commits && !/^Already done:/i.test(stats.lastText.trim())) { outcome = 'failed'; reason = 'no implementation commits and no explicit already-done handoff'; break; }
        const finalTicket = await api.ticket(t.id);
        if (categoryOf(project, finalTicket.status) !== 'started') { outcome = 'aborted'; reason = `ticket moved to ${finalTicket.status} during validation`; break; }
        // No commits on a clean tree means the agent found the work already on main: a person confirms and closes it.
        const checked = validation.status === 'passed' ? 'configured validation passed' : 'no validation configured; checks not independently verified';
        await api.update(t.id, { status: review });
        await api.comment(t.id, `${commits ? `Runner handoff: ${checked}.` : `Runner handoff: no changes made; the agent reports this is already done (${checked}). Confirm and close it.`}\n\n${clip(stats.lastText, 3000)}`);
        outcome = commits ? 'success' : 'no_changes'; reason = validation.status === 'unconfigured' ? 'validation unconfigured' : null;
        tip = await git(wt, 'rev-parse', 'HEAD');
        if (policy && commits) delivery = await deliver({ api, cfg, project, t, entry, policy, wt, branch, packet, packetPath, signal, live, hooks, tier, workflow, sessions, artifacts, runId, phase, handoff: stats.lastText });
        break;
      }
      if (repairs >= workflow.max_repairs) { outcome = 'validation_failed'; reason = 'configured checks still fail after bounded repairs: ' + validation.checks.filter(c => !c.ok).map(c => commandFailure(c)).join('; '); break; }
      repairs++;
      repair = { validation, changed_files: await git(wt, 'diff', '--stat', base), previous_handoff: clip(stats.lastText, 2000) };
    }
  } catch (e) {
    outcome = signal.aborted ? 'aborted' : e.setupFailure ? 'setup_failed' : live.phase === 'worktree' ? 'worktree_failed' : 'error';
    reason = aborted ?? e.message;
  }
  finally {
    clearInterval(heartbeat); clearTimeout(timer); stopSignal.removeEventListener('abort', stop);
    // Preserve both committed and uncommitted changes before any cleanup.
    if (wt && base && existsSync(wt)) {
      commits = Number(await git(wt, 'rev-list', '--count', `${base}..${tip ?? 'HEAD'}`).catch(() => '0'));
      await execute({ argv: ['git', 'diff', '--no-ext-diff', '--no-color', base, ...(tip ? [tip] : []), '--'], timeout_seconds: 30 }, { cwd: wt, log: join(artifacts, 'changes.diff') }).catch(() => {});
      await execute({ argv: ['git', 'status', '--short'], timeout_seconds: 30 }, { cwd: wt, log: join(artifacts, 'changes-status.log') }).catch(() => {});
      // No work lives only in a worktree: whatever the run left uncommitted goes onto its branch.
      saved = await saveWork(wt, t.id, `run ${outcome}`).catch(e => { console.error(`couldn't save ${t.id}'s uncommitted work: ${e.message}`); return 0; });
    }
    const r = record();
    try {
      const now = await api.ticket(t.id);
      const known = new Set(project.fields.map(f => f.name));
      const fields = {};
      if (known.has(cfg.fields.runs)) fields[cfg.fields.runs] = (Number(now.fields?.[cfg.fields.runs]) || 0) + 1;
      if (known.has(cfg.fields.tokens)) fields[cfg.fields.tokens] = (Number(now.fields?.[cfg.fields.tokens]) || 0) + nonCached(r.usage);
      if (Object.keys(fields).length) await api.update(t.id, { fields });
      if (['validation_failed', 'error'].includes(outcome)) hooks.onFailure?.(t.id, { terminal: true });
      else if (outcome === 'failed') hooks.onFailure?.(t.id);
      const labels = outcomeLabels(now.labels ?? [], r);
      if (JSON.stringify(labels) !== JSON.stringify(now.labels ?? [])) await api.update(t.id, { labels });
      // A merge that moved the ticket to Done has already ended the lease, so there may be nothing to release.
      await api.release(t.id, ['worktree_failed', 'setup_failed', 'validation_failed', 'error', 'failed', 'returned', 'rate_limited'].includes(outcome) || (aborted === 'Runner stopped' && outcome !== 'success') ? todo : undefined).catch(e => { if (e.status !== 409) throw e; });
      if (limit) hooks.onLimit?.(limit);
      await api.comment(t.id, `**Runner: ${outcome}.** ${reason ?? ''}\n\n${r.assistant_messages} observed assistant messages · ${fmtTokens(total(r.usage))} total tokens (${fmtTokens(r.usage.cache_read)} cache reads) · ${repairs} repairs · validation ${validation.status}.${delivery ? `\n${deliveryLine(delivery)}` : ''}${saved ? `\nUncommitted changes (${saved} files) were committed to \`${branch}\` as work in progress.` : ''}\nRun: ${runId}${wt ? `\nWorktree: ${wt}` : ''}\nArtifacts: ${artifacts}${['worktree_failed', 'setup_failed', 'validation_failed', 'error'].includes(outcome) ? `\nNeeds intervention; remove ${FAILED_LABEL} after fixing the cause.` : outcome === 'returned' ? `\nNeeds you: read the agent's comment, then remove ${NEEDS_LABEL} to run it again.` : ''}`);
    } catch (e) { console.error(`handoff failed for ${t.id}: ${e.message}`); }
    // A finished run's worktree goes (its untracked .bankan copy and ignored installs with it), and its
    // branch too once main has it: merged, or no commits of its own.
    if (['success', 'no_changes'].includes(outcome) && wt && existsSync(wt) && await gitOk(wt, 'diff', '--quiet', 'HEAD')) {
      await git(entry.repo, 'worktree', 'remove', '--force', wt).catch(() => {});
      if (!existsSync(wt)) await deleteMergedBranch(entry.repo, branch, policy?.target ?? cfg.projects[entry.project].main).catch(() => {});
    }
  }
  return recorded;
}

// The Runner's leftover worktrees and branches: listing, saving, removing.
// Only worktrees inside the Runner's own folders are ever considered, never your checkout or
// worktrees other tools made. Work is never thrown away: uncommitted changes are committed to the
// run's branch first, a worktree's branch outlives it, and a branch is deleted only once main has it.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, sep, resolve } from 'node:path';
import { promisify } from 'node:util';
import { categoryOf } from './schedule.mjs';
import { git, gitRaw } from './git.mjs';

const run = promisify(execFile);
const pause = ms => new Promise(r => setTimeout(r, ms));

/** Every repo the Runner works in, with its project and main branch. */
export function repos(cfg) {
  const out = [];
  for (const [key, p] of Object.entries(cfg.projects)) {
    for (const repo of [p.repo, ...Object.values(p.components ?? {})].filter(Boolean)) out.push({ project: key, repo, main: p.main ?? 'main' });
  }
  return out;
}

/** Folders the Runner puts worktrees in: its own, and `.worktrees` beside each repo. */
export const roots = cfg => [...new Set([cfg.worktrees, ...repos(cfg).map(r => join(dirname(r.repo), '.worktrees'))])];
const inRoots = (path, rs) => rs.some(r => path.startsWith(r.endsWith(sep) ? r : r + sep));

/** `git worktree list --porcelain` as objects. */
export function parseWorktrees(text) {
  return text.split('\n\n').filter(Boolean).map(block => {
    const w = {};
    for (const line of block.split('\n')) {
      const [k, ...v] = line.split(' ');
      if (k === 'worktree') w.path = v.join(' ');
      else if (k === 'HEAD') w.head = v[0];
      else if (k === 'branch') w.branch = v[0].replace(/^refs\/heads\//, '');
      else if (k === 'prunable') w.prunable = true;
      else if (k === 'detached') w.detached = true;
    }
    return w;
  });
}

/**
 * Uncommitted work in `git status --porcelain` output: changed, added and staged files. Not the
 * Runner's .bankan copy, and not files merely missing from disk: a checkout cut short (a killed
 * reset or worktree add) leaves tracked files missing, and committing those as deletions could
 * later delete them from main. An agent's real deletion is staged (`git rm`), and that counts.
 */
export const workIn = (porcelain) => porcelain.split('\n').filter(l => l && !l.endsWith(' .bankan') && !l.startsWith(' D'));
/** Tracked files missing from disk without being staged for deletion: what a cut-short checkout leaves. */
export const missingIn = (porcelain) => porcelain.split('\n').filter(l => l.startsWith(' D'));

/**
 * Commits whatever a run left uncommitted to its branch, so the worktree can go without losing it.
 * Unstaged deletions are left out (see `workIn`). Skips commit hooks: a failing lint hook mustn't
 * stop work being saved. Returns the files saved.
 */
export async function saveWork(path, ticket, why) {
  // Saving must never implicitly finish somebody's merge or capture conflict markers.
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
    const marker = await git(path, 'rev-parse', '--git-path', name);
    if (existsSync(resolve(path, marker))) throw new Error(`${path}: ${name} is in progress; automatic saving refused`);
  }
  if ((await git(path, 'ls-files', '--unmerged')).trim()) throw new Error(`${path}: unresolved index entries; automatic saving refused`);
  const changed = workIn(await gitRaw(path, 'status', '--porcelain'));
  if (!changed.length) return 0;
  await git(path, 'add', '--ignore-removal', '--', '.', ':!.bankan');
  await git(path, '-c', 'user.name=BanKan Runner', '-c', 'user.email=runner@bankan.local', 'commit', '--no-verify', '--quiet',
    '-m', `${ticket ?? 'WIP'}: work in progress, saved by the Runner (${why})`, '-m', 'Uncommitted changes left when the run ended. Review before building on them.');
  return changed.length;
}

/** Deletes a branch only if `main` already contains it, so nothing is lost. */
export async function deleteMergedBranch(repo, branch, main) {
  if (!branch || branch === main) return false;
  if (!(await git(repo, 'merge-base', '--is-ancestor', `refs/heads/${branch}`, `refs/heads/${main}`).then(() => true, () => false))) return false;
  await git(repo, 'branch', '-D', branch);
  return true;
}

/** The Runner's branches (named `<key>-<n>-…`) that main already contains and no worktree has checked out. */
export async function mergedBranches(cfg) {
  const out = [];
  for (const { project, repo, main } of repos(cfg)) {
    if (!existsSync(repo)) continue;
    const used = new Set(parseWorktrees(await git(repo, 'worktree', 'list', '--porcelain').catch(() => '')).map(w => w.branch).filter(Boolean));
    const merged = (await git(repo, 'branch', '--format=%(refname:short)', '--merged', main).catch(() => '')).split('\n').filter(Boolean);
    const runner = new RegExp(`^${project.toLowerCase()}-\\d+-`);
    for (const branch of merged) if (runner.test(branch) && !used.has(branch)) out.push({ project, repo, main, branch });
  }
  return out;
}

/**
 * What a worktree is, from what removing it would lose:
 * running (in use), missing (folder gone), dirty (uncommitted work, saved to its branch before
 * removal), unmerged (commits not on main and the ticket still open), or safe (nothing to lose).
 * A worktree the Runner merged (its HEAD is the Runner's merge commit, which main has) is safe even
 * with changes: they're leftovers from after the merge, such as a checkout cut short, not work, and
 * saving them would only put stray deletions on the branch.
 */
export function classify({ running, exists, dirty, unmerged, ticketCategory, delivered }) {
  if (running) return 'running';
  if (!exists) return 'missing';
  if (delivered && unmerged === 0) return 'safe';
  if (dirty > 0) return 'dirty';
  if (unmerged > 0 && !['completed', 'canceled'].includes(ticketCategory)) return 'unmerged';
  return 'safe';
}

async function sizeKb(path) {
  try { return Number((await run('du', ['-sk', path], { timeout: 5000 })).stdout.split('\t')[0]); } catch { return null; }
}

/** Lists the Runner's worktrees across every configured repo. `running` is the set of paths in use. */
export async function listWorktrees(cfg, api, running, { sizes = true } = {}) {
  const rs = roots(cfg), out = [], projects = {};
  for (const { project, repo, main } of repos(cfg)) {
    if (!existsSync(repo)) continue;
    let list;
    try { list = parseWorktrees(await git(repo, 'worktree', 'list', '--porcelain')); } catch { continue; }
    for (const w of list.filter(w => inRoots(w.path, rs))) {
      const exists = existsSync(w.path);
      const ticket = /^([a-z][a-z0-9]*-\d+)-/.exec(w.branch ?? '')?.[1]?.toUpperCase() ?? null;
      if (!ticket?.startsWith(project + '-')) continue; // A neighboring developer worktree is not the Runner's to manage.
      let dirty = 0, missingFiles = 0, unmerged = 0, ticketStatus = null, ticketCategory = null, delivered = false;
      if (exists) {
        delivered = !!w.branch && (await git(w.path, 'log', '-1', '--format=%s').catch(() => '')).startsWith(`Merge ${w.branch}:`);
        // An untracked copy of .bankan is the Runner's, not the agent's work.
        const status = await gitRaw(w.path, 'status', '--porcelain').catch(() => '');
        dirty = workIn(status).length;
        missingFiles = missingIn(status).length;
        unmerged = Number(await git(repo, 'rev-list', '--count', `${main}..${w.branch ?? w.head}`).catch(() => '0'));
      }
      if (ticket?.startsWith(project + '-')) {
        projects[project] ??= await api.project(project).catch(() => null);
        const t = await api.ticket(ticket).catch(() => null);
        ticketStatus = t?.status ?? null;
        ticketCategory = t && projects[project] ? categoryOf(projects[project], t.status) : null;
      }
      const item = { project, repo, path: w.path, branch: w.branch ?? null, ticket, ticket_status: ticketStatus, exists, dirty, missing_files: missingFiles, unmerged, delivered };
      item.kind = classify({ ...item, running: running.has(w.path), ticketCategory });
      out.push(item);
    }
  }
  if (sizes) await measureWorktrees(out);
  return out;
}

/** Measure separately so HTTP clients can see metadata before slow disk walks finish. */
export async function measureWorktrees(items) {
  const pending = items.filter(w => w.exists);
  await Promise.all(Array.from({ length: 2 }, async () => {
    for (let w; (w = pending.shift());) w.size_kb = await sizeKb(w.path);
  }));
  return items;
}

/** Processes started from inside `path`, or holding it as their working folder (stray tsc, vitest…). */
async function processesIn(path) {
  const pids = new Set();
  try {
    const out = (await run('lsof', ['-a', '-d', 'cwd', '-F', 'pn'], { maxBuffer: 64 << 20, timeout: 30000 })).stdout;
    let pid = null;
    for (const line of out.split('\n')) {
      if (line[0] === 'p') pid = Number(line.slice(1));
      else if (line[0] === 'n' && (line.slice(1) === path || line.slice(1).startsWith(path + sep))) pids.add(pid);
    }
  } catch {}
  // The path must end there: branch names can be prefixes of each other (hh-1-x and hh-1-x-2).
  const pattern = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(/|[[:space:]]|$)';
  try { for (const p of (await run('pgrep', ['-f', pattern])).stdout.split('\n').filter(Boolean)) pids.add(Number(p)); } catch {}
  pids.delete(process.pid);
  return [...pids].filter(Boolean);
}

async function stopProcesses(path) {
  const pids = await processesIn(path);
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch {} }
  if (pids.length) await pause(1500);
  for (const pid of pids) { try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch {} }
  return pids.length;
}

/**
 * Removes one worktree. Uncommitted changes are committed to its branch first, and the branch is
 * kept unless main already has it. Refuses one a run is using; the caller passes the worktree as
 * just listed, so that check is current.
 */
export async function removeWorktree(w, main) {
  if (w.kind === 'running') throw new Error(`${w.path} is in use by a run`);
  const stopped = w.exists ? await stopProcesses(w.path) : 0;
  const saved = w.exists && w.kind === 'dirty' ? await saveWork(w.path, w.ticket, 'worktree cleaned up') : 0;
  if (w.exists) await git(w.repo, 'worktree', 'remove', '--force', w.path);
  await git(w.repo, 'worktree', 'prune').catch(() => {});
  const branchDeleted = await deleteMergedBranch(w.repo, w.branch, main).catch(() => false);
  return { path: w.path, branch: w.branch, saved_files: saved, branch_deleted: branchDeleted, stopped_processes: stopped, freed_kb: w.size_kb ?? null };
}

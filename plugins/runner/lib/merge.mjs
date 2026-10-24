// Delivering a passed run: merge its branch into a target branch, or push it and open a pull request.
// Without a `merge` setting a run stops at review, as before.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { git, gitOk } from './git.mjs';

const run = promisify(execFile);
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const refName = (v, name) => {
  const s = String(v ?? '').trim();
  if (!/^[A-Za-z0-9._][A-Za-z0-9._\/-]*$/.test(s) || s.includes('..') || s.endsWith('/') || s.endsWith('.lock')) throw new Error(`merge.${name}: "${s}" isn't a valid name`);
  return s;
};

/** The project's `merge` setting, checked. null means stop at review. */
export function mergePolicy(value, main = 'main') {
  if (value == null) return null;
  if (!object(value)) throw new Error('merge must be an object');
  if (!['merge', 'pr'].includes(value.mode)) throw new Error('merge.mode must be "merge" or "pr"');
  for (const k of ['resolve_conflicts', 'draft']) if (value[k] != null && typeof value[k] !== 'boolean') throw new Error(`merge.${k} must be true or false`);
  return {
    mode: value.mode,
    target: refName(value.target ?? main, 'target'),
    remote: refName(value.remote ?? 'origin', 'remote'),
    resolve_conflicts: value.resolve_conflicts ?? true,
    draft: value.draft ?? false,
  };
}

/** Where a new branch starts: the target branch, fetched first when changes land through pull requests. */
export async function startPoint(repo, policy, main) {
  if (!policy) return { commit: await git(repo, 'rev-parse', `refs/heads/${main}`), from: main };
  if (policy.mode === 'pr') {
    const remoteRef = `refs/remotes/${policy.remote}/${policy.target}`;
    const fetched = await gitOk(repo, 'fetch', '--quiet', policy.remote, `+refs/heads/${policy.target}:${remoteRef}`);
    if (fetched || await gitOk(repo, 'rev-parse', '--verify', '--quiet', remoteRef)) return { commit: await git(repo, 'rev-parse', remoteRef), from: `${policy.remote}/${policy.target}`, stale: !fetched };
  }
  return { commit: await git(repo, 'rev-parse', `refs/heads/${policy.target}`), from: policy.target };
}

const unmerged = async wt => (await git(wt, 'diff', '--name-only', '--diff-filter=U')).split('\n').filter(Boolean);
const dirty = async wt => (await git(wt, 'status', '--porcelain')).split('\n').filter(l => l && !l.endsWith(' .bankan'));

/** The worktree that has `branch` checked out, if any. Moving that branch must go through its checkout. */
async function checkoutOf(repo, branch) {
  let path = null;
  for (const line of (await git(repo, 'worktree', 'list', '--porcelain')).split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice(9);
    else if (line === `branch refs/heads/${branch}`) return path;
  }
  return null;
}

/**
 * Merges the ticket branch into `policy.target`, leaving one merge commit on the target per ticket.
 * Target changes are merged into the worktree first; conflicts go to `resolve(files)` (an agent), and
 * a merge that changed the code is validated again with `revalidate()` before the target moves.
 * The target only ever fast-forwards, through its checkout if it has one, so local work is never overwritten.
 * On any failure the branch is put back as it was and the target is untouched.
 */
export async function mergeBranch({ repo, wt, branch, title, policy, resolve, revalidate }) {
  const target = policy.target;
  const head = await git(wt, 'rev-parse', 'HEAD');
  const result = { mode: 'merge', target, status: 'failed', conflicts: [], revalidated: false };
  const restore = async () => {
    if (await gitOk(wt, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')) await git(wt, 'merge', '--abort').catch(() => {});
    await git(wt, 'reset', '--hard', head).catch(() => {});
  };
  const fail = async (status, reason) => { await restore(); return { ...result, status, reason }; };
  let onto;
  try { onto = await git(wt, 'rev-parse', '--verify', `refs/heads/${target}`); }
  catch { return { ...result, reason: `there's no branch "${target}"` }; }
  try {
    if (!(await gitOk(wt, 'merge-base', '--is-ancestor', onto, head))) {
      try { await git(wt, 'merge', '--no-ff', '--no-edit', '-m', `Merge ${target} into ${branch}`, onto); }
      catch (e) {
        result.conflicts = await unmerged(wt);
        if (!result.conflicts.length) return fail('failed', `git merge failed: ${(e.stderr || e.message).trim().slice(0, 500)}`);
        if (!policy.resolve_conflicts) return fail('conflict', `conflicts in ${result.conflicts.join(', ')}`);
        const outcome = await resolve(result.conflicts);
        if (outcome?.error) return fail('conflict', `conflict resolution stopped: ${outcome.error}`);
        if (await gitOk(wt, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')) return fail('conflict', 'the agent didn\'t finish the merge commit');
        if ((await unmerged(wt)).length || (await dirty(wt)).length) return fail('conflict', 'conflicts or uncommitted changes remain after resolution');
        result.resolved = true;
      }
      const now = await git(wt, 'rev-parse', 'HEAD');
      if (!(await gitOk(wt, 'merge-base', '--is-ancestor', onto, now)) || !(await gitOk(wt, 'merge-base', '--is-ancestor', head, now))) return fail('failed', 'the merged branch lost commits from the ticket or the target');
      result.revalidated = true;
      const check = await revalidate();
      result.validation = check.status;
      if (check.status === 'failed') return fail('validation_failed', `configured checks fail after merging ${target}`);
    }
    // First parent is the target, so its first-parent history reads one merge per ticket.
    const tree = await git(wt, 'rev-parse', 'HEAD^{tree}');
    const commit = await git(wt, 'commit-tree', tree, '-p', onto, '-p', head, '-m', `Merge ${branch}: ${title}`);
    const checkout = await checkoutOf(repo, target);
    try {
      if (checkout) await git(checkout, 'merge', '--ff-only', '--quiet', commit);
      else await git(repo, 'update-ref', `refs/heads/${target}`, commit, onto);
    } catch (e) {
      return fail('failed', `couldn't move ${target}${checkout ? ` in ${checkout}` : ''}: ${(e.stderr || e.message).trim().slice(0, 500)}`);
    }
    await git(wt, 'reset', '--hard', commit);
    return { ...result, status: 'merged', commit, reason: null };
  } catch (e) {
    return fail('failed', e.message);
  }
}

/** Pushes the branch and opens a pull request against the target. The ticket stays in review until it's merged. */
export async function openPullRequest({ wt, branch, title, body, policy, gh = 'gh' }) {
  const result = { mode: 'pr', target: policy.target, status: 'failed' };
  try { await git(wt, 'push', '--quiet', '--set-upstream', policy.remote, `${branch}:refs/heads/${branch}`); }
  catch (e) { return { ...result, reason: `git push failed: ${(e.stderr || e.message).trim().slice(0, 500)}` }; }
  try {
    const args = ['pr', 'create', '--base', policy.target, '--head', branch, '--title', title, '--body', body];
    if (policy.draft) args.push('--draft');
    const { stdout } = await run(gh, args, { cwd: wt, timeout: 60000, maxBuffer: 1 << 20 });
    const url = stdout.trim().split('\n').reverse().find(l => /^https?:\/\//.test(l));
    return { ...result, status: 'pr_opened', url: url ?? null, reason: null };
  } catch (e) {
    return { ...result, status: 'pushed', reason: `pushed ${branch}, but ${gh} pr create failed: ${(e.stderr || e.message).trim().slice(0, 500)}` };
  }
}

// git for the Runner. Commands that write a working tree get a long time limit: killing one midway
// (a worktree add or reset --hard over a big repo on a busy machine) leaves a half-written checkout
// whose missing files look like deletions. Read-only queries keep a short limit.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const WRITES_TREE = new Set(['worktree', 'reset', 'merge', 'checkout', 'switch', 'commit', 'add', 'stash', 'cherry-pick', 'rebase', 'clean']);

export const timeoutFor = (args) => (WRITES_TREE.has(args.find((a) => !a.startsWith('-') && !a.includes('=')) ?? '') ? 15 * 60_000 : 60_000);

async function invoke(cwd, args) {
  const timeout = timeoutFor(args);
  try { return await run('git', ['-C', cwd, ...args], { maxBuffer: 16 << 20, timeout }); }
  catch (e) {
    e.timeout_ms = timeout;
    e.timed_out = Boolean(e.killed && e.signal === 'SIGTERM');
    if (e.timed_out) e.message = `git ${args[0]} timed out after ${timeout / 1000}s; ${e.message}`;
    throw e;
  }
}
export const git = async (cwd, ...args) => (await invoke(cwd, args)).stdout.trim();
export const gitOk = (cwd, ...args) => git(cwd, ...args).then(() => true, () => false);
/** Untrimmed output, for formats where leading spaces matter (`status --porcelain`'s first column). */
export const gitRaw = async (cwd, ...args) => (await invoke(cwd, args)).stdout;

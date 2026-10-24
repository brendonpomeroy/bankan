import { existsSync, readdirSync, openSync, closeSync, readSync, statSync, realpathSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { execute } from './process.mjs';
import { readRuns } from './runs.mjs';

export function artifactDirectory(dataDir, id) {
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(id)) throw new Error('invalid run id');
  const root = join(dataDir, 'artifacts');
  const dir = join(root, id);
  if (!existsSync(dir)) return null;
  const rel = relative(realpathSync(root), realpathSync(dir));
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('invalid artifact directory');
  return dir;
}
export function readChunk(dir, name, offset = 0, limit = 64000) {
  if (!/^[a-zA-Z0-9_.-]+$/.test(name) || name === '.' || name === '..') throw new Error('invalid artifact name');
  const file = join(dir, name);
  const rel = relative(realpathSync(dir), realpathSync(file));
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('invalid artifact path');
  const size = statSync(file).size;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > size) throw new Error('invalid offset');
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(limit, size - offset));
    let count = readSync(fd, buffer, 0, buffer.length, offset);
    if (offset + count < size) { while (count > 0 && (buffer[count - 1] & 0xc0) === 0x80) count--; if (count && buffer[count - 1] >= 0xc0) count--; }
    // Raw text pages intentionally support arbitrary large JSONL records without parsing them server-side.
    return { text: buffer.subarray(0, count).toString('utf8'), offset, next_offset: offset + count, size, more: offset + count < size };
  } finally { closeSync(fd); }
}
export async function detail(runner, id) {
  const dir = artifactDirectory(runner.dataDir, id);
  if (!dir) return null;
  const live = [...runner.running.values()].find(r => r.run_id === id);
  const run = live ? Object.fromEntries(Object.entries(live).filter(([k]) => k !== 'child')) : readRuns(runner.dataDir).find(r => r.run_id === id);
  // Older runs may no longer be in the recent twenty.
  const files = readdirSync(dir).filter(n => /^[a-zA-Z0-9_.-]+$/.test(n) && statSync(join(dir, n)).isFile()).map(name => ({ name, bytes: statSync(join(dir, name)).size }));
  return { run: run ?? null, running: Boolean(live), files };
}
export async function liveChanges(runner, id) {
  const live = [...runner.running.values()].find(r => r.run_id === id);
  const dir = artifactDirectory(runner.dataDir, id);
  if (!dir) return null;
  if (live?.worktree && live?.base_commit) {
    await execute({ argv: ['git', 'diff', '--no-ext-diff', '--no-color', live.base_commit, '--'], timeout_seconds: 15 }, { cwd: live.worktree, log: join(dir, 'live-changes.diff') });
    await execute({ argv: ['git', 'status', '--short'], timeout_seconds: 15 }, { cwd: live.worktree, log: join(dir, 'live-status.log') });
    return readChunk(dir, 'live-changes.diff');
  }
  return existsSync(join(dir, 'changes.diff')) ? readChunk(dir, 'changes.diff') : { text: 'Changes are not available yet.', more: false };
}

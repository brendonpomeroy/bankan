// Claude Code ignores a repo's own settings (its permission allow-list, hooks, skills) in a folder the
// user hasn't trusted, and headless runs can't answer the trust dialog. Trust lives in Claude's global config.
import { existsSync, readFileSync, writeFileSync, renameSync, realpathSync, statSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Where Claude keeps its global state. */
export function claudeConfigPath(env = process.env) {
  return env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, '.claude.json') : join(homedir(), '.claude.json');
}

const real = p => { try { return realpathSync(p); } catch { return p; } };
const read = file => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});

/** The folders among `paths` that exist and that Claude has not been told to trust. */
export function untrusted(paths, file = claudeConfigPath()) {
  const projects = read(file).projects ?? {};
  return [...new Set(paths.map(real))].filter(p => existsSync(p) && projects[p]?.hasTrustDialogAccepted !== true);
}

/**
 * Marks each folder trusted, changing nothing else in the file. Written to a temporary file and renamed so a
 * running Claude never reads half a file; if it rewrites the file at the same moment its write wins, and the
 * button can be pressed again. Returns the folders newly trusted.
 */
export function trust(paths, file = claudeConfigPath()) {
  const todo = untrusted(paths, file);
  if (!todo.length) return [];
  const config = read(file);
  config.projects ??= {};
  for (const p of todo) config.projects[p] = { ...config.projects[p], hasTrustDialogAccepted: true };
  const tmp = `${file}.bankan-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  if (existsSync(file)) chmodSync(tmp, statSync(file).mode & 0o777);
  renameSync(tmp, file);
  return todo;
}

import { fileURLToPath } from 'node:url';
import { isAbsolute, relative, resolve, join } from 'node:path';
import { checkSession } from './session.mjs';

const object = v => v && typeof v === 'object' && !Array.isArray(v);
export function command(value, name = 'command') {
  if (!object(value) || !Array.isArray(value.argv) || !value.argv.length || value.argv.some(x => typeof x !== 'string' || !x || x.includes('\0'))) throw new Error(`${name}: argv must be a nonempty array of strings`);
  const cwd = value.cwd ?? '.';
  if (typeof cwd !== 'string' || isAbsolute(cwd) || cwd.split(/[\\/]/).includes('..')) throw new Error(`${name}: cwd must stay inside the worktree`);
  const timeout = value.timeout_seconds ?? 900;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 36000) throw new Error(`${name}: timeout_seconds must be 1–36000`);
  if (value.env != null && (!object(value.env) || Object.entries(value.env).some(([k, v]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== 'string' || v.includes('\0') || k === 'BANKAN_PLUGIN_TOKEN'))) throw new Error(`${name}: env must map variable names to strings; plugin credentials cannot be passed`);
  return { name: String(value.name ?? name).slice(0, 100), argv: value.argv, cwd, timeout_seconds: timeout, env: value.env ?? {} };
}
export function workflow(value = {}) {
  if (!object(value)) throw new Error('workflow must be an object');
  if (value.validation != null && !Array.isArray(value.validation)) throw new Error('workflow.validation must be an array');
  const max = value.max_repairs ?? 1;
  if (!Number.isInteger(max) || max < 0 || max > 5) throw new Error('max_repairs must be 0–5');
  const profile = value.agent_profile ?? {};
  if (!object(profile) || (profile.extra_args != null && (!Array.isArray(profile.extra_args) || profile.extra_args.some(x => typeof x !== 'string')))) throw new Error('agent_profile.extra_args must be an array of strings');
  const session = checkSession(profile.session, 'agent_profile.session');
  return {
    setup: value.setup == null ? null : command(value.setup, 'setup'),
    validation: (value.validation ?? []).map((v, i) => command(v, `check-${i + 1}`)),
    max_repairs: max,
    resource: value.resource == null ? null : String(value.resource),
    agent_profile: { extra_args: profile.extra_args ?? [], session },
  };
}
export function workflowFor(cfg, entry) {
  const p = cfg.projects[entry.project];
  const override = p.component_workflows?.[entry.component];
  const result = workflow({ ...p.workflow, ...override });
  // Pin Runner-owned helpers to this worker's immutable release, including repair sessions.
  const root = process.env.BANKAN_RUNNER_ROOT;
  if (root && process.env.BANKAN_RUNNER_RELEASE) {
    const runtime = fileURLToPath(new URL('../', import.meta.url));
    for (const spec of [result.setup, ...result.validation].filter(Boolean)) {
      spec.argv = spec.argv.map(a => a.startsWith(join(root, 'scripts') + '/') ? join(runtime, 'scripts', relative(join(root, 'scripts'), a)) : a);
    }
  }
  return result;
}
export function inside(root, path) {
  const full = resolve(root, path);
  const rel = relative(resolve(root), full);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('path escapes worktree');
  return full;
}

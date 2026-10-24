// What a worker's Claude Code session loads at startup. Every turn re-reads the whole context from
// cache, so each token loaded here is paid for once per turn: about 48k with your full user setup
// (every MCP connector, personal skill and plugin), about 25k when project-only.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Every tool the BanKan MCP server exposes. Workers get `bankan_tools`; the rest are disallowed. */
export const BANKAN_TOOLS = ['add_comment', 'context', 'create_project', 'create_proposal', 'create_ticket', 'get_doc', 'get_proposal', 'get_ticket',
  'list_docs', 'list_projects', 'list_proposals', 'list_tickets', 'search', 'update_proposal', 'update_ticket', 'write_doc'];

const strings = (v, name) => {
  if (!Array.isArray(v) || v.some(x => typeof x !== 'string' || !x.trim())) throw new Error(`${name} must be a list of names`);
  return v.map(x => x.trim());
};

/** Checks a `session` block (global, or a project's `agent_profile.session` override). */
export function checkSession(s, name = 'session') {
  if (s == null) return {};
  if (typeof s !== 'object' || Array.isArray(s)) throw new Error(`${name} must be an object`);
  const out = {};
  if ('project_only' in s) out.project_only = Boolean(s.project_only);
  if ('tools' in s) out.tools = strings(s.tools, `${name}.tools`);
  if ('bankan_tools' in s) {
    out.bankan_tools = strings(s.bankan_tools, `${name}.bankan_tools`);
    const unknown = out.bankan_tools.filter(t => !BANKAN_TOOLS.includes(t));
    if (unknown.length) throw new Error(`${name}.bankan_tools: unknown ${unknown.join(', ')}`);
  }
  if ('keep_user_hooks' in s) out.keep_user_hooks = strings(s.keep_user_hooks, `${name}.keep_user_hooks`);
  if ('bash_max_output' in s) {
    const n = s.bash_max_output;
    if (n !== null && (!Number.isInteger(n) || n < 1000 || n > 500000)) throw new Error(`${name}.bash_max_output must be 1000–500000 characters, or null for Claude's default`);
    out.bash_max_output = n;
  }
  return out;
}

/** The user's own hooks whose command contains one of `patterns` (e.g. RTK's output condenser). */
function userHooks(patterns) {
  const file = join(homedir(), '.claude', 'settings.json');
  if (!patterns.length || !existsSync(file)) return null;
  let hooks;
  try { hooks = JSON.parse(readFileSync(file, 'utf8')).hooks; } catch { return null; }
  const out = {};
  for (const [event, groups] of Object.entries(hooks ?? {})) {
    const kept = (groups ?? []).map(g => ({ ...g, hooks: (g.hooks ?? []).filter(h => patterns.some(p => String(h.command ?? '').includes(p))) })).filter(g => g.hooks.length);
    if (kept.length) out[event] = kept;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Extra `claude` arguments and environment for one worker session.
 * Project-only: BanKan as the only MCP server, the repo's own settings, skills, agents and hooks
 * (not the user's), the listed tools, and any user hooks matched by `keep_user_hooks`.
 */
export function sessionLaunch(session, dir) {
  const args = [], env = {};
  if (session.project_only) {
    const mcp = join(dir, 'worker-mcp.json');
    mkdirSync(dir, { recursive: true });
    writeFileSync(mcp, JSON.stringify({ mcpServers: { bankan: { type: 'stdio', command: 'bankan', args: ['mcp'] } } }, null, 2) + '\n');
    args.push('--strict-mcp-config', '--mcp-config', mcp, '--setting-sources', 'project,local');
    if (session.tools?.length) args.push('--tools', session.tools.join(','));
    const denied = BANKAN_TOOLS.filter(t => !(session.bankan_tools ?? BANKAN_TOOLS).includes(t)).map(t => `mcp__bankan__${t}`);
    if (denied.length) args.push('--disallowedTools', denied.join(','));
    const hooks = userHooks(session.keep_user_hooks ?? []);
    if (hooks) args.push('--settings', JSON.stringify({ hooks }));
  }
  if (session.bash_max_output) env.BASH_MAX_OUTPUT_LENGTH = String(session.bash_max_output);
  return { args, env };
}

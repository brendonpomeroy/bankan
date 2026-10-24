import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { execute, ValidationQueue } from '../lib/process.mjs';
import { StreamStats } from '../lib/telemetry.mjs';
import { workflow, workflowFor } from '../lib/workflow.mjs';
import { usageSummary, recordRun, readRuns } from '../lib/runs.mjs';
import { readChunk, artifactDirectory } from '../lib/artifacts.mjs';
import { runJob } from '../lib/worker.mjs';
import { DEFAULTS } from '../lib/config.mjs';

const temp = () => mkdtempSync(join(tmpdir(), 'bankan-runner-test-'));
const event = (s, id, usage, tools = []) => s.line(JSON.stringify({ type: 'assistant', session_id: 'abc', message: { id, model: 'fixture', usage, content: tools.map(([id, name]) => ({ type: 'tool_use', id, name })) } }));

test('telemetry deduplicates usage and tools, reconciles totals, preserves interrupted sessions', () => {
  const path = join(temp(), 'events.jsonl');
  const s = new StreamStats({ path, runId: 'test', ticket: 'T-1' });
  event(s, 'm1', { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 100 }, [['t1', 'Read']]);
  event(s, 'm1', { output_tokens: 5 }, [['t2', 'Bash']]);
  event(s, 'm2', { input_tokens: 20, output_tokens: 3, cache_read_input_tokens: 200 });
  assert.equal(s.messages.size, 2);
  assert.equal(s.usage.output, 8);
  assert.equal(s.usage.input, 30);
  assert.equal(s.summary.first_context_tokens, 110);
  assert.equal(s.summary.context_growth_tokens, 110);
  assert.equal(s.messages.get('m1').tools.length, 2);
  assert.equal(s.summary.usage_source, 'observed_messages');
  s.line(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto' } }));
  s.line(JSON.stringify({ type: 'result', usage: { input_tokens: 35, output_tokens: 8, cache_read_input_tokens: 300 } }));
  assert.equal(s.summary.reconciliation_delta.input, 5);
  assert.equal(s.summary.compactions, 1);
  assert.equal(s.summary.api_requests, null);
  assert.equal(readFileSync(path, 'utf8').trim().split('\n').length, 5);
});

test('commands preserve complete logs and nonzero exits while bounding excerpts', async () => {
  const log = join(temp(), 'check.log');
  const r = await execute({ argv: [process.execPath, '-e', 'console.log("x".repeat(100000)); console.error("FAIL bad test"); process.exit(7)'], timeout_seconds: 5 }, { cwd: tmpdir(), log });
  assert.equal(r.exit_code, 7); assert.equal(r.ok, false);
  assert.ok(r.excerpt.length <= 6000); assert.equal(r.truncated, true);
  assert.match(r.excerpt, /FAIL bad test/);
  assert.ok(readFileSync(log).length > 100000);
});

test('command spawn errors, timeouts and aborts are explicit', async () => {
  const dir = temp();
  const missing = await execute({ argv: ['/does/not/exist'], timeout_seconds: 5 }, { log: join(dir, 'missing.log') });
  assert.equal(missing.ok, false); assert.match(missing.error, /ENOENT/);
  const timed = await execute({ argv: [process.execPath, '-e', 'setInterval(()=>{},1000)'], timeout_seconds: 1 }, { log: join(dir, 'timeout.log'), timeoutMs: 40 });
  assert.equal(timed.timed_out, true); assert.equal(timed.ok, false);
  const c = new AbortController(); c.abort();
  const stopped = await execute({ argv: [process.execPath, '-e', 'setInterval(()=>{},1000)'], timeout_seconds: 5 }, { log: join(dir, 'aborted.log'), signal: c.signal });
  assert.equal(stopped.aborted, true); assert.equal(stopped.ok, false);
});

test('validation queue serializes resource users and cancels queued work', async () => {
  const q = new ValidationQueue(); let release; const order = [];
  const first = q.run('repo', null, () => new Promise(r => { order.push('first'); release = r; }));
  await new Promise(r => setImmediate(r));
  const c = new AbortController();
  const second = q.run('repo', c.signal, () => { order.push('must not run'); });
  c.abort(); await assert.rejects(second, /canceled/);
  const third = q.run('repo', null, () => order.push('third'));
  await new Promise(r => setImmediate(r)); assert.deepEqual(order, ['first']);
  release(); await Promise.all([first, third]); assert.deepEqual(order, ['first', 'third']);
});

test('workflow validates commands, path scope and component overrides', () => {
  assert.throws(() => workflow({ setup: { argv: ['echo'], cwd: '../elsewhere' } }), /worktree/);
  assert.throws(() => workflow({ validation: 'cargo test' }), /array/);
  assert.throws(() => workflow({ setup: { argv: [] } }), /argv/);
  const cfg = { projects: { T: { workflow: { max_repairs: 2, setup: { argv: ['base'] } }, component_workflows: { web: { setup: { argv: ['web'] } } } } } };
  assert.equal(workflowFor(cfg, { project: 'T', component: 'web' }).setup.argv[0], 'web');
  assert.equal(workflowFor(cfg, { project: 'T', component: 'web' }).max_repairs, 2);
});

test('legacy histories load and all attempts contribute to ticket totals and cohorts', () => {
  const dir = temp();
  const base = { project: 'T', ticket: 'T-1', title: 'ticket', complexity: 'M', model: 'fixture', started: '2026-10-24T00:00:00Z', usage: { input: 10, output: 5, cache_read: 100 } };
  recordRun(dir, { ...base, outcome: 'failed' });
  recordRun(dir, { ...base, outcome: 'success', repairs: 1, first_context_tokens: 110, context_growth_tokens: 20 });
  const summary = usageSummary(readRuns(dir), new Date(base.started));
  assert.equal(summary.per_ticket[0].tokens, 230);
  assert.equal(summary.per_ticket[0].success, 1);
  assert.equal(summary.cohorts[0].tokens, 230);
  assert.equal(summary.cohorts[0].context_samples, 1);
  assert.equal(summary.today_total_tokens, 230);
});

test('artifact pages are bounded and reject traversal and symlinks', () => {
  const root = temp(), dir = join(root, 'artifacts', 'run-1'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'chat.jsonl'), 'x'.repeat(100000));
  const page = readChunk(dir, 'chat.jsonl');
  assert.equal(page.text.length, 64000); assert.equal(page.more, true);
  assert.equal(readChunk(dir, 'chat.jsonl', page.next_offset).more, false);
  assert.throws(() => readChunk(dir, '../secret'), /invalid/);
  symlinkSync('/etc/passwd', join(dir, 'escape.log'));
  assert.throws(() => readChunk(dir, 'escape.log'), /invalid/);
  assert.throws(() => artifactDirectory(root, '..'), /invalid/);
});

function fixture({ setupFails = false, checkFails = false, repairs = 1 } = {}) {
  const root = temp(), repo = join(root, 'repo'); mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main'); git('config', 'user.email', 'runner@test.invalid'); git('config', 'user.name', 'Runner Test');
  writeFileSync(join(repo, 'file.txt'), 'base\n'); git('add', '.'); git('commit', '-m', 'base');
  const fake = join(root, 'fake-agent');
  writeFileSync(fake, `#!${process.execPath}\n` + `
const fs = require('node:fs'), cp = require('node:child_process');
const packet = JSON.parse(fs.readFileSync(process.env.BANKAN_RUN_PACKET));
const marker = require('node:path').join(packet.artifacts, 'agent-started');
const second = fs.existsSync(marker);
fs.writeFileSync(marker, 'yes');
let merging = true;
try { cp.execFileSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { stdio: 'ignore' }); } catch { merging = false; }
fs.appendFileSync(require('node:path').join(packet.artifacts, 'agent-prompts'), process.argv[3] + '\\n');
fs.writeFileSync('file.txt', merging ? 'resolved\\n' : second ? 'repaired\\n' : 'implemented\\n');
cp.execFileSync('git', ['add', 'file.txt']); cp.execFileSync('git', merging ? ['commit', '--no-edit'] : ['commit', '-m', 'T-1: fixture']);
console.log(JSON.stringify({type:'assistant', session_id:second?'repair-session':'implementation-session', message:{id:second?'m2':'m1', usage:{input_tokens:10,output_tokens:2,cache_read_input_tokens:100},content:[{type:'text',text:'Implemented fixture'}]}}));
process.stdout.write(JSON.stringify({type:'result',subtype:'success',num_turns:1,total_cost_usd:0.01,usage:{input_tokens:10,output_tokens:2,cache_read_input_tokens:100}}));
`, { mode: 0o755 });
  let ticket = { id: 'T-1', title: 'fixture', status: 'In Progress', fields: {}, labels: [] };
  const comments = [], failures = [];
  const api = {
    update: async (_, patch) => { ticket = { ...ticket, ...patch }; return ticket; },
    ticket: async () => ticket,
    heartbeat: async () => {},
    release: async (_, status) => { if (status) ticket.status = status; },
    comment: async (_, text) => comments.push(text),
  };
  const spec = { argv: [process.execPath, '-e', setupFails ? 'process.exit(9)' : 'console.log("prepared")'], timeout_seconds: 5 };
  const check = { argv: [process.execPath, '-e', checkFails ? 'process.exit(4)' : 'const fs=require("node:fs");if(!fs.readFileSync("file.txt","utf8").includes("repaired"))process.exit(3)'], timeout_seconds: 5 };
  const cfg = { ...DEFAULTS, claude: fake, worktrees: join(root, 'worktrees'), projects: { T: { repo, main: 'main', workflow: { setup: spec, validation: [check], max_repairs: repairs } } } };
  const project = { fields: [], statuses: [{ name: 'Todo', category: 'unstarted' }, { name: 'In Progress', category: 'started' }, { name: 'In Review', category: 'started' }, { name: 'Done', category: 'completed' }] };
  return { root, api, cfg, project, entry: { ticket: { ...ticket }, project: 'T', repo, complexity: 'M', tier: 'M', attempt: 1 }, dataDir: join(root, 'data'), live: { claimedStatus: 'In Progress' }, hooks: { onFailure: (id, options) => failures.push({ id, options }) }, stopSignal: new AbortController().signal, comments, failures, getTicket: () => ticket };
}

test('setup failure never starts a model and requires intervention', async () => {
  const f = fixture({ setupFails: true }); const r = await runJob(f);
  assert.equal(r.outcome, 'setup_failed'); assert.equal(r.usage.input, 0);
  assert.equal(existsSync(join(r.artifacts, 'agent-started')), false);
  assert.equal(f.getTicket().status, 'Todo'); assert.equal(f.failures.length, 0);
  assert.deepEqual(f.getTicket().labels, ['runner:failed', 'runner:setup-failed']);
  assert.ok(existsSync(r.worktree)); assert.ok(existsSync(join(r.artifacts, 'setup.log')));
  assert.equal(readRuns(f.dataDir).length, 1);
});

test('independent validation starts one fresh repair, aggregates usage and preserves diff after cleanup', async () => {
  const f = fixture(); const r = await runJob(f);
  assert.equal(r.outcome, 'success'); assert.equal(r.repairs, 1);
  assert.equal(r.validation.status, 'passed'); assert.equal(r.sessions.length, 2);
  assert.equal(r.usage.input, 20); assert.equal(r.usage.cache_read, 200);
  assert.deepEqual(f.live.usage, r.usage); assert.equal(f.live.cost_usd, r.cost_usd);
  assert.equal(f.live.validation.status, 'passed'); assert.equal(f.live.repairs, 1);
  assert.equal(r.cost_usd, 0.02); assert.equal(f.getTicket().status, 'In Review');
  assert.equal(r.commits, 2);
  assert.match(readFileSync(join(r.artifacts, 'changes.diff'), 'utf8'), /repaired/);
  assert.equal(existsSync(r.worktree), false);
  assert.ok(existsSync(join(r.artifacts, 'session-0.jsonl')));
  assert.equal(readRuns(f.dataDir).length, 1);
});

test('exhausted validation repairs never move a ticket to review', async () => {
  const f = fixture({ checkFails: true, repairs: 0 }); const r = await runJob(f);
  assert.equal(r.outcome, 'validation_failed'); assert.equal(r.repairs, 0);
  assert.equal(f.getTicket().status, 'Todo'); assert.equal(f.failures[0].options.terminal, true);
  assert.ok(existsSync(r.worktree)); assert.equal(readRuns(f.dataDir).length, 1);
});

test('unconfigured validation is explicit rather than reported as passing', async () => {
  const f = fixture(); f.cfg.projects.T.workflow.validation = [];
  const r = await runJob(f);
  assert.equal(r.outcome, 'success'); assert.equal(r.validation.status, 'unconfigured');
  assert.equal(r.reason, 'validation unconfigured'); assert.equal(r.repairs, 0);
});

test('missing model result cannot count as a successful run', async () => {
  const f = fixture();
  writeFileSync(f.cfg.claude, `#!${process.execPath}\nconsole.log('no final result');`, { mode: 0o755 });
  const r = await runJob(f);
  assert.equal(r.outcome, 'failed'); assert.match(r.reason, /without a final result/);
  assert.notEqual(f.getTicket().status, 'In Review');
});

test('stopping a worker terminates its model and retains artifacts without retrying', async () => {
  const f = fixture();
  const controller = new AbortController(); f.stopSignal = controller.signal;
  writeFileSync(f.cfg.claude, `#!${process.execPath}\nsetInterval(()=>{},1000);`, { mode: 0o755 });
  const job = runJob(f);
  const started = Date.now();
  while (!f.live.child || f.live.phase !== 'implementation') {
    if (Date.now() - started > 5000) throw new Error('fixture model never started');
    await new Promise(r => setTimeout(r, 10));
  }
  controller.abort();
  const r = await job;
  assert.equal(r.outcome, 'aborted'); assert.equal(r.reason, 'Runner stopped');
  assert.equal(f.getTicket().status, 'Todo'); assert.equal(f.failures.length, 0);
  assert.equal(f.live.child, null);
});

test('history inheriting options are rejected before model startup', async () => {
  const f = fixture(); f.cfg.extra_args = ['--resume', 'old-session'];
  const r = await runJob(f);
  assert.equal(r.outcome, 'error'); assert.match(r.reason, /fresh sessions/);
  assert.equal(existsSync(join(r.artifacts, 'agent-started')), false);
});

test('artifact HTTP routes expose paged history and reject missing or escaping paths', async () => {
  const { serveWeb } = await import('../lib/web.mjs');
  const dir = temp();
  const run = { run_id: 'http-run', project: 'T', ticket: 'T-1', started: new Date().toISOString() };
  recordRun(dir, run);
  const artifacts = join(dir, 'artifacts', run.run_id); mkdirSync(artifacts, { recursive: true });
  writeFileSync(join(artifacts, 'session-0.jsonl'), '<script>alert("untrusted")</script>\n');
  const runner = { dataDir: dir, running: new Map(), snapshot: () => ({ recent: [run] }) };
  const server = serveWeb(runner, 0, { listen: false });
  const request = url => new Promise(resolve => server.emit('request', { method: 'GET', url }, {
    writeHead(status) { this.status = status; },
    end(body) { resolve({ status: this.status, body: JSON.parse(body) }); },
  }));
  const detail = await request('/api/runs/http-run');
  assert.equal(detail.status, 200); assert.equal(detail.body.run.ticket, 'T-1');
  const page = await request('/api/runs/http-run/files/session-0.jsonl');
  assert.equal(page.status, 200); assert.match(page.body.text, /<script>/);
  assert.equal((await request('/api/runs/http-run/files/session-0.jsonl?offset=-1')).status, 400);
  assert.equal((await request('/api/runs/http-run/files/missing.log')).status, 404);
  symlinkSync('/etc/passwd', join(artifacts, 'outside.log'));
  assert.equal((await request('/api/runs/http-run/files/outside.log')).status, 400);
});

test('setup uses worktree-relative cwd and explicit environment', async () => {
  const f = fixture();
  f.cfg.projects.T.workflow.setup = { argv: [process.execPath, '-e', 'if(process.env.PREPARED!=="yes" || process.env.BANKAN_PLUGIN_TOKEN)process.exit(8);console.log(process.cwd())'], env: { PREPARED: 'yes' }, timeout_seconds: 5 };
  f.cfg.projects.T.workflow.validation = [];
  const r = await runJob(f);
  assert.equal(r.outcome, 'success'); assert.equal(r.setup.ok, true);
  // macOS /tmp resolves to /private/tmp, so compare the printed suffix.
  assert.match(readFileSync(r.setup.log, 'utf8'), new RegExp(r.branch));
});


test('Bankan setup uses locked installs, verifies reuse and reinstalls after manifest changes', () => {
  const root = temp(), scripts = join(root, 'scripts'), bin = join(root, 'bin'), web = join(root, 'web');
  for (const dir of [scripts, bin, web]) mkdirSync(dir);
  const source = process.env.BANKAN_SETUP_SCRIPT ?? fileURLToPath(new URL('../../../scripts/agent-setup.sh', import.meta.url));
  writeFileSync(join(scripts, 'agent-setup.sh'), readFileSync(source));
  writeFileSync(join(web, 'package.json'), '{}'); writeFileSync(join(web, 'package-lock.json'), '{}');
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho "npm $*" >> "$INSTALL_LOG"\nif [ "$3" = "ci" ]; then mkdir -p web/node_modules; fi\n', { mode: 0o755 });
  for (const tool of ['cargo', 'rustc']) writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> "$INSTALL_LOG"\n`, { mode: 0o755 });
  const log = join(root, 'install.log');
  const env = { ...process.env, PATH: bin + ':' + process.env.PATH, INSTALL_LOG: log };
  const setup = () => execFileSync('bash', [join(scripts, 'agent-setup.sh')], { cwd: root, env, encoding: 'utf8' });
  setup(); assert.match(setup(), /reusing this worktree/);
  writeFileSync(join(web, 'package.json'), '{"name":"changed"}'); setup();
  // An installed setup script can prepare a different worktree explicitly.
  execFileSync('bash', [source, root], { cwd: tmpdir(), env, encoding: 'utf8' });
  const lines = readFileSync(log, 'utf8').split('\n');
  assert.equal(lines.filter(l => l === 'npm --prefix web ci --no-audit --no-fund').length, 2);
  assert.equal(lines.filter(l => l === 'cargo fetch --locked').length, 4);
  assert.equal(lines.filter(l => l === 'npm --prefix web run build').length, 4);
});

test('editing project settings preserves workflow extensions and partial component inheritance', async () => {
  const { Runner } = await import('../lib/service.mjs');
  const { readUserConfig } = await import('../lib/config.mjs');
  const f = fixture(), path = join(f.root, 'config.json');
  const before = process.env.RUNNER_CONFIG;
  process.env.RUNNER_CONFIG = path;
  try {
    writeFileSync(path, JSON.stringify({ projects: { T: { repo: f.entry.repo, main: 'main', workflow: { max_repairs: 2 }, custom_extension: 'keep' } } }));
    const runner = new Runner({ api: { project: async () => ({ fields: [] }) }, dataDir: f.dataDir });
    runner.tick = () => Promise.resolve();
    await runner.saveProject('T', { repo: f.entry.repo, main: 'main', component_workflows: { docs: { validation: [] } } });
    const project = readUserConfig().projects.T;
    assert.equal(project.custom_extension, 'keep');
    assert.equal(project.workflow.max_repairs, 2);
    assert.equal(workflowFor({ projects: { T: project } }, { project: 'T', component: 'docs' }).max_repairs, 2);
    await assert.rejects(runner.saveProject('T', { repo: f.entry.repo, component_workflows: { docs: 5 } }), /object/);
  } finally { if (before == null) delete process.env.RUNNER_CONFIG; else process.env.RUNNER_CONFIG = before; }
});

const gitIn = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
// Validation that passes for any implemented state, so merge tests run one implementation session.
const passing = { argv: [process.execPath, '-e', '0'], timeout_seconds: 5 };
// Setup runs after the branch is cut, so committing to main here makes main move under the run.
const moveMain = (repo, content) => ({ argv: ['sh', '-c', `printf '${content}' > "$0/file.txt" && git -C "$0" commit -qam "main moved"`, repo], timeout_seconds: 5 });

test('merge policy is optional and checked', async () => {
  const { mergePolicy } = await import('../lib/merge.mjs');
  assert.equal(mergePolicy(null), null);
  assert.deepEqual(mergePolicy({ mode: 'merge' }, 'trunk'), { mode: 'merge', target: 'trunk', remote: 'origin', resolve_conflicts: true, draft: false });
  assert.throws(() => mergePolicy({ mode: 'squash' }), /mode/);
  assert.throws(() => mergePolicy({ mode: 'merge', target: '../main' }), /valid/);
  assert.throws(() => mergePolicy({ mode: 'pr', draft: 'yes' }), /draft/);
});

test('merge mode merges a passed run into the target through its checkout and moves the ticket to Done', async () => {
  const f = fixture(); const p = f.cfg.projects.T;
  p.workflow.validation = [passing]; p.merge = { mode: 'merge' };
  const before = gitIn(f.entry.repo, 'rev-parse', 'main');
  const r = await runJob(f);
  assert.equal(r.outcome, 'success'); assert.equal(r.delivery.status, 'merged');
  assert.equal(r.delivery.revalidated, false);
  assert.equal(f.getTicket().status, 'Done');
  const main = gitIn(f.entry.repo, 'rev-parse', 'main');
  assert.equal(main, r.delivery.commit);
  assert.equal(gitIn(f.entry.repo, 'rev-parse', 'main^1'), before);
  assert.match(gitIn(f.entry.repo, 'log', '-1', '--format=%s', 'main'), /^Merge t-1-fixture: T-1 fixture/);
  // The repo's own checkout of main moved too, not just the ref.
  assert.equal(readFileSync(join(f.entry.repo, 'file.txt'), 'utf8'), 'implemented\n');
  assert.equal(r.commits, 1);
  assert.match(f.comments.at(-1), /Merged into main/);
});

test('merge conflicts go to a fresh agent and the merged result is validated again', async () => {
  const f = fixture(); const p = f.cfg.projects.T;
  p.workflow.setup = moveMain(f.entry.repo, 'main changed\\n');
  p.workflow.validation = [passing]; p.merge = { mode: 'merge' };
  const r = await runJob(f);
  assert.equal(r.delivery.status, 'merged', r.delivery.reason);
  assert.deepEqual(r.delivery.conflicts, ['file.txt']);
  assert.equal(r.delivery.resolved, true); assert.equal(r.delivery.revalidated, true);
  assert.equal(r.sessions.at(-1).phase, 'merge_conflict');
  assert.match(readFileSync(join(r.artifacts, 'agent-prompts'), 'utf8'), /conflicts in:\n- file\.txt/);
  assert.equal(gitIn(f.entry.repo, 'show', 'main:file.txt'), 'resolved');
  assert.equal(f.getTicket().status, 'Done');
});

test('unresolved conflicts or failing checks after a merge leave the target and branch untouched', async () => {
  for (const variant of ['no-agent', 'checks-fail']) {
    const f = fixture(); const p = f.cfg.projects.T;
    p.workflow.setup = moveMain(f.entry.repo, 'main changed\\n');
    p.merge = { mode: 'merge', resolve_conflicts: variant !== 'no-agent' };
    // Fails only on the resolved file, so the implementation passes and the merge doesn't.
    p.workflow.validation = [{ argv: [process.execPath, '-e', 'if(require("node:fs").readFileSync("file.txt","utf8").includes("resolved"))process.exit(5)'], timeout_seconds: 5 }];
    const r = await runJob(f);
    assert.equal(r.outcome, 'success');
    assert.equal(r.delivery.status, variant === 'no-agent' ? 'conflict' : 'validation_failed');
    assert.equal(gitIn(f.entry.repo, 'log', '-1', '--format=%s', 'main'), 'main moved');
    assert.equal(gitIn(f.entry.repo, 'show', `${r.branch}:file.txt`), 'implemented');
    assert.equal(f.getTicket().status, 'In Review');
    assert.match(f.comments.at(-2), /merge it yourself/);
  }
});

test('pr mode branches from the fetched remote target, pushes and records the pull request', async () => {
  const f = fixture(); const p = f.cfg.projects.T;
  const remote = join(f.root, 'origin.git');
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', remote]);
  gitIn(f.entry.repo, 'remote', 'add', 'origin', remote); gitIn(f.entry.repo, 'push', '-q', 'origin', 'main');
  // The remote is ahead of the local main; the run must start from it.
  const other = join(f.root, 'other'); execFileSync('git', ['clone', '-q', remote, other]);
  writeFileSync(join(other, 'remote.txt'), 'remote\n'); gitIn(other, 'add', '.');
  gitIn(other, '-c', 'user.email=o@test.invalid', '-c', 'user.name=O', 'commit', '-qm', 'remote work'); gitIn(other, 'push', '-q');
  const gh = join(f.root, 'gh'), log = join(f.root, 'gh.log');
  writeFileSync(gh, `#!/bin/sh\necho "$@" > ${JSON.stringify(log)}\necho https://github.test/o/r/pull/7\n`, { mode: 0o755 });
  f.cfg.gh = gh; p.workflow.validation = [passing]; p.merge = { mode: 'pr' };
  const r = await runJob(f);
  assert.equal(r.delivery.status, 'pr_opened', r.delivery.reason);
  assert.equal(r.base_commit, gitIn(remote, 'rev-parse', 'main'));
  assert.equal(gitIn(remote, 'rev-parse', r.branch), gitIn(f.entry.repo, 'rev-parse', r.branch));
  assert.match(readFileSync(log, 'utf8'), /pr create --base main --head t-1-fixture --title T-1: fixture/);
  assert.deepEqual(f.getTicket().links, [{ url: 'https://github.test/o/r/pull/7', title: 'Pull request' }]);
  assert.equal(f.getTicket().status, 'In Review');
});


test('setup timeout reports the deadline and records a specific cause label', async () => {
  const f = fixture();
  f.cfg.projects.T.workflow.setup = {argv:[process.execPath,'-e','setInterval(()=>{},1000)'],timeout_seconds:1};
  const r = await runJob(f);
  assert.equal(r.outcome,'setup_failed'); assert.equal(r.failure_kind,'timeout');
  assert.match(r.reason,/timed out after 1s/);
  assert.deepEqual(f.getTicket().labels,['runner:failed','runner:setup-failed']);
  assert.equal(existsSync(join(r.artifacts,'agent-started')),false);
});

test('preparations serialize across repositories and cancel without launching a queued agent', async () => {
  const f = fixture(), g = fixture();
  const started = join(f.root,'setup-started'), release = join(f.root,'release');
  f.cfg.projects.T.workflow.setup = {argv:[process.execPath,'-e',`const fs=require('fs');fs.writeFileSync(${JSON.stringify(started)},'1');const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)}))clearInterval(t)},10)`],timeout_seconds:5};
  f.cfg.projects.T.workflow.validation = [];
  const first = runJob(f);
  while(!existsSync(started)) await new Promise(r=>setTimeout(r,10));
  const c = new AbortController();g.stopSignal=c.signal;
  const second=runJob(g);
  await new Promise(r=>setTimeout(r,50));
  assert.equal(g.live.phase,'preparation_queued'); assert.equal(g.live.worktree,undefined);
  c.abort(); const stopped=await second;
  assert.equal(stopped.outcome,'aborted');
  assert.equal(existsSync(join(stopped.artifacts,'agent-started')),false);
  writeFileSync(release,'1'); assert.equal((await first).outcome,'success');
});

test('a successful session without commits needs an explicit already-done handoff', async () => {
  const f=fixture();f.cfg.projects.T.workflow.validation=[];
  writeFileSync(f.cfg.claude,`#!${process.execPath}\nconsole.log(JSON.stringify({type:'assistant',message:{id:'m1',usage:{},content:[{type:'text',text:'Stopped without doing the task'}]}}));console.log(JSON.stringify({type:'result',subtype:'success',usage:{}}));`,{mode:0o755});
  const r=await runJob(f);
  assert.equal(r.outcome,'failed');assert.match(r.reason,/no implementation commits/);
  assert.deepEqual(f.getTicket().labels,['runner:failed','runner:agent-failed']);
});

test('a checkout prerequisite error is classified before any model starts', async () => {
  const f=fixture();f.cfg.projects.T.main='does-not-exist';
  const r=await runJob(f);
  assert.equal(r.outcome,'worktree_failed');assert.equal(r.failure_phase,'worktree');
  assert.equal(f.failures.length,0);
  assert.deepEqual(f.getTicket().labels,['runner:failed','runner:worktree-failed']);
  assert.equal(existsSync(join(r.artifacts,'agent-started')),false);
});

test('preparation failures are excluded from model comparisons but retain history and usage', () => {
  const dir = temp();
  const base = { project: 'T', ticket: 'T-1', title: 'ticket', complexity: 'M', model: 'fixture', started: '2026-10-24T00:00:00Z', usage: { input: 10, output: 5, cache_read: 100 }, cost_usd: 0.01 };
  for (const extra of [
    { outcome: 'success' }, { outcome: 'failed' }, { outcome: 'validation_failed', validation: {status:'failed'} },
    { outcome: 'setup_failed' }, { outcome: 'worktree_failed' },
    { outcome: 'error', phases: [{phase:'worktree'}] },
  ]) recordRun(dir, {...base, ...extra});
  // A model with only preparation failures must not appear as a 0%-success model.
  recordRun(dir, {...base, model:'never-started', complexity:'S', outcome:'setup_failed'});
  const history = readRuns(dir), summary = usageSummary(history, new Date(base.started));
  assert.equal(history.length, 7);
  assert.equal(summary.per_ticket[0].runs, 7);
  assert.equal(summary.per_ticket[0].tokens, 805);
  assert.equal(summary.today_total_tokens, 805);
  assert.equal(summary.per_day.at(-1).runs, 7);
  assert.equal(summary.cache_read_share, 700 / 805);
  assert.equal(summary.cohorts.length, 1);
  assert.equal(summary.cohorts[0].runs, 3);
  assert.equal(summary.cohorts[0].success, 1);
  assert.equal(summary.cohorts[0].tokens, 345);
  assert.equal(summary.cohorts[0].cost_usd, 0.03);
  assert.equal(summary.cohorts[0].validation_failures, 1);
  assert.equal(summary.per_complexity.length, 1);
  assert.equal(summary.per_complexity[0].runs, 3);
  assert.equal(summary.per_complexity[0].success, 1);
  assert.equal(summary.per_complexity[0].tokens, 345);
});

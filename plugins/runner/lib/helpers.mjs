import { mkdirSync, readFileSync, writeFileSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execute } from './process.mjs';
import { inside } from './workflow.mjs';

export async function validate(packet, { signal, onChild, prefix = 'check' } = {}) {
  const results = [];
  for (const [i, spec] of packet.validation.entries()) {
    if (signal?.aborted) throw new Error('validation canceled');
    const report = await execute(spec, { cwd: inside(packet.worktree, spec.cwd), log: join(packet.artifacts, `${prefix}-${i + 1}.log`), signal, onChild });
    results.push(report);
  }
  return { status: results.length ? (results.every(r => r.ok) ? 'passed' : 'failed') : 'unconfigured', checks: results };
}

export async function helper(cmd, args) {
  const packetPath = process.env.BANKAN_RUN_PACKET;
  if (!packetPath) throw new Error('BANKAN_RUN_PACKET is required; helpers run inside a Runner worktree');
  const packet = JSON.parse(readFileSync(packetPath, 'utf8'));
  const tag = `helper-${randomUUID()}`;
  mkdirSync(packet.artifacts, { recursive: true });
  if (cmd === 'validate') {
    const report = await validate(packet, { prefix: tag });
    console.log(JSON.stringify(report, null, 2));
    if (report.status === 'failed') process.exitCode = 1;
    return;
  }
  if (cmd === 'command') {
    if (!args.length) throw new Error('command needs an executable and arguments');
    const report = await execute({ argv: args, timeout_seconds: 900 }, { cwd: packet.worktree, log: join(packet.artifacts, `${tag}.log`) });
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = report.exit_code || 1;
    return;
  }
  if (!args[0]) throw new Error(`${cmd} needs a literal search term`);
  const term = args[0];
  // rg is deliberately a textual fallback; it does not claim to resolve language symbols.
  const spec = { argv: ['rg', '-n', '-F', '--glob', '!package-lock.json', '--glob', '!Cargo.lock', '--glob', '!*.min.js', '--', term, '.'], timeout_seconds: 30 };
  const report = await execute(spec, { cwd: packet.worktree, log: join(packet.artifacts, `${tag}.log`) });
  const fd = openSync(report.log, 'r');
  const buffer = Buffer.alloc(Math.min(statSync(report.log).size, 65536));
  let length; try { length = readSync(fd, buffer, 0, buffer.length, 0); } finally { closeSync(fd); }
  const raw = buffer.subarray(0, length).toString('utf8');
  const lines = raw.split('\n').filter(Boolean);
  const groups = { definitions: [], callers: [], tests: [] };
  if (cmd === 'inspect-symbol') {
    for (const line of lines) {
      const group = /(?:test|spec|__tests__)/i.test(line.split(':')[0]) ? 'tests' : /\b(?:function|class|struct|enum|interface|type|fn|const|def)\b/.test(line) ? 'definitions' : 'callers';
      if (groups[group].length < 12) groups[group].push(line.slice(0, 400));
    }
  }
  const out = { method: 'literal rg search (approximate symbol inspection)', term, exit_code: report.exit_code, error: report.error, timed_out: report.timed_out, matches_in_sample: lines.length,
    ...(cmd === 'inspect-symbol' ? groups : { excerpts: lines.slice(0, 40).map(l => l.slice(0, 180)) }),
    truncated: statSync(report.log).size > 65536 || raw.length > 6000 || lines.length > 36, log: report.log };
  writeFileSync(`${report.log}.json`, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  if (report.exit_code !== 0 && report.exit_code !== 1) process.exitCode = report.exit_code || 1;
}

// Deterministic commands: full output on disk, bounded excerpts in model context.
import { spawn } from 'node:child_process';
import { openSync, closeSync, statSync, readSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function terminate(child, signal = 'SIGTERM') {
  if (!child?.pid) return;
  try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, signal); }
  catch { try { child.kill(signal); } catch {} }
}

export function excerpt(path, limit = 6000) {
  const fd = openSync(path, 'r');
  try {
    const size = statSync(path).size;
    const count = Math.min(size, 65536);
    const b = Buffer.alloc(count);
    readSync(fd, b, 0, count, size - count);
    const text = b.toString('utf8').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    // Generic fallback deliberately retains the tail, including summaries and exit diagnostics.
    const lines = text.split('\n');
    const errors = lines.filter(l => /error|fail|panic|warning|exception|✗|not ok/i.test(l));
    const selected = [...new Set([...lines.slice(-20).map(l => l.slice(-240)), ...errors.slice(-12).map(l => l.slice(-400))])].join('\n');
    const grouped = {};
    let diagnosticCount = 0;
    for (const line of errors) {
      diagnosticCount++;
      const match = /^(.*?)\(\d+,\d+\):\s*(?:error|warning)/.exec(line) ?? /^(.*?):\d+(?::\d+)?:\s*(?:error|warning)/.exec(line);
      const file = match?.[1] ?? '(general)';
      if (Object.keys(grouped).length < 8 || grouped[file]) (grouped[file] ??= []).push(line.slice(0, 240));
    }
    const groups = Object.fromEntries(Object.entries(grouped).map(([file, entries]) => [file, entries.slice(0, 3)]));
    const included = Object.values(groups).reduce((n, entries) => n + entries.length, 0);
    const failures = lines.filter(l => /(?:\bFAIL\s|AssertionError:|Test timed out|Hook timed out|^not ok )/.test(l)).slice(-12).map(l => l.slice(0, 400));
    const counts = lines.filter(l => /test result:|Tests:|Test Suites:|# (?:pass|fail|tests)|\d+ (?:passed|failed|skipped)/i.test(l)).slice(-8).map(l => l.slice(0, 240));
    return { excerpt: selected.slice(-limit), truncated: size > Buffer.byteLength(selected) || selected.length > limit, bytes: size,
      diagnostics: { test_counts: counts, failures, errors_by_file: groups, overflow_in_tail: diagnosticCount - included, sampled_tail_bytes: count } };

  } finally { closeSync(fd); }
}

export async function execute(spec, { cwd, log, signal, env = {}, onChild = () => {}, timeoutMs } = {}) {
  mkdirSync(dirname(log), { recursive: true });
  const fd = openSync(log, 'w', 0o600);
  const started = Date.now();
  let timedOut = false, aborted = false, error = null, child, force;
  const result = await new Promise(resolve => {
    const stop = () => {
      aborted = true;
      terminate(child);
      force ??= setTimeout(() => terminate(child, 'SIGKILL'), 1000);
    };
    try {
      child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd, shell: false, detached: process.platform !== 'win32',
        env: { ...process.env, BANKAN_PLUGIN_TOKEN: '', ...env, ...spec.env },
        stdio: ['ignore', fd, fd],
      });
    } catch (e) { resolve({ exit_code: null, signal: null, error: e.message }); return; }
    onChild(child);
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs ?? spec.timeout_seconds * 1000);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    child.on('error', e => { error = e.message; });
    child.on('close', (code, sig) => {
      clearTimeout(timer); clearTimeout(force);
      signal?.removeEventListener('abort', stop);
      resolve({ exit_code: code, signal: sig, error });
    });
  });
  closeSync(fd);
  onChild(null);
  const report = {
    name: spec.name ?? spec.argv[0], argv: spec.argv, timeout_seconds: (timeoutMs ?? spec.timeout_seconds * 1000) / 1000, ...result,
    timed_out: timedOut, aborted: aborted && !timedOut, duration_ms: Date.now() - started,
    ok: result.exit_code === 0 && !timedOut && !aborted && !result.error,
    log, ...excerpt(log),
  };
  writeFileSync(`${log}.json`, JSON.stringify(report, null, 2), { mode: 0o600 });
  return report;
}

// FIFO queue; no model is invoked while waiting. Cancellation removes queued work.
export class ValidationQueue {
  constructor() { this.queues = new Map(); }
  async run(key, signal, fn) {
    if (signal?.aborted) throw new Error('validation canceled');
    const previous = this.queues.get(key) ?? Promise.resolve();
    let release;
    const own = new Promise(r => { release = r; });
    const tail = previous.then(() => own);
    this.queues.set(key, tail);
    let cancel;
    try {
      await Promise.race([previous, new Promise((_, reject) => {
        cancel = () => reject(new Error('validation canceled'));
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) cancel();
      })]);
      if (signal?.aborted) throw new Error('validation canceled');
      return await fn();
    } finally {
      signal?.removeEventListener('abort', cancel);
      release();
      tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
    }
  }
}

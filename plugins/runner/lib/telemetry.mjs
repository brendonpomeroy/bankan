import { appendFileSync } from 'node:fs';

export const usageOf = (u = {}) => ({ input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cache_write: u.cache_creation_input_tokens ?? 0, cache_read: u.cache_read_input_tokens ?? 0 });
export const sumUsage = (items) => items.reduce((a, u) => { for (const k of Object.keys(a)) a[k] += u[k] ?? 0; return a; }, usageOf());

export class StreamStats {
  constructor({ path, runId, ticket, phase = 'implementation' } = {}) {
    this.messages = new Map();
    this.result = null; this.sessionId = null; this.lastText = ''; this.rateLimit = null;
    Object.assign(this, { path, runId, ticket, phase });
    this.startedMs = Date.now();
    this.compactions = 0;
    this.initialization = null;
  }
  emit(event) {
    if (this.path) appendFileSync(this.path, JSON.stringify({ schema_version: 1, run_id: this.runId, ticket: this.ticket, session_id: this.sessionId, phase: this.phase, timestamp: new Date().toISOString(), elapsed_ms: Date.now() - this.startedMs, ...event }) + '\n', { mode: 0o600 });
  }
  get turns() { return this.result?.num_turns ?? this.messages.size; }
  get observedUsage() { return sumUsage([...this.messages.values()].map(m => m.usage)); }
  get usage() { return this.result?.usage ? usageOf(this.result.usage) : this.observedUsage; }
  get contexts() { return [...this.messages.values()].map(m => m.usage.input + m.usage.cache_read + m.usage.cache_write); }
  get summary() {
    const contexts = this.contexts;
    const first = contexts[0] ?? null, last = contexts.at(-1) ?? null;
    return { assistant_messages: this.messages.size, api_requests: null, first_context_tokens: first,
      last_context_tokens: last, peak_context_tokens: contexts.length ? Math.max(...contexts) : null,
      context_growth_tokens: first == null ? null : last - first, compactions: this.compactions,
      usage_source: this.result?.usage ? 'session_result' : 'observed_messages',
      reconciliation_delta: this.result?.usage ? Object.fromEntries(Object.keys(this.usage).map(k => [k, this.usage[k] - this.observedUsage[k]])) : null,
      initialization: this.initialization };
  }
  line(line) {
    let m; try { m = JSON.parse(line); } catch { return null; }
    if (m.session_id) this.sessionId = m.session_id;
    if (m.type === 'assistant' && m.message) {
      const msg = m.message;
      const id = msg.id;
      const tools = (msg.content ?? []).filter(c => c.type === 'tool_use').map(c => ({ id: c.id, name: c.name }));
      if (msg.usage && id) {
        const prev = this.messages.get(id);
        const entry = { usage: usageOf({ ...prev?.raw_usage, ...msg.usage }), raw_usage: { ...prev?.raw_usage, ...msg.usage }, tools: [...new Map([...(prev?.tools ?? []), ...tools].map(t => [t.id, t])).values()] };
        this.messages.set(id, entry);
        this.emit({ type: 'assistant_usage', message_id: id, model: msg.model, usage: entry.usage, tools: entry.tools });
      } else if (msg.usage) this.emit({ type: 'unidentified_usage', usage: usageOf(msg.usage) });
      const text = (msg.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
      if (text) this.lastText = text;
    } else if (m.type === 'result') {
      this.result = m;
      if (typeof m.result === 'string' && m.result.trim()) this.lastText = m.result.trim();
      this.emit({ type: 'session_result', usage: this.usage, cost_usd: m.total_cost_usd ?? null, ...this.summary });
    } else if (m.type === 'rate_limit_event') this.rateLimit = m.rate_limit_info ?? null;
    else if (m.type === 'system' && m.subtype === 'init') {
      this.initialization = { model: m.model, tools: m.tools, mcp_servers: m.mcp_servers, skills: m.skills, plugins: m.plugins, claude_code_version: m.claude_code_version };
      this.emit({ type: 'initialization', ...this.initialization });
    } else if (m.type === 'system' && m.subtype === 'compact_boundary') { this.compactions++; this.emit({ type: 'compaction', metadata: m.compact_metadata }); }
    return m;
  }
  limitHit(stderr) {
    if (this.rateLimit?.status === 'rejected') return { until: this.rateLimit.resetsAt ? new Date(this.rateLimit.resetsAt * 1000) : null, reason: `${this.rateLimit.rateLimitType ?? 'usage'} limit reached` };
    const text = `${this.result?.is_error ? this.lastText : ''}\n${stderr}`;
    // Signed out: every run would fail the same way, so wait like a usage limit instead of failing tickets.
    if (/failed to authenticate|oauth (session|token).*(expired|revoked)|invalid api key|please run \/login/i.test(text)) return { until: null, reason: 'Claude sign-in expired; run `claude` and /login again' };
    const m = /usage limit reached\|(\d+)|rate.?limit|usage limit/i.exec(text);
    return m ? { until: m[1] ? new Date(Number(m[1]) * 1000) : null, reason: 'usage limit reached' } : null;
  }
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const page = readFileSync(new URL('../page.html', import.meta.url), 'utf8');
const script = page.split('<script>')[1].split('</script>')[0];
new vm.Script(script);
const renderer = script.slice(script.indexOf('function chatInline'), script.indexOf('async function agentRequest'));
const { chatMarkdown, readableChat } = vm.runInNewContext(`const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); ${renderer}; ({chatMarkdown, readableChat});`);

test('fenced and indented code are collapsed with escaped content and language/line labels', () => {
  const html = chatMarkdown('Here is the change.\n\n```js\nconst x = "<script>";\nconsole.log(x);\n```\n\n    cargo test');
  assert.equal((html.match(/<details class="chat-code">/g) ?? []).length, 2);
  assert.match(html, /js · 2 lines/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<details[^>]*\bopen\b|<script>/);
  assert.match(html, /<p>Here is the change\.<\/p>/);
});

test('paragraphs, headings, lists and inline identifiers are human readable', () => {
  const html = chatMarkdown('## Changes\n\nUpdated **validation** in `worker.mjs`.\n\n- Tests passed\n- Ready for review');
  assert.match(html, /<h3>Changes<\/h3>/);
  assert.match(html, /<strong>validation<\/strong>/);
  assert.match(html, /<code>worker.mjs<\/code>/);
  assert.match(html, /<ul><li>Tests passed<\/li><li>Ready for review<\/li><\/ul>/);
});

test('tool calls and outputs start collapsed and all agent HTML stays inert', () => {
  const html = readableChat([
    { type: 'user', message: { content: 'Please update it.' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Implemented.\n\n```html\n<img src=x onerror=alert(1)>\n```' }, { type: 'tool_use', name: '<script>', input: { command: 'node --test' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'Failure\n```\ntrace\n```' }] } },
  ].map(JSON.stringify).join('\n'));
  assert.match(html, /<header>You<\/header>/);
  assert.match(html, /<header>Agent<\/header>/);
  assert.match(html, /chat-tool chat-failed/);
  assert.doesNotMatch(html, /<details[^>]*\bopen\b|<img|<script>/);
  assert.match(html, /&lt;img/);
});

test('unterminated and tilde code fences remain collapsed and session results are formatted', () => {
  assert.match(chatMarkdown('~~~rust\nfn main() {}'), /rust · 1 line/);
  const html = readableChat(JSON.stringify({ type: 'result', subtype: 'success', result: '**Passed**\n\n```\n29 tests\n```' }));
  assert.match(html, /Session result/);
  assert.match(html, /<strong>Passed<\/strong>/);
  assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
});


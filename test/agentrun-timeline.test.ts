import assert from 'node:assert/strict';
import { AgentRunTimelineMapper } from '../src/main/services/agentrun/agentrun-timeline';
import type { AgentRunTimelinePage, AgentRunTimelineRow } from '../src/main/services/agentrun/agentrun-client';
import { normalizeServerUrl, sessionCookieFrom } from '../src/main/services/agentrun/agentrun-client';

let seq = 0;
const row = (kind: string, fields: Partial<AgentRunTimelineRow> & { id?: string } = {}): AgentRunTimelineRow => ({
  id: fields.id ?? `c1:${kind}:${++seq}`,
  kind,
  seq: fields.seq ?? ++seq,
  ...fields,
});
const page = (rows: AgentRunTimelineRow[], extra: Partial<AgentRunTimelinePage> = {}): AgentRunTimelinePage => ({
  run_id: 'run_1', status: 'working', state: 'working', reset: false, rows, drop: [], next_after: ++seq,
  unchanged: false, has_more: false, final: false, ...extra,
});
const texts = (events: ReturnType<AgentRunTimelineMapper['map']>) =>
  events.filter((e) => e.type === 'text_delta').map((e) => (e as { content: string }).content).join('');

// Live snapshots become deltas; the committed row adds only what's missing.
{
  const m = new AgentRunTimelineMapper();
  const live = (text: string) => row('text_block', { id: 'c1:live:text_block', seq: 5, text });
  assert.equal(texts(m.map(page([row('user_message', { text: 'hi' })]))), '');
  assert.equal(texts(m.map(page([live('Hello')]))), 'Hello');
  assert.equal(texts(m.map(page([live('Hello wor')]))), ' wor');
  assert.equal(texts(m.map(page([row('final_answer', { text: 'Hello world.' })], { drop: ['c1:live:text_block'] }))), 'ld.');
  assert.equal(m.finalText, 'Hello world.');
}

// Tool calls: one tool_use, one tool_result, re-sent rows ignored; text after a tool starts fresh.
{
  const m = new AgentRunTimelineMapper();
  const looking = row('text_block', { text: 'Looking.' });
  const use = row('tool_use', { tool_use_id: 't1', tool_name: 'read', tool_input: { path: 'a.ts' } });
  const events = m.map(page([looking, use]));
  assert.deepEqual(events.map((e) => e.type), ['text_delta', 'tool_use']);
  assert.deepEqual((events[1] as { toolCall: { input: unknown } }).toolCall.input, { path: 'a.ts' });
  assert.equal(m.map(page([use])).length, 0, 're-sent tool_use is not replayed');
  const result = m.map(page([row('tool_result', { tool_use_id: 't1', tool_status: 'success', tool_result_text: 'ok' })]));
  assert.equal(result[0].type, 'tool_result');
  assert.equal((result[0] as { toolCall: { status: string; name: string } }).toolCall.status, 'completed');
  assert.equal((result[0] as { toolCall: { name: string } }).toolCall.name, 'read');
  const after = m.map(page([row('final_answer', { text: 'Done.' })]));
  assert.equal(texts(after), 'Done.', 'no blank-line prefix right after a tool');
}

// Failed tool → error status; rows primed from an earlier turn never replay.
{
  const m = new AgentRunTimelineMapper();
  const old = [row('user_message', { text: 'first' }), row('final_answer', { text: 'old answer' }), row('tool_result', { tool_use_id: 'old', tool_status: 'success' })];
  m.primeSeen(old);
  assert.equal(m.map(page(old)).length, 0);
  assert.equal(m.lastUserMessageSeq, old[0].seq);
  const failed = m.map(page([row('tool_result', { tool_use_id: 't9', tool_name: 'bash', tool_status: 'failed', tool_result_preview: 'boom' })]));
  assert.deepEqual(failed.map((e) => e.type), ['tool_use', 'tool_result'], 'a result with no seen use still shows the call');
  assert.equal((failed[1] as { toolCall: { status: string; error?: string } }).toolCall.status, 'error');
}

// Two committed text blocks in a row are separated by a blank line; thinking streams as thinking.
{
  const m = new AgentRunTimelineMapper();
  const ev = m.map(page([row('thinking', { text: 'plan' }), row('text_block', { text: 'One.' }), row('text_block', { text: 'Two.' })]));
  assert.equal(ev[0].type, 'thinking_delta');
  assert.equal(texts(ev), 'One.\n\nTwo.');
}

// A live snapshot that disagrees with what was shown waits for the committed text.
{
  const m = new AgentRunTimelineMapper();
  assert.equal(texts(m.map(page([row('text_block', { id: 'c1:live:text_block', text: 'key sk-abc' })]))), 'key sk-abc');
  assert.equal(texts(m.map(page([row('text_block', { id: 'c1:live:text_block', text: 'key [redacted]' })]))), '');
  assert.equal(texts(m.map(page([row('final_answer', { text: 'key [redacted] done' })]))), '[redacted] done');
}

assert.equal(normalizeServerUrl('agentrun.m.parcha.dev'), 'https://agentrun.m.parcha.dev');
assert.equal(normalizeServerUrl('https://agentrun.m.parcha.dev/v2/'), 'https://agentrun.m.parcha.dev');
assert.equal(normalizeServerUrl('http://localhost:7340/'), 'http://localhost:7340');
assert.equal(sessionCookieFrom(['__Host-agentrun-session=abc; Path=/; Secure; HttpOnly']), '__Host-agentrun-session=abc');
assert.equal(sessionCookieFrom(['agentrun-7340-session=xyz; Path=/']), 'agentrun-7340-session=xyz');
assert.equal(sessionCookieFrom(['other=1']), null);

console.log('agentrun timeline: all checks pass');

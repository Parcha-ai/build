import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { RunStorage } from '../src/main/services/agentrun/run-storage';
import { applyPage, timelineMessages } from '../src/main/services/agentrun/agentrun-timeline';
import type { AgentRunTimelinePage, AgentRunTimelineRow } from '../src/main/services/agentrun/agentrun-client';
import { normalizeServerUrl, sessionCookieFrom } from '../src/main/services/agentrun/agentrun-client';

const page = (rows: AgentRunTimelineRow[], extra: Partial<AgentRunTimelinePage> = {}): AgentRunTimelinePage => ({
  run_id: 'run_1', status: 'working', state: 'working', reset: false, rows, drop: [], next_after: 100,
  unchanged: false, has_more: false, final: false, ...extra,
});

test('replace live text, including redactions, and remove dropped rows', () => {
  const live = { id: 'c:live:text_block', kind: 'text_block', seq: 10, text: 'draft' };
  let state = applyPage(undefined, page([live]));
  const rewrite = page([{ ...live, text: '[redacted]' }], { next_after: 101 });
  state = applyPage(applyPage(state, rewrite), rewrite);
  assert.deepEqual(timelineMessages(state).map(m => m.content), ['[redacted]']);
  const final = page([{ ...live, kind: 'final_answer', id: 'f', text: 'done', interrupted: true }], {
    next_after: 102, drop: [live.id], final: true,
  });
  state = applyPage(state, final);
  assert.deepEqual(timelineMessages(applyPage(state, rewrite)).map(m => [m.id, m.interrupted]), [['agentrun:run_1:f', true]]);
  assert.equal(applyPage(state, page([], { reset: true, next_after: 3 })).rows.length, 0);
});

test('tool results update one call, including failed and orphaned calls', () => {
  const use = { id: 'use', kind: 'tool_use', seq: 1, tool_name: 'read', tool_use_id: 't', tool_input_preview: '{"path":"a.ts"}' };
  const result = { id: 'result', kind: 'tool_result', seq: 2, tool_use_id: 't', tool_result_text: 'ok' };
  const initial = applyPage(undefined, page([use]));
  assert.equal(timelineMessages(initial)[0].toolCalls?.[0].status, 'running');
  const done = applyPage(initial, page([result], { next_after: 101 }));
  const messages = timelineMessages(done);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].toolCalls?.[0].input, { path: 'a.ts' });
  assert.equal(messages[0].toolCalls?.[0].result, 'ok');
  const failed = applyPage(done, page([{ ...result, tool_status: 'failed' }], { reset: true }));
  assert.equal(timelineMessages(failed)[0].toolCalls?.[0].status, 'error');
});

test('timeline order uses seq and retains identical messages with different ids', () => {
  const user = { id: 'a', kind: 'user_message', seq: 1, text: 'same' };
  const state = applyPage(undefined, page([{ ...user, id: 'b', seq: 3 }, user,
    { id: 't', kind: 'thinking', seq: 2, text: 'plan' }]));
  assert.deepEqual(timelineMessages(state).map(m => m.id), ['agentrun:run_1:a', 'agentrun:run_1:t', 'agentrun:run_1:b']);
});

test('server address and cookie normalization', () => {
  assert.equal(normalizeServerUrl('server.example.invalid'), 'https://server.example.invalid');
  assert.equal(normalizeServerUrl('https://server.example.invalid/v2/'), 'https://server.example.invalid');
  assert.equal(normalizeServerUrl('http://localhost:7340/'), 'http://localhost:7340');
  assert.equal(sessionCookieFrom(['__Host-agentrun-session=abc; Path=/; Secure; HttpOnly']), '__Host-agentrun-session=abc');
  assert.equal(sessionCookieFrom(['agentrun-7340-session=xyz; Path=/']), 'agentrun-7340-session=xyz');
  assert.equal(sessionCookieFrom(['other=1']), null);
});

// Require the four checked-in recordings even when replaying additional captures.
const fixtures = path.join(__dirname, 'fixtures', 'agentrun');
const expected: Record<string, string[]> = {
  'cancel-drop': ['user'],
  'steer-stop': ['user', 'user', 'assistant'],
  'stop-follow-up': ['user', 'tool', 'system', 'user', 'assistant'],
  'stream-final-only': ['user', 'assistant'],
};
const extra = process.env.AGENTRUN_TIMELINES;
const recordings = Object.keys(expected).map(name => ({ dir: fixtures, name }));
if (extra) {
  for (const file of readdirSync(extra).filter(f => f.endsWith('.index.json'))) {
    const name = file.slice(0, -'.index.json'.length);
    if (!(name in expected)) recordings.push({ dir: extra, name });
  }
}
for (const { dir, name } of recordings) {
  test('recorded timeline replay: ' + name, async t => {
    const index = JSON.parse(readFileSync(path.join(dir, name + '.index.json'), 'utf8'));
    const pages: AgentRunTimelinePage[] = JSON.parse(readFileSync(path.join(dir, name + '.json'), 'utf8'));
    assert.equal(pages.length, index.pageCount);
    assert.equal(index.staleCursorPage, pages.length - 1);
    const root = mkdtempSync(path.join(tmpdir(), 'agentrun-replay-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const signal = new AbortController().signal;
    let state;
    for (const [i, page] of pages.entries()) {
      const first = applyPage(state, page);
      assert.deepEqual(applyPage(first, page), first);
      if (i === index.staleCursorPage) {
        assert(page.reset);
        assert.deepEqual(timelineMessages(first), timelineMessages(state), 'stale-cursor rebuild matches incremental reads');
      }
      const messages = timelineMessages(first);
      assert.equal(new Set(messages.map(m => m.id)).size, messages.length);
      for (const id of page.drop) assert(!first.rows.some(row => row.id === id));
      // Restart at every recorded read, including before the final drop and reset.
      await new RunStorage(root, 'chat').saveTimeline(first, signal);
      state = new RunStorage(root, 'chat').readTimeline();
      assert.deepEqual(state, first);
    }
    if (dir === fixtures) {
      assert.deepEqual(timelineMessages(state).map(m => m.toolCalls?.length ? 'tool' : m.role), expected[name]);
      for (const action of index.actions) {
        if (action.messagePage !== undefined) {
          assert(pages[action.messagePage].rows.some(row => row.kind === 'user_message'), action.action);
        }
      }
    }
  });
}

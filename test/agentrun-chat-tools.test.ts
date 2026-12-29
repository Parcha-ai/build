import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentRunClient } from '../src/main/services/agentrun/agentrun-client';
import { AgentRunChatTools } from '../src/renderer/components/projects/AgentRunChatTools';
import type { AgentRunServer } from '../src/shared/types';

const owner: AgentRunServer = {
  id: 'example', label: 'Example', url: 'https://example.invalid', addedAt: '',
  authKind: 'session', signedIn: true, connectionState: 'connected',
  capabilities: { backend: 'local', contract: 'agentrun.v2/0', boxes: [], harnesses: [], clientToolHarnesses: ['pi'] },
};
const render = (props: Partial<Parameters<typeof AgentRunChatTools>[0]> = {}) =>
  renderToStaticMarkup(createElement(AgentRunChatTools, {
    server: owner, harness: 'pi', inProject: true, tools: [], onChange: () => assert.fail(), ...props,
  }));

test('New Chat offers both tools unchecked and explains per-call review and creation-only access', () => {
  const html = render();
  assert.equal(html.match(/type="checkbox"/g)?.length, 2);
  assert.doesNotMatch(html, /checked|disabled/);
  assert.match(html, /existing chat.*prepares each result locally.*approve it before sharing/);
  assert.match(html, /Preview snapshot.*Captain status.*read-only Captain/);
  assert.equal(render({ tools: ['preview_snapshot'] }).match(/checked=""/g)?.length, 1);
  assert.equal(render({ tools: ['preview_snapshot', 'captain_status'] }).match(/checked=""/g)?.length, 2);
});

test('standalone chats can request a preview but cannot become a project Captain', () => {
  const html = render({ inProject: false });
  const [preview, captain] = html.split('</label>');
  assert.match(preview, /type="checkbox".*Preview snapshot/);
  assert.doesNotMatch(preview, /disabled/);
  assert.match(captain, /disabled="".*Captain status.*project chat/);
});

test('tool choices stay hidden without an advertised harness and connected owner session', () => {
  assert.equal(render({ harness: 'codex' }), '');
  assert(owner.capabilities);
  for (const patch of [
    { authKind: 'apiKey' }, { signedIn: false }, { connectionState: 'unreachable' },
    { url: 'http://example.invalid' }, { capabilities: undefined },
    { capabilities: { ...owner.capabilities, clientToolHarnesses: undefined } },
    { capabilities: { ...owner.capabilities, clientToolHarnesses: [] } },
  ] satisfies Partial<AgentRunServer>[]) {
    assert.equal(render({ server: { ...owner, ...patch } }), '');
  }
});

test('New Chat and the client allow HTTPS and exact loopback HTTP origins only', () => {
  const credential = { kind: 'session' as const, cookie: 'agentrun-session=synthetic' };
  for (const url of [owner.url, 'http://127.0.0.1:8080', 'http://localhost', 'http://[::1]:8080']) {
    assert.match(render({ server: { ...owner, url } }), /Preview snapshot/, url);
    assert.ok(new AgentRunClient(url, credential).toolOwner, url);
    assert.equal(new AgentRunClient(url, { kind: 'bearer', token: 'synthetic' }).toolOwner, undefined);
  }
  for (const url of ['http://example.invalid', 'http://127.0.0.1.example.com', 'http://localhost.example.invalid',
    'http://localhost@example.invalid', 'http://127.0.0.2', 'http://[::2]', 'http://localhost/path',
    'https://example.invalid/path', 'invalid']) {
    assert.equal(render({ server: { ...owner, url } }), '', url);
    assert.equal(new AgentRunClient(url, credential).toolOwner, undefined, url);
  }
});

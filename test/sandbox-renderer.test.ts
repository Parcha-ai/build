// node --test -r ts-node/register/transpile-only test/sandbox-renderer.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Session } from '../src/shared/types';

test('sandbox panels explain sleep, explicit wake, replacement and refusals', async () => {
  const { SandboxStatus } = await import('../src/renderer/components/SandboxStatus');
  const render = (kind: 'starting' | 'asleep' | 'refused' | 'ready', canWake = false) =>
    renderToStaticMarkup(createElement(SandboxStatus, {
      state: { kind, canWake, processesEnded: kind === 'ready', reason: kind === 'refused' ? 'Missing feature' : undefined },
      onWake: () => assert.fail('render must never wake'),
    }));
  assert.match(render('starting'), /Starting/);
  assert.match(render('asleep', true), /Asleep.*>Wake</);
  assert.doesNotMatch(render('asleep'), /<button/);
  assert.match(render('ready'), /Processes ended when the sandbox stopped/);
  assert.match(render('refused'), /Missing feature/);
});

test('a sandbox file loads and saves in the owning chat, with changes during a save kept dirty', async () => {
  const calls: string[][] = [];
  let finishSave!: () => void;
  Object.assign(globalThis, {
    localStorage: { getItem: () => null },
    window: { electronAPI: { fs: {
      readFile: async (path: string, id: string) => {
        calls.push(['read', id, path]);
        return { success: true, content: 'one' };
      },
      writeFile: async (path: string, content: string, id: string) => {
        calls.push(['write', id, path, content]);
        await new Promise<void>(resolve => { finishSave = resolve; });
        return { success: true };
      },
    } } },
  });
  const { useSessionStore } = await import('../src/renderer/stores/session.store');
  const { useEditorStore } = await import('../src/renderer/stores/editor.store');
  const remote = { id: 'run-chat', agentrunConfig: { serverId: 'server', runId: 'run' } } as Session;
  const local = { id: 'local', worktreePath: '/fake' } as Session;
  useSessionStore.setState({ activeSessionId: local.id, sessions: [local, remote] });
  const editor = useEditorStore.getState;
  editor().setActiveSession(local.id);
  await editor().openFile('src/file.txt', 3, remote.id);
  assert.deepEqual(calls, [['read', remote.id, 'src/file.txt']]);
  assert.deepEqual(editor().tabs, []);
  editor().setActiveSession(remote.id);
  const tab = editor().tabs[0];
  assert.equal(tab.lineNumber, 3);
  editor().updateTabContent(tab.id, 'two');
  const saving = editor().saveTab(tab.id);
  editor().updateTabContent(tab.id, 'three');
  editor().setActiveSession(local.id);
  finishSave();
  assert.equal(await saving, true);
  assert.deepEqual(calls[1], ['write', remote.id, 'src/file.txt', 'two']);
  assert.deepEqual(editor().tabs, []);
  editor().setActiveSession(remote.id);
  assert.equal(editor().tabs[0].originalContent, 'two');
  assert.equal(editor().tabs[0].isDirty, true);
});

// node --test -r ts-node/register/transpile-only test/editor-host-routing.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session } from '../src/shared/types';

test('a file link belongs to its transcript, even when another chat has focus', async () => {
  const reads: string[] = [];
  const local = { id: 'local', worktreePath: '/fake/local' } as Session;
  const remote = {
    id: 'remote', worktreePath: '', repoPath: '',
    agentrunConfig: { serverId: 'box', serverUrl: 'https://box.example' },
  } as Session;
  Object.assign(globalThis, {
    localStorage: { getItem: () => null },
    window: { electronAPI: { fs: {
      readFile: async (file: string, sessionId: string) => {
        reads.push(sessionId);
        return { success: false, error: 'fake read' };
      },
    } } },
  });
  const { useSessionStore } = await import('../src/renderer/stores/session.store');
  const { useEditorStore } = await import('../src/renderer/stores/editor.store');
  useSessionStore.setState({ activeSessionId: local.id, sessions: [local, remote] });
  const editor = useEditorStore.getState();
  editor.setActiveSession(local.id);
  await editor.openFile('/fake/local/file.txt', 1, remote.id);
  assert.deepEqual(reads, []);
  assert.equal(useEditorStore.getState().isEditorOpen, false);
  assert.equal(useEditorStore.getState().sessionWorkspaces[remote.id].isEditorOpen, true);

  const pending = editor.openFile('file.txt');
  editor.setActiveSession(remote.id);
  await pending;
  assert.deepEqual(reads, [local.id]);
  assert.equal(useEditorStore.getState().error, null);
});

// node --test -r ts-node/register/transpile-only test/git-panel.test.tsx
import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Session } from '../src/shared/types';

const local = { id: 'local', status: 'running', branch: 'main', worktreePath: '/fixture' } as Session;
const remote = { ...local, id: 'sandbox', agentrunConfig: { serverId: 'server', runId: 'run' } } as Session;

Object.assign(globalThis, {
  localStorage: { getItem: () => null },
  window: { electronAPI: {} },
});

test('only an open Git panel probes the sandbox and waits for readiness', async () => {
  const { useWorkspaceNotice } = await import('../src/renderer/hooks/useWorkspaceNotice');
  const { useSessionStore } = await import('../src/renderer/stores/session.store');
  Object.assign(useSessionStore.getInitialState(), { sessions: [remote], activeSessionId: remote.id });
  function Notice({ open }: { open: boolean }) {
    return <>{useWorkspaceNotice('git', open)}</>;
  }
  assert.equal(renderToStaticMarkup(<Notice open={false} />), '');
  assert.match(renderToStaticMarkup(<Notice open />), /Starting/);
});

test('Git panel exposes only operations supported by the chat', async () => {
  const { default: GitExplorer } = await import('../src/renderer/components/git/GitExplorer');
  function render(session: Session) {
    const client = new QueryClient();
    const key = ['git', session.id, session.agentrunConfig?.runId ?? ''];
    client.setQueryData([...key, 'status'], {
      current: 'main', files: [{ path: '--file\nname', status: 'modified', staged: true, unstaged: true }],
    });
    client.setQueryData([...key, 'identity'], null);
    return renderToStaticMarkup(
      <QueryClientProvider client={client}><GitExplorer session={session} /></QueryClientProvider>
    );
  }
  const ssh = render({ ...local, id: 'ssh', sshConfig: { host: 'fixture' } } as Session);
  assert.match(ssh, /main/);
  assert.doesNotMatch(ssh, /title="(Pull|Push)"|History|Branches|Changes/);
  const sandbox = render(remote);
  assert.doesNotMatch(sandbox, /title="(Pull|Push)"/);
  assert.match(sandbox, /GitHub credential/);
  assert.match(sandbox, /--file\\nname/);
  assert.match(sandbox, />Stage</);
  assert.match(sandbox, />Unstage</);
  assert.match(sandbox, /Commit staged/);
  assert.match(sandbox, /Commit name/);
  assert.match(sandbox, /Commit email/);
  const mac = render(local);
  assert.match(mac, /title="Pull"/);
  assert.match(mac, /title="Push"/);
  assert.match(mac, /History/);
  assert.doesNotMatch(mac, /Commit staged|GitHub credential/);
});

test('a staged deletion and an untracked replacement have independent diff selections', async () => {
  const { selectedGitFile } = await import('../src/renderer/components/git/GitExplorer');
  const deleted = { path: 'same', staged: true, untracked: false, status: 'deleted' as const, additions: 0, deletions: 0 };
  const replacement = { ...deleted, status: 'added' as const, staged: false, untracked: true };
  const files = [deleted, replacement];
  assert.equal(selectedGitFile(files, replacement), replacement);
  assert.equal(selectedGitFile(files, deleted), deleted);
  const added = { ...replacement, staged: true, untracked: false };
  assert.equal(selectedGitFile([added], replacement), added);
  assert.equal(selectedGitFile([replacement], added), replacement);
  assert.equal(selectedGitFile([], replacement), undefined);
});

test('Git palette commands follow the selected workspace and its capabilities', async () => {
  const { gitSearchCommands } = await import('../src/renderer/components/editor/QuickSearch');
  const ids = (session: Session, target: string | null = session.id) =>
    gitSearchCommands(session, target, () => undefined).map(command => command.id);
  assert.deepEqual(ids(local), ['git-commit', 'git-push', 'git-pull']);
  assert.deepEqual(ids(remote), ['git-commit']);
  assert.deepEqual(ids({ ...local, sshConfig: { host: 'fixture' } } as Session), []);
  assert.deepEqual(ids(local, remote.id), []);
  assert.deepEqual(ids(local, null), []);
});

const reviewed = { repo: 'sample/project', branch: 'release/one', commit: 'a'.repeat(40) };

test('owner actions require verified access for this run and block uncertain pushes', async () => {
  const { default: GitExplorer } = await import('../src/renderer/components/git/GitExplorer');
  const render = (enabled: boolean, pending?: typeof reviewed, runId = 'run') => {
    const client = new QueryClient();
    client.setQueryData(['git', remote.id, runId, 'owner-access'], { kind: 'access', enabled, pending });
    return renderToStaticMarkup(
      <QueryClientProvider client={client}><GitExplorer session={remote} /></QueryClientProvider>
    );
  };
  for (const html of [render(false), render(true, undefined, 'another-run')]) {
    assert.match(html, /Pull and push are unavailable/);
    assert.doesNotMatch(html, /title="(Pull|Push)"/);
  }
  const ready = render(true);
  assert.match(ready, /title="Push"/);
  assert.match(ready, /title="Pull"/);
  assert.doesNotMatch(ready, /Pull and push are unavailable/);
  const uncertain = render(true, reviewed);
  assert.match(uncertain, /Check remote/);
  assert.match(uncertain, /release\/one/);
  assert.match(uncertain, new RegExp(reviewed.commit));
  assert.doesNotMatch(uncertain, /title="Push"|Confirm push/);
});

test('push review requires another explicit action for a default branch and expires on 412', async () => {
  const { ownerGitTransition, PushReview } = await import('../src/renderer/components/git/OwnerGitControls');
  const review = ownerGitTransition({ kind: 'review' }, { kind: 'review', review: reviewed });
  assert.deepEqual(review.review, reviewed);
  const prompt = (confirmDefault = false) => renderToStaticMarkup(
    <PushReview review={reviewed} confirmDefault={confirmDefault} onConfirm={() => assert.fail('render cannot push')}
      onCancel={() => assert.fail('render cannot cancel')} />
  );
  assert.match(prompt(), /sample\/project/);
  assert.match(prompt(), /release\/one/);
  assert.match(prompt(), new RegExp(reviewed.commit));
  assert.match(prompt(), /Confirm push/);
  const push = { kind: 'push' as const, review: reviewed };
  const refused = ownerGitTransition(push, { kind: 'error', code: 'git_default_branch', message: 'Default branch' });
  assert.deepEqual(refused.review, reviewed);
  assert.equal(refused.confirmDefault, true);
  assert.match(prompt(refused.confirmDefault), /Push to default branch/);
  for (const code of ['precondition_failed', 'git_protected_branch', 'git_non_fast_forward', 'forbidden']) {
    const result = ownerGitTransition({ ...push, confirmDefault: true }, { kind: 'error', code, message: 'Review again' });
    assert.equal(result.review, undefined);
    assert.equal(result.confirmDefault, undefined);
    assert.equal(result.message, 'Review again');
  }
  const unknown = ownerGitTransition(push, { kind: 'error', code: 'git_push_unknown', message: 'Unknown', pending: reviewed });
  assert.deepEqual(unknown.pending, reviewed);
  assert.equal(unknown.review, undefined);
});

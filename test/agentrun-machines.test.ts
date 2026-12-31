import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session } from '../src/shared/types';
import type { AgentRunServer } from '../src/shared/types/agentrun';
import type { Machine } from '../src/shared/types/workspace';
import { normalizeGitHubRepo } from '../src/shared/utils/agentrun-project';
import { machineForSession, mapSessionsToProjects } from '../src/shared/utils/session-project-map';
import { assertSshMachine, resolveMachineEndpoint } from '../src/main/services/machine-endpoint';
import { WorkspaceRegistry } from '../src/main/services/workspace-registry.service';

const server: AgentRunServer = {
  id: 'saved', url: 'https://example.com', label: 'm', signedIn: true,
  addedAt: '2026-01-01T00:00:00Z', authKind: 'session',
};
const id = 'agentrun:saved';
const legacyChat = (repo?: string) => ({
  id: 'old-chat', machineId: 'local', projectId: 'local-project',
  agentrunConfig: { serverId: server.id, serverUrl: server.url, harness: 'codex', agentId: 'a', repo },
  repoPath: '/Users/example/project', worktreePath: '', updatedAt: new Date(100),
} as Session);
const input = { savedSshConfigs: [], starredProjects: [], aliases: [], sessions: [legacyChat('Owner/Repo')] };

function fixture() {
  const store = new Map<string, unknown>();
  const base = { legacyKeys: [], createdAt: 1, updatedAt: 1 };
  store.set('machines', {
    local: { ...base, id: 'local', source: 'local', displayName: 'This Mac' },
    ssh: { ...base, id: 'ssh', source: 'managed', displayName: 'm', hostname: 'example.com', username: 'dev' },
    alias: { ...base, id: 'alias', source: 'discovered', displayName: 'prod', alias: 'prod' },
  });
  store.set('projects', { 'local-project': { ...base, id: 'local-project', machineId: 'local', path: '/Users/example/project', name: 'owner/repo' } });
  const open = () => new WorkspaceRegistry({
    store: { get: (key, fallback) => structuredClone(store.get(key) ?? fallback), set: (key, value) => store.set(key, structuredClone(value)) },
    realpath: async () => assert.fail('AgentRun projects must never touch the local filesystem'),
    liveEndpoints: () => [{ host: 'example.com', username: 'dev', machineId: id }],
  });
  return { open, store };
}

test('saved server migration is idempotent, keeps SSH and local records and copies no auth data', async () => {
  const { open, store } = fixture();
  const registry = open();
  registry.syncAgentRunServers([server]);
  assert.equal(registry.getMachine('local')?.kind, 'local');
  assert.equal(registry.getMachine('ssh')?.kind, 'ssh');
  assert.equal(registry.getMachine('alias')?.kind, 'ssh');
  const machine = registry.getMachine(id);
  assert.ok(machine);
  assert.equal(machine.kind, 'agentrun');
  assert.equal(machine.serverId, server.id);
  assert.equal(machine.serverUrl, server.url);
  assert.equal('authKind' in machine, false);
  assert.equal('signedIn' in machine, false);
  assert.equal(registry.machineIdForSession(legacyChat()), id);
  assert.equal(machineForSession(legacyChat(), registry.snapshot().machines)?.id, id);
  const before = structuredClone(store);
  const reloaded = open();
  reloaded.syncAgentRunServers([server]);
  assert.deepEqual(store, before);
  assert.equal(reloaded.snapshot().machines.length, 4);
  const ssh = reloaded.getMachine('ssh');
  assert.ok(ssh);
  assert.equal((await resolveMachineEndpoint(ssh)).host, 'example.com');
});

test('AgentRun status is independent of the SSH pool, including refusal and expired sign-in', () => {
  const registry = fixture().open();
  for (const connectionState of ['connected', 'signed-out', 'unreachable', 'refused'] as const) {
    registry.syncAgentRunServers([{ ...server, connectionState }]);
    assert.equal(registry.snapshot().statuses[id].state, connectionState);
  }
});

test('old chats group by machine and normalized repo, even after rename and restart', async () => {
  const { open } = fixture();
  const registry = open();
  registry.syncAgentRunServers([server, { ...server, id: 'other', url: 'https://other.example.com' }]);
  const added = await registry.backfill(input);
  assert.equal(added.projectsAdded.length, 1);
  const project = registry.getProject(added.projectsAdded[0]);
  assert.ok(project);
  assert.equal(project.repo, 'owner/repo');
  assert.equal('path' in project, false);
  registry.updateProject(project.id, { name: 'Renamed' });
  await registry.addProject({ machineId: 'agentrun:other', repo: 'owner/repo' });
  const reloaded = open();
  assert.deepEqual((await reloaded.backfill(input)).projectsAdded, []);
  assert.equal(mapSessionsToProjects(input.sessions, reloaded.snapshot()).projectOf.get('old-chat'), project.id);
  assert.equal(mapSessionsToProjects([legacyChat()], reloaded.snapshot()).standalone.length, 1);
  reloaded.removeProject(project.id);
  await reloaded.backfill(input);
  assert.equal(reloaded.getProject(project.id)?.hidden, true);
  const restored = await reloaded.addProject({ machineId: id, repo: ' OWNER/Repo ' });
  assert.equal(restored.id, project.id);
  assert.equal(restored.name, 'Renamed');
  assert.ok(!restored.hidden);
  reloaded.syncAgentRunServers([]);
  await reloaded.backfill(input);
  assert.equal(reloaded.getProject(project.id)?.hidden, true);
  assert.equal(reloaded.getMachine(id), undefined);
  assert.equal(reloaded.machineIdForSession(legacyChat()), id);
});

test('folder and SSH operations reject AgentRun, even with a spoofed hostname', async () => {
  const registry = fixture().open();
  registry.syncAgentRunServers([server]);
  const saved = registry.getMachine(id);
  assert.ok(saved);
  const machine: Machine = { ...saved, hostname: 'example.com', username: 'dev' };
  assert.throws(() => assertSshMachine(machine), /requires SSH/);
  await assert.rejects(resolveMachineEndpoint(machine), /requires SSH/);
  await assert.rejects(resolveMachineEndpoint({ kind: 'agentrun', displayName: 'draft' }), /requires SSH/);
  await assert.rejects(registry.canonicalizePath(machine, '/tmp'), /GitHub/);
  await assert.rejects(registry.setHomeDir(id, '/home/dev'), /SSH/);
  await assert.rejects(registry.addProject({ machineId: id, path: '/tmp' }), /owner\/name/);
  await assert.rejects(registry.addProject({ machineId: 'local', repo: 'owner/name' }), /folder/);
  for (const bad of ['~', '.', '../repo', 'a/..', 'a/.', 'a/b/c', '/path', 'https://github.com/a/b', 'a/b?ref=x']) {
    assert.equal(normalizeGitHubRepo(bad), undefined);
    await assert.rejects(registry.addProject({ machineId: id, repo: bad }), /owner\/name/);
  }
});

test('incomplete AgentRun markers cannot turn a nonempty server path into a local or SSH project', async () => {
  const registry = fixture().open();
  const sessions = [
    { machineId: 'agentrun:missing' },
    { backend: 'agentrun' },
    { agentrunConfig: null },
    { machineId: 'agentrun:missing', sshConfig: { host: 'stale.test', username: 'example' } },
  ].map((marker, i) => ({
    id: 'stale-' + i, worktreePath: '/srv/project', repoPath: '/srv/project', ...marker,
  } as unknown as Session));
  for (const session of sessions) assert.equal(registry.machineIdForSession(session), undefined);
  const result = await registry.backfill({ ...input, sessions });
  assert.deepEqual(result.machinesAdded, []);
  assert.deepEqual(result.projectsAdded, []);
});

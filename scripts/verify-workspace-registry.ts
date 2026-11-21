/**
 * Workspace registry verifier: backfill fixtures, idempotency, never-resurrect
 * rules, ~ canonicalisation, and ~/.ssh/config parsing.
 *
 *   npx ts-node --transpile-only scripts/verify-workspace-registry.ts
 */
import assert from 'assert';
import { WorkspaceRegistry, type KVStore } from '../src/main/services/workspace-registry.service';
import { parseHostAliases, parseSshG, unsupportedProxyReason, type ResolvedSshAlias } from '../src/main/services/ssh-config.service';
import type { Session, StarredProject } from '../src/shared/types';

class MemoryStore implements KVStore {
  data: Record<string, unknown> = {};
  get(key: string, d?: unknown) {
    return key in this.data ? JSON.parse(JSON.stringify(this.data[key])) : d;
  }
  set(key: string, v: unknown) {
    this.data[key] = JSON.parse(JSON.stringify(v));
  }
}

// Local FS fixture: existing dirs + one symlink.
const existing = new Set(['/Users/aj/dev/foo', '/Users/aj/dev/bar', '/Users/aj/dev/starred']);
const symlinks: Record<string, string> = { '/Users/aj/link-to-foo': '/Users/aj/dev/foo' };
const realpath = async (p: string) => {
  if (symlinks[p]) return symlinks[p];
  if (existing.has(p)) return p;
  if (p === '/tmp' || p.startsWith('/tmp/')) return `/private${p}`;
  throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
};

let clock = 1_700_000_000_000;
let broadcasts = 0;
const store = new MemoryStore();
const makeRegistry = () =>
  new WorkspaceRegistry({ store, realpath, now: () => ++clock, localHomeDir: '/Users/aj', broadcast: () => broadcasts++ });

let n = 0;
const session = (over: Partial<Session>): Session =>
  ({
    id: `s${++n}`,
    name: `s${n}`,
    repoPath: '',
    worktreePath: '',
    branch: 'main',
    status: 'running',
    ports: { web: 0, api: 0, debug: 0 },
    createdAt: new Date(clock),
    updatedAt: new Date(clock - n * 1000),
    setupScript: '',
    ...over,
  }) as Session;

const ssh = (host: string, username: string, remoteWorkdir: string) => ({
  host,
  username,
  port: 22,
  privateKeyPath: '~/.ssh/id_ed25519',
  remoteWorkdir,
});

const aliases: ResolvedSshAlias[] = [
  { alias: 'm', hostname: 'm', username: 'ubuntu', port: 22, identityFile: '/Users/aj/.ssh/id_ed25519_2026', identityFiles: [] },
  { alias: 'parchadev-aj', hostname: 'parchadev', username: 'aj', port: 22, identityFiles: [] },
];

const sessions: Session[] = [
  // Local repo, its Claude Code worktree, a Build worktree fork, and a symlinked path.
  session({ repoPath: '/Users/aj/dev/foo', worktreePath: '/Users/aj/dev/foo' }),
  session({ worktreePath: '/Users/aj/dev/foo/.claude/worktrees/feature-x' }),
  session({ worktreePath: '/Users/aj/.claudette/worktrees/abcd1234/wt-1', isWorktree: true, parentRepoPath: '/Users/aj/dev/foo' }),
  session({ worktreePath: '/Users/aj/link-to-foo' }),
  session({ worktreePath: '/Users/aj/dev/bar/' }),
  // Codex worktree / pool slot: name-only keys → no project.
  session({ worktreePath: '/Users/aj/.codex/worktrees/ab12/foo' }),
  session({ worktreePath: '/Users/aj/worktrees/pool/jaws/foo' }),
  // Temp dirs → skipped.
  session({ worktreePath: '/private/var/folders/xy/abc123/T/build-test' }),
  session({ worktreePath: '/tmp/scratch' }),
  // Deleted local folder → no project invented.
  session({ worktreePath: '/Users/aj/dev/deleted-repo' }),
  // Remote: '~/agentrun' and '/home/ubuntu/agentrun' are the same project on m.
  session({ sshConfig: ssh('m', 'ubuntu', '~/agentrun'), worktreePath: '~/agentrun', repoPath: '~/agentrun' }),
  session({ sshConfig: ssh('m', 'ubuntu', '/home/ubuntu/agentrun'), worktreePath: '/home/ubuntu/agentrun' }),
  // Same repo path on two hosts → two projects.
  session({ sshConfig: ssh('parchadev', 'aj', '/home/aj/dev/claudette'), worktreePath: '/home/aj/dev/claudette' }),
  session({ sshConfig: ssh('10.0.0.5', 'aj', '/home/aj/dev/claudette'), worktreePath: '/home/aj/dev/claudette' }),
  // Remote host whose $HOME can't be inferred (paths are all '~').
  session({ sshConfig: ssh('box', 'deploy', '~/svc'), worktreePath: '~/svc' }),
  // OpenClaw sessions are not folder projects.
  session({ openclawConfig: { gatewayUrl: 'x' } as never, worktreePath: '/Users/aj/dev/foo' }),
];

const starred: StarredProject[] = [
  { key: 'local::/Users/aj/dev/starred', machineId: 'local', folderPath: '/Users/aj/dev/starred', projectName: 'starred', starredAt: '2026-01-01' },
  { key: 'ssh:ubuntu@m::/home/ubuntu/agentrun', machineId: 'ssh:ubuntu@m', folderPath: '/home/ubuntu/agentrun', projectName: 'agentrun', starredAt: '2026-01-01' },
  { key: 'ssh:ghost@nowhere::/x', machineId: 'ssh:ghost@nowhere', folderPath: '/x', projectName: 'x', starredAt: '2026-01-01' },
];

async function main() {
  const reg = makeRegistry();
  const input = {
    sessions,
    savedSshConfigs: [
      { host: 'm', port: '22', username: 'ubuntu', privateKeyPath: '~/.ssh/id_ed25519_2026', remoteWorkdir: '~', sessionName: '', worktreeScript: '', syncSettings: true },
    ],
    starredProjects: starred,
    aliases,
  };
  const first = await reg.backfill(input);
  const snap = reg.snapshot();
  const byPath = (machineId: string, p: string) => snap.projects.filter((x) => x.machineId === machineId && x.path === p);

  // Machines: aliases matched by hostname+user → discovered; others managed.
  const ids = snap.machines.map((m) => m.id).sort();
  assert.ok(ids.includes('local'));
  assert.ok(ids.includes('ssh-discovered:m'), `expected ssh-discovered:m in ${ids}`);
  assert.ok(ids.includes('ssh-discovered:parchadev-aj'), 'parchadev matched via hostname+user');
  const managed = snap.machines.filter((m) => m.source === 'managed');
  assert.deepStrictEqual(managed.map((m) => m.hostname).sort(), ['10.0.0.5', 'box']);
  assert.deepStrictEqual(reg.getMachine('ssh-discovered:m')?.legacyKeys.includes('ssh:ubuntu@m'), true);
  assert.strictEqual(reg.getMachine('ssh-discovered:m')?.homeDir, '/home/ubuntu', 'homeDir inferred from absolute path');
  for (const m of snap.machines) assert.ok(!('passphrase' in m), 'no secrets on machines');

  // Local projects: worktrees + symlink collapse into foo; temp/name-only/deleted skipped.
  assert.strictEqual(byPath('local', '/Users/aj/dev/foo').length, 1, 'foo once');
  assert.strictEqual(byPath('local', '/Users/aj/dev/bar').length, 1, 'bar (trailing slash normalised)');
  const localPaths = snap.projects.filter((p) => p.machineId === 'local').map((p) => p.path).sort();
  assert.deepStrictEqual(localPaths, ['/Users/aj/dev/bar', '/Users/aj/dev/foo', '/Users/aj/dev/starred']);

  // Remote: ~ vs absolute collapse; same path on two hosts → two projects.
  assert.strictEqual(byPath('ssh-discovered:m', '/home/ubuntu/agentrun').length, 1, '~/agentrun == /home/ubuntu/agentrun');
  assert.strictEqual(snap.projects.filter((p) => p.path === '/home/aj/dev/claudette').length, 2, 'same repo on two hosts');
  const box = managed.find((m) => m.hostname === 'box')!;
  assert.strictEqual(byPath(box.id, '~/svc').length, 1, 'unknown $HOME keeps ~ form');

  // Starred → pinned (and unresolvable machine retried later, not marked imported).
  assert.strictEqual(byPath('local', '/Users/aj/dev/starred')[0].pinned, true);
  assert.strictEqual(byPath('ssh-discovered:m', '/home/ubuntu/agentrun')[0].pinned, true);
  assert.strictEqual(first.projectsPinned.length, 2);
  assert.ok(broadcasts > 0, 'changes broadcast');

  // Idempotent.
  const second = await reg.backfill(input);
  assert.deepStrictEqual(second, { machinesAdded: [], projectsAdded: [], projectsPinned: [] });
  assert.strictEqual(reg.snapshot().projects.length, snap.projects.length);

  // Hidden projects are never resurrected; unpin sticks.
  const foo = byPath('local', '/Users/aj/dev/foo')[0];
  reg.removeProject(foo.id);
  const agentrun = byPath('ssh-discovered:m', '/home/ubuntu/agentrun')[0];
  reg.updateProject(agentrun.id, { pinned: false });
  await reg.backfill(input);
  const after = reg.snapshot().projects;
  assert.strictEqual(after.filter((p) => p.path === '/Users/aj/dev/foo').length, 1);
  assert.strictEqual(after.find((p) => p.id === foo.id)?.hidden, true, 'hidden stays hidden');
  assert.ok(!after.find((p) => p.id === agentrun.id)?.pinned, 'unpinned stays unpinned');

  // Explicit add un-hides (user action) and canonicalises through the symlink.
  const readded = await reg.addProject({ machineId: 'local', path: '/Users/aj/link-to-foo' });
  assert.strictEqual(readded.id, foo.id);
  assert.ok(!readded.hidden);

  // Learning $HOME later folds '~/svc' into '/srv/deploy/svc' without duplicates.
  await reg.setHomeDir(box.id, '/srv/deploy');
  await reg.backfill({ ...input, sessions: [...sessions, session({ sshConfig: ssh('box', 'deploy', '/srv/deploy/svc'), worktreePath: '/srv/deploy/svc' })] });
  assert.deepStrictEqual(reg.snapshot().projects.filter((p) => p.machineId === box.id).map((p) => p.path), ['/srv/deploy/svc']);

  // Removed machines are not resurrected; their projects are hidden.
  const tenId = managed.find((m) => m.hostname === '10.0.0.5')!.id;
  reg.removeMachine(tenId);
  await reg.backfill(input);
  assert.ok(!reg.snapshot().machines.some((m) => m.legacyKeys.includes('ssh:aj@10.0.0.5')), 'removed machine stays removed');
  assert.ok(reg.snapshot().projects.filter((p) => p.machineId === tenId).every((p) => p.hidden));

  // Adding a discovered alias folds in a managed machine with the same user@host.
  const reg2 = new WorkspaceRegistry({ store: new MemoryStore(), realpath, now: () => ++clock });
  await reg2.backfill({ sessions: [session({ sshConfig: ssh('gpu', 'root', '/root/x'), worktreePath: '/root/x' })], savedSshConfigs: [], starredProjects: [], aliases: [] });
  const gpuManaged = reg2.snapshot().machines.find((m) => m.hostname === 'gpu')!;
  assert.strictEqual(gpuManaged.source, 'managed');
  assert.strictEqual(gpuManaged.homeDir, '/root');
  reg2.addDiscovered([{ alias: 'gpu', hostname: 'gpu', username: 'root', identityFiles: [] }]);
  const s2 = reg2.snapshot();
  assert.ok(!s2.machines.some((m) => m.id === gpuManaged.id), 'managed folded away');
  assert.strictEqual(s2.projects.find((p) => p.path === '/root/x')?.machineId, 'ssh-discovered:gpu');

  // Manual order.
  const visible = reg.snapshot().projects.filter((p) => !p.hidden);
  reg.moveProject(visible[visible.length - 1].id, visible[0].id);
  assert.strictEqual(reg.snapshot().projects.filter((p) => !p.hidden)[0].id, visible[visible.length - 1].id);

  // Persisted store holds no secrets.
  assert.ok(!JSON.stringify(store.data).includes('passphrase'));

  // ~/.ssh/config parsing: Include, wildcards, negations, github.com, Match blocks.
  const files: Record<string, string> = {
    '/home/u/.ssh/conf.d/a': 'Host inc-a\n  HostName 1.2.3.4\n',
  };
  const text = [
    'Include /home/u/.ssh/conf.d/a',
    'Host github.com',
    'Host m m.tail.ts.net',
    'Host *.internal !bastion prod-?',
    'Host "quoted-host"',
    'Match host foo',
    '  Include /nope',
    'Host=eq-host',
  ].join('\n');
  const parsed = parseHostAliases(text, (f) => files[f] ?? null);
  assert.deepStrictEqual(parsed, ['inc-a', 'm', 'm.tail.ts.net', 'quoted-host', 'eq-host']);

  const g = parseSshG('orb', [
    'user default',
    'hostname 127.0.0.1',
    'port 32222',
    'identityfile ~/.nonexistent/id_x',
    "proxycommand '/Applications/OrbStack.app/x' ssh-proxy-fdpass 501",
    'proxyjump none',
  ].join('\n'));
  assert.strictEqual(g.hostname, '127.0.0.1');
  assert.strictEqual(g.port, 32222);
  assert.strictEqual(g.identityFile, undefined, 'missing identity files are not picked');
  assert.strictEqual(g.proxyJump, undefined, "'none' means unset");
  assert.match(unsupportedProxyReason(g) || '', /ProxyCommand.*not support yet/);
  assert.strictEqual(unsupportedProxyReason(parseSshG('m', 'hostname m\nuser ubuntu')), null);

  console.log('workspace registry verifier passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

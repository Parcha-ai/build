/**
 * SSH passphrases must never reach claudette-sessions on disk.
 *
 *   npx ts-node --transpile-only scripts/verify-ssh-passphrase-not-persisted.ts
 */
import assert from 'assert';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  MachineSecretsService,
  machineSecrets,
  migrateSessionPassphrases,
  passphraseStrippingReplacer,
  stripPassphrase,
  type SafeStorageLike,
} from '../src/main/services/machine-secrets.service';

const root = path.resolve(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

class MemoryStore {
  data: Record<string, unknown> = {};
  flushed = 0;
  get(key: string, d?: unknown): unknown {
    let cur: unknown = this.data;
    for (const part of key.split('.')) {
      if (cur == null || typeof cur !== 'object') return d;
      cur = (cur as Record<string, unknown>)[part];
    }
    return cur === undefined ? d : cur;
  }
  set(key: string, v: unknown): void {
    const parts = key.split('.');
    let cur = this.data as Record<string, unknown>;
    for (const part of parts.slice(0, -1)) cur = (cur[part] ||= {}) as Record<string, unknown>;
    cur[parts[parts.length - 1]] = v;
  }
  delete(key: string): void {
    delete this.data[key];
  }
  flushToDisk(): void {
    this.flushed += 1;
  }
}

function fakeSafeStorage(available: boolean) {
  const calls: string[] = [];
  const api: SafeStorageLike = {
    isEncryptionAvailable: () => (calls.push('isEncryptionAvailable'), available),
    encryptString: (s) => (calls.push('encrypt'), Buffer.from(`enc:${s}`)),
    decryptString: (b) => (calls.push('decrypt'), b.toString().replace(/^enc:/, '')),
  };
  return { api, calls };
}

// 1. In-memory by default; safeStorage untouched unless the user opts in.
{
  const { api, calls } = fakeSafeStorage(true);
  const blobs = new MemoryStore();
  const secrets = new MachineSecretsService({ blobStore: blobs, safeStorage: api });
  secrets.set(['ssh-managed:1', 'ssh:aj@host'], 'hunter2', false);
  assert.strictEqual(secrets.get(['ssh:aj@host']), 'hunter2');
  assert.strictEqual(secrets.get(['ssh:other@host']), undefined);
  assert.deepStrictEqual(calls, [], 'no safeStorage (Keychain) access without opt-in');
  assert.deepStrictEqual(blobs.data, {}, 'nothing written without opt-in');

  secrets.set(['ssh-managed:1'], 'hunter3', true);
  assert.ok(calls.includes('encrypt'), 'opt-in encrypts');
  const stored = JSON.stringify(blobs.data);
  assert.ok(!stored.includes('hunter3'), 'remembered blob is encrypted');

  // A fresh process (new service, same blob store) decrypts only the remembered machine.
  const reborn = new MachineSecretsService({ blobStore: blobs, safeStorage: api });
  assert.strictEqual(reborn.get(['ssh-managed:1']), 'hunter3');
  // Forget-on-unremember.
  reborn.set(['ssh-managed:1'], 'hunter4', false);
  assert.ok(!reborn.hasRemembered(['ssh-managed:1']));

  // Opt-in without encryption → memory only, reported as not remembered.
  const { api: noEnc } = fakeSafeStorage(false);
  const weak = new MachineSecretsService({ blobStore: new MemoryStore(), safeStorage: noEnc });
  assert.strictEqual(weak.set(['k'], 'p', true), false);
  assert.strictEqual(weak.get(['k']), 'p');
}

// 2. One-time migration out of the sessions store (memory only without a remember flag).
{
  const { api, calls } = fakeSafeStorage(true);
  const secrets = new MachineSecretsService({ blobStore: new MemoryStore(), safeStorage: api });
  const sessions = new MemoryStore();
  sessions.data = {
    sessions: {
      a: { id: 'a', sshConfig: { host: 'm', username: 'ubuntu', port: 22, privateKeyPath: '~/.ssh/id', remoteWorkdir: '~', passphrase: 'pw-a' } },
      b: { id: 'b', sshConfig: { host: 'm', username: 'ubuntu', port: 22, remoteWorkdir: '~' } },
      c: { id: 'c' },
      d: { id: 'd', sshConfig: { host: 'x', username: 'r', port: 22, remoteWorkdir: '~', passphrase: '' } },
    },
  };
  const result = migrateSessionPassphrases(sessions, secrets);
  assert.deepStrictEqual(result, { moved: 2, remembered: 0 });
  assert.ok(!JSON.stringify(sessions.data).includes('passphrase'), 'passphrase keys removed from sessions');
  assert.strictEqual(secrets.get(['ssh:ubuntu@m']), 'pw-a', 'moved into memory');
  assert.ok(!calls.includes('encrypt'), 'no remember flag → no safeStorage');
  assert.strictEqual(sessions.flushed, 1, 'flushed immediately');
  assert.deepStrictEqual(migrateSessionPassphrases(sessions, secrets), { moved: 0, remembered: 0 }, 'idempotent');
}

// 3. Disk replacer drops passphrases from any SSHConfig-shaped object (forks included).
{
  const cache = {
    sessions: {
      a: { id: 'a', sshConfig: { host: 'h', username: 'u', remoteWorkdir: '~', passphrase: 'leak-1' } },
      fork: { id: 'fork', parentSessionId: 'a', sshConfig: { host: 'h', username: 'u', remoteWorkdir: '~', passphrase: 'leak-2' } },
    },
    unrelated: { passphrase: 'not-ssh-shaped' },
  };
  const json = JSON.stringify(cache, passphraseStrippingReplacer as (k: string, v: unknown) => unknown, '\t');
  assert.ok(!json.includes('leak-1') && !json.includes('leak-2'));
  assert.ok(json.includes('not-ssh-shaped'), 'only SSHConfig-shaped holders are touched');
  assert.strictEqual(machineSecrets.get(['ssh:u@h']), 'leak-2', 'captured into memory so connects still work');
  assert.ok(cache.sessions.a.sshConfig.passphrase, 'in-memory cache is not mutated');
  assert.deepStrictEqual(stripPassphrase({ host: 'h', passphrase: 'x' }), { host: 'h' });
}

// 4. Wiring: every persistence path is covered.
{
  const cachedStore = read('src/main/cached-store.ts');
  assert.match(cachedStore, /diskReplacers\.get\(this\.name\)/);
  const workspaceIpc = read('src/main/ipc/workspace.ipc.ts');
  assert.match(workspaceIpc, /CachedStore\.setDiskReplacer\(getSessionStoreName\(\), passphraseStrippingReplacer\)/);
  assert.match(workspaceIpc, /migrateSessionPassphrases\(sessionStore\(\)\)/);
  const factory = read('src/main/services/session-factory.ts');
  assert.match(factory, /const persistedSshConfig: SSHConfig = stripPassphrase\(sshConfig\)/);
  assert.match(factory, /sshConfig: persistedSshConfig,/);
  const sessionLiteral = factory.match(/const session: Session = \{\s*id: sessionId,\s*name: data\.name \|\|[^\n]*defaultName[\s\S]*?\n {4}\};/)?.[0] || '';
  assert.ok(sessionLiteral.includes('sshConfig: persistedSshConfig'), 'session literal found');
  assert.doesNotMatch(sessionLiteral, /^\s+sshConfig,\s*$/m, 'session object must not embed the runtime config');
  const sessionService = read('src/main/services/session.service.ts');
  assert.strictEqual((sessionService.match(/sshConfig: stripPassphrase\(/g) || []).length, 2, 'both fork paths strip');
  assert.match(read('src/main/ipc/session.ipc.ts'), /sshConfig: stripPassphrase\(session\.sshConfig\)/);
  const sshIpc = read('src/main/ipc/ssh.ipc.ts');
  assert.match(sshIpc, /async \(_event, data: SshSessionInput\) => createSshSession\(data\)/);
}

// 5. buildConnectConfig: fills from machine-secrets, falls back to the agent, typed errors.
{
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { buildConnectConfig, SSHConnectError } = require('../src/main/services/ssh.service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-ssh-verify-'));
  try {
    const keyPath = path.join(dir, 'id_test');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', 'sekrit', '-f', keyPath, '-C', 'verify']);
    const fakeAgent = path.join(dir, 'agent.sock');
    fs.writeFileSync(fakeAgent, '');
    delete process.env.SSH_AUTH_SOCK;
    const base = { host: 'pp-host', username: 'pp', port: 22, remoteWorkdir: '~', privateKeyPath: keyPath };

    assert.throws(() => buildConnectConfig(base), (e: unknown) => e instanceof SSHConnectError && (e as { code: string }).code === 'passphrase-required');

    const viaAgent = buildConnectConfig({ ...base, agentSocket: fakeAgent });
    assert.strictEqual(viaAgent.agent, fakeAgent);
    assert.strictEqual(viaAgent.privateKey, undefined, 'locked key dropped in favour of agent');

    machineSecrets.set(['ssh:pp@pp-host'], 'sekrit', false);
    const withSecret = buildConnectConfig(base);
    assert.ok(withSecret.privateKey, 'key used once the passphrase is known');
    assert.strictEqual(withSecret.passphrase, 'sekrit');

    const agentOnly = buildConnectConfig({ host: 'a', username: 'b', port: 22, remoteWorkdir: '~', authMethod: 'agent', agentSocket: fakeAgent });
    assert.strictEqual(agentOnly.agent, fakeAgent);
    assert.throws(
      () => buildConnectConfig({ host: 'a', username: 'b', port: 22, remoteWorkdir: '~', authMethod: 'agent' }),
      (e: unknown) => (e as { code?: string }).code === 'no-credentials',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const sshService = read('src/main/services/ssh.service.ts');
  assert.strictEqual((sshService.match(/buildConnectConfig\(config[,)]/g) || []).length, 4, 'all four connect sites use buildConnectConfig');
  assert.doesNotMatch(sshService, /fs\.readFileSync\(config\.privateKeyPath\)/);
}

console.log('ssh passphrase not-persisted verifier passed');

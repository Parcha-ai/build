import assert from 'assert';
import { execFileSync } from 'child_process';
import os from 'os';
import path from 'path';
import { SSHService } from '../src/main/services/ssh.service';
import type { SSHConfig } from '../src/shared/types';

// Explicit opt-in: uses an isolated temporary repository, never an existing checkout.
const target = process.env.BUILD_LIVE_SSH_TARGET;
const quote = (value: string): string => `'${value.replace(/'/g, `'"'"'`)}'`;

async function main(): Promise<void> {
  if (!target) throw new Error('Set BUILD_LIVE_SSH_TARGET to opt into remote verification.');
  const remote = (command: string): string => execFileSync('ssh', [
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', target, command,
  ], { encoding: 'utf8', timeout: 30_000 }).trim();
  const fixture = remote('mktemp -d /tmp/build-worktree-live.XXXXXX');
  assert.match(fixture, /^\/tmp\/build-worktree-live\.[A-Za-z0-9]+$/);
  const source = `${fixture}/source repo`;
  const root = `${fixture}/worktree root`;
  const sessionId = `worktree-live-${Date.now()}`;
  const config: SSHConfig = {
    host: process.env.BUILD_LIVE_SSH_HOST || 'm',
    username: process.env.BUILD_LIVE_SSH_USER || 'ubuntu',
    port: Number(process.env.BUILD_LIVE_SSH_PORT || 22),
    privateKeyPath: process.env.BUILD_LIVE_SSH_KEY_PATH || path.join(os.homedir(), '.ssh/id_ed25519_2026'),
    remoteWorkdir: source,
    syncSettings: false,
  };
  const service = new SSHService();
  try {
    remote(`mkdir ${quote(source)} && git -C ${quote(source)} init -b main && git -C ${quote(source)} -c user.name=Build-Test -c user.email=build-test@example.invalid commit --allow-empty -m seed`);
    await service.connect(sessionId, config);
    const result = await service.createRemoteWorktree(sessionId, config, {
      branch: 'aj/live-worktree-test', rootPath: root, baseRef: 'main',
    });
    assert.equal(result.branch, 'aj/live-worktree-test');
    assert.equal(result.repositoryPath, source);
    assert.ok(result.workingDirectory.startsWith(`${root}/`));
    assert.equal(remote(`git -C ${quote(result.workingDirectory)} branch --show-current`), result.branch);
    assert.equal(remote(`git -C ${quote(source)} branch --show-current`), 'main');
    assert.equal(remote(`git -C ${quote(source)} status --porcelain`), '');
    await assert.rejects(service.createRemoteWorktree(`${sessionId}-duplicate`, config, {
      branch: result.branch, rootPath: root,
    }), /exist|branch|worktree/i);
    await assert.rejects(service.createRemoteWorktree(`${sessionId}-bad-base`, config, {
      branch: 'aj/invalid-base-test', rootPath: root, baseRef: 'missing-ref',
    }), /ref|revision|commit|base/i);
    console.log(JSON.stringify({ verified: true, branch: result.branch, workingDirectory: result.workingDirectory, sourceUnchanged: true }));
  } finally {
    for (const id of [sessionId, `${sessionId}-duplicate`, `${sessionId}-bad-base`]) service.disconnect(id);
    // The fixture and every checkout it owns were created by this test under mktemp.
    remote(`rm -rf -- ${quote(fixture)}`);
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });

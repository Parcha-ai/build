import assert from 'assert';
import { execFile, execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { buildRemoteWorktreeCommand, parseRemoteWorktreeResult } from '../src/main/services/remote-worktree';

const exec = promisify(execFile);
const fixture = mkdtempSync(path.join(os.tmpdir(), 'build-remote-worktree-'));
const repo = path.join(fixture, "source repo's directory");
mkdirSync(repo);
const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const command = (branch: string, rootPath = path.join(fixture, 'trees'), sessionId = '12345678-1234', baseRef?: string) =>
  buildRemoteWorktreeCommand(repo, { branch, rootPath, baseRef }, sessionId);
const run = (script: string, env = process.env) => execFileSync('bash', ['-c', script], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });

async function main() {
  git('init');
  git('config', 'user.email', 'worktree-test@example.invalid');
  git('config', 'user.name', 'Worktree Test');
  writeFileSync(path.join(repo, 'README'), 'baseline');
  git('add', 'README');
  git('commit', '-m', 'baseline');
  const originalHead = git('rev-parse', 'HEAD');
  const originalBranch = git('symbolic-ref', '--short', 'HEAD');
  writeFileSync(path.join(repo, 'README'), 'uncommitted source change');

  const result = parseRemoteWorktreeResult(run(command('aj/new-feature')));
  assert.equal(result.branch, 'aj/new-feature');
  assert.equal(result.repositoryPath, repo.replace(/^\/var\//, '/private/var/'));
  assert.equal(readFileSync(path.join(result.workingDirectory, 'README'), 'utf8'), 'baseline');
  assert.equal(git('symbolic-ref', '--short', 'HEAD'), originalBranch);
  assert.equal(readFileSync(path.join(repo, 'README'), 'utf8'), 'uncommitted source change');

  const unusedRoot = path.join(fixture, 'must-not-create');
  assert.throws(() => run(command('aj/new-feature', unusedRoot)), /branch already exists/);
  assert(!existsSync(unusedRoot));
  assert.throws(() => run(command('aj/invalid-base', unusedRoot, '12345678-invalid', 'missing-reference')));
  assert(!existsSync(unusedRoot));
  assert.throws(() => git('show-ref', '--verify', 'refs/heads/aj/invalid-base'));

  const hostileRoot = path.join(fixture, 'literal $(touch HACKED) root');
  const hostile = parseRemoteWorktreeResult(run(command("aj/quote'branch", hostileRoot)));
  assert.equal(hostile.branch, "aj/quote'branch");
  assert(!existsSync(path.join(repo, 'HACKED')) && !existsSync(path.resolve('HACKED')));
  assert(hostile.workingDirectory.includes('$(touch HACKED)'));

  const homeRoot = path.join(fixture, 'test-home');
  mkdirSync(homeRoot);
  const homeResult = parseRemoteWorktreeResult(run(command('aj/tilde', '~/work trees'), { ...process.env, HOME: homeRoot }));
  assert(homeResult.workingDirectory.includes('/test-home/work trees/'));

  const collision = path.join(fixture, 'collision-root', 'aj-collision-12345678-1234');
  mkdirSync(collision, { recursive: true });
  writeFileSync(path.join(collision, 'sentinel'), 'keep');
  assert.throws(() => run(command('aj/collision', path.dirname(collision))), /destination already exists/);
  assert.equal(readFileSync(path.join(collision, 'sentinel'), 'utf8'), 'keep');
  assert.throws(() => git('show-ref', '--verify', 'refs/heads/aj/collision'));

  for (const bad of ['@{-1}', '--help', 'bad\nbranch', '']) assert.throws(() => command(bad));
  assert.throws(() => command('aj/bad-base-option', unusedRoot, '12345678-1234', '--help'));
  assert.throws(() => run(command('bad..branch', unusedRoot)));
  assert(!existsSync(unusedRoot));

  const concurrent = await Promise.allSettled(['12345678-race-a', '12345678-race-b'].map(id => exec('bash', ['-c', command('aj/race', path.join(fixture, 'race'), id)])));
  assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(git('rev-parse', 'aj/race'), originalHead);
  assert.equal(git('symbolic-ref', '--short', 'HEAD'), originalBranch);
  console.log('Remote worktree commands passed: real Git creation, validation, quoting, tilde paths, collisions, concurrency, and source preservation.');
}

main().finally(() => rmSync(fixture, { recursive: true, force: true })).catch(error => { console.error(error); process.exitCode = 1; });

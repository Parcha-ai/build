/**
 * New-chat "New worktree": createLocalWorktreeCheckout makes a build/<id8>
 * branch worktree under ~/.claudette/worktrees/<hash>/wt-<id8>, from the chosen
 * base branch, and returns null for non-Git folders.
 *
 * Runs against a throwaway repo with HOME pointed at a temp dir.
 *   npx ts-node --transpile-only scripts/verify-chat-worktree.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'build-chat-worktree-'));
process.env.HOME = tmp;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

async function main() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createLocalWorktreeCheckout } = require('../src/main/services/session-factory') as typeof import('../src/main/services/session-factory');

  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'root');
  git(repo, 'branch', 'feature/x');
  git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'main only');

  const sessionId = 'abcdef12-3456-7890-abcd-ef1234567890';
  const checkout = await createLocalWorktreeCheckout({ repoPath: repo, baseBranch: 'feature/x', sessionId, branchPrefix: 'build/' });
  assert.ok(checkout, 'checkout created');
  assert.equal(checkout!.branch, 'build/abcdef12');
  assert.ok(checkout!.worktreePath.startsWith(path.join(tmp, '.claudette', 'worktrees')), checkout!.worktreePath);
  assert.ok(checkout!.worktreePath.endsWith('wt-abcdef12'));
  assert.equal(fs.realpathSync(checkout!.parentRepoPath), fs.realpathSync(repo));
  assert.equal(git(checkout!.worktreePath, 'symbolic-ref', '--short', 'HEAD'), 'build/abcdef12');
  assert.equal(git(checkout!.worktreePath, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'feature/x'), 'starts from the chosen base');
  assert.equal(git(repo, 'symbolic-ref', '--short', 'HEAD'), 'main', 'project folder stays on its branch');

  // From inside the worktree it still resolves to the main repo (no nesting).
  const nested = await createLocalWorktreeCheckout({ repoPath: checkout!.worktreePath, baseBranch: 'main', sessionId: '99999999-0000', branchPrefix: 'build/' });
  assert.equal(fs.realpathSync(nested!.parentRepoPath), fs.realpathSync(repo));

  const plain = path.join(tmp, 'plain');
  fs.mkdirSync(plain);
  assert.equal(await createLocalWorktreeCheckout({ repoPath: plain, baseBranch: 'main', sessionId }), null, 'non-Git folder');

  console.log('verify-chat-worktree: ok');
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => fs.rmSync(tmp, { recursive: true, force: true }));

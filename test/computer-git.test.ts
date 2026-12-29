import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ComputerGit } from '../src/main/services/agentrun/computer-git';
import { ComputerError, type ComputerExecResult } from '../src/main/services/agentrun/computer-client';

const identity = { name: 'Test Author', email: 'author@example.invalid' };
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'computer-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' };
  const run = (...args: string[]): ComputerExecResult => {
    const result = spawnSync('git', args, { encoding: 'utf8', cwd: root, env });
    if (result.error) throw result.error;
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status,
      signal: result.signal ?? undefined, timedOut: false, truncated: false };
  };
  assert.equal(run('init', '-b', 'main').exitCode, 0);
  const git = new ComputerGit({
    async exec([program, ...args], cwd) {
      assert.equal(program, 'git');
      assert.equal(cwd, '/workspace/repo');
      return run(...args);
    },
  });
  return { git, run, env, root, write: (name: string, data: string | Buffer) => writeFileSync(join(root, name), data) };
}

test('literal filenames, unborn HEAD, staged-only commit and one-commit identity', async t => {
  const { git, write } = fixture(t);
  const odd = "-' \n\t$(echo x)界\\";
  write(odd, 'first\n');
  write(':(glob)*', 'second\n');
  assert.equal((await git.getStatus()).current, 'main');
  assert.deepEqual(await git.getLog(), []);
  assert.equal(await git.getIdentity(), null);
  await git.stage([':(glob)*']);
  const before = await git.getStatus();
  assert.equal(before.files.find(f => f.path === ':(glob)*')?.staged, true);
  const file = before.files.find(f => f.path === odd);
  assert.ok(file?.untracked);
  assert.match(await git.getDiff(undefined, file), /\+first/);
  await git.unstage([':(glob)*']);
  await git.stage([odd]);
  await assert.rejects(git.commit('no identity'), /name.*email/i);
  const hash = await git.commit('initial $message\n\nbody', identity);
  assert.equal(await git.getIdentity(), null);
  const [commit] = await git.getLog();
  assert.equal(commit.hash, hash);
  assert.equal(commit.message, 'initial $message');
  assert.equal(commit.authorEmail, identity.email);
  assert.equal(commit.author, identity.name);
  assert.ok(Number.isFinite(commit.date.getTime()));
  assert.deepEqual(commit.parents, []);
  assert.match(await git.getDiff(hash), /\+first/);
  assert.deepEqual((await git.getStatus()).files.map(f => f.path), [':(glob)*']);
});

test('staged and unstaged edits, renames, branch changes, tracking and detached HEAD', async t => {
  const { git, write, run } = fixture(t);
  run('config', 'user.name', identity.name);
  run('config', 'user.email', identity.email);
  assert.deepEqual(await git.getIdentity(), identity);
  write('old name', 'original\n');
  await git.stage(['old name']);
  const parent = await git.commit('base');
  await git.createBranch('topic/$test');
  write('old name', 'staged\n');
  await git.stage(['old name']);
  write('old name', 'unstaged\n');
  const [change] = (await git.getStatus()).files;
  assert.ok(change.staged && change.unstaged);
  const diff = await git.getDiff(undefined, change);
  assert.match(diff, /\+staged/);
  assert.match(diff, /\+unstaged/);
  await git.commit('change');
  assert.deepEqual((await git.getLog(1)).map(c => c.parents), [[parent]]);
  run('restore', '--', 'old name');
  const renamed = ' new\nname ';
  assert.equal(run('mv', 'old name', renamed).exitCode, 0);
  const [rename] = (await git.getStatus()).files;
  assert.equal(rename.path, renamed);
  assert.equal(rename.originalPath, 'old name');
  assert.equal(rename.status, 'renamed');
  assert.match(await git.getDiff(undefined, rename), /rename from/);
  await git.unstage([renamed, 'old name']);
  assert.ok((await git.getStatus()).files.every(f => !f.staged));
  await git.stage([renamed, 'old name']);
  await git.commit('rename');
  run('branch', '--set-upstream-to=main');
  const status = await git.getStatus();
  assert.equal(status.tracking, 'main');
  assert.equal(status.ahead, 2);
  assert.equal(status.behind, 0);
  assert.equal((await git.getBranches()).find(b => b.current)?.name, 'topic/$test');
  await git.checkout('main');
  assert.equal((await git.getStatus()).current, 'main');
  run('switch', '--detach');
  assert.equal((await git.getStatus()).current, null);
});

test('environment identity is available without a git config file', async t => {
  const { git, env } = fixture(t);
  Object.assign(env, {
    GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email,
  });
  assert.deepEqual(await git.getIdentity(), identity);
});

test('binary files and large previews stay displayable', async t => {
  const { git, write } = fixture(t);
  write('binary', Buffer.from([0, 1, 2]));
  write('large', 'x'.repeat(300000));
  const [binary, large] = (await git.getStatus()).files;
  assert.match(await git.getDiff(undefined, binary), /binary files/i);
  const preview = await git.getDiff(undefined, large);
  assert.match(preview, /truncated/i);
  assert.ok(preview.length < 140000);
});

test('reject empty or escaping pathspecs, options, revision expressions and malformed identity', async t => {
  const { git } = fixture(t);
  for (const paths of [[], ['.'], ['/tmp'], ['x/../y'], [''], ['a\0b']]) {
    await assert.rejects(git.stage(paths));
    await assert.rejects(git.unstage(paths));
  }
  await assert.rejects(git.checkout('--discard-changes'));
  await assert.rejects(git.createBranch('@{-1}'));
  await assert.rejects(git.getDiff('--output=other'));
  await assert.rejects(git.commit('message', { ...identity, name: 'x\n<y>' }));
});

test('incomplete command results cannot look clean or successful', async () => {
  const result = { exitCode: 0, stdout: 'partial', stderr: '', timedOut: false, truncated: true, signal: '' };
  const git = new ComputerGit({ async exec() { return result; } });
  await assert.rejects(git.getStatus(), /truncated/i);
  await assert.rejects(git.getLog(), /truncated/i);
  await assert.rejects(git.getBranches(), /truncated/i);
  assert.match(await git.getDiff(), /truncated/i);
  result.truncated = false;
  result.timedOut = true;
  await assert.rejects(git.stage(['file']), /timed out/i);
  result.timedOut = false;
  result.signal = 'SIGTERM';
  await assert.rejects(git.getDiff(), /SIGTERM/);
});

test('missing checkout and missing exit status are explicit failures', async () => {
  const missing = new ComputerGit({ async exec() { throw new ComputerError('not_found', 'missing'); } });
  await assert.rejects(missing.getStatus(), /no Git checkout/i);
  const result: ComputerExecResult = { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository',
    timedOut: false, truncated: false };
  const git = new ComputerGit({ async exec() { return result; } });
  await assert.rejects(git.getStatus(), /no Git checkout/i);
  result.exitCode = null;
  result.stderr = '';
  await assert.rejects(git.getDiff(), /exit status/i);
  result.exitCode = 1;
  await assert.rejects(git.getDiff(undefined, {
    path: '--no-index', status: 'modified', additions: 0, deletions: 0,
  }), /failed/i);
});

test('a partial environment cannot silently replace the supplied chat identity', async t => {
  const { git, write, env } = fixture(t);
  env.GIT_AUTHOR_NAME = 'Another Name';
  write('--no-index', 'test\n');
  await git.stage(['--no-index']);
  assert.match(await git.getDiff(undefined, (await git.getStatus()).files[0]), /\+test/);
  assert.equal(await git.getIdentity(), null);
  await assert.rejects(git.commit('wrong author', identity), /override/i);
  assert.deepEqual(await git.getLog(), []);
});

test('a missing checkout cannot select a parent repository', async t => {
  const { git, env } = fixture(t);
  const root = env.HOME;
  assert.ok(root);
  const child = mkdtempSync(join(root, 'child-'));
  const nested = new ComputerGit({ async exec([program, ...args]) {
    const result = spawnSync(program, args, { encoding: 'utf8', cwd: child, env });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status, timedOut: false, truncated: false };
  } });
  await assert.rejects(nested.getStatus(), /no Git checkout/i);
  assert.equal((await git.getStatus()).current, 'main');
});

test('checkout tracks only the selected remote and never reuses a conflicting local branch', async t => {
  const { git, run } = fixture(t);
  assert.equal(run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'base').exitCode, 0);
  for (const remote of ['one', 'two']) {
    assert.equal(run('remote', 'add', remote, '.').exitCode, 0);
    assert.equal(run('update-ref', 'refs/remotes/' + remote + '/topic', 'HEAD').exitCode, 0);
  }
  assert.equal((await git.getBranches()).filter(b => b.name === 'topic').length, 2);
  await git.checkout('topic', 'two');
  assert.equal((await git.getStatus()).tracking, 'two/topic');
  await git.checkout('main');
  await assert.rejects(git.checkout('topic', 'one'));
  assert.equal((await git.getStatus()).current, 'main');
  await assert.rejects(git.checkout('other', 'one/../two'));
});

test('a lost hash lookup after a successful commit does not invite a second commit', async () => {
  const calls: string[][] = [];
  const git = new ComputerGit({ async exec(argv) {
    calls.push(argv);
    if (argv.includes('rev-parse')) throw new Error('connection lost');
    return { stdout: 'Test Author <author@example.invalid> 12345 +0000\n',
      stderr: '', exitCode: 0, timedOut: false, truncated: false };
  } });
  await assert.rejects(git.commit('test', identity), /commit created.*refresh/i);
  assert.equal(calls.filter(argv => argv.includes('commit')).length, 1);
});

async function pullFixture(t: TestContext) {
  const repo = fixture(t);
  const { run, write } = repo;
  const checked = (...args: string[]) => {
    const result = run(...args);
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (message: string) => {
    checked('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
    return checked('rev-parse', 'HEAD');
  };
  write('file', 'base\n');
  write('.gitignore', 'ignored\n');
  checked('add', 'file', '.gitignore');
  const base = commit('base');
  checked('switch', '-c', 'upstream');
  write('file', 'fetched\n');
  write('ignored', 'new tracked file\n');
  checked('add', '-f', 'file', 'ignored');
  const remote = commit('upstream');
  checked('switch', 'main');
  return { ...repo, checked, commit, base, remote };
}

test('pull integrates exactly the fetched commit and preserves an ahead branch', async t => {
  const { git, checked, base, remote } = await pullFixture(t);
  await git.assertCleanHead('main', base);
  // A subsequent fetch can move this ref before the panel integrates the result.
  checked('update-ref', 'refs/remotes/origin/main', base);
  checked('config', 'branch.main.mergeOptions', '--squash');
  await git.fastForward('main', base, remote);
  assert.equal(checked('rev-parse', 'HEAD'), remote);
  assert.equal(checked('show', 'HEAD:file'), 'fetched');
  await git.fastForward('main', remote, remote);
  await git.fastForward('main', remote, base);
  assert.equal(checked('rev-parse', 'HEAD'), remote);
  assert.equal(checked('status', '--porcelain'), '');
});

test('pull rejects changed branches, moved HEAD, invalid revisions and divergence', async t => {
  const { git, checked, commit, write, base, remote } = await pullFixture(t);
  checked('switch', '-c', 'other');
  await assert.rejects(git.fastForward('main', base, remote), /changed.*review/i);
  assert.equal(checked('rev-parse', 'HEAD'), base);
  checked('switch', 'main');
  await assert.rejects(git.fastForward('main', base, '--abort'), /invalid/i);
  write('local', 'mine\n');
  checked('add', 'local');
  const ahead = commit('local');
  await assert.rejects(git.fastForward('main', base, remote), /changed.*review/i);
  await assert.rejects(git.fastForward('main', ahead, remote), /diverged/i);
  assert.equal(checked('rev-parse', 'HEAD'), ahead);
  assert.equal(checked('status', '--porcelain'), '');
});

test('pull rejects untracked, modified or staged work before or after fetch', async t => {
  const { git, checked, write, root, base, remote } = await pullFixture(t);
  await git.assertCleanHead('main', base);
  checked('config', 'merge.autoStash', 'true');
  checked('config', 'status.showUntrackedFiles', 'no');
  for (const name of ['untracked', 'file']) {
    write(name, 'mine\n');
    await assert.rejects(git.assertCleanHead('main', base), /uncommitted/i);
    await assert.rejects(git.fastForward('main', base, remote), /uncommitted/i);
    assert.equal(readFileSync(join(root, name), 'utf8'), 'mine\n');
    if (name === 'untracked') unlinkSync(join(root, name));
  }
  checked('add', 'file');
  await assert.rejects(git.fastForward('main', base, remote), /uncommitted/i);
  assert.equal(checked('show', ':file'), 'mine');
  assert.equal(checked('rev-parse', 'HEAD'), base);
  assert.equal(checked('stash', 'list'), '');
});

test('pull will not overwrite an ignored file or integrate incomplete history', async t => {
  const { git, write, checked, root, base, remote } = await pullFixture(t);
  write('ignored', 'mine\n');
  await assert.rejects(git.fastForward('main', base, remote), /overwritten|ignored/i);
  assert.equal(readFileSync(join(root, 'ignored'), 'utf8'), 'mine\n');
  assert.equal(checked('rev-parse', 'HEAD'), base);
  write('.git/shallow', remote + '\n');
  await assert.rejects(git.fastForward('main', base, remote), /shallow/i);
  assert.equal(checked('rev-parse', 'HEAD'), base);
});

test('pull rechecks the checkout after ancestry verification', async t => {
  const { run, checked, write, base, remote } = await pullFixture(t);
  const git = new ComputerGit({ async exec([, ...args]) {
    const result = run(...args);
    if (args.includes('merge-base')) write('concurrent-edit', 'mine\n');
    return result;
  } });
  await assert.rejects(git.fastForward('main', base, remote), /uncommitted/i);
  assert.equal(checked('rev-parse', 'HEAD'), base);
});

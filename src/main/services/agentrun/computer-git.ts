import type { Branch, Commit, FileChange, GitIdentity, GitStatus } from '../../../shared/types';
import { ComputerError, type ComputerClient } from './computer-client';

const PREVIEW_LIMIT = 128 * 1024;
const invalidOutput = () => new Error('Invalid Git output from the sandbox.');
const missingCheckout = () => new Error('This sandbox has no Git checkout in /workspace/repo.');
const fullCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const pullOptions = ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false'];

function pathsFor(paths: string[]) {
  if (!Array.isArray(paths) || !paths.length || paths.some(path =>
    typeof path !== 'string' || /[\0\uFFFD]/.test(path) ||
    path.split('/').some(part => !part || part === '.' || part === '..' || part === '.git'))) {
    throw new Error('Expected a file path inside the checkout.');
  }
  return paths;
}

function records(output: string) {
  if (!output) return [];
  if (!output.endsWith('\0')) throw invalidOutput();
  return output.slice(0, -1).split('\0');
}

// Porcelain v2 -z has fixed metadata fields followed by an unquoted path.
// Rename records carry the old path in a separate NUL-delimited field.
function parseStatus(output: string): GitStatus {
  const rows = records(output);
  let current: string | null = null;
  let tracking: string | null = null;
  let ahead = 0, behind = 0;
  const files: FileChange[] = [];
  if (!rows.some(row => row.startsWith('# branch.head '))) throw invalidOutput();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.startsWith('# ')) {
      if (row.startsWith('# branch.head ')) {
        const head = row.slice('# branch.head '.length);
        current = head === '(detached)' ? null : head;
      }
      if (row.startsWith('# branch.upstream ')) tracking = row.slice('# branch.upstream '.length);
      const counts = /^# branch\.ab \+(\d+) -(\d+)$/.exec(row);
      if (counts) { ahead = Number(counts[1]); behind = Number(counts[2]); }
      continue;
    }
    const kind = row[0];
    const untracked = kind === '?';
    const count = untracked ? 1 : kind === '1' ? 8 : kind === '2' ? 9 : kind === 'u' ? 10 : 0;
    if (!count) throw invalidOutput();
    const fields = row.split(' ', count);
    const path = row.slice(fields.join(' ').length + 1);
    const originalPath = kind === '2' ? rows[++i] : undefined;
    if (!path || (kind === '2' && !originalPath)) throw invalidOutput();
    const xy = untracked ? '.A' : fields[1];
    const status = kind === '2' ? 'renamed' : xy.includes('A') ? 'added' : xy.includes('D') ? 'deleted' : 'modified';
    files.push({ path, originalPath, status, additions: 0, deletions: 0, untracked,
      staged: kind !== 'u' && xy[0] !== '.', unstaged: kind === 'u' || xy[1] !== '.' });
  }
  return { current, tracking, files, ahead, behind };
}

export class ComputerGit {
  constructor(private readonly client: Pick<ComputerClient, 'exec'>) {}

  private async run(args: string[], options: { diff?: boolean; allow?: number } = {}) {
    const result = await this.client.exec([
      // Never discover a parent repository if the checkout is missing.
      'git', '--git-dir=.git', '--work-tree=.', '--no-pager', '--literal-pathspecs', '--no-optional-locks',
      '-c', 'user.useConfigOnly=true', ...args,
    ], '/workspace/repo').catch(error => {
      if (error instanceof ComputerError && error.code === 'not_found') throw missingCheckout();
      throw error;
    });
    if (result.timedOut) throw new Error('Sandbox Git timed out. Refresh before retrying.');
    if (result.signal) throw new Error('Sandbox Git stopped with ' + result.signal + '. Refresh before retrying.');
    if (result.exitCode === null) throw new Error('Sandbox Git returned no exit status. Refresh before retrying.');
    if (result.truncated && !options.diff) throw new Error('Sandbox Git output was truncated. Refresh before retrying.');
    if (result.exitCode === 128 && /not a git repository/i.test(result.stderr)) throw missingCheckout();
    if (result.exitCode !== 0 && result.exitCode !== options.allow) {
      throw new Error(result.stderr.trim() || result.stdout.trim() || 'Sandbox Git failed.');
    }
    return result;
  }

  async getStatus() {
    return parseStatus((await this.run(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'])).stdout);
  }

  async assertCleanHead(branch: string, commit: string): Promise<void> {
    if (typeof commit !== 'string' || !fullCommit.test(commit)) throw new Error('Invalid commit hash.');
    // Compare branch, object ID and changes from the same status snapshot.
    const { stdout } = await this.run([...pullOptions, 'status', '--porcelain=v2', '--branch', '-z',
      '--untracked-files=all', '--ignore-submodules=none']);
    const status = parseStatus(stdout);
    if (!status.current || status.current !== branch || !records(stdout).includes('# branch.oid ' + commit)) {
      throw new Error('The checkout changed. Review its branch and commit again.');
    }
    if (status.files.length) throw new Error('The checkout has uncommitted changes. Commit or move them before pulling.');
  }

  async fastForward(branch: string, commit: string, remoteCommit: string): Promise<void> {
    if (typeof remoteCommit !== 'string' || !fullCommit.test(remoteCommit)) throw new Error('Invalid remote commit hash.');
    await this.assertCleanHead(branch, commit);
    if (commit === remoteCommit) return;
    const ancestor = async (from: string, to: string) =>
      (await this.run([...pullOptions, 'merge-base', '--is-ancestor', from, to], { allow: 1 })).exitCode === 0;
    if (!await ancestor(commit, remoteCommit)) {
      if (await ancestor(remoteCommit, commit)) return; // The sandbox is already ahead.
      const shallow = await this.run([...pullOptions, 'rev-parse', '--is-shallow-repository']);
      if (shallow.stdout.trim() === 'true') throw new Error('Cannot verify a fast-forward with shallow history. More history is needed.');
      throw new Error('The branches have diverged. Resolve the differences before pulling.');
    }
    // The agent can edit or switch branches while the network calls are in flight.
    // Pin the fetched object instead of resolving a mutable remote ref.
    await this.assertCleanHead(branch, commit);
    await this.run([...pullOptions, 'merge', '--ff-only', '--no-squash', '--no-autostash',
      '--no-overwrite-ignore', '--quiet', '--', remoteCommit]);
  }

  async getLog(limit = 50): Promise<Commit[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid Git history limit.');
    if ((await this.run(['rev-parse', '--verify', '--quiet', 'HEAD'], { allow: 1 })).exitCode === 1) return [];
    const { stdout } = await this.run(['log', '-z', '--no-show-signature', '--max-count=' + Math.min(limit, 200),
      '--format=%H%x00%an%x00%ae%x00%aI%x00%P%x00%s']);
    const fields = records(stdout);
    if (fields.length % 6) throw invalidOutput();
    const commits: Commit[] = [];
    for (let i = 0; i < fields.length; i += 6) {
      const [hash, author, authorEmail, date, parents, message] = fields.slice(i, i + 6);
      commits.push({ hash, author, authorEmail, date: new Date(date), parents: parents ? parents.split(' ') : [], message });
    }
    return commits;
  }

  async getBranches(): Promise<Branch[]> {
    const { stdout } = await this.run(['for-each-ref', '--format=%(HEAD)%00%(refname)%00%(objectname)%00%(symref)',
      'refs/heads/', 'refs/remotes/']);
    const branches: Branch[] = [];
    for (const row of stdout.split('\n')) {
      if (!row) continue;
      const [head, ref, commit, symref] = row.split('\0');
      if (symref) continue;
      const match = /^refs\/(?:heads|remotes\/([^/]+))\/(.+)$/.exec(ref);
      if (!match || !commit) throw invalidOutput();
      branches.push({ name: match[2], remote: match[1], current: head === '*', commit });
    }
    return branches;
  }

  async checkout(branch: string, remote?: string) { await this.switchBranch(branch, false, remote); }
  async createBranch(branch: string) { await this.switchBranch(branch, true); }

  private async switchBranch(branch: string, create: boolean, remote?: string) {
    if (typeof branch !== 'string' || !branch || branch.startsWith('-') || branch === 'HEAD' || branch === '@') {
      throw new Error('Invalid branch name.');
    }
    await this.run(['check-ref-format', 'refs/heads/' + branch]);
    if (remote !== undefined) {
      if (typeof remote !== 'string' || !remote || remote.includes('/')) throw new Error('Invalid remote name.');
      const ref = 'refs/remotes/' + remote + '/' + branch;
      await this.run(['check-ref-format', ref]);
      // Never guess between matching names or overwrite a local branch.
      await this.run(['switch', '--track', '-c', branch, '--', ref]);
      return;
    }
    await this.run(['switch', ...(create ? ['-c'] : ['--no-guess', '--']), branch]);
  }

  async stage(paths: string[]) { await this.run(['add', '--', ...pathsFor(paths)]); }
  async unstage(paths: string[]) { await this.run(['reset', '-q', '--', ...pathsFor(paths)]); }

  async getIdentity(): Promise<GitIdentity | null> {
    return this.resolveIdentity([]);
  }

  private async resolveIdentity(config: string[], expected?: GitIdentity): Promise<GitIdentity | null> {
    // Git resolves both the sandbox environment and its config. useConfigOnly
    // prevents an inferred machine login from looking like a configured user.
    let author: GitIdentity | null = null;
    for (const key of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
      const result = await this.run([...config, 'var', key], { allow: 128 });
      if (result.exitCode === 128) return null;
      const match = /^(.+) <([^<>]+)> \d+ [+-]\d{4}$/.exec(result.stdout.trim());
      if (!match) throw invalidOutput();
      // GIT_AUTHOR_* and GIT_COMMITTER_* take precedence over -c.
      if (expected && (match[1] !== expected.name.trim() || match[2] !== expected.email)) {
        throw new Error('The sandbox would override this name or email. Check its Git identity before committing.');
      }
      if (key === 'GIT_AUTHOR_IDENT') author = { name: match[1], email: match[2] };
    }
    return author;
  }

  async commit(message: string, identity?: GitIdentity): Promise<string> {
    if (typeof message !== 'string' || !message.trim()) throw new Error('Enter a commit message.');
    const config: string[] = [];
    if (identity !== undefined) {
      if (typeof identity?.name !== 'string' || !identity.name.trim() || /[<>\r\n\0]/.test(identity.name) ||
          typeof identity.email !== 'string' || !/^[^<>@\s\0]+@[^<>@\s\0]+$/.test(identity.email)) {
        throw new Error('Enter a valid name and email.');
      }
      config.push('-c', 'user.name=' + identity.name.trim(), '-c', 'user.email=' + identity.email);
    }
    if (!await this.resolveIdentity(config, identity)) {
      throw new Error('This sandbox needs a name and email to commit.');
    }
    await this.run([...config, 'commit', '-q', '-m', message]);
    try {
      return (await this.run(['rev-parse', '--verify', 'HEAD'])).stdout.trim();
    } catch {
      throw new Error('Commit created. Refresh history to see its hash.');
    }
  }

  async getDiff(hash?: string, file?: FileChange): Promise<string> {
    const flags = ['--no-color', '--no-ext-diff', '--no-textconv'];
    const paths = file ? pathsFor(file.originalPath ? [file.path, file.originalPath] : [file.path]) : [];
    const commands: string[][] = [];
    if (hash !== undefined) {
      if (typeof hash !== 'string' || !fullCommit.test(hash)) throw new Error('Invalid commit hash.');
      commands.push(['show', '--format=', '--root', ...flags, hash, '--', ...paths]);
    } else if (file?.untracked) {
      // --no-index reads the filesystem directly. Verify a path from the
      // renderer is still an untracked file in this checkout first.
      const found = await this.run(['ls-files', '--others', '--exclude-standard', '-z', '--', file.path]);
      if (found.stdout !== file.path + '\0') throw new Error('This file changed. Refresh Git.');
      commands.push(['diff', '--no-index', ...flags, '--', '/dev/null', './' + file.path]);
    } else {
      commands.push(['diff', '--cached', ...flags, '--', ...paths], ['diff', ...flags, '--', ...paths]);
    }
    let preview = '';
    for (const args of commands) {
      const result = await this.run(args, { diff: true, allow: args[1] === '--no-index' ? 1 : undefined });
      preview += result.stdout;
      if (result.truncated || preview.length > PREVIEW_LIMIT) {
        return preview.slice(0, PREVIEW_LIMIT) + '\n… Diff preview truncated.';
      }
    }
    return preview;
  }
}

import type { RemoteWorktreeConfig } from '../../shared/types';

export interface RemoteWorktreeResult {
  repositoryPath: string;
  workingDirectory: string;
  branch: string;
}

const RESULT_MARKER = '__BUILD_REMOTE_WORKTREE_RESULT__';
const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

export function validateRemoteWorktreeConfig(sourcePath: string, config: RemoteWorktreeConfig, sessionId: string): void {
  const safeText = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && !/[\0\r\n]/.test(value);
  for (const [label, value] of [['Repository path', sourcePath], ['Worktree root', config?.rootPath]] as const) {
    if (!safeText(value) || !(value.startsWith('/') || value === '~' || value.startsWith('~/'))) {
      throw new Error(`${label} must be an absolute path or start with ~/.`);
    }
  }
  if (!safeText(config.branch) || config.branch.startsWith('-') || config.branch.includes('@{')) {
    throw new Error('Enter a literal Git branch name, not a checkout expression or option.');
  }
  if (config.baseRef !== undefined && (!safeText(config.baseRef) || config.baseRef.startsWith('-'))) {
    throw new Error('Base reference must be a Git revision, not an option.');
  }
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(sessionId)) throw new Error('Invalid worktree session identifier.');
}

/** All user values remain shell data. No user-maintained script or eval is used. */
export function buildRemoteWorktreeCommand(sourcePath: string, config: RemoteWorktreeConfig, sessionId: string): string {
  validateRemoteWorktreeConfig(sourcePath, config, sessionId);
  const slug = config.branch.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'branch';
  return `set -eu
build_repo=${quote(sourcePath)}
build_root=${quote(config.rootPath)}
build_branch=${quote(config.branch)}
build_base=${quote(config.baseRef || 'HEAD')}
case "$build_repo" in '~') build_repo="$HOME" ;; '~/'*) build_repo="$HOME/\${build_repo#??}" ;; esac
case "$build_root" in '~') build_root="$HOME" ;; '~/'*) build_root="$HOME/\${build_root#??}" ;; esac
build_repo=$(cd -- "$build_repo" && pwd -P)
build_repo=$(git -C "$build_repo" rev-parse --show-toplevel)
build_checked_branch=$(git check-ref-format --branch "$build_branch")
test "$build_checked_branch" = "$build_branch" || { echo 'Branch must be a literal name' >&2; exit 1; }
if git -C "$build_repo" show-ref --verify --quiet "refs/heads/$build_branch"; then
  echo 'The branch already exists; choose a new branch name.' >&2; exit 1
else
  build_ref_status=$?
  test "$build_ref_status" = 1 || exit "$build_ref_status"
fi
build_commit=$(git -C "$build_repo" rev-parse --verify --end-of-options "$build_base^{commit}")
mkdir -p -- "$build_root"
build_root=$(cd -- "$build_root" && pwd -P)
build_target="$build_root/${slug}-${sessionId}"
if test -e "$build_target" || test -L "$build_target"; then
  echo 'Worktree destination already exists; no files were changed.' >&2; exit 1
fi
git -C "$build_repo" worktree add -b "$build_branch" -- "$build_target" "$build_commit"
build_actual_branch=$(git -C "$build_target" symbolic-ref --short HEAD)
test "$build_actual_branch" = "$build_branch"
printf '\\n${RESULT_MARKER}\\n%s\\n%s\\n%s\\n' "$build_repo" "$build_target" "$build_actual_branch"
`;
}

export function parseRemoteWorktreeResult(stdout: string): RemoteWorktreeResult {
  const offset = stdout.lastIndexOf(`\n${RESULT_MARKER}\n`);
  if (offset < 0) throw new Error('Git did not confirm worktree creation. Check the remote repository before retrying.');
  const fields = stdout.slice(offset + RESULT_MARKER.length + 2).trimEnd().split('\n');
  if (fields.length !== 3 || !fields[0].startsWith('/') || !fields[1].startsWith('/') || !fields[2]) {
    throw new Error('Invalid remote worktree result. Check the remote repository before retrying.');
  }
  return { repositoryPath: fields[0], workingDirectory: fields[1], branch: fields[2] };
}

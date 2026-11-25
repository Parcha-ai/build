import type {
  BoardPullRequest,
  BoardPullRequestState,
  PullRequestCheckState,
  PullRequestLifecycle,
  PullRequestStatus,
} from '../types';

interface RawStatusCheck {
  status?: unknown;
  conclusion?: unknown;
  state?: unknown;
}

interface RawPullRequest {
  number?: unknown;
  url?: unknown;
  title?: unknown;
  isDraft?: unknown;
  reviewDecision?: unknown;
  mergeStateStatus?: unknown;
  mergeable?: unknown;
  statusCheckRollup?: unknown;
  updatedAt?: unknown;
}

const FAILURE_CONCLUSIONS = new Set([
  'ACTION_REQUIRED',
  'CANCELLED',
  'FAILURE',
  'STARTUP_FAILURE',
  'STALE',
  'TIMED_OUT',
]);

const BLOCKING_MERGE_STATES = new Set(['BEHIND', 'DIRTY']);

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function classifyPullRequestChecks(value: unknown): PullRequestCheckState {
  if (!Array.isArray(value) || value.length === 0) return 'none';

  let hasPending = false;
  for (const rawCheck of value) {
    if (!rawCheck || typeof rawCheck !== 'object') continue;
    const check = rawCheck as RawStatusCheck;
    const status = asString(check.status)?.toUpperCase();
    const conclusion = asString(check.conclusion)?.toUpperCase();
    const state = asString(check.state)?.toUpperCase();

    if (state === 'FAILURE' || state === 'ERROR' || (conclusion && FAILURE_CONCLUSIONS.has(conclusion))) {
      return 'failing';
    }
    if (
      state === 'PENDING'
      || state === 'EXPECTED'
      || (status && status !== 'COMPLETED')
      || (status === 'COMPLETED' && !conclusion)
    ) {
      hasPending = true;
    }
  }

  return hasPending ? 'pending' : 'passing';
}

export function classifyPullRequestLifecycle(
  raw: RawPullRequest,
  checks = classifyPullRequestChecks(raw.statusCheckRollup),
): PullRequestLifecycle {
  if (raw.isDraft === true) return 'draft';

  const reviewDecision = asString(raw.reviewDecision)?.toUpperCase();
  const mergeStateStatus = asString(raw.mergeStateStatus)?.toUpperCase();
  const mergeable = asString(raw.mergeable)?.toUpperCase();
  const isBlocked = checks === 'pending'
    || checks === 'failing'
    || reviewDecision === 'CHANGES_REQUESTED'
    || (mergeStateStatus ? BLOCKING_MERGE_STATES.has(mergeStateStatus) : false)
    || mergeStateStatus === 'UNKNOWN'
    || mergeable === 'CONFLICTING'
    || mergeable === 'UNKNOWN';

  return isBlocked ? 'iterating' : 'ready';
}

export function parsePullRequestStatus(output: string): PullRequestStatus | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }

  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const raw = parsed[0] as RawPullRequest;
  if (
    typeof raw?.number !== 'number'
    || typeof raw.url !== 'string'
    || typeof raw.title !== 'string'
  ) {
    return null;
  }

  const checks = classifyPullRequestChecks(raw.statusCheckRollup);
  return {
    number: raw.number,
    url: raw.url,
    title: raw.title,
    lifecycle: classifyPullRequestLifecycle(raw, checks),
    checks,
    ...(asString(raw.reviewDecision) ? { reviewDecision: asString(raw.reviewDecision) } : {}),
    ...(asString(raw.mergeStateStatus) ? { mergeStateStatus: asString(raw.mergeStateStatus) } : {}),
    ...(asString(raw.mergeable) ? { mergeable: asString(raw.mergeable) } : {}),
    ...(asString(raw.updatedAt) ? { updatedAt: asString(raw.updatedAt) } : {}),
  };
}

/**
 * Parse `gh pr list --state all --json ...,state,mergedAt,closedAt` output.
 * gh lists newest first, so the first well-formed row is the branch's
 * current PR (a reused branch name resolves to its most recent PR).
 */
export function parseBoardPullRequest(output: string): BoardPullRequest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const raw = parsed[0] as RawPullRequest & { state?: unknown; mergedAt?: unknown; closedAt?: unknown; headRefName?: unknown };
  const base = parsePullRequestStatus(JSON.stringify([raw]));
  if (!base) return null;
  const rawState = asString(raw.state)?.toUpperCase();
  const state: BoardPullRequestState = rawState === 'MERGED' || rawState === 'CLOSED' ? rawState : 'OPEN';
  return {
    ...base,
    state,
    isDraft: raw.isDraft === true,
    ...(asString(raw.mergedAt) ? { mergedAt: asString(raw.mergedAt) } : {}),
    ...(asString(raw.closedAt) ? { closedAt: asString(raw.closedAt) } : {}),
    ...(asString(raw.headRefName) ? { headRefName: asString(raw.headRefName) } : {}),
  };
}

export function normalizeGitHubRepository(remoteUrl: string): string | null {
  const value = remoteUrl.trim().replace(/\/+$/, '').replace(/\.git$/, '');
  if (!value) return null;

  const scpMatch = value.includes('://')
    ? null
    : value.match(/^(?:[^@]+@)?([^:]+):(.+\/.+)$/);
  if (scpMatch) {
    const [, host, repoPath] = scpMatch;
    return host === 'github.com' ? repoPath : `${host}/${repoPath}`;
  }

  try {
    const parsed = new URL(value.includes('://') ? value : `https://${value}`);
    const repoPath = parsed.pathname.replace(/^\//, '');
    if (repoPath.split('/').length < 2) return null;
    return parsed.hostname === 'github.com' ? repoPath : `${parsed.hostname}/${repoPath}`;
  } catch {
    return null;
  }
}

const PULL_REQUEST_URL_RE = /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/g;

/**
 * The PR a chat is actually working on, read from its own transcript: the last
 * github.com/<repository>/pull/<n> URL that names this repository. A chat's
 * stored branch goes stale (imported Codex threads record the branch the
 * thread STARTED on, and agents switch branches mid-chat), so the PR the agent
 * itself linked is the better signal. Other repositories' URLs are ignored.
 */
export function latestReferencedPullRequest(text: string, repository: string | null | undefined): number | null {
  if (!text || !repository) return null;
  const want = repository.toLowerCase().replace(/^github\.com\//, '');
  let latest: number | null = null;
  for (const match of text.matchAll(PULL_REQUEST_URL_RE)) {
    if (`${match[1]}/${match[2]}`.toLowerCase() === want) latest = Number(match[3]);
  }
  return latest;
}

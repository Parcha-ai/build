import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isCheckoutBranch } from '../../../shared/agentrun-branch';
import type { AgentRunSessionConfig, GitReview, OwnerGitAction, OwnerGitResult } from '../../../shared/types';
import type { WorkspaceHost } from '../hosts/workspace-host';
import { AgentRunApiError, AgentRunClient } from './agentrun-client';
import type { ComputerGit } from './computer-git';

// Repository transfers can outlast the normal interactive request deadline.
const transfer = { timeoutMs: 180_000 };
const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
function snapshot(value: GitReview): GitReview {
  if (typeof value?.repo !== 'string' || !/^[\w-]+\/[\w.-]+$/.test(value.repo) ||
      !isCheckoutBranch(value.branch) || !sha(value.commit)) {
    throw new Error('Invalid checkout response. Review the branch and commit again.');
  }
  return { repo: value.repo, branch: value.branch, commit: value.commit };
}

function matches(a: GitReview, b: GitReview) {
  return a.repo === b?.repo && a.branch === b.branch && a.commit === b.commit;
}

function expected(review: GitReview) {
  return { expected_branch: review.branch, expected_commit: review.commit };
}

const messages: Record<string, string> = {
  unauthenticated: 'Sign in as the server owner to use Git.',
  forbidden: 'Check owner permissions, request origin and run restrictions.',
  computer_not_live: 'Wake the sandbox before continuing.',
  git_checkout_invalid: 'Check the repository binding and active branch in this sandbox checkout.',
  github_not_connected: 'Connect GitHub to use this repository.',
  github_not_installed: 'Install the GitHub App for this repository.',
  git_default_branch: 'Confirm the push to the default branch.',
  git_protected_branch: 'Branch protection rules refused this push. Use an allowed branch.',
  git_non_fast_forward: 'Pull and integrate the remote changes, then review again.',
  precondition_failed: 'The checkout changed. Review its branch and commit again.',
  payload_too_large: 'The Git transfer exceeds the 32 MiB limit.',
  input_invalid: 'Invalid Git request. Check the branch and commit.',
  github_failed: 'GitHub could not complete the operation. Check repository access.',
  git_push_unknown: 'Push result unknown. Check the remote before retrying.',
};

function refusal(code: string, pending?: GitReview, message?: string): OwnerGitResult {
  return { kind: 'error', code, message: message ?? (Object.hasOwn(messages, code) ? messages[code] : 'Git operation failed.'),
    ...(pending ? { pending } : {}) };
}

function failure(error: unknown, pushing: boolean, pending?: GitReview): OwnerGitResult {
  if (error instanceof AgentRunApiError) {
    const code = error.status === 412 ? 'precondition_failed' : error.code;
    if (code === 'github_permission_missing') {
      const permission = /Workflows write/i.test(error.message)
        ? error.message + ' Use a separately authorised workflow to publish these files.'
        : 'The GitHub App needs Contents ' + (pushing ? 'write' : 'read') + ' on this repository.';
      return refusal(code, pending, permission);
    }
    return refusal(code, pending);
  }
  const message = error instanceof Error && !(error instanceof TypeError) ? error.message : 'Check your connection to AgentRun.';
  return refusal('git_failed', pending, message);
}

function readPending(file: string): GitReview | undefined {
  try {
    return snapshot(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('Cannot read the last push. Check the remote before continuing.');
  }
}

async function fetchTip(client: AgentRunClient, path: string, head: GitReview): Promise<string> {
  const result = await client.request<GitReview & { remote_commit: string }>('POST', path + '/fetch', expected(head), transfer);
  if (!matches(head, result) || !sha(result.remote_commit)) throw new Error('Could not verify the fetched branch and commit.');
  return result.remote_commit;
}

/** Reviews live in the main process. Only an unanswered write must survive an app restart. */
export class OwnerGit {
  private readonly reviews = new Map<string, { head: GitReview; confirmDefault: boolean }>();
  private readonly busy = new Set<string>();

  constructor(private readonly directory: () => string) {}

  async execute(config: AgentRunSessionConfig, client: AgentRunClient, host: Pick<WorkspaceHost, 'state' | 'wake'>,
    git: ComputerGit, action: OwnerGitAction): Promise<OwnerGitResult> {
    const { serverId, runId } = config;
    if (!runId || runId === '.' || runId === '..' || /[/\\?#\0]/.test(runId)) return refusal('input_invalid');
    const path = '/runs/' + encodeURIComponent(runId) + '/git';
    const key = createHash('sha256').update(JSON.stringify([serverId, runId])).digest('hex');
    const file = join(this.directory(), 'agentrun-git', key + '.json');
    const passive = action.kind === 'access';
    if (!passive && this.busy.has(key)) return refusal('busy', undefined, 'Another Git operation is in progress.');
    if (!passive) this.busy.add(key);
    let pending: GitReview | undefined;
    try {
      // Recheck on every action. A cached capability or a bearer is insufficient.
      if (!await client.hasOwnerGit()) {
        this.reviews.delete(key);
        return passive ? { kind: 'access', enabled: false } : refusal('unauthenticated');
      }
      pending = readPending(file);
      if (passive) return { kind: 'access', enabled: true, ...(pending ? { pending } : {}) };
      const reviewed = this.reviews.get(key);
      this.reviews.delete(key);
      if (pending && action.kind !== 'check') return refusal('git_push_unknown', pending);
      if (action.kind === 'push') {
        if (!reviewed || !matches(reviewed.head, action.review) || reviewed.confirmDefault !== (action.confirmDefault === true)) {
          return refusal('precondition_failed');
        }
        const { head, confirmDefault } = reviewed;
        // Persist before dispatch. Neither a process crash nor an HTTP timeout permits a replay.
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, JSON.stringify(head), { flag: 'wx', mode: 0o600, flush: true });
        try {
          const result = await client.request<GitReview>('POST', path + '/push', {
            ...expected(head), ...(confirmDefault ? { allow_default_branch: true } : {}),
          }, transfer);
          if (!matches(head, result)) return refusal('git_push_unknown', head);
        } catch (error) {
          if (!(error instanceof AgentRunApiError) || error.code === 'git_push_unknown' ||
              (error.status >= 500 && error.code !== 'github_failed') || error.status === 408) {
            return refusal('git_push_unknown', head);
          }
          unlinkSync(file);
          if (error.status === 409 && error.code === 'git_default_branch' && !confirmDefault) {
            this.reviews.set(key, { head, confirmDefault: true });
          }
          return failure(error, true);
        }
        unlinkSync(file);
        return { kind: 'done', message: 'Pushed ' + head.commit + ' to ' + head.branch + '.' };
      }

      if (action.kind === 'pull') {
        const state = await host.state();
        if (state.kind === 'asleep' && state.canWake) await host.wake();
        else if (state.kind !== 'ready') return refusal('computer_not_live');
      }
      const head = snapshot(await client.request<GitReview>('GET', path + '/status', undefined, transfer));
      if (config.repo && head.repo.toLowerCase() !== config.repo.toLowerCase()) {
        return refusal('git_checkout_invalid', pending, 'The sandbox checkout does not match this chat’s repository.');
      }
      if (action.kind === 'review') {
        this.reviews.set(key, { head, confirmDefault: false });
        return { kind: 'review', review: { ...head } };
      }
      if (action.kind === 'check') {
        const attempted = pending ?? action.review;
        if (!attempted || attempted.repo !== head.repo || attempted.branch !== head.branch) {
          return refusal('git_checkout_invalid', pending, 'Switch back to the attempted branch to check the remote.');
        }
        const tip = await fetchTip(client, path, head);
        if (pending) unlinkSync(file);
        return { kind: 'done', message: tip === attempted.commit
          ? 'The remote already matches the reviewed commit.'
          : 'Remote tip is ' + tip + '. Review the branch and commit again before pushing.' };
      }
      if (action.kind !== 'pull') return refusal('input_invalid');
      await git.assertCleanHead(head.branch, head.commit);
      const tip = await fetchTip(client, path, head);
      await git.fastForward(head.branch, head.commit, tip);
      return { kind: 'done', message: 'Up to date with origin/' + head.branch + '.' };
    } catch (error) {
      if (passive) {
        this.reviews.delete(key);
        return { kind: 'access', enabled: false };
      }
      return failure(error, false, pending);
    } finally {
      if (!passive) this.busy.delete(key);
    }
  }
}

import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Upload } from 'lucide-react';
import type { GitReview, OwnerGitAction, OwnerGitResult } from '../../../shared/types';

interface SyncState {
  review?: GitReview;
  confirmDefault?: boolean;
  pending?: GitReview;
  message?: string;
  failed?: boolean;
}

// A review is a snapshot. Only the default-branch refusal can keep it open.
// No response, including a changed checkout, can submit a second request.
export function ownerGitTransition(action: OwnerGitAction, result: OwnerGitResult): SyncState {
  if (result.kind === 'review') return { review: result.review };
  if (result.kind === 'done') return { message: result.message };
  if (result.kind !== 'error') return {};
  const failure = { failed: true, message: result.message };
  if (result.pending) return { ...failure, pending: result.pending };
  if (action.kind === 'push') {
    if (result.code === 'git_push_unknown') return { ...failure, pending: action.review };
    if (result.code === 'git_default_branch' && !action.confirmDefault) {
      return { review: action.review, confirmDefault: true };
    }
  }
  return failure;
}

const button = 'inline-flex items-center gap-1.5 rounded border border-line px-2 py-1 text-fg-2 hover:bg-white/5 disabled:opacity-50';

function Target({ review }: { review: GitReview }) {
  return (
    <div className="break-all font-mono text-fg-2">
      <div>{review.repo} · {review.branch}</div>
      <div className="select-text text-[11px]">{review.commit}</div>
    </div>
  );
}

export function PushReview({ review, confirmDefault, onConfirm, onCancel }: {
  review: GitReview;
  confirmDefault: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="space-y-2">
      {confirmDefault
        ? <p className="text-amber">This is the default branch. Push this commit to it?</p>
        : <p>Review the branch and commit before pushing.</p>}
      <Target review={review} />
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button} onClick={onCancel}>Cancel</button>
        <button type="button" className={button} onClick={onConfirm}>
          {confirmDefault ? 'Push to default branch' : 'Confirm push'}
        </button>
      </div>
    </div>
  );
}

export function OwnerGitControls({ sessionId, queryKey, busy, setBusy, refresh }: {
  sessionId: string;
  queryKey: string[];
  busy: boolean;
  setBusy: (busy: boolean) => void;
  refresh: () => Promise<void>;
}) {
  const client = useQueryClient();
  const [state, setState] = useState<SyncState>({});
  const accessKey = [...queryKey, 'owner-access'];
  const access = useQuery({
    queryKey: accessKey,
    queryFn: () => window.electronAPI.git.owner(sessionId, { kind: 'access' }),
    staleTime: 0, gcTime: 0, retry: false, refetchOnMount: 'always',
  });
  const grant = !access.isError && access.data?.kind === 'access' ? access.data : undefined;
  const pending = state.pending ?? grant?.pending;
  const review = state.review;

  // A later sign-in must not bring a previous owner's confirmation back.
  useEffect(() => {
    if (review && !grant?.enabled) setState({});
  }, [review, grant?.enabled]);

  const submit = async (action: OwnerGitAction) => {
    if (!grant?.enabled || busy) return;
    setBusy(true);
    try {
      // Keep owner writes outside query retries and session materialisation.
      const result = await window.electronAPI.git.owner(sessionId, action);
      const next = ownerGitTransition(action, result);
      if (result.kind === 'error') {
        if (action.kind === 'check' && !next.pending) next.pending = pending;
        if (result.code === 'unauthenticated' || result.code === 'forbidden') {
          client.setQueryData(accessKey, { kind: 'access', enabled: false });
        }
      }
      setState(next);
      if (result.kind === 'done') await refresh().catch(() => undefined);
    } catch {
      // An IPC failure can also lose the answer to an accepted push.
      setState({
        failed: true, pending: action.kind === 'push' ? action.review : pending,
        message: action.kind === 'push' ? 'Push result unknown. Check the remote before retrying.' : 'Connection lost. Check the workspace.',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <fieldset disabled={busy} className="min-w-0 space-y-2 border-b border-line px-3 py-2 text-xs text-fg-3">
      {!grant?.enabled ? (
        <p className="text-fg-4">Pull and push are unavailable. This run has no protected GitHub credential.</p>
      ) : pending ? (
        <>
          <p>Check the remote before another push.</p>
          <Target review={pending} />
          <button type="button" className={button} onClick={() => submit({ kind: 'check', review: pending })}>Check remote</button>
        </>
      ) : review ? (
        <PushReview review={review} confirmDefault={!!state.confirmDefault}
          onCancel={() => setState({})}
          onConfirm={() => submit({ kind: 'push', review, ...(state.confirmDefault ? { confirmDefault: true } : {}) })} />
      ) : (
        <div className="flex gap-2">
          <button type="button" className={button} title="Pull" onClick={() => submit({ kind: 'pull' })}>
            <Download size={13} /> Pull
          </button>
          <button type="button" className={button} title="Push" onClick={() => submit({ kind: 'review' })}>
            <Upload size={13} /> Push
          </button>
        </div>
      )}
      {state.message && (
        <p role={state.failed ? 'alert' : 'status'} className={state.failed ? 'break-words text-diff-del-text' : 'break-words'}>{state.message}</p>
      )}
    </fieldset>
  );
}

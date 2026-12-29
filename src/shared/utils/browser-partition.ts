import type { Session } from '../types';

/**
 * Browser tabs in one conversation-fork family are grouped under the root
 * session's id (tab strip, active tab).
 */
export function getBrowserPartitionId(sessionId: string, sessions: Session[]): string {
  let currentId = sessionId;
  const seen = new Set<string>();

  for (let depth = 0; depth < 20; depth++) {
    if (seen.has(currentId)) break;
    seen.add(currentId);
    const session = sessions.find((candidate) => candidate.id === currentId);
    if (!session?.parentSessionId) break;
    currentId = session.parentSessionId;
  }

  return currentId;
}

/**
 * Every in-app browser tab shares ONE cookie jar, so signing in once works in
 * every chat. The partition id above still groups tabs per conversation family;
 * it no longer selects storage. Logins from the old per-chat partitions
 * (persist:browser-<id>) are merged in once by browser-partition-merge.service.
 */
export const SHARED_BROWSER_PARTITION = 'persist:browser';

export function getBrowserPartitionName(_partitionId?: string): string {
  return SHARED_BROWSER_PARTITION;
}

/** A snapshot-enabled chat must never inherit the user's normal browser logins. */
export function previewPartition(session: Pick<Session, 'id' | 'agentrunConfig'>, partitionId?: string): string {
  return session.agentrunConfig?.clientTools?.includes('preview_snapshot')
    ? `agentrun-preview-${session.id}`
    : getBrowserPartitionName(partitionId || session.id);
}

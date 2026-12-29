import type { Session } from '../../shared/types';
import { workspaceUnavailableMessage } from '../../shared/utils/session-backend';

/** A sibling inherits the root SSH workspace or the current folder. Validate the
 * entire chain before selecting either, even for legacy chats with saved paths. */
export function siblingWorkspace(sessions: Session[], sessionId: string) {
  const source = sessions.find(s => s.id === sessionId);
  if (!source) return;
  let root = source;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(root.id) || workspaceUnavailableMessage(root, 'files')) return;
    if (!root.parentSessionId) break;
    seen.add(root.id);
    const parent = sessions.find(s => s.id === root.parentSessionId);
    if (!parent) return;
    root = parent;
  }
  return { source, root, workspace: root.sshConfig ? root : source };
}

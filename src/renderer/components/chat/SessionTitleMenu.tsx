import React, { useState } from 'react';
import { Crown, MessageSquare } from 'lucide-react';
import type { Session } from '../../../shared/types';
import { isCaptainSession } from '../../../shared/utils/captain';
import { projectForSession, useWorkspaceStore } from '../../stores/workspace.store';
import { AnchoredPopover, MenuItem } from '../projects/workspace-ui';

/**
 * The menu behind the chevron next to a chat's title. "Make Captain" turns the
 * chat into a mission Captain in place: it keeps its history, gets the Captain
 * tools from its next turn, and the agents it starts nest under it.
 */
export default function SessionTitleMenu({ session, anchor, onClose }: {
  session: Session;
  anchor: HTMLElement;
  onClose: () => void;
}) {
  const snapshot = useWorkspaceStore((s) => s.snapshot);
  const promote = useWorkspaceStore((s) => s.promoteToCaptain);
  const demote = useWorkspaceStore((s) => s.demoteCaptain);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const captain = isCaptainSession(session);
  const project = session.projectId
    ? snapshot?.projects.find((p) => p.id === session.projectId)
    : projectForSession(session, snapshot);
  const blocked = session.agentrunConfig ? 'Unavailable on AgentRun' : session.parentSessionId
    ? 'Fork tabs can’t'
    : !project ? 'Needs a project' : null;

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AnchoredPopover anchor={anchor} onClose={onClose} align="left" width={290}>
      <div className="p-1" data-session-title-menu={session.id}>
        {captain ? (
          <MenuItem
            icon={<MessageSquare size={13} strokeWidth={1.9} />}
            onClick={() => void run(() => demote(session.id))}
            disabled={busy}
          >
            Turn back into a regular chat
          </MenuItem>
        ) : (
          <MenuItem
            icon={<Crown size={13} strokeWidth={1.9} className="text-amber" />}
            onClick={() => void run(() => promote(session.id))}
            disabled={busy || Boolean(blocked)}
            hint={blocked || undefined}
          >
            <span data-make-captain>Make Captain</span>
          </MenuItem>
        )}
        <div className="px-2.5 pb-1.5 pt-1 text-[11.5px] leading-[16px] text-fg-5">
          {captain
            ? 'It stops starting agents; the ones it started stay as ordinary chats.'
            : 'Keeps this chat and its history, and lets it start and run other agents in their own worktrees.'}
        </div>
        {error && <div className="px-2.5 pb-1.5 text-[11.5px] leading-[16px] text-diff-del-text" role="alert">{error}</div>}
      </div>
    </AnchoredPopover>
  );
}

import React, { useEffect, useRef } from 'react';
import { Crown, LayoutGrid } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import { useUIStore } from '../../stores/ui.store';
import { projectForSession, useWorkspaceStore } from '../../stores/workspace.store';
import { openFromSwitcher, useSessionSwitcher } from '../../hooks/useSessionSwitcher';
import { getSessionDisplayName } from '../../utils/session-display';
import { harnessFromModel } from '../../../shared/utils/message-recovery';
import { isCaptainSession } from '../../../shared/utils/captain';
import HarnessIcon from '../brand/HarnessIcon';

/** Ctrl+Tab: hold Ctrl, Tab through the chats you visited last, let go to switch. */
export default function SessionSwitcher() {
  const { isOpen, selectedIndex, orderedSessionIds, closeSwitcher } = useSessionSwitcher();
  const sessions = useSessionStore((s) => s.sessions);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const streaming = useSessionStore((s) => s.isStreaming);
  const snapshot = useWorkspaceStore((s) => s.snapshot);
  const overlayRef = useRef<HTMLDivElement>(null);

  // Take focus once (also from the side browser) so the Ctrl release lands here.
  useEffect(() => {
    if (isOpen) overlayRef.current?.focus();
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <div
      ref={overlayRef}
      tabIndex={-1}
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 outline-none"
      onClick={closeSwitcher}
      data-session-switcher
    >
      <div
        className="w-[440px] max-w-[90vw] overflow-hidden rounded-xl bg-ink-2 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1),0_12px_40px_rgba(0,0,0,0.45)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div role="listbox" aria-label="Switch chat" className="max-h-[70vh] overflow-y-auto p-1.5">
          {orderedSessionIds.map((sessionId, index) => {
            const session = sessions.find((s) => s.id === sessionId);
            if (!session) return null;
            const isSelected = index === selectedIndex;
            const project = projectForSession(session, snapshot);
            return (
              <button
                key={sessionId}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-switcher-row={sessionId}
                className={`flex h-9 w-full items-center gap-2.5 rounded-[8px] px-2.5 text-left ${
                  isSelected ? 'bg-[rgb(var(--accent-rgb)/0.18)] text-fg' : 'text-fg-2 hover:bg-white/[0.05]'
                }`}
                onClick={() => {
                  closeSwitcher();
                  openFromSwitcher(sessionId);
                }}
              >
                {isCaptainSession(session)
                  ? <Crown size={13} strokeWidth={1.9} className="flex-shrink-0 text-amber" />
                  : <HarnessIcon harness={harnessFromModel(session.model)} size={13} />}
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{getSessionDisplayName(session)}</span>
                {streaming[sessionId] && (
                  <span className="status-pulse h-[7px] w-[7px] flex-shrink-0 rounded-full bg-accent" title="Working" aria-label="Working" />
                )}
                <span className="max-w-[140px] flex-shrink-0 truncate text-[11.5px] text-fg-4">
                  {sessionId === activeSessionId ? 'Current' : project?.name}
                </span>
              </button>
            );
          })}
        </div>
        <div className="flex items-center justify-between border-t border-line px-3 py-2 text-[11px] text-fg-4">
          <span>Tab next · Shift+Tab back · release Ctrl to open · Esc cancel</span>
          <button
            type="button"
            className="flex items-center gap-1.5 text-fg-3 hover:text-fg"
            onClick={() => {
              closeSwitcher();
              useUIStore.getState().toggleCommandCenter();
            }}
          >
            <LayoutGrid size={11} />
            Command Center
          </button>
        </div>
      </div>
    </div>
  );
}

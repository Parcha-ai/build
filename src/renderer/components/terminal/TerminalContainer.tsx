import React, { useEffect, useRef } from 'react';
import { Plus, SquareTerminal, X } from 'lucide-react';
import type { Session } from '../../../shared/types';
import { useTerminalStore } from '../../stores/terminal.store';
import { EMPTY_TERMINALS } from '../../utils/terminal-tabs';
import { attachTerminal } from './terminal-instances';

/** One closeable tab per terminal, for the side panel's tab strip. */
export function TerminalTabs({ sessionId, isFront, onActivate }: {
  sessionId: string;
  isFront: boolean;
  onActivate: () => void;
}) {
  const { tabs, activeId } = useTerminalStore((s) => s.bySession[sessionId]) || EMPTY_TERMINALS;
  const select = useTerminalStore((s) => s.select);
  const close = useTerminalStore((s) => s.close);
  return (
    <>
      {tabs.map((tab) => {
        const isActive = isFront && tab.id === activeId;
        const activate = () => { select(sessionId, tab.id); onActivate(); };
        return (
          <div
            key={tab.id}
            role="tab"
            tabIndex={0}
            aria-selected={isActive}
            onClick={activate}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') activate(); }}
            onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); close(sessionId, tab.id); } }}
            className={`group flex h-7 flex-shrink-0 items-center gap-2 whitespace-nowrap rounded-[8px] pl-2.5 pr-1 text-[12.5px] transition-colors cursor-pointer ${
              isActive ? 'bg-white/[0.08] text-fg' : 'text-fg-4 hover:bg-white/[0.04] hover:text-fg-2'
            }`}
            data-terminal-tab={tab.id}
          >
            <SquareTerminal size={13} strokeWidth={1.8} className="flex-shrink-0" />
            {tab.name}
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); close(sessionId, tab.id); }}
              onKeyDown={(e) => e.stopPropagation()}
              className={`ml-0.5 rounded-[5px] p-0.5 text-fg-5 hover:bg-white/10 hover:text-fg ${isActive ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}
              title="Close terminal"
              aria-label={`Close ${tab.name}`}
            >
              <X size={11} />
            </button>
          </div>
        );
      })}
    </>
  );
}

/** The selected terminal. Starts the chat's first one when there is none. */
export default function TerminalContainer({ session }: { session: Session }) {
  const { tabs, activeId } = useTerminalStore((s) => s.bySession[session.id]) || EMPTY_TERMINALS;
  const exit = useTerminalStore(s => activeId && s.exits[activeId]);
  const starting = useTerminalStore((s) => Boolean(s.starting[session.id]));
  const error = useTerminalStore((s) => s.errors[session.id]);
  const open = useTerminalStore((s) => s.open);
  const containerRef = useRef<HTMLDivElement>(null);
  const isEmpty = tabs.length === 0;
  // The worktree doesn't exist yet while the chat is being set up.
  const isSettingUp = session.status === 'creating' || session.status === 'starting' || session.status === 'setup';

  useEffect(() => {
    if (isEmpty && !isSettingUp) void open(session.id);
  }, [session.id, isEmpty, isSettingUp, open]);

  useEffect(() => {
    if (!activeId || !containerRef.current) return undefined;
    return attachTerminal(activeId, containerRef.current);
  }, [activeId]);

  return (
    <div className="relative h-full w-full bg-ink-term">
      <div ref={containerRef} className={`absolute inset-x-0 top-0 p-2 ${exit ? 'bottom-12' : 'bottom-0'}`} />
      {exit && (
        <div role="status" className="absolute inset-x-0 bottom-0 flex min-h-12 items-center justify-between gap-2 border-t border-line bg-ink-1 px-3 text-[13px] text-fg-3">
          <span>{exit}</span>
          <button type="button" onClick={() => void open(session.id)} disabled={starting}
            className="shrink-0 rounded-lg border border-line px-3 py-1.5 text-fg-2 hover:bg-white/5">
            New terminal
          </button>
        </div>
      )}
      {(isEmpty || error) && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-ink-term px-6 text-center text-[13px] text-fg-4">
          {isSettingUp ? 'The terminal opens once this chat is set up.' : starting || !error ? 'Starting terminal…' : (
            <>
              <span className="break-words max-w-full">Could not start a terminal: {error}</span>
              <button
                type="button"
                onClick={() => void open(session.id)}
                className="flex h-8 items-center gap-2 rounded-[8px] px-3 text-fg-2 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.14)] transition-colors hover:bg-white/5"
              >
                <Plus size={14} /> Try again
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

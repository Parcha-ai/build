import React, { useEffect } from 'react';
import { useDotStore } from '../../stores/dot.store';
import { useUIStore } from '../../stores/ui.store';

const DOT_COLORS: Record<string, string> = {
  coral: '#F27B6B', blue: '#5B8DEF', green: '#4CB782', purple: '#9B7BF0', orange: '#F2994A',
  yellow: '#E5C04B', pink: '#EC7BB4', teal: '#3FB6B2', red: '#E5534B', gray: '#8A8A8A',
};

function relativeTime(iso?: string): string {
  const ms = iso ? Date.now() - Date.parse(iso) : NaN;
  if (!Number.isFinite(ms)) return '';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** Pinned row for Q (ChatGPT Dot) at the top of the sidebar. Click toggles the Q panel. */
export default function QPinnedRow() {
  const state = useDotStore((s) => s.state);
  const init = useDotStore((s) => s.init);
  const isOpen = useUIStore((s) => s.isQPanelOpen);
  const toggleQPanel = useUIStore((s) => s.toggleQPanel);

  useEffect(() => { init(); }, [init]);

  if (state && state.status === 'no-dot') return null;

  const name = state?.name || 'Q';
  const color = DOT_COLORS[state?.color || ''] || '#F27B6B';
  const preview = state?.status === 'signed-out'
    ? 'Sign in to Codex to see Q here'
    : state?.latest
      ? `${state.latest.fromDot ? '' : 'You: '}${state.latest.text.replace(/\s+/g, ' ').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')}`
      : 'ChatGPT Dot';
  const unread = (state?.unreadCount ?? 0) > 0 && !isOpen;

  return (
    <div className="mb-3">
      <button
        type="button"
        onClick={() => toggleQPanel()}
        data-q-pinned-row
        data-q-unread={unread ? 'true' : undefined}
        className={`group flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left transition-colors ${
          isOpen ? 'bg-claude-surface-hover' : 'hover:bg-claude-surface-hover'
        }`}
        title={isOpen ? `Hide ${name}` : `Open ${name} beside your chats`}
      >
        <span
          className="flex h-[22px] w-[22px] flex-shrink-0 items-center justify-center rounded-[7px] text-[12px] font-semibold text-white"
          style={{ backgroundColor: color }}
        >
          {name.slice(0, 1).toUpperCase()}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className={`truncate text-[14px] ${unread ? 'font-semibold text-fg' : 'text-fg-2'}`}>{name}</span>
            <span className="rounded-[4px] px-1 font-mono text-[10.5px] uppercase tracking-[0.04em] text-fg-5 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)]">Dot</span>
          </span>
          <span className="block truncate text-[12.5px] text-fg-4">{preview}</span>
        </span>
        <span className="flex flex-shrink-0 flex-col items-end gap-1">
          <span className="text-[12px] text-fg-5">{relativeTime(state?.latest?.createdAt)}</span>
          {unread && <span className="h-[7px] w-[7px] rounded-full bg-accent" aria-label="Unread" />}
        </span>
      </button>
    </div>
  );
}

import React, { useEffect, useRef, useState } from 'react';
import { Check, Globe, Plus, SquareTerminal } from 'lucide-react';
import type { SidePanelMenuItem } from './topbar';

/**
 * The side panel's "+" — opens a new browser tab or any other panel, so the
 * panel toggles live with the panels instead of crowding the chat header.
 */
export default function SidePanelAddMenu({
  items,
  onNewBrowserTab,
  onNewTerminal,
  canOpenBrowserTab,
}: {
  items: SidePanelMenuItem[];
  onNewBrowserTab: () => void;
  onNewTerminal: () => void;
  canOpenBrowserTab: boolean;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const row = 'w-full h-8 px-3 flex items-center gap-2.5 text-left text-[13px] text-fg-2 hover:bg-claude-surface-hover hover:text-fg transition-colors disabled:opacity-40 disabled:hover:bg-transparent';
  const panels = items.filter((item) => !item.secondary);
  const secondary = items.filter((item) => item.secondary);

  return (
    <div ref={rootRef} className="relative flex-shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`flex h-7 w-7 items-center justify-center rounded-[8px] hover:text-fg hover:bg-white/[0.06] ${open ? 'bg-white/[0.06] text-fg' : 'text-fg-4'}`}
        title="New tab or panel"
        aria-label="New tab or panel"
        aria-expanded={open}
      >
        <Plus size={13} />
      </button>
      {open && (
        <div
          data-testid="side-panel-add-menu"
          className="absolute left-0 top-[calc(100%+6px)] z-[100] w-56 py-1 rounded-[10px] bg-ink-3 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1),0_12px_40px_rgba(0,0,0,0.35)]"
        >
          <button
            type="button"
            disabled={!canOpenBrowserTab}
            onClick={() => { onNewBrowserTab(); setOpen(false); }}
            className={row}
          >
            <span className="text-fg-4"><Globe size={13} /></span>
            <span className="flex-1">New browser tab</span>
          </button>
          <button type="button" onClick={() => { onNewTerminal(); setOpen(false); }} className={row}>
            <span className="text-fg-4"><SquareTerminal size={13} /></span>
            <span className="flex-1">New terminal</span>
          </button>
          <div className="my-1 h-px bg-white/[0.06]" />
          {panels.map((item) => (
            <button key={item.key} type="button" onClick={() => { item.onClick(); setOpen(false); }} className={row}>
              <span className={item.active ? 'text-accent' : 'text-fg-4'}>{item.icon}</span>
              <span className="flex-1">{item.label}</span>
              {item.active && <Check size={12} className="text-accent" />}
            </button>
          ))}
          {secondary.length > 0 && <div className="my-1 h-px bg-white/[0.06]" />}
          {secondary.map((item) => (
            <button key={item.key} type="button" onClick={() => { item.onClick(); setOpen(false); }} className={row}>
              <span className="text-fg-4">{item.icon}</span>
              <span className="flex-1">{item.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

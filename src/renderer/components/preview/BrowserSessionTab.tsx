import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Globe } from 'lucide-react';
import type { Session } from '../../../shared/types';
import type { BrowserWorkspaceTab } from '../../stores/ui.store';
import { useUIStore } from '../../stores/ui.store';

interface BrowserSessionTabProps {
  tab: BrowserWorkspaceTab;
  ownerSession?: Session;
  isActive: boolean;
  onActivate: () => void;
  compact?: boolean;
}

export default function BrowserSessionTab({ tab, ownerSession, isActive, onActivate, compact = false }: BrowserSessionTabProps) {
  const renameBrowserTab = useUIStore((state) => state.renameBrowserTab);
  const closeBrowserTab = useUIStore((state) => state.closeBrowserTab);
  const inputRef = useRef<HTMLInputElement>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(tab.name);
  const [faviconFailed, setFaviconFailed] = useState(false);
  useEffect(() => { setFaviconFailed(false); }, [tab.favicon]);
  // Codex shows the page title; a user-renamed tab keeps its name.
  const label = tab.customName ? tab.name : (tab.title?.trim() || tab.name);

  useEffect(() => {
    if (!isEditing) setDraft(tab.name);
  }, [isEditing, tab.name]);

  useEffect(() => {
    if (isEditing) inputRef.current?.select();
  }, [isEditing]);

  const beginRename = (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setDraft(tab.name);
    setIsEditing(true);
  };

  // Codex tab context menu: Close / Close other tabs / Close tabs to the right / Close all.
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!menuAt) return;
    const close = () => setMenuAt(null);
    window.addEventListener('mousedown', close);
    window.addEventListener('blur', close);
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('blur', close); };
  }, [menuAt]);
  const siblingIds = () => useUIStore.getState().browserTabs
    .filter((t) => t.partitionId === tab.partitionId)
    .map((t) => t.id);
  const closeMany = (ids: string[]) => { for (const id of ids) closeBrowserTab(id); };
  const menuItems: Array<{ label: string; run: () => void }> = [
    { label: 'Close tab', run: () => closeBrowserTab(tab.id) },
    { label: 'Close other tabs', run: () => closeMany(siblingIds().filter((id) => id !== tab.id)) },
    { label: 'Close tabs to the right', run: () => { const ids = siblingIds(); closeMany(ids.slice(ids.indexOf(tab.id) + 1)); } },
    { label: 'Close all tabs', run: () => closeMany(siblingIds()) },
    { label: 'Rename tab', run: () => { setDraft(tab.name); setIsEditing(true); } },
  ];

  const commitRename = () => {
    if (!isEditing) return;
    setIsEditing(false);
    renameBrowserTab(tab.id, draft);
  };

  return (
    <div
      role="tab"
      tabIndex={0}
      aria-selected={isActive}
      data-browser-tab-id={tab.id}
      data-browser-owner-session-id={tab.ownerSessionId}
      onClick={() => { if (!isEditing) onActivate(); }}
      onContextMenu={(event) => { event.preventDefault(); setMenuAt({ x: event.clientX, y: event.clientY }); }}
      onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); closeBrowserTab(tab.id); } }}
      onDoubleClick={beginRename}
      onKeyDown={(event) => {
        if (!isEditing && (event.key === 'Enter' || event.key === ' ')) onActivate();
      }}
      title={isEditing ? undefined : `${label}${tab.url ? `\n${tab.url}` : ''}\nDouble-click to rename`}
      className={`group flex items-center gap-2 rounded-[8px] pl-2.5 pr-1 transition-colors whitespace-nowrap cursor-pointer ${
        compact ? 'h-7 text-[12px]' : 'h-7 text-[12.5px]'
      } ${
        isActive
          ? 'bg-white/[0.08] text-fg'
          : 'text-fg-4 hover:text-fg-2 hover:bg-white/[0.04]'
      }`}
    >
      {tab.favicon && !faviconFailed ? (
        <img
          src={tab.favicon}
          alt=""
          className="h-3.5 w-3.5 flex-shrink-0 rounded-[3px]"
          onError={() => setFaviconFailed(true)}
          referrerPolicy="no-referrer"
        />
      ) : (
        <Globe size={13} strokeWidth={1.8} className={`flex-shrink-0 ${ownerSession?.status === 'running' ? 'text-fg-3' : 'text-fg-5'}`} />
      )}
      {isEditing ? (
        <input
          ref={inputRef}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onBlur={commitRename}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === 'Enter') {
              event.preventDefault();
              commitRename();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              setDraft(tab.name);
              setIsEditing(false);
            }
          }}
          aria-label="Browser tab name"
          className="w-[140px] min-w-0 bg-ink-3 border border-accent px-1 py-0.5 text-inherit font-inherit outline-none normal-case"
        />
      ) : (
        <span className={`truncate ${compact ? 'max-w-[140px]' : 'max-w-[180px]'}`}>{label}</span>
      )}
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          closeBrowserTab(tab.id);
        }}
        className={`ml-0.5 rounded-[5px] p-0.5 text-fg-5 hover:text-fg hover:bg-white/10 ${isActive ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}
        title="Close browser tab"
        aria-label={`Close ${tab.name}`}
      >
        <X size={11} />
      </button>
      {menuAt && createPortal(
        <div
          role="menu"
          className="build-composer-menu fixed z-[1000] min-w-[190px]"
          style={{ left: menuAt.x, top: menuAt.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {menuItems.map((item) => (
            <button
              key={item.label}
              role="menuitem"
              type="button"
              className="build-composer-menu-item !py-1.5 !text-[12.5px]"
              onClick={(e) => { e.stopPropagation(); setMenuAt(null); item.run(); }}
            >
              {item.label}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}

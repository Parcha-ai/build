import React, { createContext, useContext } from 'react';
import { PanelLeft } from 'lucide-react';
import { useUIStore } from '../../stores/ui.store';

/**
 * Codex-style chrome: there is no full-width title bar. Each column owns its
 * slice of the top row (sidebar → traffic lights + sidebar toggle; main column
 * → title + panel controls; side panel → browser tabs). App builds the panel
 * controls once and hands them down through this context.
 */
export const TOPBAR_HEIGHT_CLASS = 'h-11';

export const TopBarControlsContext = createContext<React.ReactNode>(null);

export function useTopBarControls(): React.ReactNode {
  return useContext(TopBarControlsContext);
}

/** One entry in the side panel's "+" menu (a panel to open or close). */
export interface SidePanelMenuItem {
  key: string;
  label: string;
  icon: React.ReactNode;
  active: boolean;
  onClick: () => void;
  /** Layout/app actions rather than panels: listed after a divider, no tick. */
  secondary?: boolean;
}

export interface SidePanelMenu {
  items: SidePanelMenuItem[];
  closeAll: () => void;
}

/** Panel choices for the side panel's "+" menu, built once in App. */
export const SidePanelMenuContext = createContext<SidePanelMenu | null>(null);

export function useSidePanelMenu(): SidePanelMenu | null {
  return useContext(SidePanelMenuContext);
}

const noDrag = { WebkitAppRegion: 'no-drag' } as React.CSSProperties;
export const dragStyle = { WebkitAppRegion: 'drag' } as React.CSSProperties;
export const noDragStyle = noDrag;

export function SidebarToggleButton({ className = '' }: { className?: string }) {
  const isSidebarOpen = useUIStore((s) => s.isSidebarOpen);
  const toggleSidebar = useUIStore((s) => s.toggleSidebar);
  return (
    <button
      type="button"
      onClick={toggleSidebar}
      className={`titlebar-no-drag flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-[8px] text-fg-4 transition-colors hover:bg-white/[0.06] hover:text-fg ${className}`}
      style={noDrag}
      title={isSidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
      aria-label={isSidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
    >
      <PanelLeft size={15} strokeWidth={1.8} />
    </button>
  );
}

/**
 * Leading area for the main column's top row. When the sidebar is hidden the
 * macOS traffic lights sit over the main column, so reserve their space and
 * offer the sidebar toggle right next to them.
 */
export function MainTopBarLeading() {
  const isSidebarOpen = useUIStore((s) => s.isSidebarOpen);
  if (isSidebarOpen) return null;
  return (
    <div className="flex flex-shrink-0 items-center gap-1 pl-[76px]">
      <SidebarToggleButton />
    </div>
  );
}

/** Top strip of the sidebar column: traffic-light space + sidebar toggle. */
export function SidebarTopStrip() {
  return (
    <div
      className={`titlebar-drag-region ${TOPBAR_HEIGHT_CLASS} flex flex-shrink-0 items-center justify-end gap-1 bg-ink-0 pl-[76px] pr-2.5`}
      style={dragStyle}
    >
      <SidebarToggleButton />
    </div>
  );
}

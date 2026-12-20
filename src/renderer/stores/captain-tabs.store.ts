import { create } from 'zustand';
import {
  EMPTY_CAPTAIN_TABS, closeCaptainTab, openCaptainTab, pruneCaptainTabs, readCaptainTabs, writeCaptainTabs,
  type CaptainTabs,
} from '../utils/captain-tabs';

/**
 * Per-Captain side panel tabs (Factory, then agents opened from the board),
 * shared by MainContent (which draws them in the side panel's tab strip) and
 * the Factory board (which opens agents into them).
 */
interface CaptainTabsStore {
  byCaptain: Record<string, CaptainTabs>;
  /** Select FACTORY_TAB, PANELS_TAB or an agent (opening its tab if needed). */
  select: (captainId: string, id: string) => void;
  close: (captainId: string, sessionId: string) => void;
  prune: (captainId: string, exists: (sessionId: string) => boolean) => void;
}

export const useCaptainTabsStore = create<CaptainTabsStore>((set, get) => {
  const current = (captainId: string) => get().byCaptain[captainId] || readCaptainTabs(captainId);
  const apply = (captainId: string, next: (prev: CaptainTabs) => CaptainTabs) => {
    const prev = current(captainId);
    const value = next(prev);
    if (value === prev && get().byCaptain[captainId]) return;
    if (value !== prev) writeCaptainTabs(captainId, value);
    set((state) => ({ byCaptain: { ...state.byCaptain, [captainId]: value } }));
  };
  return {
    byCaptain: {},
    select: (captainId, id) => apply(captainId, (prev) => openCaptainTab(prev, id)),
    close: (captainId, sessionId) => apply(captainId, (prev) => closeCaptainTab(prev, sessionId)),
    prune: (captainId, exists) => apply(captainId, (prev) => pruneCaptainTabs(prev, exists)),
  };
});

/** A Captain's tabs, loaded from storage on first use. */
export function useCaptainTabs(captainId: string | null): CaptainTabs {
  const tabs = useCaptainTabsStore((s) => (captainId ? s.byCaptain[captainId] : undefined));
  if (!captainId) return EMPTY_CAPTAIN_TABS;
  return tabs || readCaptainTabs(captainId);
}

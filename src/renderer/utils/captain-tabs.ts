/**
 * Tabs on the right side of a Captain's screen: the Factory board is always
 * the first tab (`FACTORY_TAB`), followed by the agents opened from it.
 * Pure helpers so they can be tested without React.
 */
export const FACTORY_TAB = 'factory';
/** The side panel's other contents (browser tabs, git, editor…) are showing. */
export const PANELS_TAB = 'panels';

export interface CaptainTabs {
  /** Agent session ids, in the order they were opened. */
  tabs: string[];
  /** FACTORY_TAB, PANELS_TAB or one of `tabs`. */
  active: string;
}

export const EMPTY_CAPTAIN_TABS: CaptainTabs = { tabs: [], active: FACTORY_TAB };

/** Open an agent's tab, or switch to it if it is already open. */
export function openCaptainTab(state: CaptainTabs, sessionId: string): CaptainTabs {
  if (sessionId === FACTORY_TAB || sessionId === PANELS_TAB) return state.active === sessionId ? state : { ...state, active: sessionId };
  const tabs = state.tabs.includes(sessionId) ? state.tabs : [...state.tabs, sessionId];
  return { tabs, active: sessionId };
}

/** Close an agent's tab; closing the active one moves to its neighbour, else to Factory. */
export function closeCaptainTab(state: CaptainTabs, sessionId: string): CaptainTabs {
  const index = state.tabs.indexOf(sessionId);
  if (index < 0) return state;
  const tabs = state.tabs.filter((id) => id !== sessionId);
  if (state.active !== sessionId) return { tabs, active: state.active };
  const neighbour = tabs[index] ?? tabs[index - 1];
  return { tabs, active: neighbour ?? FACTORY_TAB };
}

/** Drop tabs whose session no longer exists. */
export function pruneCaptainTabs(state: CaptainTabs, exists: (sessionId: string) => boolean): CaptainTabs {
  const tabs = state.tabs.filter(exists);
  if (tabs.length === state.tabs.length) return state;
  return { tabs, active: state.active === FACTORY_TAB || state.active === PANELS_TAB || tabs.includes(state.active) ? state.active : FACTORY_TAB };
}

const storageKey = (captainId: string) => `build:captain-tabs:${captainId}`;

export function readCaptainTabs(captainId: string): CaptainTabs {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey(captainId)) || 'null');
    if (raw && Array.isArray(raw.tabs) && typeof raw.active === 'string') {
      const tabs = raw.tabs.filter((id: unknown): id is string => typeof id === 'string');
      return { tabs, active: raw.active === FACTORY_TAB || tabs.includes(raw.active) ? raw.active : FACTORY_TAB };
    }
  } catch { /* storage unavailable or corrupt */ }
  return EMPTY_CAPTAIN_TABS;
}

export function writeCaptainTabs(captainId: string, state: CaptainTabs): void {
  // The browser is per window, not per Captain: come back to the board, not to it.
  const saved = state.active === PANELS_TAB ? { ...state, active: FACTORY_TAB } : state;
  try { localStorage.setItem(storageKey(captainId), JSON.stringify(saved)); } catch { /* storage unavailable */ }
}

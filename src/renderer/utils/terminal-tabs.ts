/** Terminal tabs in the side panel's tab strip. Pure helpers, tested without React. */
export interface TerminalTab {
  id: string;
  name: string;
}

export interface SessionTerminals {
  tabs: TerminalTab[];
  activeId: string | null;
  /** The terminal covers the side panel's other contents (browser, git, editor…). */
  front: boolean;
}

export const EMPTY_TERMINALS: SessionTerminals = { tabs: [], activeId: null, front: true };

/** "Terminal", then "Terminal 2", "Terminal 3"… reusing numbers that were closed. */
export function nextTerminalName(tabs: TerminalTab[]): string {
  const taken = new Set(tabs.map((tab) => tab.name));
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? 'Terminal' : `Terminal ${n}`;
    if (!taken.has(name)) return name;
  }
}

export function addTerminal(state: SessionTerminals, id: string): SessionTerminals {
  return { tabs: [...state.tabs, { id, name: nextTerminalName(state.tabs) }], activeId: id, front: true };
}

/** Closing the active terminal moves to its neighbour. */
export function removeTerminal(state: SessionTerminals, id: string): SessionTerminals {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return state;
  const tabs = state.tabs.filter((tab) => tab.id !== id);
  if (state.activeId !== id) return { ...state, tabs };
  return { ...state, tabs, activeId: (tabs[index] ?? tabs[index - 1])?.id ?? null };
}

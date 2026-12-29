import { create } from 'zustand';
import { disposeTerminal, startTerminal } from '../components/terminal/terminal-instances';
import { EMPTY_TERMINALS, addTerminal, removeTerminal, type SessionTerminals } from '../utils/terminal-tabs';
import { useUIStore } from './ui.store';

/** Each chat's terminals. They keep running while hidden; only closing the tab ends the shell. */
interface TerminalStore {
  bySession: Record<string, SessionTerminals>;
  starting: Record<string, boolean>;
  errors: Record<string, string | undefined>;
  exits: Record<string, string | undefined>;
  open: (sessionId: string) => Promise<void>;
  close: (sessionId: string, id: string) => void;
  select: (sessionId: string, id: string) => void;
  setFront: (sessionId: string, front: boolean) => void;
}

export const useTerminalStore = create<TerminalStore>((set, get) => {
  const update = (sessionId: string, next: (prev: SessionTerminals) => SessionTerminals) => {
    const prev = get().bySession[sessionId] || EMPTY_TERMINALS;
    const value = next(prev);
    if (value !== prev) set((state) => ({ bySession: { ...state.bySession, [sessionId]: value } }));
  };
  const note = (sessionId: string, starting: boolean, error?: string) => set((state) => ({
    starting: { ...state.starting, [sessionId]: starting },
    errors: { ...state.errors, [sessionId]: error },
  }));
  return {
    bySession: {},
    starting: {},
    errors: {},
    exits: {},
    open: async (sessionId) => {
      if (get().starting[sessionId]) return;
      note(sessionId, true);
      try {
        const id = await startTerminal(sessionId, (terminalId, reason) => {
          set(state => ({ exits: { ...state.exits, [terminalId]: reason } }));
        });
        update(sessionId, (prev) => addTerminal(prev, id));
        note(sessionId, false);
      } catch (error) {
        console.error('[Terminal] Could not start:', error);
        note(sessionId, false, error instanceof Error ? error.message : String(error));
      }
    },
    close: (sessionId, id) => {
      disposeTerminal(id);
      if (get().exits[id]) {
        const exits = { ...get().exits };
        delete exits[id];
        set({ exits });
      }
      const wasLast = get().bySession[sessionId]?.tabs.length === 1;
      // Hide the panel first, so an empty one doesn't start a new shell.
      const ui = useUIStore.getState();
      if (wasLast && ui.isTerminalPanelOpen) ui.toggleTerminalPanel();
      update(sessionId, (prev) => removeTerminal(prev, id));
    },
    select: (sessionId, id) => update(sessionId, (prev) => ({ ...prev, activeId: id, front: true })),
    setFront: (sessionId, front) => update(sessionId, (prev) => (prev.front === front ? prev : { ...prev, front })),
  };
});

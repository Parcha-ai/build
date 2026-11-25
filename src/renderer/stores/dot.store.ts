import { create } from 'zustand';
import type { DotState } from '../../shared/types/dot';

interface DotStore {
  state: DotState | null;
  init: () => void;
  refresh: () => Promise<void>;
}

let subscribed = false;

/** Read-only Q (ChatGPT Dot) status, pushed from the main process every minute. */
export const useDotStore = create<DotStore>((set) => ({
  state: null,
  init: () => {
    if (subscribed || !window.electronAPI?.dot) return;
    subscribed = true;
    window.electronAPI.dot.onStateChanged((state) => set({ state }));
    void window.electronAPI.dot.getState().then((state) => set({ state })).catch(() => undefined);
  },
  refresh: async () => {
    try { set({ state: await window.electronAPI.dot.refresh() }); } catch { /* keep last state */ }
  },
}));

import { create } from 'zustand';
import type { AgentBusLogEntry } from '../../shared/types/workspace';
import { upsertCaptainLog } from '../../shared/utils/captain';

/**
 * Captain <-> agent message log per project (source of truth: main-process
 * agent bus, persisted + capped). Loaded when a Project view opens, then kept
 * live by WORKSPACE_CHANNELS.CAPTAIN_MESSAGES_CHANGED.
 */
interface CaptainState {
  logs: Record<string, AgentBusLogEntry[]>;
  load: (projectId: string) => Promise<void>;
}

let subscribed = false;

export const useCaptainStore = create<CaptainState>((set) => {
  const subscribe = () => {
    if (subscribed) return;
    const api = typeof window !== 'undefined' ? window.electronAPI?.workspace : undefined;
    if (!api?.onCaptainMessagesChanged) return;
    subscribed = true;
    api.onCaptainMessagesChanged((entry) => {
      set((state) => ({
        logs: { ...state.logs, [entry.projectId]: upsertCaptainLog(state.logs[entry.projectId] || [], entry) },
      }));
    });
  };

  return {
    logs: {},
    load: async (projectId) => {
      subscribe();
      const api = window.electronAPI?.workspace;
      if (!api?.listCaptainMessages) return;
      try {
        const log = await api.listCaptainMessages(projectId);
        set((state) => ({ logs: { ...state.logs, [projectId]: Array.isArray(log) ? log : [] } }));
      } catch (error) {
        console.warn('[CaptainStore] Failed to load message log:', error);
      }
    },
  };
});

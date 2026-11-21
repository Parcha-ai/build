import { create } from 'zustand';
import { useSessionStore } from './session.store';

/**
 * Codex-style unread dots. A chat becomes unread when one of its turns
 * finishes (streaming true → false) while you are not looking at it — it is
 * not the active chat, or the window is hidden/unfocused. Opening the chat
 * (while the window is focused) clears it. Persisted per machine in
 * localStorage so dots survive a reload.
 */
const STORAGE_KEY = 'build-unread-sessions';

function load(): Record<string, number> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function save(unread: Record<string, number>) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(unread));
  } catch {
    // storage unavailable — dots just won't persist
  }
}

interface UnreadState {
  unread: Record<string, number>; // sessionId → finishedAt
  markUnread: (sessionId: string) => void;
  markRead: (sessionId: string) => void;
  markManyRead: (sessionIds: string[]) => void;
}

export const useUnreadStore = create<UnreadState>((set, get) => ({
  unread: load(),
  markUnread: (sessionId) => {
    const next = { ...get().unread, [sessionId]: Date.now() };
    save(next);
    set({ unread: next });
  },
  markRead: (sessionId) => {
    if (!get().unread[sessionId]) return;
    const next = { ...get().unread };
    delete next[sessionId];
    save(next);
    set({ unread: next });
  },
  markManyRead: (sessionIds) => {
    const cur = get().unread;
    if (!sessionIds.some((id) => cur[id])) return;
    const next = { ...cur };
    for (const id of sessionIds) delete next[id];
    save(next);
    set({ unread: next });
  },
}));

export function isSessionUnread(state: UnreadState, sessionId: string): boolean {
  return Boolean(state.unread[sessionId]);
}

function userIsLookingAt(sessionId: string): boolean {
  const { activeSessionId } = useSessionStore.getState();
  return activeSessionId === sessionId && document.visibilityState === 'visible' && document.hasFocus();
}

let started = false;

/** Wire the tracker once (called from App on mount). */
export function startUnreadTracking(): () => void {
  if (started) return () => undefined;
  started = true;

  let prevStreaming: Record<string, boolean> = { ...useSessionStore.getState().isStreaming };
  let prevActive = useSessionStore.getState().activeSessionId;

  const unsubscribe = useSessionStore.subscribe((state) => {
    const streaming = state.isStreaming;
    if (streaming !== prevStreaming) {
      for (const id of Object.keys(prevStreaming)) {
        if (prevStreaming[id] && !streaming[id] && !userIsLookingAt(id)) {
          useUnreadStore.getState().markUnread(id);
        }
      }
      prevStreaming = { ...streaming };
    }
    if (state.activeSessionId !== prevActive) {
      prevActive = state.activeSessionId;
      if (prevActive && document.hasFocus()) useUnreadStore.getState().markRead(prevActive);
    }
  });

  // Returning to the window counts as reading the chat that's on screen.
  const onFocus = () => {
    const active = useSessionStore.getState().activeSessionId;
    if (active) useUnreadStore.getState().markRead(active);
  };
  window.addEventListener('focus', onFocus);

  return () => {
    unsubscribe();
    window.removeEventListener('focus', onFocus);
    started = false;
  };
}

import { create } from 'zustand';
import type { BoardPullRequestResult, ChatMessage } from '../../shared/types';

/**
 * Software Factory board state.
 *
 * - PR results come from one batched IPC (main caches ~60s per repo+branch).
 * - Message previews are a lightweight, read-only tail of the transcript
 *   (`claude.getMessages(id, N)`), fetched only for cards that scroll into
 *   view. They never touch session.store, so the board can't disturb chat
 *   hydration, streaming state or the message queue.
 */

export const FACTORY_PREVIEW_LIMIT = 12;
const PR_REFRESH_MS = 60_000;
const PREVIEW_REFRESH_MS = 45_000;
const PR_BATCH_SIZE = 8;

export interface FactoryPreview {
  messages: ChatMessage[];
  fetchedAt: number;
  /** session.updatedAt the preview was fetched against; a change invalidates it. */
  sourceUpdatedAt: number;
}

interface FactoryState {
  prResults: Record<string, BoardPullRequestResult>;
  previews: Record<string, FactoryPreview>;
  prLoading: boolean;
  /** Fetch PR status for sessions whose cached result is missing or stale. */
  refreshPullRequests: (sessionIds: string[], force?: boolean) => Promise<void>;
  /** Visible-card fallback: coalesce single lookups into one batched refresh. */
  queuePullRequest: (sessionId: string) => void;
  /** Fetch the transcript tail for one card if missing/stale. */
  ensurePreview: (sessionId: string, sourceUpdatedAt: number, force?: boolean) => Promise<void>;
}

const previewInFlight = new Set<string>();
const queuedPrIds = new Set<string>();
let queuedPrTimer: ReturnType<typeof setTimeout> | null = null;
const prInFlight = new Set<string>();

export const useFactoryStore = create<FactoryState>((set, get) => ({
  prResults: {},
  previews: {},
  prLoading: false,

  refreshPullRequests: async (sessionIds, force = false) => {
    const api = typeof window !== 'undefined' ? window.electronAPI?.git : undefined;
    if (!api?.getPullRequestBoard) return;
    const now = Date.now();
    const { prResults } = get();
    const stale = sessionIds.filter((id) => {
      if (prInFlight.has(id)) return false;
      const existing = prResults[id];
      return force || !existing || now - existing.fetchedAt > PR_REFRESH_MS;
    });
    if (stale.length === 0) return;
    stale.forEach((id) => prInFlight.add(id));
    set({ prLoading: true });
    try {
      // Small batches so results paint progressively instead of waiting on
      // the slowest repo in the whole board.
      for (let i = 0; i < stale.length; i += PR_BATCH_SIZE) {
        const batch = stale.slice(i, i + PR_BATCH_SIZE);
        try {
          const results = await api.getPullRequestBoard(batch);
          set((state) => ({ prResults: { ...state.prResults, ...results } }));
        } catch (error) {
          console.warn('[Factory] PR batch lookup failed:', error);
        } finally {
          batch.forEach((id) => prInFlight.delete(id));
        }
      }
    } finally {
      set({ prLoading: false });
    }
  },

  queuePullRequest: (sessionId) => {
    if (get().prResults[sessionId] || prInFlight.has(sessionId)) return;
    queuedPrIds.add(sessionId);
    if (queuedPrTimer) return;
    queuedPrTimer = setTimeout(() => {
      queuedPrTimer = null;
      const ids = Array.from(queuedPrIds);
      queuedPrIds.clear();
      void get().refreshPullRequests(ids);
    }, 250);
  },

  ensurePreview: async (sessionId, sourceUpdatedAt, force = false) => {
    const api = typeof window !== 'undefined' ? window.electronAPI?.claude : undefined;
    if (!api?.getMessages || previewInFlight.has(sessionId)) return;
    const existing = get().previews[sessionId];
    if (
      !force
      && existing
      && existing.sourceUpdatedAt >= sourceUpdatedAt
      && Date.now() - existing.fetchedAt < PREVIEW_REFRESH_MS
    ) {
      return;
    }
    previewInFlight.add(sessionId);
    try {
      const messages = await api.getMessages(sessionId, FACTORY_PREVIEW_LIMIT);
      set((state) => ({
        previews: {
          ...state.previews,
          [sessionId]: {
            messages: Array.isArray(messages) ? messages.slice(-FACTORY_PREVIEW_LIMIT) : [],
            fetchedAt: Date.now(),
            sourceUpdatedAt,
          },
        },
      }));
    } catch (error) {
      console.warn('[Factory] preview load failed for', sessionId, error);
      set((state) => ({
        previews: {
          ...state.previews,
          [sessionId]: { messages: existing?.messages || [], fetchedAt: Date.now(), sourceUpdatedAt },
        },
      }));
    } finally {
      previewInFlight.delete(sessionId);
    }
  },
}));

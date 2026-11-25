/**
 * Settings picked in a fresh project chat before its first message
 * (Codex-style "Additional settings": New worktree + base branch).
 * Not persisted: once the first message goes out, the chat itself records
 * whether it runs in a worktree.
 */
import { create } from 'zustand';

export interface ChatDraftSettings {
  /** Create a worktree before the first turn. */
  worktree: boolean;
  /** Base branch for the worktree; undefined = the repo's current branch. */
  baseBranch?: string;
}

interface ChatDraftState {
  drafts: Record<string, ChatDraftSettings>;
  preparing: Record<string, boolean>;
  errors: Record<string, string | undefined>;
  setDraft: (sessionId: string, patch: Partial<ChatDraftSettings>) => void;
  clearDraft: (sessionId: string) => void;
  setPreparing: (sessionId: string, preparing: boolean) => void;
  setError: (sessionId: string, error?: string) => void;
}

export const useChatDraftStore = create<ChatDraftState>((set) => ({
  drafts: {},
  preparing: {},
  errors: {},
  setDraft: (sessionId, patch) => set((state) => ({
    drafts: { ...state.drafts, [sessionId]: { ...(state.drafts[sessionId] ?? { worktree: false }), ...patch } },
    errors: { ...state.errors, [sessionId]: undefined },
  })),
  clearDraft: (sessionId) => set((state) => {
    const drafts = { ...state.drafts };
    delete drafts[sessionId];
    return { drafts };
  }),
  setPreparing: (sessionId, preparing) => set((state) => ({ preparing: { ...state.preparing, [sessionId]: preparing } })),
  setError: (sessionId, error) => set((state) => ({ errors: { ...state.errors, [sessionId]: error } })),
}));

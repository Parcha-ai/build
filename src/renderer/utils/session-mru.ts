import type { Session } from '../../shared/types';
import { activityMs, isSessionArchived } from '../../shared/utils/session-archive';

/**
 * The chats AJ visited, most recent first: the order Ctrl+Tab walks. Opening a
 * chat doesn't touch its updatedAt (that would reorder the sidebar), so the
 * switcher keeps its own list.
 */
const KEY = 'build:session-mru';
const MAX_STORED = 40;
/** Few enough to see all of them at once. */
export const SWITCHER_LIMIT = 9;

export function touchMru(list: string[], id: string | null | undefined): string[] {
  if (!id || list[0] === id) return list;
  return [id, ...list.filter((x) => x !== id)].slice(0, MAX_STORED);
}

/**
 * The current chat, then visited chats, then the most recently active ones to
 * fill the list. Deleted and archived chats drop out; fork tabs show only if visited.
 */
export function switcherOrder(sessions: Session[], mru: string[], activeId: string | null | undefined, limit = SWITCHER_LIMIT): string[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const visited = touchMru(mru, activeId).filter((id) => {
    const s = byId.get(id);
    return !!s && (id === activeId || !isSessionArchived(s));
  });
  const seen = new Set(visited);
  const recent = visited.length >= limit ? [] : sessions
    .filter((s) => !seen.has(s.id) && !s.parentSessionId && !isSessionArchived(s))
    .sort((a, b) => activityMs(b) - activityMs(a))
    .map((s) => s.id);
  return [...visited, ...recent].slice(0, limit);
}

export function readMru(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function writeMru(list: string[]): void {
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* storage full: order lasts this run only */ }
}

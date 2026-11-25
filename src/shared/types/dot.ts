/** ChatGPT Dot ("Q") status shown in Build's pinned Q row. Read-only snapshot. */
export interface DotState {
  status: 'unknown' | 'ready' | 'paused' | 'no-dot' | 'signed-out' | 'error';
  name: string;
  color?: string;
  avatarUrl?: string;
  aeonId?: string;
  /** Official chatgpt.com page for this Dot (where sending happens). */
  webUrl?: string;
  /** Messages from the Dot newer than the user's read receipt. */
  unreadCount: number;
  latest?: { text: string; createdAt: string; fromDot: boolean };
  checkedAt?: string;
  error?: string;
}

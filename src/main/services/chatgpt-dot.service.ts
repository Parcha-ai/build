/**
 * ChatGPT Dot ("Q") — read-only status for Build's pinned Q row.
 *
 * Q lives in a ChatGPT messaging room (see .notes/chatgpt-dot.md). Build only READS:
 *   GET /backend-api/cloud-aeons/primary            → which Dot, its room and aeon id
 *   GET /backend-api/messaging/rooms/{room}          → read receipt for unread state
 *   GET /backend-api/messaging/rooms/{room}/messages → latest messages for the preview
 * Sending happens in the official chatgpt.com Dot page (QPanel webview). OpenAI gates
 * sends behind App Attest / Sentinel; Build must not imitate either.
 *
 * Auth: the ChatGPT access token Codex already stores in ~/.codex/auth.json. It is read
 * per poll, held in memory only, and never logged.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DotState } from '../../shared/types/dot';

const BASE = 'https://chatgpt.com/backend-api';
const POLL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

interface CodexAuth { access_token: string; account_id: string }

function readCodexAuth(): CodexAuth | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.codex', 'auth.json'), 'utf8'));
    const access = raw?.tokens?.access_token;
    const account = raw?.tokens?.account_id;
    return typeof access === 'string' && typeof account === 'string' ? { access_token: access, account_id: account } : null;
  } catch {
    return null;
  }
}

async function getJson(url: string, auth: CodexAuth): Promise<any> {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${auth.access_token}`,
      'ChatGPT-Account-Id': auth.account_id,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const EMPTY: DotState = { status: 'unknown', name: 'Q', unreadCount: 0 };

class ChatGptDotService {
  private state: DotState = EMPTY;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<DotState> | null = null;
  private listener: ((state: DotState) => void) | null = null;

  setChangeListener(listener: (state: DotState) => void): void {
    this.listener = listener;
  }

  getState(): DotState {
    if (!this.timer) this.start();
    return this.state;
  }

  start(): void {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => { void this.refresh(); }, POLL_MS);
  }

  refresh(): Promise<DotState> {
    if (!this.inFlight) {
      this.inFlight = this.fetchState()
        .then((next) => {
          const changed = JSON.stringify(next) !== JSON.stringify(this.state);
          this.state = next;
          if (changed) this.listener?.(next);
          return next;
        })
        .finally(() => { this.inFlight = null; });
    }
    return this.inFlight;
  }

  private async fetchState(): Promise<DotState> {
    const auth = readCodexAuth();
    if (!auth) return { ...EMPTY, status: 'signed-out', error: 'Codex is not signed in to ChatGPT on this Mac.' };
    try {
      const primary = await getJson(`${BASE}/cloud-aeons/primary`, auth);
      const selection = primary?.selection;
      const profile = primary?.profile;
      const roomId: string | undefined = selection?.messaging_room_id || profile?.messaging_room_id;
      const aeonId: string | undefined = selection?.aeon_id || profile?.id;
      if (!roomId || !aeonId) return { ...EMPTY, status: 'no-dot' };

      const [room, page] = await Promise.all([
        getJson(`${BASE}/messaging/rooms/${encodeURIComponent(roomId)}`, auth),
        getJson(`${BASE}/messaging/rooms/${encodeURIComponent(roomId)}/messages?limit=20`, auth),
      ]);
      const ownerId: string | undefined = profile?.owner_account_user_id;
      const items: any[] = Array.isArray(page?.items) ? page.items.filter((m: any) => !m?.deleted_at) : [];
      const fromDot = (m: any) => !!m?.account_user_id && m.account_user_id !== ownerId;
      const lastReadMs = Date.parse(room?.last_read_at || '') || 0;
      const unreadCount = items.filter((m) => fromDot(m) && Date.parse(m.created_at) > lastReadMs).length;
      const latest = items[items.length - 1];

      return {
        status: profile?.is_paused || profile?.is_admin_paused ? 'paused' : 'ready',
        name: profile?.display_name || 'Q',
        color: profile?.color || undefined,
        avatarUrl: profile?.avatar_url || undefined,
        aeonId,
        webUrl: `https://chatgpt.com/dots/${encodeURIComponent(aeonId)}`,
        unreadCount,
        latest: latest
          ? {
              text: String(latest.content?.text ?? latest.preview ?? '').slice(0, 400),
              createdAt: latest.created_at,
              fromDot: fromDot(latest),
            }
          : undefined,
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Keep the last good preview; just flag that the refresh failed.
      return { ...this.state, status: /HTTP 401|HTTP 403/.test(message) ? 'signed-out' : 'error', error: message };
    }
  }
}

export const chatGptDotService = new ChatGptDotService();

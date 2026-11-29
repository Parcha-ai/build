import { BrowserWindow, shell } from 'electron';
import http from 'node:http';
import crypto from 'node:crypto';
import Store from 'electron-store';
import type { GoogleCalendarEvent, LegacyCalendarPomodoroState } from '../../shared/types';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import { APP_NAME } from '../../shared/constants/brand';

type Tokens = { access_token: string; refresh_token?: string; expires_at: number };
type Calendar = { id: string; summary: string; backgroundColor?: string };

const RED_EVENT_COLOR_ID = '11';
const isRedHex = (hex = '') => {
  const value = hex.replace('#', '');
  if (!/^[0-9a-f]{6}$/i.test(value)) return false;
  const [r, g, b] = [0, 2, 4].map(i => parseInt(value.slice(i, i + 2), 16));
  return r > 150 && r > g * 1.35 && r > b * 1.25;
};

export class GoogleCalendarService {
  private store: any = new Store({ name: 'google-calendar-auth' });
  private clientId = '';
  private clientSecret = '';
  private pollTimer: NodeJS.Timeout | null = null;
  private pomodoroTimer: NodeJS.Timeout | null = null;
  private pomodoro: LegacyCalendarPomodoroState = { active: false };
  private pendingPomodoroEvent: GoogleCalendarEvent | null = null;
  private triggered = new Set<string>();
  private mainWindow: BrowserWindow | null = null;

  setMainWindow(window: BrowserWindow | null) {
    this.mainWindow = window;
  }

  configure(clientId: string, clientSecret: string) {
    this.clientId = clientId.trim();
    this.clientSecret = clientSecret.trim();
  }

  async connect(clientId: string, clientSecret: string): Promise<void> {
    this.configure(clientId, clientSecret);
    if (!this.clientId || !this.clientSecret) throw new Error('Google OAuth client ID and secret are required');
    const state = crypto.randomBytes(24).toString('hex');
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Could not start Google OAuth callback');
    const redirectUri = `http://127.0.0.1:${address.port}/oauth/google`;
    const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    auth.searchParams.set('client_id', this.clientId);
    auth.searchParams.set('redirect_uri', redirectUri);
    auth.searchParams.set('response_type', 'code');
    auth.searchParams.set('scope', 'https://www.googleapis.com/auth/calendar');
    auth.searchParams.set('access_type', 'offline');
    auth.searchParams.set('prompt', 'consent');
    auth.searchParams.set('state', state);
    await shell.openExternal(auth.toString());
    const code = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => { server.close(); reject(new Error('Google sign-in timed out')); }, 180_000);
      server.on('request', (request, response) => {
        const url = new URL(request.url || '/', redirectUri);
        if (url.pathname !== '/oauth/google') return;
        clearTimeout(timeout);
        response.end(`<h2>Google Calendar connected. You can return to ${APP_NAME}.</h2>`);
        server.close();
        if (url.searchParams.get('state') !== state) return reject(new Error('Google OAuth state mismatch'));
        const value = url.searchParams.get('code');
        if (!value) return reject(new Error(url.searchParams.get('error') || 'Google did not return an authorization code'));
        resolve(value);
      });
    });
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: this.clientId, client_secret: this.clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
    });
    const payload = await response.json() as any;
    if (!response.ok) throw new Error(payload.error_description || 'Google token exchange failed');
    this.store.set('tokens', { access_token: payload.access_token, refresh_token: payload.refresh_token, expires_at: Date.now() + payload.expires_in * 1000 });
    this.start();
  }

  disconnect() { this.store.delete('tokens'); this.stop(); }
  isConnected() { return Boolean((this.store.get('tokens') as Tokens | undefined)?.refresh_token); }

  private async accessToken(): Promise<string> {
    const tokens = this.store.get('tokens') as Tokens | undefined;
    if (!tokens) throw new Error('Google Calendar is not connected');
    if (tokens.expires_at > Date.now() + 60_000) return tokens.access_token;
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.clientId, client_secret: this.clientSecret, refresh_token: tokens.refresh_token || '', grant_type: 'refresh_token' }),
    });
    const payload = await response.json() as any;
    if (!response.ok) throw new Error(payload.error_description || 'Google Calendar session expired');
    const updated = { ...tokens, access_token: payload.access_token, expires_at: Date.now() + payload.expires_in * 1000 };
    this.store.set('tokens', updated);
    return updated.access_token;
  }

  private async api(path: string, init?: RequestInit) {
    const response = await fetch(`https://www.googleapis.com/calendar/v3${path}`, { ...init, headers: { Authorization: `Bearer ${await this.accessToken()}`, 'Content-Type': 'application/json', ...(init?.headers || {}) } });
    const payload = await response.json();
    if (!response.ok) throw new Error((payload as any).error?.message || 'Google Calendar request failed');
    return payload as any;
  }

  async listEvents(): Promise<GoogleCalendarEvent[]> {
    const calendars = (await this.api('/users/me/calendarList')).items as Calendar[];
    const timeMin = new Date(Date.now() - 60 * 60_000).toISOString();
    const timeMax = new Date(Date.now() + 14 * 86400_000).toISOString();
    const groups = await Promise.all(calendars.map(async calendar => {
      const data = await this.api(`/calendars/${encodeURIComponent(calendar.id)}/events?singleEvents=true&orderBy=startTime&timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}`);
      return (data.items || []).filter((event: any) => event.status !== 'cancelled').map((event: any) => ({
        id: event.id, calendarId: calendar.id, calendarName: calendar.summary, title: event.summary || '(untitled)',
        start: event.start?.dateTime || event.start?.date, end: event.end?.dateTime || event.end?.date,
        colorId: event.colorId, calendarColor: calendar.backgroundColor,
        isRed: event.colorId === RED_EVENT_COLOR_ID || (!event.colorId && isRedHex(calendar.backgroundColor)),
        taskId: event.extendedProperties?.private?.buildTaskId,
        taskIdentifier: event.extendedProperties?.private?.buildTaskIdentifier,
        sessionId: event.extendedProperties?.private?.buildSessionId, htmlLink: event.htmlLink,
      }));
    }));
    return groups.flat().sort((a, b) => a.start.localeCompare(b.start));
  }

  async createEvent(input: Partial<GoogleCalendarEvent>): Promise<void> {
    if (input.colorId === RED_EVENT_COLOR_ID && !input.taskId) throw new Error('Pick a task before creating a Pomodoro event');
    await this.api(`/calendars/${encodeURIComponent(input.calendarId || 'primary')}/events`, { method: 'POST', body: JSON.stringify({ summary: input.title, start: { dateTime: input.start }, end: { dateTime: input.end }, colorId: input.colorId, extendedProperties: { private: { buildTaskId: input.taskId, buildTaskIdentifier: input.taskIdentifier, buildSessionId: input.sessionId } } }) });
  }
  async updateEvent(event: GoogleCalendarEvent, updates: Partial<GoogleCalendarEvent>): Promise<void> {
    const taskId = updates.taskId ?? event.taskId;
    const sessionId = updates.sessionId ?? event.sessionId;
    if ((updates.colorId === RED_EVENT_COLOR_ID || (updates.colorId === undefined && event.isRed)) && !taskId) throw new Error('Pick a task before making this a Pomodoro event');
    const updatesLinkage = updates.taskId !== undefined || updates.taskIdentifier !== undefined || updates.sessionId !== undefined;
    await this.api(`/calendars/${encodeURIComponent(event.calendarId)}/events/${encodeURIComponent(event.id)}`, { method: 'PATCH', body: JSON.stringify({ summary: updates.title, start: updates.start ? { dateTime: updates.start } : undefined, end: updates.end ? { dateTime: updates.end } : undefined, colorId: updates.colorId, extendedProperties: updatesLinkage ? { private: { buildTaskId: taskId, buildTaskIdentifier: updates.taskIdentifier ?? event.taskIdentifier, buildSessionId: sessionId } } : undefined }) });
  }

  start() { if (this.pollTimer) return; void this.checkTriggers(); this.pollTimer = setInterval(() => void this.checkTriggers(), 30_000); }
  stop() { if (this.pollTimer) clearInterval(this.pollTimer); this.pollTimer = null; }
  private async checkTriggers() {
    if (!this.isConnected()) return;
    try {
      const now = Date.now();
      for (const event of await this.listEvents()) {
        const starts = new Date(event.start).getTime();
        const key = `${event.calendarId}:${event.id}:${event.start}`;
        if (event.isRed && event.taskId && starts <= now && starts > now - 60_000 && !this.triggered.has(key)) {
          this.triggered.add(key); this.startPomodoro(event);
        }
      }
    } catch (error) { console.error('[GoogleCalendar] Trigger poll failed:', error); }
  }
  private startPomodoro(event: GoogleCalendarEvent) {
    if (this.pomodoroTimer) clearTimeout(this.pomodoroTimer);
    this.pendingPomodoroEvent = event;
    const eventMinutes = Math.max(25, Math.ceil((new Date(event.end).getTime() - new Date(event.start).getTime()) / 60_000));
    this.pomodoro = { active: false, awaitingPlan: true, eventId: event.id, taskId: event.taskId, taskIdentifier: event.taskIdentifier, sessionId: event.sessionId, title: event.title, requiredChunks: Math.ceil(eventMinutes / 25) };
    // Calendar alarms belong in the existing Build control plane. Bringing that
    // window forward avoids spawning a second renderer with no session state (the
    // blank window users previously saw after choosing "Start planning").
    const target = this.mainWindow;
    if (target && !target.isDestroyed()) {
      if (target.isMinimized()) target.restore();
      if (!target.isVisible()) target.show();
      target.focus();
    }
    this.emitPomodoro();
  }
  previewPomodoro(event: GoogleCalendarEvent) {
    this.startPomodoro(event);
  }
  submitPomodoroPlan(chunks: string[]) {
    const required = this.pomodoro.requiredChunks || 1;
    const cleaned = chunks.map(chunk => chunk.trim()).filter(Boolean);
    if (!this.pendingPomodoroEvent || !this.pomodoro.awaitingPlan) throw new Error('No Pomodoro is waiting for a plan');
    if (cleaned.length !== required) throw new Error(`Break this work into exactly ${required} 25-minute chunk${required === 1 ? '' : 's'}`);
    this.pomodoro = { ...this.pomodoro, awaitingPlan: false, active: true, chunks: cleaned, currentChunk: 0, startedAt: new Date().toISOString(), endsAt: new Date(Date.now() + 25 * 60_000).toISOString() };
    this.emitPomodoro();
    this.scheduleNextChunk();
  }
  private scheduleNextChunk() {
    if (this.pomodoroTimer) clearTimeout(this.pomodoroTimer);
    this.pomodoroTimer = setTimeout(() => {
      const next = (this.pomodoro.currentChunk || 0) + 1;
      if (!this.pomodoro.chunks || next >= this.pomodoro.chunks.length) return this.stopPomodoro();
      this.pomodoro = { ...this.pomodoro, currentChunk: next, startedAt: new Date().toISOString(), endsAt: new Date(Date.now() + 25 * 60_000).toISOString() };
      this.emitPomodoro(); this.scheduleNextChunk();
    }, 25 * 60_000);
  }
  stopPomodoro() { if (this.pomodoroTimer) clearTimeout(this.pomodoroTimer); this.pomodoroTimer = null; this.pendingPomodoroEvent = null; this.pomodoro = { active: false }; this.emitPomodoro(); }
  getPomodoro() { return this.pomodoro; }
  private emitPomodoro() {
    const target = this.mainWindow;
    if (target && !target.isDestroyed()) {
      target.webContents.send(IPC_CHANNELS.POMODORO_CHANGED, this.pomodoro);
      return;
    }
    BrowserWindow.getAllWindows()
      .filter(window => !window.isDestroyed() && !window.webContents.getURL().startsWith('devtools://'))
      .forEach(window => window.webContents.send(IPC_CHANNELS.POMODORO_CHANGED, this.pomodoro));
  }
}

export const googleCalendarService = new GoogleCalendarService();

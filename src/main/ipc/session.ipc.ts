import { agentRunService } from '../services/agentrun/agentrun.service';
import { IpcMain } from 'electron';
import { isCaptainSession, isCrewCaptain, parseCaptainMessage } from '../../shared/utils/captain';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import { Session } from '../../shared/types';
import { SessionService } from '../services/session.service';
import { getMainWindow, broadcastToAll } from '../index';
import { browserService } from '../services/browser.service';
import { claudeService } from './claude.ipc';
import { sshService } from '../services/ssh.service';
import Store from 'electron-store';
import { v4 as uuid } from 'uuid';
import { getSessionStoreName } from '../store-names';
import { CachedStore } from '../cached-store';
import { updateInitialSessionTitle } from '../services/session-title.service';
import { stripPassphrase } from '../services/machine-secrets.service';
import { codexThreadImportEvents } from '../services/codex-threads.service';
import { backfillSessionActivity, sessionActivityEvents, setSessionArchived } from '../services/session-activity.service';
import { activityMs, isArchiveEligible, isSessionArchived, toMs } from '../../shared/utils/session-archive';

const sessionService = new SessionService();

// Export sessionService for use by other IPC handlers that need session data
export { sessionService };

export function registerSessionHandlers(ipcMain: IpcMain): void {
  // Subscribe to session status changes
  sessionService.on('statusChanged', (session) => {
    broadcastToAll(IPC_CHANNELS.SESSION_STATUS_CHANGED, session);
  });

  sessionService.on('sessionsUpdated', (sessions) => {
    broadcastToAll(IPC_CHANNELS.SESSION_LIST_UPDATED, sessions);
  });

  // Codex desktop threads imported into Build (codex-threads.service).
  codexThreadImportEvents.on('imported', () => sessionService.refreshSessionList());

  // Auto-archive: new activity on an archived chat un-archives it; refresh the lists.
  sessionActivityEvents.on('unarchived', () => sessionService.refreshSessionList());
  scheduleArchiveSweeps();

  ipcMain.handle(IPC_CHANNELS.SESSION_SET_ARCHIVED, async (_, sessionId: string, archived: boolean) => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('Invalid session id');
    setSessionArchived(sessionId, archived === true);
    console.log(`[Archive] ${sessionId.slice(0, 8)} ${archived ? 'archived' : 'unarchived'} manually`);
    sessionService.refreshSessionList();
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_CREATE, async (_, config) => {
    return sessionService.createSession(config);
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_START, async (_, sessionId: string) => {
    return sessionService.startSession(sessionId);
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_STOP, async (_, sessionId: string) => {
    return sessionService.stopSession(sessionId);
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_DELETE, async (_, sessionId: string) => {
    // Clean up service-level Maps before deleting the session data
    claudeService.cleanupSession(sessionId);
    browserService.cleanupSession(sessionId);
    const agentRun = agentRunService.config(sessionId);
    await sessionService.deleteSession(sessionId);
    if (agentRun) await agentRunService.remove(sessionId);
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_LIST, async () => {
    return sessionService.listSessions();
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_GET, async (_, sessionId: string) => {
    return sessionService.getSession(sessionId);
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_UPDATE, async (_, sessionId: string, updates) => {
    return sessionService.updateSession(sessionId, updates);
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_AUTO_TITLE, async (_, sessionId: string, userMessage: string) => {
    const session = await sessionService.getSession(sessionId);
    if (!session) return;
    // The project's Captain keeps its name (a mission Captain is titled by its mission),
    // and a Captain nudge is not the chat's task.
    if ((isCaptainSession(session) && !isCrewCaptain(session)) || parseCaptainMessage(userMessage)) return;
    await updateInitialSessionTitle({
      sessionId,
      session,
      userMessage,
      updateSession: (id, updates) => sessionService.updateSession(id, updates),
    });
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_REWIND_FORK, async (_, sessionId: string, rewindToMessageId: string) => {
    return sessionService.rewindAndForkSession(sessionId, rewindToMessageId);
  });

  // Conversation fork handlers
  ipcMain.handle(IPC_CHANNELS.SESSION_CREATE_FORK, async (
    _,
    parentSessionId: string,
    forkPoint: string,
    initialMessage?: string
  ) => {
    return sessionService.createForkFromInput(parentSessionId, forkPoint, initialMessage);
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_FAST_STACK_FORK, async (_, sessionId: string) => {
    return sessionService.fastStackForkInPlace(sessionId, () => claudeService.prepareFastStack(sessionId));
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_GET_FORK_GROUP, async (_, sessionId: string) => {
    const allSessions = await sessionService.listSessions();
    const currentSession = allSessions.find(s => s.id === sessionId);
    if (!currentSession) return [];

    // Find root session (walk up parentSessionId chain)
    let rootId = sessionId;
    let session: Session | undefined = currentSession;
    while (session?.parentSessionId) {
      rootId = session.parentSessionId;
      session = allSessions.find(s => s.id === rootId);
      if (!session) break; // Guard against missing parent
    }

    // Collect all sessions in fork group (root + all descendants)
    const root = allSessions.find(s => s.id === rootId);
    if (!root) return [];

    const forkGroup = [root, ...allSessions.filter(s => s.parentSessionId === rootId)];

    // Sort by creation order
    return forkGroup.sort((a, b) =>
      (a.forkCreatedAt || a.createdAt).getTime() - (b.forkCreatedAt || b.createdAt).getTime()
    );
  });

  /**
   * Scan remote transcripts for an SSH session's working directory.
   * Creates session records for any transcripts that don't already have one.
   * Returns the list of newly created sessions.
   */
  ipcMain.handle(IPC_CHANNELS.SESSION_SCAN_REMOTE, async (_, sessionId: string) => {
    const allSessions = await sessionService.listSessions();
    const session = allSessions.find(s => s.id === sessionId);
    if (!session?.sshConfig) return [];

    const workdir = session.sshConfig.remoteWorkdir || session.worktreePath || '';
    if (!workdir) return [];

    console.log(`[Session IPC] Scanning remote transcripts for ${sessionId.substring(0, 8)} at ${workdir}`);

    try {
      const probeId = `scan-${uuid().substring(0, 8)}`;
      const transcripts = await sshService.listRemoteTranscripts(probeId, session.sshConfig, workdir);

      // Build set of SDK session IDs we already know about
      const sessionStore = new CachedStore({ name: getSessionStoreName() }) as any;
      const mappings = (sessionStore.get('sdkSessionMappings') || {}) as Record<string, string>;
      const knownSdkIds = new Set(Object.values(mappings));
      // Also include session IDs themselves (some map to themselves)
      for (const s of allSessions) {
        knownSdkIds.add(s.id);
        if (s.sdkSessionId) knownSdkIds.add(s.sdkSessionId);
      }

      const newSessions: Session[] = [];
      for (const t of transcripts) {
        if (knownSdkIds.has(t.sessionId)) continue;

        const newSession: Session = {
          ...session,
          sshConfig: stripPassphrase(session.sshConfig),
          id: t.sessionId,
          name: `Session ${t.sessionId.substring(0, 8)}`,
          sdkSessionId: t.sessionId,
          parentSessionId: sessionId,
          childSessionIds: [],
          isRoot: false,
          tabHidden: true, // Hide by default — user opens via overflow menu
          createdAt: new Date(t.mtime * 1000),
          updatedAt: new Date(t.mtime * 1000),
          forkCreatedAt: new Date(t.mtime * 1000),
          forkPoint: 'end',
          status: 'stopped' as any,
        };

        sessionStore.set(`sessions.${t.sessionId}`, newSession);
        sessionStore.set(`sdkSessionMappings.${t.sessionId}`, t.sessionId);
        newSessions.push(newSession);
        console.log(`[Session IPC] Created session record for orphan transcript: ${t.sessionId.substring(0, 8)}`);
      }

      // Add new sessions to parent's childSessionIds
      if (newSessions.length > 0) {
        const parentChildren = [...(session.childSessionIds || [])];
        for (const ns of newSessions) {
          if (!parentChildren.includes(ns.id)) {
            parentChildren.push(ns.id);
          }
        }
        sessionStore.set(`sessions.${sessionId}.childSessionIds`, parentChildren);
        sessionStore.set(`sessions.${sessionId}.isRoot`, true);
        console.log(`[Session IPC] Added ${newSessions.length} orphan(s) as children of ${sessionId.substring(0, 8)}`);
      }

      return newSessions;
    } catch (err) {
      console.error('[Session IPC] Remote scan failed:', err);
      return [];
    }
  });
}

// ---------------------------------------------------------------------------
// Auto-archive sweep: chats idle for 30 days leave the sidebar and Factory board.
// Reversible (archive record only; nothing is deleted) and undone by new activity.
// ---------------------------------------------------------------------------

const ARCHIVE_FIRST_SWEEP_DELAY_MS = 45_000; // after startup discovery settles
const ARCHIVE_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
let archiveSweepsScheduled = false;
let archiveSweepRunning = false;

function scheduleArchiveSweeps(): void {
  if (archiveSweepsScheduled) return;
  archiveSweepsScheduled = true;
  setTimeout(() => { void runArchiveSweep('startup'); }, ARCHIVE_FIRST_SWEEP_DELAY_MS);
  setInterval(() => { void runArchiveSweep('interval'); }, ARCHIVE_SWEEP_INTERVAL_MS);
}

export async function runArchiveSweep(reason: string): Promise<{ archived: number; alreadyArchived: number; total: number }> {
  if (archiveSweepRunning) return { archived: 0, alreadyArchived: 0, total: 0 };
  archiveSweepRunning = true;
  try {
    // One-off truthful backfill for chats with no recorded activity yet.
    const before = await sessionService.listSessions();
    const backfill = await backfillSessionActivity(before.map((session) => session.id));
    const sessions = await sessionService.listSessions();

    const settingsStore = new Store({ name: 'claudette-settings' }) as any;
    const activeSessionId = (settingsStore.get('activeSessionId') as string | undefined) || null;
    const isBusy = (id: string): boolean => {
      if (claudeService.hasActiveQuery(id)) return true;
      const pending = claudeService.getPendingInteraction(id);
      return !!pending.permissionTool || pending.question;
    };

    // A tab group (root + fork tabs) archives together: judge it by its latest activity.
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const rootOf = (session: Session): string => {
      let current = session;
      for (let hops = 0; current.parentSessionId && hops < 20; hops++) {
        const parent = byId.get(current.parentSessionId);
        if (!parent) break;
        current = parent;
      }
      return current.id;
    };
    const groupActivity = new Map<string, number>();
    for (const session of sessions) {
      const root = rootOf(session);
      groupActivity.set(root, Math.max(groupActivity.get(root) || 0, activityMs(session), toMs(session.unarchivedAt)));
    }

    const now = Date.now();
    let archived = 0;
    let alreadyArchived = 0;
    const buckets = { real: { '<7d': 0, '7-30d': 0, '>=30d': 0 }, fallback: { '<7d': 0, '7-30d': 0, '>=30d': 0 } };
    for (const session of sessions) {
      const ageDays = (now - activityMs(session)) / 86_400_000;
      const bucket = ageDays < 7 ? '<7d' : ageDays < 30 ? '7-30d' : '>=30d';
      buckets[session.lastActivityAt ? 'real' : 'fallback'][bucket] += 1;
      if (isSessionArchived(session)) { alreadyArchived += 1; continue; }
      if (isArchiveEligible(session, { now, activeSessionId, isBusy, groupActivityMs: groupActivity.get(rootOf(session)) })) {
        setSessionArchived(session.id, true);
        archived += 1;
      }
    }
    console.log(
      `[Archive] Sweep (${reason}): ${archived} newly archived, ${alreadyArchived} already archived, ${sessions.length} total; `
      + `backfilled ${backfill.filled} from transcripts (${backfill.missing} without one); `
      + `activity real=${JSON.stringify(buckets.real)} fallback(updatedAt)=${JSON.stringify(buckets.fallback)}`,
    );
    if (archived > 0) sessionService.refreshSessionList();
    return { archived, alreadyArchived, total: sessions.length };
  } catch (error) {
    console.warn('[Archive] Sweep failed:', error instanceof Error ? error.message : String(error));
    return { archived: 0, alreadyArchived: 0, total: 0 };
  } finally {
    archiveSweepRunning = false;
  }
}

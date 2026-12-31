/**
 * Read-only import of Codex desktop *threads* into Build's sidebar.
 *
 * codex-projects.service brings over Codex's project list; this brings over the
 * chats inside those projects, so a thread started in the Codex app (locally or
 * on an SSH machine such as M) shows up — and resumes natively — in Build.
 *
 * Where the data lives:
 *  - Threads live in the CODEX_HOME of the machine Codex ran on. For SSH hosts
 *    that is the remote ~/.codex (Codex desktop drives a remote app-server), so
 *    we ask that machine's own `codex app-server` (thread/list, thread/read)
 *    instead of parsing rollout files.
 *  - Which project a thread is filed under is NOT on the thread (app-server
 *    `projectId` is null). The desktop keeps it locally in
 *    ~/.codex/.codex-global-state.json `thread-project-assignments`; a thread's
 *    cwd is often a ~/.codex/worktrees/<id>/<repo> checkout or a pool slot, so
 *    cwd alone files it under the wrong project.
 *
 * NEVER writes to any ~/.codex: only thread/list and thread/read are issued.
 * Each thread is imported once (ledger `codexThreadImports`), so deleting the
 * Build chat sticks. Build-originated threads (originator 'grep-build') are
 * skipped: Build already has sessions for them.
 */
import { noteSessionActivity } from './session-activity.service';
import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { promises as fsp } from 'fs';
import * as os from 'os';
import { v4 as uuid } from 'uuid';
import { CachedStore } from '../cached-store';
import { getSessionStoreName } from '../store-names';
import type { Session, SSHConfig } from '../../shared/types';
import type { Machine, Project } from '../../shared/types/workspace';
import { normalizePath } from '../../shared/utils/project-identity';
import { CodexAppServerConnection } from './codex-app-server-connection';
import {
  codexThreadTitle,
  codexTurnsToTranscript,
  fileUnderCodexProject,
  mergeNativeCodexTranscript,
  isUserFacingThread,
  placeThread,
  secToDate,
  type CodexThread,
  type MachineProjects,
} from './codex-thread-mapping';
import {
  codexProjectsFromState,
  codexThreadPlacementFromState,
  readCodexGlobalState,
  type ExternalProject,
} from './codex-projects.service';
import { findCodexBinary } from './codex.service';
import { sshService } from './ssh.service';
import { transcriptService } from './transcript.service';
import { workspaceRegistry, LOCAL_MACHINE_ID } from './workspace-registry.service';

/** Fired after an import pass created or updated sessions (session.ipc rebroadcasts the list). */
export const codexThreadImportEvents = new EventEmitter();

/** Match Build's own retention (SessionService prunes unstarred sessions after 14 days). */
const IMPORT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const MIN_IMPORT_INTERVAL_MS = 60_000;
const LIST_PAGE_SIZE = 100;
const MAX_LIST_PAGES = 10;

/** Ledger row per imported Codex thread (sessions store `codexThreadImports.<threadId>`). */
interface CodexThreadImport {
  sessionId: string;
  machineId: string;
  /** Codex thread updatedAt (unix seconds) last seen in thread/list. */
  threadUpdatedAt: number;
  /** threadUpdatedAt that the Build transcript was last synced from. */
  syncedThreadUpdatedAt?: number;
  /** When the Build transcript was last written by this importer (ms). */
  syncedAtMs?: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sessionStore = (): any => new CachedStore({ name: getSessionStoreName() });

type EndpointResolver = (machine: Machine) => Promise<SSHConfig>;
let resolveEndpoint: EndpointResolver | null = null;

/** workspace.ipc owns Machine → SSHConfig resolution (~/.ssh/config aliases); it hands it in here. */
export function configureCodexThreadImport(deps: { resolveEndpoint: EndpointResolver }): void {
  resolveEndpoint = deps.resolveEndpoint;
}

// ─── App-server access (read-only) ─────────────────────────────────────────

/**
 * Prefer the app-server build Codex desktop installed on the host (newest
 * release under ~/.codex/packages), else whatever `codex` is on the login PATH.
 */
const REMOTE_APP_SERVER_COMMAND = `bash -lc '${[
  'B=$(ls -1d "$HOME"/.codex/packages/app-server-daemon/releases/*/bin/codex 2>/dev/null | sort -V | tail -n 1)',
  '[ -n "$B" ] && [ -x "$B" ] || B=codex',
  'exec "$B" app-server',
].join('; ')}'`;

async function withAppServer<T>(machine: Machine, fn: (conn: CodexAppServerConnection) => Promise<T>): Promise<T> {
  let child: ChildProcess | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let channel: any;
  let conn: CodexAppServerConnection;
  if (machine.id === LOCAL_MACHINE_ID) {
    child = spawn(findCodexBinary(), ['app-server'], { cwd: os.homedir(), stdio: ['pipe', 'pipe', 'ignore'] });
    child.on('error', (error) => console.warn('[CodexThreads] Local app-server error:', error.message));
    conn = new CodexAppServerConnection(child.stdin!, child.stdout!);
  } else {
    if (!resolveEndpoint) throw new Error('Codex thread import is not configured');
    const config = await resolveEndpoint(machine);
    const client = await sshService.getConnectionForCodex(`machine:${machine.id}`, config);
    channel = await new Promise((resolve, reject) => {
      client.exec(REMOTE_APP_SERVER_COMMAND, (error, stream) => (error ? reject(error) : resolve(stream)));
    });
    channel.stderr?.resume();
    conn = new CodexAppServerConnection(channel, channel);
  }
  try {
    await conn.initialize();
    return await fn(conn);
  } finally {
    conn.dispose();
    try {
      if (child) child.kill();
      if (channel) {
        channel.end();
        channel.close?.();
      }
    } catch {
      /* already gone */
    }
  }
}

async function listRecentThreads(conn: CodexAppServerConnection, sinceSec: number): Promise<CodexThread[]> {
  const out: CodexThread[] = [];
  let cursor: string | null | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const result = await conn.request(
      'thread/list',
      { limit: LIST_PAGE_SIZE, sortKey: 'updated_at', ...(cursor ? { cursor } : {}) },
      45_000,
    );
    const data = (Array.isArray(result.data) ? result.data : []) as CodexThread[];
    out.push(...data);
    cursor = typeof result.nextCursor === 'string' ? result.nextCursor : null;
    const oldest = data.length ? data[data.length - 1].updatedAt ?? 0 : 0;
    if (!cursor || !data.length || oldest < sinceSec) break;
  }
  return out.filter((t) => (t.updatedAt ?? 0) >= sinceSec);
}

// ─── Thread → Build project placement ──────────────────────────────────────

async function buildMachineProjectIndex(externals: ExternalProject[]): Promise<Map<string, MachineProjects>> {
  const index = new Map<string, MachineProjects>();
  for (const ext of externals) {
    const machine = workspaceRegistry.machineForExternal(ext);
    if (!machine) continue;
    let project: Project | undefined;
    try {
      const { path: canonical } = await workspaceRegistry.canonicalizePath(machine, ext.path);
      project = workspaceRegistry.findProject(machine.id, canonical)
        || workspaceRegistry.findProject(machine.id, normalizePath(ext.path));
    } catch {
      project = undefined;
    }
    if (!project || project.hidden) continue;
    const entry: MachineProjects = index.get(machine.id) || { machine, byKey: new Map<string, Project>(), projects: [] };
    entry.byKey.set(ext.key, project);
    if (!entry.projects.includes(project)) entry.projects.push(project);
    index.set(machine.id, entry);
  }
  return index;
}

// ─── Session materialisation ───────────────────────────────────────────────

function newSessionForThread(
  thread: CodexThread,
  machine: Machine,
  project: Project,
  endpoint: SSHConfig | undefined,
): Session {
  if (!project.path) throw new Error('Codex thread import requires a project folder.');
  const cwd = thread.cwd || project.path;
  const session: Session = {
    id: uuid(),
    name: codexThreadTitle(thread),
    repoPath: cwd,
    worktreePath: cwd,
    branch: thread.gitInfo?.branch || 'main',
    status: 'running',
    ports: endpoint ? { web: 0, api: 0, debug: 0 } : { web: 3000, api: 8080, debug: 9229 },
    createdAt: secToDate(thread.createdAt ?? thread.updatedAt),
    updatedAt: secToDate(thread.updatedAt),
    setupScript: '',
    isDevMode: true,
    machineId: machine.id,
    projectId: project.id,
    ...(thread.model ? { model: `codex:${thread.model}` } : {}),
  };
  if (endpoint) {
    session.sshConfig = {
      ...endpoint,
      remoteWorkdir: cwd,
      machineId: machine.id,
      syncSettings: false,
    };
    delete session.sshConfig.passphrase;
  }
  return session;
}

/** Id of an existing session already bound to this Codex thread, if any. */
function findSessionOwningCodexThread(store: ReturnType<typeof sessionStore>, threadId: string): string | undefined {
  const sessions = (store.get('sessions') || {}) as Record<string, Session>;
  const harness = (store.get('harnessState') || {}) as Record<string, { codexThreadId?: string } | undefined>;
  for (const [id, session] of Object.entries(sessions)) {
    if (session?.remoteNativeSessionId === threadId || harness[id]?.codexThreadId === threadId) return id;
  }
  return undefined;
}

let importInFlight: Promise<void> | null = null;
let lastImportAt = 0;

/** Throttled, single-flight import pass. Safe to call after every workspace backfill. */
export function scheduleCodexThreadImport(): void {
  if (importInFlight || Date.now() - lastImportAt < MIN_IMPORT_INTERVAL_MS) return;
  lastImportAt = Date.now();
  importInFlight = importCodexThreads()
    .then(() => undefined)
    .catch((error) => console.error('[CodexThreads] Import failed:', error))
    .finally(() => {
      importInFlight = null;
    });
}

/** Manual refresh: run now (joining a pass already in flight), ignoring the throttle. */
export async function importCodexThreadsNow(): Promise<void> {
  if (importInFlight) await importInFlight;
  lastImportAt = Date.now();
  importInFlight = importCodexThreads()
    .then(() => undefined)
    .finally(() => {
      importInFlight = null;
    });
  await importInFlight;
}

export async function importCodexThreads(): Promise<{ created: number; updated: number }> {
  const state = await readCodexGlobalState();
  if (!state) return { created: 0, updated: 0 };
  const externals = codexProjectsFromState(state);
  const placement = codexThreadPlacementFromState(state);
  const index = await buildMachineProjectIndex(externals);
  const store = sessionStore();
  const sinceSec = Math.floor((Date.now() - IMPORT_WINDOW_MS) / 1000);
  let created = 0;
  let updated = 0;

  for (const mp of index.values()) {
    const { machine } = mp;
    // Chats already linked to a Codex thread go under the project Codex assigned
    // it to. Needs only local state, so it repairs filing even while the machine
    // is unreachable.
    for (const [threadId, entry] of Object.entries((store.get('codexThreadImports') || {}) as Record<string, CodexThreadImport>)) {
      if (entry?.machineId !== machine.id) continue;
      const owner = store.get(`sessions.${entry.sessionId}`) as Session | undefined;
      if (!owner || owner.projectId) continue;
      const cwd = owner.sshConfig?.remoteWorkdir || owner.worktreePath || owner.repoPath;
      const project = placeThread({ id: threadId, cwd } as CodexThread, mp, placement);
      if (project && fileUnderCodexProject(store, entry.sessionId, project)) updated += 1;
    }
    let threads: CodexThread[];
    let endpoint: SSHConfig | undefined;
    try {
      if (machine.id !== LOCAL_MACHINE_ID) {
        if (!resolveEndpoint) continue;
        endpoint = await resolveEndpoint(machine);
      }
      threads = await withAppServer(machine, (conn) => listRecentThreads(conn, sinceSec));
    } catch (error) {
      console.warn(
        `[CodexThreads] Could not list Codex threads on ${machine.displayName}:`,
        error instanceof Error ? error.message : error,
      );
      continue;
    }

    const ledger = (store.get('codexThreadImports') || {}) as Record<string, CodexThreadImport>;
    let machineCreated = 0;
    for (const thread of threads) {
      if (!isUserFacingThread(thread)) continue;
      const project = placeThread(thread, mp, placement);
      if (!project) continue;
      const seen = ledger[thread.id];
      // Codex's own thread time is real activity for the auto-archive clock (only moves forward).
      const threadActivity = thread.updatedAt ? secToDate(thread.updatedAt) : undefined;
      if (seen) {
        if (threadActivity) noteSessionActivity(seen.sessionId, threadActivity);
        if (fileUnderCodexProject(store, seen.sessionId, project)) updated += 1;
        // Already imported: keep recency in step with Codex, never resurrect a deleted chat.
        if ((thread.updatedAt ?? 0) > seen.threadUpdatedAt) {
          store.set(`codexThreadImports.${thread.id}.threadUpdatedAt`, thread.updatedAt);
          const existing = store.get(`sessions.${seen.sessionId}`) as Session | undefined;
          if (existing) {
            const next = secToDate(thread.updatedAt);
            if (new Date(existing.updatedAt).getTime() < next.getTime()) {
              store.set(`sessions.${seen.sessionId}.updatedAt`, next);
              updated += 1;
            }
          }
        }
        continue;
      }
      // Remote discovery (or a chat Build started itself) may already own this
      // thread. A second record makes the same conversation appear twice in the
      // sidebar and on the Factory board, so adopt the owner instead.
      const owner = findSessionOwningCodexThread(store, thread.id);
      if (owner) {
        if (threadActivity) noteSessionActivity(owner, threadActivity);
        if (fileUnderCodexProject(store, owner, project)) updated += 1;
        store.set(`codexThreadImports.${thread.id}`, {
          sessionId: owner,
          machineId: machine.id,
          threadUpdatedAt: thread.updatedAt ?? 0,
        } satisfies CodexThreadImport);
        continue;
      }
      const session = newSessionForThread(thread, machine, project, endpoint);
      store.set(`sessions.${session.id}`, session);
      if (threadActivity) noteSessionActivity(session.id, threadActivity);
      // Not a Claude conversation: never let getMessages() adopt an unrelated
      // remote Claude transcript at the same folder.
      store.set(`sdkSessionMappings.${session.id}`, 'new');
      // Resume the native Codex thread on the next turn (see CodexService.getThreadId).
      store.set(`harnessState.${session.id}.codexThreadId`, thread.id);
      store.set(`harnessState.${session.id}.codexImportedThreadId`, thread.id);
      store.set(`codexThreadImports.${thread.id}`, {
        sessionId: session.id,
        machineId: machine.id,
        threadUpdatedAt: thread.updatedAt ?? 0,
      } satisfies CodexThreadImport);
      created += 1;
      machineCreated += 1;
    }
    console.log(
      `[CodexThreads] ${machine.displayName}: ${threads.length} recent threads, ${machineCreated} newly imported`,
    );
  }

  if (created || updated) codexThreadImportEvents.emit('imported', { created, updated });
  return { created, updated };
}

// ─── Transcript (history) sync ─────────────────────────────────────────────

const transcriptSyncs = new Map<string, Promise<void>>();

/**
 * A remote-discovery mirror records its Codex thread on the session itself
 * (remoteNativeSessionId). If its ledger row is missing (the thread fell out
 * of the recent-threads window, or the row was lost), recreate it so turns
 * made in the Codex app keep flowing into Build instead of silently stopping.
 */
function adoptMirrorLedgerRow(
  store: ReturnType<typeof sessionStore>,
  sessionId: string,
  threadId: string,
): CodexThreadImport | undefined {
  const session = store.get(`sessions.${sessionId}`) as Session | undefined;
  if (!session || session.remoteHarness !== 'codex' || session.remoteNativeSessionId !== threadId) return undefined;
  const machineId = workspaceRegistry.machineIdForSession(session);
  if (!machineId) return undefined;
  const row: CodexThreadImport = { sessionId, machineId, threadUpdatedAt: 0 };
  store.set(`codexThreadImports.${threadId}`, row);
  console.log(`[CodexThreads] Re-linked ${sessionId.substring(0, 8)} to Codex thread ${threadId.substring(0, 8)} on ${machineId}`);
  return row;
}

/**
 * Keep a Codex-backed chat's history in step with its Codex thread. Covers
 * chats imported from the Codex app and remote-discovery mirrors of Codex
 * threads (both are in the import ledger). Fetches thread/read on first open,
 * whenever Codex has advanced the thread since the last sync, and on an
 * explicit refresh (force). New turns are merged into Build's transcript, so
 * work done in the Codex app shows up even after Build has written to the chat.
 */
export function ensureImportedCodexTranscript(sessionId: string, opts: { force?: boolean } = {}): Promise<void> {
  const store = sessionStore();
  const threadId = (store.get(`harnessState.${sessionId}.codexImportedThreadId`)
    || store.get(`harnessState.${sessionId}.codexThreadId`)) as string | undefined;
  if (!threadId) return Promise.resolve();
  const entry = (store.get(`codexThreadImports.${threadId}`) as CodexThreadImport | undefined)
    ?? adoptMirrorLedgerRow(store, sessionId, threadId);
  if (!entry || entry.sessionId !== sessionId) return Promise.resolve();
  const running = transcriptSyncs.get(sessionId);
  if (running) return running;
  const task = (async () => {
    const hasTranscript = transcriptService.hasTranscript(sessionId);
    if (hasTranscript && !opts.force) {
      // Remote discovery also stamps the mirror with the thread's mtime.
      const session = store.get(`sessions.${sessionId}`) as Session | undefined;
      const sessionSec = session?.remoteNativeSessionId === threadId && session.updatedAt
        ? Math.floor(new Date(session.updatedAt).getTime() / 1000) : 0;
      const latest = Math.max(entry.threadUpdatedAt || 0, Number.isFinite(sessionSec) ? sessionSec : 0);
      if (latest <= (entry.syncedThreadUpdatedAt ?? 0)) return;
    }
    const machine = workspaceRegistry.getMachine(entry.machineId);
    if (!machine) return;
    const thread = await withAppServer(machine, async (conn) => {
      const result = await conn.request('thread/read', { threadId, includeTurns: true }, 60_000);
      return result.thread as CodexThread | undefined;
    });
    if (!thread) return;
    const native = codexTurnsToTranscript(thread);
    const merged = hasTranscript
      ? mergeNativeCodexTranscript(transcriptService.loadMessages(sessionId), native)
      : (native.length ? native : null);
    if (merged) transcriptService.replaceMessages(sessionId, merged);
    store.set(`codexThreadImports.${threadId}.syncedThreadUpdatedAt`, thread.updatedAt ?? entry.threadUpdatedAt);
    store.set(`codexThreadImports.${threadId}.syncedAtMs`, Date.now());
    console.log(`[CodexThreads] ${merged ? `Synced ${merged.length} transcript entries` : 'Transcript already current'} for ${sessionId.substring(0, 8)} from ${machine.displayName}${opts.force ? ' (refresh)' : ''}`);
  })()
    .catch((error) => {
      console.warn(
        `[CodexThreads] Transcript sync failed for ${sessionId.substring(0, 8)}:`,
        error instanceof Error ? error.message : error,
      );
    })
    .finally(() => transcriptSyncs.delete(sessionId));
  transcriptSyncs.set(sessionId, task);
  return task;
}


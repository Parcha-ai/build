import { create } from 'zustand';
import type { Session } from '../../shared/types';
import type {
  CreateChatInProjectOptions,
  StartCaptainOptions,
  DiscoveredSshHost,
  Machine,
  MachineConnectionState,
  MachineDraft,
  MachineStatus,
  Project,
  RemoteDirEntry,
  WorkspaceSnapshot,
} from '../../shared/types/workspace';
import { useSessionStore } from './session.store';
import { useUIStore } from './ui.store';

/**
 * Codex-style workspace (Machines → Projects → Chats), renderer side.
 * The registry lives in the main process (see src/shared/types/workspace.ts);
 * this store mirrors its snapshot, wraps the IPC, and owns the small bits of
 * UI state the workspace dialogs share (Add project, project picker).
 */

/** connectionsFocusMachineId value meaning "open the Add machine flow". */
export const ADD_MACHINE_FOCUS = '__add__';

export interface AgentRunChatTarget {
  machine: Machine;
  project?: Project;
  existing?: boolean;
}

export type OrganizeMode = 'project' | 'list';
export type ProjectSort = 'updated' | 'created';

const ORGANIZE_KEY = 'build-sidebar-organize';
const SORT_KEY = 'build-sidebar-project-sort';

function readPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return (allowed as readonly string[]).includes(raw || '') ? (raw as T) : fallback;
  } catch {
    return fallback;
  }
}

function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable — preference just won't persist
  }
}

type WorkspaceApi = Window['electronAPI']['workspace'];

function api(): WorkspaceApi | null {
  return (window as unknown as { electronAPI?: { workspace?: WorkspaceApi } }).electronAPI?.workspace ?? null;
}

/** Swap a session record the main process changed (role, model…) into the session list. */
function replaceSession(session: Session): void {
  useSessionStore.setState((state) => ({
    sessions: state.sessions.map((s) => (s.id === session.id ? { ...session } : s)),
  }));
}

function requireApi(): WorkspaceApi {
  const a = api();
  if (!a) throw new Error('Workspace registry is not available in this build.');
  return a;
}

export type TestResult = MachineStatus & { homeDir?: string; codexInstalled?: boolean; claudeInstalled?: boolean };
export type BrowseResult = { path: string; parent?: string; entries: RemoteDirEntry[] };

export interface AddProjectDialogOptions {
  /** Skip the type step and go straight to the remote flow (optionally a machine). */
  remote?: boolean;
  machineId?: string;
  /** After adding, create a chat in the new project (⌘N with no project). */
  thenCreateChat?: boolean;
}

interface WorkspaceState {
  snapshot: WorkspaceSnapshot | null;
  /** True once the first snapshot attempt finished (success or not). */
  loaded: boolean;
  error: string | null;

  organize: OrganizeMode;
  sort: ProjectSort;
  setOrganize: (mode: OrganizeMode) => void;
  setSort: (sort: ProjectSort) => void;

  addProjectDialog: AddProjectDialogOptions | null;
  openAddProject: (opts?: AddProjectDialogOptions) => void;
  closeAddProject: () => void;
  agentRunChat: AgentRunChatTarget | null;
  setAgentRunChat: (target: AgentRunChatTarget | null) => void;
  projectPickerOpen: boolean;
  setProjectPickerOpen: (open: boolean) => void;
  /** Machine Settings → Connections should open in edit mode. */
  connectionsFocusMachineId: string | null;
  editConnection: (machineId: string | null) => void;
  clearConnectionsFocus: () => void;

  init: () => void;
  load: () => Promise<void>;

  // Machines
  discover: () => Promise<DiscoveredSshHost[]>;
  addDiscovered: (aliases: string[]) => Promise<Machine[]>;
  addMachine: (draft: MachineDraft) => Promise<Machine>;
  updateMachine: (id: string, patch: Partial<MachineDraft>) => Promise<Machine>;
  removeMachine: (id: string) => Promise<void>;
  testMachine: (idOrDraft: string | MachineDraft) => Promise<TestResult>;
  connectMachine: (id: string) => Promise<MachineStatus>;
  browse: (machineId: string, path?: string) => Promise<BrowseResult>;
  setPassphrase: (id: string, passphrase: string, remember: boolean) => Promise<void>;

  // Projects
  pickLocalProject: () => Promise<Project | null>;
  addProject: WorkspaceApi['addProject'];
  updateProject: (
    id: string,
    patch: { name?: string; pinned?: boolean; order?: number; runMode?: 'local' | 'worktree'; lastModel?: string; captainWatchesCrew?: boolean },
  ) => Promise<Project>;
  removeProject: (id: string) => Promise<void>;
  moveProject: (id: string, beforeId: string | null, opts?: { order?: string[]; pinned?: boolean }) => Promise<void>;
  revealProject: (id: string) => Promise<void>;

  // Chats
  requestChat: (project: Project, runMode?: 'local' | 'worktree') => Promise<void>;
  createChatInProject: (projectId: string, opts?: Omit<CreateChatInProjectOptions, 'projectId'>) => Promise<Session>;
  /** Project view: open (creating on first use) the project's Captain chat beside its board. */
  openProjectView: (projectId: string) => Promise<Session>;
  /** Project settings: the model the Captain runs on. */
  setCaptainModel: (projectId: string, model: string) => Promise<void>;
  /** Start a mission Captain in a project: AJ gives it a goal, its agents nest under it. */
  startCaptain: (projectId: string, opts?: StartCaptainOptions) => Promise<Session>;
  /** Turn an existing chat into a mission Captain (keeps its history), or back. */
  promoteToCaptain: (sessionId: string) => Promise<Session>;
  demoteCaptain: (sessionId: string) => Promise<Session>;
}

let subscribed = false;

export const useWorkspaceStore = create<WorkspaceState>((set, get) => {
  /** Run an IPC call, then re-pull the snapshot (in case CHANGED is late or missing). */
  const mutate = async <T,>(fn: (a: WorkspaceApi) => Promise<T>): Promise<T> => {
    const result = await fn(requireApi());
    void get().load();
    return result;
  };

  return {
    snapshot: null,
    loaded: false,
    error: null,

    organize: readPref<OrganizeMode>(ORGANIZE_KEY, ['project', 'list'], 'project'),
    sort: readPref<ProjectSort>(SORT_KEY, ['updated', 'created'], 'updated'),
    setOrganize: (organize) => { writePref(ORGANIZE_KEY, organize); set({ organize }); },
    setSort: (sort) => { writePref(SORT_KEY, sort); set({ sort }); },

    addProjectDialog: null,
    openAddProject: (opts = {}) => set({ addProjectDialog: opts, projectPickerOpen: false }),
    closeAddProject: () => set({ addProjectDialog: null }),
    agentRunChat: null,
    setAgentRunChat: (agentRunChat) => set({ agentRunChat, projectPickerOpen: false }),
    projectPickerOpen: false,
    setProjectPickerOpen: (projectPickerOpen) => set({ projectPickerOpen }),
    connectionsFocusMachineId: null,
    editConnection: (machineId) => {
      set({ connectionsFocusMachineId: machineId });
      useUIStore.getState().openSettings('connections');
    },
    clearConnectionsFocus: () => set({ connectionsFocusMachineId: null }),

    init: () => {
      if (!subscribed) {
        const a = api();
        if (a?.onChanged) {
          subscribed = true;
          a.onChanged((snapshot) => set({ snapshot, loaded: true, error: null }));
        }
      }
      if (!get().snapshot) void get().load();
    },

    load: async () => {
      const a = api();
      if (!a?.snapshot) {
        set({ loaded: true, error: 'Workspace registry is not available in this build.' });
        return;
      }
      try {
        const snapshot = await a.snapshot();
        set({ snapshot, loaded: true, error: null });
      } catch (err) {
        set({ loaded: true, error: err instanceof Error ? err.message : String(err) });
      }
    },

    discover: () => requireApi().discoverMachines(),
    addDiscovered: (aliases) => mutate((a) => a.addDiscoveredMachines(aliases)),
    addMachine: (draft) => mutate((a) => a.addMachine(draft)),
    updateMachine: (id, patch) => mutate((a) => a.updateMachine(id, patch)),
    removeMachine: (id) => mutate((a) => a.removeMachine(id)),
    testMachine: (idOrDraft) => mutate((a) => a.testMachine(idOrDraft)),
    connectMachine: (id) => {
      // Optimistic "connecting" so the dot/banner react immediately.
      const snap = get().snapshot;
      if (snap) {
        set({
          snapshot: {
            ...snap,
            statuses: { ...snap.statuses, [id]: { machineId: id, state: 'connecting', checkedAt: Date.now() } },
          },
        });
      }
      return mutate((a) => a.connectMachine(id));
    },
    browse: (machineId, path) => requireApi().browseMachine(machineId, path),
    setPassphrase: (id, passphrase, remember) => requireApi().setMachinePassphrase(id, passphrase, remember),

    pickLocalProject: () => mutate((a) => a.pickLocalProject()),
    addProject: (input) => mutate((a) => a.addProject(input)),
    updateProject: (id, patch) => {
      // Optimistic for pin / rename so the sidebar doesn't flicker.
      const snap = get().snapshot;
      if (snap) {
        set({
          snapshot: {
            ...snap,
            projects: snap.projects.map((p) => (p.id === id ? { ...p, ...patch, updatedAt: Date.now() } : p)),
          },
        });
      }
      return mutate((a) => a.updateProject(id, patch));
    },
    removeProject: (id) => mutate((a) => a.removeProject(id)),
    moveProject: (id, beforeId, opts) => {
      // Optimistic: renumber locally from the order the sidebar shows, like the registry does.
      const snap = get().snapshot;
      if (snap && opts?.order) {
        const list = opts.order.filter((pid) => pid !== id);
        const at = beforeId ? list.indexOf(beforeId) : -1;
        list.splice(at >= 0 ? at : list.length, 0, id);
        const rank = new Map(list.map((pid, i) => [pid, i]));
        set({
          snapshot: {
            ...snap,
            projects: snap.projects.map((p) => {
              const next = { ...p, order: rank.get(p.id) ?? p.order };
              if (p.id === id && opts.pinned !== undefined) next.pinned = opts.pinned || undefined;
              return next;
            }),
          },
        });
      }
      return mutate((a) => a.moveProject(id, beforeId, opts));
    },
    revealProject: (id) => requireApi().revealProject(id),

    requestChat: async (project, runMode) => {
      if (project.repo || project.machineId.startsWith('agentrun:')) {
        const machine = get().snapshot?.machines.find((m) => m.id === project.machineId);
        if (!machine?.serverId) throw new Error('This AgentRun machine is no longer available.');
        get().setAgentRunChat({ machine, project });
        return;
      }
      await get().createChatInProject(project.id, { runMode: runMode || 'local' });
    },

    createChatInProject: async (projectId, opts = {}) => {
      const sessionState = useSessionStore.getState();
      const project = get().snapshot?.projects.find((p) => p.id === projectId);
      // Inherit the project's model, else whatever the current chat is using.
      const activeId = sessionState.activeSessionId;
      const agentRun = !!opts.harness || !!project?.repo;
      const model = agentRun ? opts.model : opts.model || project?.lastModel || (activeId ? sessionState.selectedModel[activeId] : undefined);

      // Chats start in the project folder; the composer's "New worktree" setting
      // (seeded from project.runMode) creates the worktree before the first turn.
      const session = await requireApi().createChatInProject(
        agentRun ? { projectId, ...opts } : { runMode: 'local', ...opts, projectId, model },
      );

      const state = useSessionStore.getState();
      if (!state.sessions.some((s) => s.id === session.id)) state.addSession(session);
      if (!agentRun && model) state.setSelectedModel(session.id, model, 'api');
      const ui = useUIStore.getState();
      if (ui.isCommandCenterActive) ui.toggleCommandCenter();
      ui.closeNewSessionDialog();
      await useSessionStore.getState().setActiveSession(session.id);
      focusComposer(session.id);
      void get().load();
      return session;
    },

    openProjectView: async (projectId) => {
      const session = await requireApi().ensureCaptain(projectId);
      const state = useSessionStore.getState();
      if (!state.sessions.some((s) => s.id === session.id)) state.addSession(session);
      if (session.model && !state.selectedModel[session.id]) state.setSelectedModel(session.id, session.model, 'api');
      // Mutually exclusive with the other full-width views.
      const ui = useUIStore.getState();
      if (ui.isCommandCenterActive) ui.toggleCommandCenter();
      if (ui.isFactoryActive) ui.toggleFactory();
      if (ui.isAgentViewActive) ui.toggleAgentView();
      await useSessionStore.getState().setActiveSession(session.id);
      void get().load();
      return session;
    },

    startCaptain: async (projectId, opts = {}) => {
      const session = await requireApi().startCaptain(projectId, opts);
      const state = useSessionStore.getState();
      if (!state.sessions.some((s) => s.id === session.id)) state.addSession(session);
      if (session.model) state.setSelectedModel(session.id, session.model, 'api');
      // The Captain opens in the project view; leave the other full-width views.
      const ui = useUIStore.getState();
      if (ui.isCommandCenterActive) ui.toggleCommandCenter();
      if (ui.isFactoryActive) ui.toggleFactory();
      if (ui.isAgentViewActive) ui.toggleAgentView();
      ui.closeNewSessionDialog();
      await useSessionStore.getState().setActiveSession(session.id);
      focusComposer(session.id);
      void get().load();
      return session;
    },

    promoteToCaptain: async (sessionId) => {
      const session = await requireApi().promoteToCaptain(sessionId);
      replaceSession(session);
      if (session.model) useSessionStore.getState().setSelectedModel(session.id, session.model, 'api');
      void get().load();
      return session;
    },

    demoteCaptain: async (sessionId) => {
      const session = await requireApi().demoteCaptain(sessionId);
      replaceSession(session);
      void get().load();
      return session;
    },

    setCaptainModel: async (projectId, model) => {
      const project = await mutate((a) => a.updateProject(projectId, { captainModel: model }));
      if (project.captainSessionId) {
        useSessionStore.getState().setSelectedModel(project.captainSessionId, model, 'api');
      }
    },
  };
});

/**
 * ⌘N / sidebar "New chat": one-click chat in the active chat's project. With no
 * project (standalone chat or nothing open), open the project picker — or the
 * Add project dialog when there are no projects yet.
 */
export async function newChatInCurrentProject(): Promise<void> {
  const ws = useWorkspaceStore.getState();
  ws.init();
  if (!ws.snapshot) await ws.load();
  const snapshot = useWorkspaceStore.getState().snapshot;
  const sessionState = useSessionStore.getState();
  const active = sessionState.sessions.find((s) => s.id === sessionState.activeSessionId);
  const project = projectForSession(active, snapshot);
  if (project && !project.missing) {
    try {
      await useWorkspaceStore.getState().requestChat(project);
      return;
    } catch (err) {
      console.error('[Workspace] createChatInProject failed:', err);
    }
  }
  if (!snapshot) {
    // Registry not available (old main process): fall back to the classic dialog.
    useUIStore.getState().openNewSessionDialog();
    return;
  }
  const visible = snapshot.projects.filter((p) => !p.hidden);
  if (visible.length === 0) useWorkspaceStore.getState().openAddProject({ thenCreateChat: true });
  else useWorkspaceStore.getState().setProjectPickerOpen(true);
}

/**
 * Focus the chat composer for a freshly created session. InputArea listens for
 * `grep-insert-chat` and focuses its textarea; it may mount a beat after
 * setActiveSession, so fire twice.
 */
export function focusComposer(sessionId: string) {
  const fire = () => window.dispatchEvent(new CustomEvent('grep-insert-chat', { detail: { sessionId, content: '' } }));
  setTimeout(fire, 60);
  setTimeout(fire, 350);
}

// Session → Project mapping lives in shared/ (the main-process Captain uses it too).
import {
  STANDALONE_BUCKET,
  canonicalPath,
  machineForSession,
  mapSessionsToProjects,
  sessionProjectId,
  type SessionProjectMap,
} from '../../shared/utils/session-project-map';
export { STANDALONE_BUCKET, canonicalPath, machineForSession, mapSessionsToProjects, sessionProjectId };
export type { SessionProjectMap };

/** The registry project for one session (cheap enough for one-off lookups). */
export function projectForSession(session: Session | undefined, snapshot: WorkspaceSnapshot | null): Project | undefined {
  if (!session || !snapshot) return undefined;
  const all = useSessionStore.getState().sessions;
  let root: Session = session;
  while (root.parentSessionId) {
    const parent = all.find((s) => s.id === root.parentSessionId);
    if (!parent) break;
    root = parent;
  }
  const id = mapSessionsToProjects([root], snapshot).projectOf.get(root.id);
  return id && id !== STANDALONE_BUCKET ? snapshot.projects.find((p) => p.id === id) : undefined;
}

export function machineState(snapshot: WorkspaceSnapshot | null, machineId: string | undefined): MachineConnectionState {
  if (!machineId) return 'unknown';
  if (machineId === 'local') return 'connected';
  return snapshot?.statuses?.[machineId]?.state ?? 'unknown';
}

export function isRemoteMachine(machine: Machine | undefined): boolean {
  return !!machine && machine.id !== 'local' && machine.source !== 'local';
}

export function machineTarget(m: Machine): string {
  if (m.kind === 'agentrun') return m.serverUrl || '';
  const host = m.hostname || m.alias || '';
  const base = m.username ? `${m.username}@${host}` : host;
  return m.port && m.port !== 22 ? `${base}:${m.port}` : base;
}

/** True when an error looks like the key needs a passphrase. */
export function needsPassphrase(error: string | undefined): boolean {
  return !!error && /passphrase|encrypted (private )?key|bad decrypt/i.test(error);
}

import { create } from 'zustand';
import { v4 as uuid } from 'uuid';
import type { AppSettings, FocusTask, FocusSubtask, PomodoroState } from '../../shared/types';
import {
  diffForRoma,
  fromRomaTaskId,
  mergeRomaTasks,
  overlayFromTasks,
  pruneOverlay,
  toRomaTaskId,
  type RomaTask,
  type RomaTaskOverlay,
} from '../../shared/utils/roma-mapping';

import { linearTaskService } from '../services/linear-task.service';
import { APP_NAME } from '../../shared/constants/brand';

/**
 * Where the to-dos live:
 * - 'linear': assigned Linear issues (authoritative; Build keeps only local
 *   linkage metadata such as the linked session). The default.
 * - 'roma': a Roma list, when connected and chosen in Settings → Connections.
 *
 * The legacy local list (settings.focusTasks) is no longer shown; it is kept
 * on disk so it can still be copied into Roma (importLocalTasksToRoma).
 */
export type TaskProvider = 'linear' | 'roma';

export interface PomodoroSlotPlan {
  sessionId?: string;
  external: boolean;
  subtaskTitle: string;
  durationMinutes: number;
}

const DEFAULT_POMODORO_STATE: PomodoroState = {
  status: 'idle',
  external: false,
  durationSeconds: 25 * 60,
  remainingSeconds: 25 * 60,
};

interface TaskState {
  tasks: FocusTask[];
  focusModeEnabled: boolean;
  activeTaskId: string | null;
  pomodoroState: PomodoroState;
  isLoaded: boolean;
  /** Active task source. */
  provider: TaskProvider;
  /** Last Roma write/refresh failure, shown in the TODAY panel. */
  romaSyncError: string | null;
  /** Linear is connected (API key verified). */
  remoteConfigured: boolean;
  /** Last Linear failure. */
  remoteError: string | null;
  isSyncing: boolean;
  /** Re-fetch from the active provider (Linear or Roma). */
  refreshTasks: () => Promise<void>;

  loadTasks: () => Promise<void>;
  /** Pull the latest Roma items (no-op unless Roma is the provider or while a write is in flight). */
  refreshRemote: () => Promise<void>;
  /** Copy open legacy local to-dos into Roma (explicit, from Settings). The local list is left untouched. */
  importLocalTasksToRoma: () => Promise<number>;
  addTask: (title: string) => Promise<void>;
  updateTask: (id: string, updates: Partial<FocusTask>) => Promise<void>;
  deleteTask: (id: string) => Promise<void>;
  reorderTasks: (reordered: FocusTask[]) => Promise<void>;
  setTasks: (tasks: FocusTask[]) => Promise<void>;
  toggleFocusMode: () => Promise<void>;
  markTaskDone: (id: string) => Promise<void>;
  addSubtask: (taskId: string, title: string) => Promise<void>;
  toggleSubtask: (taskId: string, subtaskId: string) => Promise<void>;
  deleteSubtask: (taskId: string, subtaskId: string) => Promise<void>;
  startPomodoro: (taskId: string, plan: PomodoroSlotPlan) => Promise<void>;
  restartPomodoro: () => Promise<void>;
  pausePomodoro: () => Promise<void>;
  resumePomodoro: () => Promise<void>;
  stopPomodoro: () => Promise<void>;
  finishPomodoroSubtask: () => Promise<string | null>;
  syncPomodoroState: (state: PomodoroState) => void;
}

let currentProvider: TaskProvider = 'linear';

// ── Linear provider plumbing ──────────────────────────────────────────────

const persistLinearTasks = async (tasks: FocusTask[], extras?: Record<string, unknown>) => {
  await window.electronAPI.settings.set({
    linearTaskCache: tasks,
    ...extras,
  });
};

let taskOperationQueue: Promise<unknown> = Promise.resolve();
let configuredIdentity = '';
let subscribed = false;
let pendingRefresh: Promise<void> | null = null;
let cachedTaskMetadata = new Map<string, Partial<FocusTask>>();

function serializeTaskOperation<T>(operation: () => Promise<T>): Promise<T> {
  const next = taskOperationQueue.then(operation, operation);
  taskOperationQueue = next.catch(() => undefined);
  return next;
}

const isLinearTask = (task: FocusTask): boolean => Boolean(task.externalIdentifier && task.externalUrl);
const localMetadata = (task: FocusTask): Partial<FocusTask> => ({ sessionId: task.sessionId, pomodoroExternal: task.pomodoroExternal });

// ── Roma provider plumbing ────────────────────────────────────────────────
// Module state (not React state): the overlay of Build-only fields per Roma
// item, the snapshot last confirmed by Roma (to diff writes against and roll
// back to), and a counter of writes in flight (refreshes wait for them).
let romaOverlay: RomaTaskOverlay = {};
let romaConfirmed: FocusTask[] = [];
let romaWritesInFlight = 0;
/** Bumped on every local change; a refresh that started before one is discarded. */
let romaWriteGen = 0;
let romaRollback: ((tasks: FocusTask[], error: unknown) => void) | null = null;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

const persistRomaOverlay = async (tasks: FocusTask[], extras?: Record<string, unknown>) => {
  romaOverlay = overlayFromTasks(tasks, romaOverlay);
  await window.electronAPI.settings.set({ romaTaskOverlay: romaOverlay, ...extras });
};

/** Push title / done changes since the last confirmed snapshot to Roma; roll back on failure. */
const syncRomaChanges = async (tasks: FocusTask[]) => {
  const diffs = diffForRoma(romaConfirmed, tasks);
  if (!diffs.length) {
    romaConfirmed = tasks;
    return;
  }
  const before = romaConfirmed;
  romaWritesInFlight += 1;
  try {
    for (const diff of diffs) {
      await window.electronAPI.roma.updateTask(diff.itemId, { title: diff.title, completed: diff.completed });
    }
    romaConfirmed = tasks;
  } catch (error) {
    console.warn('[Roma] write failed, rolling back:', errorText(error));
    romaRollback?.(before, error);
  } finally {
    romaWritesInFlight -= 1;
  }
};

const persistRomaTasks = async (tasks: FocusTask[], extras?: Record<string, unknown>) => {
  romaWriteGen += 1;
  await persistRomaOverlay(tasks, extras);
  await syncRomaChanges(tasks);
};

/** Settings persistence for the active provider (focus/pomodoro extras included). */
const persistTasks = (tasks: FocusTask[], extras?: Record<string, unknown>) => (
  currentProvider === 'roma' ? persistRomaTasks(tasks, extras) : persistLinearTasks(tasks, extras)
);

const isRoma = () => currentProvider === 'roma';

export const useTaskStore = create<TaskState>((set, get) => {
  const configure = async (force = false): Promise<AppSettings> => {
    const settings = await window.electronAPI.settings.get() as AppSettings;
    const key = settings.linearApiKey?.trim();
    if (!key || settings.linearTasksEnabled === false) {
      const needsDisconnect = Boolean(configuredIdentity || linearTaskService.isConfigured());
      configuredIdentity = '';
      cachedTaskMetadata.clear();
      set({ remoteConfigured: false, tasks: [], activeTaskId: null, focusModeEnabled: false });
      if (needsDisconnect) await linearTaskService.clearConfiguration();
      throw new Error('Connect Linear in Settings to see your assigned issues.');
    }
    const identity = JSON.stringify([key, settings.linearTeam || '']);
    if (force || identity !== configuredIdentity || !linearTaskService.isConfigured()) {
      // A newly connected account must never inherit another account's cache.
      if (configuredIdentity !== identity) {
        if (configuredIdentity) cachedTaskMetadata.clear();
        set({ tasks: [] });
      }
      set({ remoteConfigured: false });
      await linearTaskService.configure(key, settings.linearTeam || '');
      configuredIdentity = identity;
    }
    set({ remoteConfigured: true });
    return settings;
  };

  const refresh = async (): Promise<void> => {
    const remoteTasks = await linearTaskService.listTasks();
    // The provider may have switched to Roma while the request was in flight.
    if (isRoma()) return;
    const old = new Map(get().tasks.map(task => [task.id, task]));
    const tasks = remoteTasks.map(task => ({ ...task, ...(old.has(task.id) ? localMetadata(old.get(task.id)!) : cachedTaskMetadata.get(task.id) || {}) }));
    cachedTaskMetadata = new Map(tasks.map(task => [task.id, localMetadata(task)]));
    const activeTaskId = tasks.some(task => task.id === get().activeTaskId) ? get().activeTaskId : null;
    set({ tasks, activeTaskId, focusModeEnabled: Boolean(activeTaskId && get().focusModeEnabled) });
    await persistLinearTasks(tasks, { focusModeActiveTaskId: activeTaskId, focusModeEnabled: Boolean(activeTaskId && get().focusModeEnabled) });
  };

  const remoteOperation = (operation: () => Promise<void>, reject = true): Promise<void> => serializeTaskOperation(async () => {
    set({ isSyncing: true, remoteError: null });
    try {
      await configure();
      await operation();
    } catch (error) {
      set({ remoteError: error instanceof Error ? error.message : String(error) });
      if (reject) throw error;
    } finally {
      set({ isSyncing: false, isLoaded: true });
    }
  });

  const requireTask = (id: string): FocusTask => {
    const task = get().tasks.find(candidate => candidate.id === id && isLinearTask(candidate));
    if (!task) throw new Error('This Linear issue is no longer in your assigned list. Refresh and try again.');
    return task;
  };

  const loadLinear = () => serializeTaskOperation(async () => {
    set({ isSyncing: true, remoteError: null });
    try {
      const settings = await window.electronAPI.settings.get() as AppSettings & { linearTaskCache?: FocusTask[] };
      if (!get().isLoaded || get().provider !== 'linear') {
        // Persisted issues may belong to a different account. Hydrate only
        // local linkage metadata, applied after authoritative IDs are fetched.
        cachedTaskMetadata = new Map((settings.linearTaskCache || settings.focusTasks || [])
          .filter(isLinearTask).map(task => [task.id, localMetadata(task)]));
        set({ tasks: [], focusModeEnabled: settings.focusModeEnabled || false, activeTaskId: settings.focusModeActiveTaskId || null });
      }
      set({ provider: 'linear', romaSyncError: null, pomodoroState: await window.electronAPI.pomodoro.getState() });
      await configure(true);
      await refresh();
    } catch (error) {
      set({ remoteError: error instanceof Error ? error.message : String(error) });
    } finally {
      set({ isSyncing: false, isLoaded: true });
    }
  });

  const loadRoma = async (appSettings: AppSettings) => {
    const pomodoroState = await window.electronAPI.pomodoro.getState();
    // Roma: render the last fetch immediately, then refresh from the network.
    romaOverlay = appSettings.romaTaskOverlay || {};
    const cached = mergeRomaTasks(appSettings.romaTaskCache || [], romaOverlay);
    romaConfirmed = cached;
    set({
      tasks: cached,
      focusModeEnabled: appSettings.focusModeEnabled || false,
      activeTaskId: appSettings.focusModeActiveTaskId || null,
      pomodoroState,
      isLoaded: true,
      provider: 'roma',
      romaSyncError: null,
      remoteError: null,
      isSyncing: false,
    });
    await get().refreshRemote();
  };

  return {
  tasks: [],
  focusModeEnabled: false,
  activeTaskId: null,
  pomodoroState: DEFAULT_POMODORO_STATE,
  isLoaded: false,
  provider: 'linear',
  romaSyncError: null,
  remoteConfigured: false,
  remoteError: null,
  isSyncing: false,

  loadTasks: async () => {
    if (!subscribed) {
      subscribed = true;
      linearTaskService.subscribe(() => { if (!isRoma()) void get().refreshTasks(); });
    }
    romaRollback = (tasks, error) => {
      set({ tasks, romaSyncError: `Roma didn't take that change: ${errorText(error)}` });
      void persistRomaOverlay(tasks);
    };
    const settings = await window.electronAPI.settings.get() as AppSettings;
    const romaStatus = settings.taskProvider === 'roma'
      ? await Promise.resolve(window.electronAPI.roma?.status?.({ noFetch: true })).catch(() => null)
      : null;
    if (settings.taskProvider === 'roma' && romaStatus?.connected) {
      currentProvider = 'roma';
      await loadRoma(settings);
      return;
    }
    currentProvider = 'linear';
    await loadLinear();
  },

  refreshTasks: () => {
    if (isRoma()) return get().refreshRemote();
    if (!pendingRefresh) {
      pendingRefresh = remoteOperation(refresh, false).finally(() => { pendingRefresh = null; });
    }
    return pendingRefresh;
  },

  refreshRemote: async () => {
    if (!isRoma() || romaWritesInFlight > 0) return;
    const gen = romaWriteGen;
    let remote: RomaTask[];
    try {
      remote = await window.electronAPI.roma.listTasks();
    } catch (error) {
      set({ romaSyncError: `Couldn't reach Roma: ${errorText(error)}` });
      return;
    }
    // A write started while we were fetching: its result wins; try next tick.
    if (!isRoma() || romaWritesInFlight > 0 || gen !== romaWriteGen) return;
    romaOverlay = pruneOverlay(romaOverlay, remote.map((t) => t.id));
    const merged = mergeRomaTasks(remote, romaOverlay);
    romaConfirmed = merged;
    const changed = JSON.stringify(merged) !== JSON.stringify(get().tasks);
    set({ ...(changed ? { tasks: merged } : {}), romaSyncError: null });
    romaOverlay = overlayFromTasks(merged, romaOverlay);
    await window.electronAPI.settings.set({ romaTaskCache: remote, romaTaskOverlay: romaOverlay });
  },

  importLocalTasksToRoma: async () => {
    const settings = (await window.electronAPI.settings.get()) as AppSettings;
    const open = (settings.focusTasks || []).filter((t) => t.status !== 'done').sort((a, b) => a.order - b.order);
    if (!open.length) return 0;
    // externalId makes a repeat import return the existing Roma items instead of duplicates.
    const created = await window.electronAPI.roma.createTasks(open.map((t) => ({ title: t.title, externalId: `build:${t.id}` })));
    const overlay: RomaTaskOverlay = { ...(settings.romaTaskOverlay || romaOverlay) };
    created.forEach((task, index) => {
      const local = open[index];
      if (!task || !local) return;
      const id = toRomaTaskId(task.id);
      overlay[id] = {
        ...overlay[id],
        ...(local.sessionId ? { sessionId: local.sessionId } : {}),
        ...(local.subtasks?.length ? { subtasks: local.subtasks } : {}),
        ...(local.pomodoroExternal ? { pomodoroExternal: true } : {}),
      };
    });
    romaOverlay = overlay;
    await window.electronAPI.settings.set({ romaTaskOverlay: overlay });
    if (isRoma()) await get().refreshRemote();
    return created.filter(Boolean).length;
  },

  addTask: async (title) => {
    if (!isRoma()) {
      return remoteOperation(async () => {
        await linearTaskService.createTask(title.trim());
        await refresh();
      });
    }
    const pendingId = `pending-roma-${uuid()}`;
    const optimistic: FocusTask = {
      id: pendingId,
      title,
      order: get().tasks.length,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    set({ tasks: [...get().tasks, optimistic], romaSyncError: null });
    romaWriteGen += 1;
    romaWritesInFlight += 1;
    try {
      const created = await window.electronAPI.roma.createTask(title);
      const realId = toRomaTaskId(created.id);
      const tasks = get().tasks.map((t) => (t.id === pendingId ? { ...t, id: realId, title: created.title || t.title } : t));
      set({
        tasks,
        ...(get().activeTaskId === pendingId ? { activeTaskId: realId } : {}),
      });
      romaConfirmed = [...romaConfirmed, tasks.find((t) => t.id === realId)!];
      await persistRomaOverlay(tasks);
    } catch (error) {
      set({
        tasks: get().tasks.filter((t) => t.id !== pendingId),
        romaSyncError: `Couldn't add "${title}" to Roma: ${errorText(error)}`,
      });
    } finally {
      romaWritesInFlight -= 1;
    }
  },

  updateTask: async (id, updates) => {
    if (isRoma()) {
      const tasks = get().tasks.map(t => t.id === id ? { ...t, ...updates } : t);
      set({ tasks });
      await persistRomaTasks(tasks);
      return;
    }
    return remoteOperation(async () => {
      const task = requireTask(id);
      const remoteUpdates: Partial<FocusTask> = {};
      for (const key of ['title', 'status', 'externalPriority', 'dueAt'] as const) {
        if (key in updates) Object.assign(remoteUpdates, { [key]: updates[key] });
      }
      if (Object.keys(remoteUpdates).length) await linearTaskService.updateTask(task, remoteUpdates);
      const tasks = get().tasks.map(candidate => candidate.id === id ? {
        ...candidate,
        ...('sessionId' in updates ? { sessionId: updates.sessionId } : {}),
        ...('pomodoroExternal' in updates ? { pomodoroExternal: updates.pomodoroExternal } : {}),
      } : candidate);
      set({ tasks });
      if (Object.keys(remoteUpdates).length) await refresh();
      else await persistLinearTasks(tasks);
    });
  },

  deleteTask: async (id) => {
    if (!isRoma()) {
      return remoteOperation(async () => {
        await linearTaskService.archiveTask(requireTask(id));
        if (get().pomodoroState.taskId === id && get().pomodoroState.status !== 'idle') await get().stopPomodoro();
        await refresh();
      });
    }
    if (get().pomodoroState.taskId === id && get().pomodoroState.status !== 'idle') {
      await get().stopPomodoro();
    }
    const itemId = fromRomaTaskId(id);
    if (itemId) {
      const before = get().tasks;
      const tasks = before.filter(t => t.id !== id).map((t, i) => ({ ...t, order: i }));
      set({ tasks, romaSyncError: null });
      romaWriteGen += 1;
      romaWritesInFlight += 1;
      try {
        // Soft delete: Roma keeps it in its trash for ~30 days.
        await window.electronAPI.roma.deleteTask(itemId);
        romaConfirmed = romaConfirmed.filter(t => t.id !== id);
        await persistRomaOverlay(tasks);
      } catch (error) {
        set({ tasks: before, romaSyncError: `Couldn't delete in Roma: ${errorText(error)}` });
      } finally {
        romaWritesInFlight -= 1;
      }
      return;
    }
    const tasks = get().tasks.filter(t => t.id !== id);
    tasks.forEach((t, i) => t.order = i);
    set({ tasks });
    await persistRomaTasks(tasks);
  },

  reorderTasks: async (reordered) => {
    if (isRoma()) {
      reordered.forEach((t, i) => t.order = i);
      set({ tasks: reordered });
      await persistRomaTasks(reordered);
      return;
    }
    return remoteOperation(async () => {
      const current = new Map(get().tasks.map(task => [task.id, task]));
      const seen = new Set<string>();
      const ordered = [...reordered, ...get().tasks].filter(task => {
        if (!current.has(task.id) || seen.has(task.id)) return false;
        seen.add(task.id);
        return true;
      }).map((task, order) => ({ ...current.get(task.id)!, order }));
      await linearTaskService.reorderTasks(ordered);
      await refresh();
    });
  },

  setTasks: async (tasks) => {
    // Daily planning can reorder Linear issues, but cannot replace the assigned Linear list.
    if (!isRoma()) return get().reorderTasks(tasks);
    // A to-do dropped from the list here is hidden in Build, not deleted in Roma.
    const kept = new Set(tasks.map(t => t.id));
    for (const t of get().tasks) {
      if (!kept.has(t.id) && fromRomaTaskId(t.id)) romaOverlay[t.id] = { ...romaOverlay[t.id], hidden: true };
    }
    tasks.forEach((t, i) => t.order = i);
    set({ tasks });
    await persistRomaTasks(tasks);
  },

  toggleFocusMode: async () => {
    if (!isRoma()) {
      const enabled = !get().focusModeEnabled;
      const first = enabled ? [...get().tasks].sort((a, b) => a.order - b.order).find(task => task.status !== 'done') : undefined;
      set({ focusModeEnabled: Boolean(first), activeTaskId: first?.id || null });
      await persistLinearTasks(get().tasks, { focusModeEnabled: Boolean(first), focusModeActiveTaskId: first?.id || null });
      if (first?.sessionId) {
        const { useSessionStore } = await import('./session.store');
        await useSessionStore.getState().setActiveSession(first.sessionId);
      }
      return;
    }

    const { focusModeEnabled, tasks } = get();
    const newEnabled = !focusModeEnabled;

    if (newEnabled) {
      // Find first incomplete task (by order), with or without a session
      const sorted = [...tasks].sort((a, b) => a.order - b.order);
      const firstIncomplete = sorted.find(t => t.status !== 'done');
      if (firstIncomplete) {
        const activeId = firstIncomplete.id;
        const updated = tasks.map(t =>
          t.id === activeId ? { ...t, status: 'active' as const } : t
        );
        set({ tasks: updated, focusModeEnabled: true, activeTaskId: activeId });
        await persistRomaTasks(updated, { focusModeEnabled: true, focusModeActiveTaskId: activeId });

        // Switch to the task's linked session if it has one
        if (firstIncomplete.sessionId) {
          const { useSessionStore } = await import('./session.store');
          useSessionStore.getState().setActiveSession(firstIncomplete.sessionId);
        }
        return;
      }
    }

    // Disable focus mode — reset all active tasks back to pending
    const updated = tasks.map(t =>
      t.status === 'active' ? { ...t, status: 'pending' as const } : t
    );
    set({ tasks: updated, focusModeEnabled: false, activeTaskId: null });
    await persistRomaTasks(updated, { focusModeEnabled: false, focusModeActiveTaskId: undefined });
  },

  markTaskDone: async (id) => {
    if (!isRoma()) {
      await get().updateTask(id, { status: 'done' });
      if (get().pomodoroState.taskId === id && get().pomodoroState.status !== 'idle') await get().stopPomodoro();
      return;
    }
    if (get().pomodoroState.taskId === id && get().pomodoroState.status !== 'idle') {
      await get().stopPomodoro();
    }
    const { tasks, focusModeEnabled } = get();
    const updated = tasks.map(t =>
      t.id === id ? { ...t, status: 'done' as const, completedAt: new Date().toISOString() } : t
    );

    // Find next pending task with a session
    if (focusModeEnabled) {
      const next = updated.find(t => t.status === 'pending' && (t.sessionId || t.pomodoroExternal));
      if (next) {
        const withNext = updated.map(t =>
          t.id === next.id ? { ...t, status: 'active' as const } : t
        );
        set({ tasks: withNext, activeTaskId: next.id });
        await persistRomaTasks(withNext, { focusModeActiveTaskId: next.id });
        return;
      }
      // All done - disable focus mode
      set({ tasks: updated, focusModeEnabled: false, activeTaskId: null });
      await persistRomaTasks(updated, { focusModeEnabled: false, focusModeActiveTaskId: null });
      return;
    }

    set({ tasks: updated });
    await persistRomaTasks(updated);
  },

  addSubtask: async (taskId, title) => {
    if (!isRoma()) {
      return remoteOperation(async () => {
        requireTask(taskId);
        await linearTaskService.createStep(taskId, title.trim());
        await refresh();
      });
    }
    const tasks = get().tasks.map(t => {
      if (t.id !== taskId) return t;
      const subtask: FocusSubtask = { id: uuid(), title, done: false };
      return { ...t, subtasks: [...(t.subtasks || []), subtask] };
    });
    set({ tasks });
    await persistRomaTasks(tasks);
  },

  toggleSubtask: async (taskId, subtaskId) => {
    if (!isRoma()) {
      return remoteOperation(async () => {
        requireTask(taskId);
        await linearTaskService.toggleStep(taskId, subtaskId);
        await refresh();
      });
    }
    const tasks = get().tasks.map(t => {
      if (t.id !== taskId) return t;
      return {
        ...t,
        subtasks: (t.subtasks || []).map(st =>
          st.id === subtaskId ? { ...st, done: !st.done } : st
        ),
      };
    });
    set({ tasks });
    await persistRomaTasks(tasks);
  },

  deleteSubtask: async (taskId, subtaskId) => {
    if (!isRoma()) {
      return remoteOperation(async () => {
        requireTask(taskId);
        await linearTaskService.deleteStep(taskId, subtaskId);
        await refresh();
      });
    }
    const tasks = get().tasks.map(t => {
      if (t.id !== taskId) return t;
      return { ...t, subtasks: (t.subtasks || []).filter(st => st.id !== subtaskId) };
    });
    set({ tasks });
    await persistRomaTasks(tasks);
  },

  startPomodoro: async (taskId, plan) => {
    const task = get().tasks.find(candidate => candidate.id === taskId);
    if (!task) throw new Error('Task not found');
    if (!plan.external && !plan.sessionId) throw new Error(`Choose a ${APP_NAME} session or Outside ${APP_NAME}`);
    const subtaskTitle = plan.subtaskTitle.trim();
    if (!subtaskTitle) throw new Error('Describe the one subtask for this focus slot');

    const subtask: FocusSubtask = { id: uuid(), title: subtaskTitle, done: false };
    const roma = isRoma();
    const tasks = get().tasks.map(candidate => {
      if (candidate.id === taskId) {
        return {
          ...candidate,
          sessionId: plan.external ? undefined : plan.sessionId,
          pomodoroExternal: plan.external,
          // Roma to-dos carry Build's focus state and the slot plan as a subtask.
          // Linear issues keep their workflow state, and a timer plan is not a sub-issue.
          ...(roma ? { status: 'active' as const, subtasks: [...(candidate.subtasks || []), subtask] } : {}),
        };
      }
      return roma && candidate.status === 'active'
        ? { ...candidate, status: 'pending' as const }
        : candidate;
    });

    set({ tasks, focusModeEnabled: true, activeTaskId: taskId });
    await persistTasks(tasks, { focusModeEnabled: true, focusModeActiveTaskId: taskId });
    const pomodoroState = await window.electronAPI.pomodoro.start({
      taskId,
      taskTitle: task.title,
      subtaskId: subtask.id,
      subtaskTitle,
      sessionId: plan.external ? undefined : plan.sessionId,
      external: plan.external,
      durationMinutes: plan.durationMinutes,
    });
    set({ pomodoroState });

    if (!plan.external && plan.sessionId) {
      const { useSessionStore } = await import('./session.store');
      await useSessionStore.getState().setActiveSession(plan.sessionId);
    }
  },

  restartPomodoro: async () => {
    const current = get().pomodoroState;
    if (!current.taskId || !current.taskTitle || !current.subtaskId || !current.subtaskTitle) return;
    const pomodoroState = await window.electronAPI.pomodoro.start({
      taskId: current.taskId,
      taskTitle: current.taskTitle,
      subtaskId: current.subtaskId,
      subtaskTitle: current.subtaskTitle,
      sessionId: current.sessionId,
      external: current.external,
      durationMinutes: Math.max(1, Math.round(current.durationSeconds / 60)),
    });
    set({ pomodoroState });
    if (current.sessionId) {
      const { useSessionStore } = await import('./session.store');
      await useSessionStore.getState().setActiveSession(current.sessionId);
    }
  },

  pausePomodoro: async () => {
    set({ pomodoroState: await window.electronAPI.pomodoro.pause() });
  },

  resumePomodoro: async () => {
    set({ pomodoroState: await window.electronAPI.pomodoro.resume() });
  },

  stopPomodoro: async () => {
    const pomodoroState = await window.electronAPI.pomodoro.stop();
    // Only Roma to-dos carry Build's 'active' state; Linear states are authoritative.
    const tasks = isRoma()
      ? get().tasks.map(task => task.status === 'active' ? { ...task, status: 'pending' as const } : task)
      : get().tasks;
    set({ tasks, pomodoroState, focusModeEnabled: false, activeTaskId: null });
    await persistTasks(tasks, { focusModeEnabled: false, focusModeActiveTaskId: undefined });
  },

  finishPomodoroSubtask: async () => {
    const current = get().pomodoroState;
    if (!current.taskId || !current.subtaskId) return null;
    if (isRoma()) {
      const tasks = get().tasks.map(task => task.id !== current.taskId ? task : {
        ...task,
        subtasks: (task.subtasks || []).map(subtask => subtask.id === current.subtaskId
          ? { ...subtask, done: true }
          : subtask),
      });
      set({ tasks });
      await persistRomaTasks(tasks);
    }
    // For Linear, a focus-slot plan is local timer metadata, not an issue/sub-issue status.
    await get().stopPomodoro();
    return current.taskId;
  },

  syncPomodoroState: (pomodoroState) => {
    const previous = get().pomodoroState;
    if (pomodoroState.status === 'idle' && previous.status !== 'idle') {
      const tasks = isRoma()
        ? get().tasks.map(task => task.status === 'active' ? { ...task, status: 'pending' as const } : task)
        : get().tasks;
      set({ tasks, pomodoroState, focusModeEnabled: false, activeTaskId: null });
      void persistTasks(tasks, { focusModeEnabled: false, focusModeActiveTaskId: undefined });
      return;
    }
    set({ pomodoroState });
  },
};
});

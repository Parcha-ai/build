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

export type TaskProvider = 'local' | 'roma';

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
  /** Where the to-dos live: Build's local list, or Roma (when connected and enabled). */
  provider: TaskProvider;
  /** Last Roma write/refresh failure, shown in the TODAY panel. */
  romaSyncError: string | null;

  loadTasks: () => Promise<void>;
  /** Pull the latest Roma items (no-op for local tasks or while a write is in flight). */
  refreshRemote: () => Promise<void>;
  /** Copy open local to-dos into Roma (explicit, from Settings). Local list is left untouched. */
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

// ── Roma provider plumbing ────────────────────────────────────────────────
// Module state (not React state): the overlay of Build-only fields per Roma
// item, the snapshot last confirmed by Roma (to diff writes against and roll
// back to), and a counter of writes in flight (refreshes wait for them).
let currentProvider: TaskProvider = 'local';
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

const persistTasks = async (tasks: FocusTask[], extras?: Record<string, unknown>) => {
  if (currentProvider === 'roma') {
    romaWriteGen += 1;
    await persistRomaOverlay(tasks, extras);
    await syncRomaChanges(tasks);
    return;
  }
  await window.electronAPI.settings.set({
    focusTasks: tasks,
    ...extras,
  });
};

export const useTaskStore = create<TaskState>((set, get) => ({
  tasks: [],
  focusModeEnabled: false,
  activeTaskId: null,
  pomodoroState: DEFAULT_POMODORO_STATE,
  isLoaded: false,
  provider: 'local',
  romaSyncError: null,

  loadTasks: async () => {
    romaRollback = (tasks, error) => {
      set({ tasks, romaSyncError: `Roma didn't take that change: ${errorText(error)}` });
      void persistRomaOverlay(tasks);
    };
    const [settings, pomodoroState, romaStatus] = await Promise.all([
      window.electronAPI.settings.get(),
      window.electronAPI.pomodoro.getState(),
      window.electronAPI.roma.status({ noFetch: true }).catch(() => null),
    ]);
    const appSettings = settings as AppSettings;
    const useRoma = appSettings.taskProvider === 'roma' && !!romaStatus?.connected;
    currentProvider = useRoma ? 'roma' : 'local';
    const common = {
      focusModeEnabled: appSettings.focusModeEnabled || false,
      activeTaskId: appSettings.focusModeActiveTaskId || null,
      pomodoroState,
      isLoaded: true,
      provider: currentProvider,
      romaSyncError: null,
    };
    if (!useRoma) {
      set({ ...common, tasks: appSettings.focusTasks || [] });
      return;
    }
    // Roma: render the last fetch immediately, then refresh from the network.
    romaOverlay = appSettings.romaTaskOverlay || {};
    const cached = mergeRomaTasks(appSettings.romaTaskCache || [], romaOverlay);
    romaConfirmed = cached;
    set({ ...common, tasks: cached });
    await get().refreshRemote();
  },

  refreshRemote: async () => {
    if (currentProvider !== 'roma' || romaWritesInFlight > 0) return;
    const gen = romaWriteGen;
    let remote: RomaTask[];
    try {
      remote = await window.electronAPI.roma.listTasks();
    } catch (error) {
      set({ romaSyncError: `Couldn't reach Roma: ${errorText(error)}` });
      return;
    }
    // A write started while we were fetching: its result wins; try next tick.
    if (currentProvider !== 'roma' || romaWritesInFlight > 0 || gen !== romaWriteGen) return;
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
    if (currentProvider === 'roma') await get().refreshRemote();
    return created.filter(Boolean).length;
  },

  addTask: async (title) => {
    if (currentProvider === 'roma') {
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
      return;
    }
    const tasks = [...get().tasks];
    const newTask: FocusTask = {
      id: uuid(),
      title,
      order: tasks.length,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    tasks.push(newTask);
    set({ tasks });
    await persistTasks(tasks);
  },

  updateTask: async (id, updates) => {
    const tasks = get().tasks.map(t => t.id === id ? { ...t, ...updates } : t);
    set({ tasks });
    await persistTasks(tasks);
  },

  deleteTask: async (id) => {
    if (get().pomodoroState.taskId === id && get().pomodoroState.status !== 'idle') {
      await get().stopPomodoro();
    }
    const itemId = fromRomaTaskId(id);
    if (currentProvider === 'roma' && itemId) {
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
    // Recompute order
    tasks.forEach((t, i) => t.order = i);
    set({ tasks });
    await persistTasks(tasks);
  },

  reorderTasks: async (reordered) => {
    reordered.forEach((t, i) => t.order = i);
    set({ tasks: reordered });
    await persistTasks(reordered);
  },

  setTasks: async (tasks) => {
    if (currentProvider === 'roma') {
      // A to-do dropped from the list here is hidden in Build, not deleted in Roma.
      const kept = new Set(tasks.map(t => t.id));
      for (const t of get().tasks) {
        if (!kept.has(t.id) && fromRomaTaskId(t.id)) romaOverlay[t.id] = { ...romaOverlay[t.id], hidden: true };
      }
    }
    tasks.forEach((t, i) => t.order = i);
    set({ tasks });
    await persistTasks(tasks);
  },

  toggleFocusMode: async () => {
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
        await persistTasks(updated, { focusModeEnabled: true, focusModeActiveTaskId: activeId });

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
    await persistTasks(updated, { focusModeEnabled: false, focusModeActiveTaskId: undefined });
  },

  markTaskDone: async (id) => {
    if (get().pomodoroState.taskId === id && get().pomodoroState.status !== 'idle') {
      await get().stopPomodoro();
    }
    const { tasks, focusModeEnabled } = get();
    const updated = tasks.map(t =>
      t.id === id ? { ...t, status: 'done' as const, completedAt: new Date().toISOString() } : t
    );

    // Find next pending task with a session
    let nextActiveId: string | null = null;
    if (focusModeEnabled) {
      const next = updated.find(t => t.status === 'pending' && (t.sessionId || t.pomodoroExternal));
      if (next) {
        nextActiveId = next.id;
        const withNext = updated.map(t =>
          t.id === next.id ? { ...t, status: 'active' as const } : t
        );
        set({ tasks: withNext, activeTaskId: nextActiveId });
        await persistTasks(withNext, { focusModeActiveTaskId: nextActiveId });
        return;
      }
      // All done - disable focus mode
      set({ tasks: updated, focusModeEnabled: false, activeTaskId: null });
      await persistTasks(updated, { focusModeEnabled: false, focusModeActiveTaskId: null });
      return;
    }

    set({ tasks: updated });
    await persistTasks(updated);
  },

  addSubtask: async (taskId, title) => {
    const tasks = get().tasks.map(t => {
      if (t.id !== taskId) return t;
      const subtask: FocusSubtask = { id: uuid(), title, done: false };
      return { ...t, subtasks: [...(t.subtasks || []), subtask] };
    });
    set({ tasks });
    await persistTasks(tasks);
  },

  toggleSubtask: async (taskId, subtaskId) => {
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
    await persistTasks(tasks);
  },

  deleteSubtask: async (taskId, subtaskId) => {
    const tasks = get().tasks.map(t => {
      if (t.id !== taskId) return t;
      return { ...t, subtasks: (t.subtasks || []).filter(st => st.id !== subtaskId) };
    });
    set({ tasks });
    await persistTasks(tasks);
  },

  startPomodoro: async (taskId, plan) => {
    const task = get().tasks.find(candidate => candidate.id === taskId);
    if (!task) throw new Error('Task not found');
    if (!plan.external && !plan.sessionId) throw new Error('Choose a Build session or Outside Build');
    const subtaskTitle = plan.subtaskTitle.trim();
    if (!subtaskTitle) throw new Error('Describe the one subtask for this focus slot');

    const subtask: FocusSubtask = { id: uuid(), title: subtaskTitle, done: false };
    const tasks = get().tasks.map(candidate => {
      if (candidate.id === taskId) {
        return {
          ...candidate,
          status: 'active' as const,
          sessionId: plan.external ? undefined : plan.sessionId,
          pomodoroExternal: plan.external,
          subtasks: [...(candidate.subtasks || []), subtask],
        };
      }
      return candidate.status === 'active'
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
    const tasks = get().tasks.map(task => task.status === 'active'
      ? { ...task, status: 'pending' as const }
      : task);
    set({ tasks, pomodoroState, focusModeEnabled: false, activeTaskId: null });
    await persistTasks(tasks, { focusModeEnabled: false, focusModeActiveTaskId: undefined });
  },

  finishPomodoroSubtask: async () => {
    const current = get().pomodoroState;
    if (!current.taskId || !current.subtaskId) return null;
    const tasks = get().tasks.map(task => task.id !== current.taskId ? task : {
      ...task,
      subtasks: (task.subtasks || []).map(subtask => subtask.id === current.subtaskId
        ? { ...subtask, done: true }
        : subtask),
    });
    set({ tasks });
    await persistTasks(tasks);
    await get().stopPomodoro();
    return current.taskId;
  },

  syncPomodoroState: (pomodoroState) => {
    const previous = get().pomodoroState;
    if (pomodoroState.status === 'idle' && previous.status !== 'idle') {
      const tasks = get().tasks.map(task => task.status === 'active'
        ? { ...task, status: 'pending' as const }
        : task);
      set({ tasks, pomodoroState, focusModeEnabled: false, activeTaskId: null });
      void persistTasks(tasks, { focusModeEnabled: false, focusModeActiveTaskId: undefined });
      return;
    }
    set({ pomodoroState });
  },
}));

import { create } from 'zustand';
import { v4 as uuid } from 'uuid';
import type { AppSettings, FocusTask, PomodoroState } from '../../shared/types';

import { linearTaskService } from '../services/linear-task.service';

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
  remoteConfigured: boolean;
  remoteError: string | null;
  isSyncing: boolean;
  refreshTasks: () => Promise<void>;

  loadTasks: () => Promise<void>;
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

const persistTasks = async (tasks: FocusTask[], extras?: Record<string, unknown>) => {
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
    const old = new Map(get().tasks.map(task => [task.id, task]));
    const tasks = remoteTasks.map(task => ({ ...task, ...(old.has(task.id) ? localMetadata(old.get(task.id)!) : cachedTaskMetadata.get(task.id) || {}) }));
    cachedTaskMetadata = new Map(tasks.map(task => [task.id, localMetadata(task)]));
    const activeTaskId = tasks.some(task => task.id === get().activeTaskId) ? get().activeTaskId : null;
    set({ tasks, activeTaskId, focusModeEnabled: Boolean(activeTaskId && get().focusModeEnabled) });
    await persistTasks(tasks, { focusModeActiveTaskId: activeTaskId, focusModeEnabled: Boolean(activeTaskId && get().focusModeEnabled) });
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

  return {
  tasks: [],
  focusModeEnabled: false,
  activeTaskId: null,
  pomodoroState: DEFAULT_POMODORO_STATE,
  isLoaded: false,
  remoteConfigured: false,
  remoteError: null,
  isSyncing: false,

  loadTasks: async () => {
    if (!subscribed) {
      subscribed = true;
      linearTaskService.subscribe(() => { void get().refreshTasks(); });
    }
    return serializeTaskOperation(async () => {
      set({ isSyncing: true, remoteError: null });
      try {
        const settings = await window.electronAPI.settings.get() as AppSettings & { linearTaskCache?: FocusTask[] };
        if (!get().isLoaded) {
          // Persisted issues may belong to a different account. Hydrate only
          // local linkage metadata, applied after authoritative IDs are fetched.
          cachedTaskMetadata = new Map((settings.linearTaskCache || settings.focusTasks || [])
            .filter(isLinearTask).map(task => [task.id, localMetadata(task)]));
          set({ tasks: [], focusModeEnabled: settings.focusModeEnabled || false, activeTaskId: settings.focusModeActiveTaskId || null });
        }
        set({ pomodoroState: await window.electronAPI.pomodoro.getState() });
        await configure(true);
        await refresh();
      } catch (error) {
        set({ remoteError: error instanceof Error ? error.message : String(error) });
      } finally {
        set({ isSyncing: false, isLoaded: true });
      }
    });
  },

  refreshTasks: () => {
    if (!pendingRefresh) {
      pendingRefresh = remoteOperation(refresh, false).finally(() => { pendingRefresh = null; });
    }
    return pendingRefresh;
  },

  addTask: (title) => remoteOperation(async () => {
    await linearTaskService.createTask(title.trim());
    await refresh();
  }),

  updateTask: (id, updates) => remoteOperation(async () => {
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
    else await persistTasks(tasks);
  }),

  deleteTask: (id) => remoteOperation(async () => {
    await linearTaskService.archiveTask(requireTask(id));
    if (get().pomodoroState.taskId === id && get().pomodoroState.status !== 'idle') await get().stopPomodoro();
    await refresh();
  }),

  reorderTasks: (reordered) => remoteOperation(async () => {
    const current = new Map(get().tasks.map(task => [task.id, task]));
    const seen = new Set<string>();
    const ordered = [...reordered, ...get().tasks].filter(task => {
      if (!current.has(task.id) || seen.has(task.id)) return false;
      seen.add(task.id);
      return true;
    }).map((task, order) => ({ ...current.get(task.id)!, order }));
    await linearTaskService.reorderTasks(ordered);
    await refresh();
  }),

  // Daily planning can reorder issues, but cannot replace the assigned Linear list.
  setTasks: (tasks) => get().reorderTasks(tasks),

  toggleFocusMode: async () => {
    const enabled = !get().focusModeEnabled;
    const first = enabled ? [...get().tasks].sort((a, b) => a.order - b.order).find(task => task.status !== 'done') : undefined;
    set({ focusModeEnabled: Boolean(first), activeTaskId: first?.id || null });
    await persistTasks(get().tasks, { focusModeEnabled: Boolean(first), focusModeActiveTaskId: first?.id || null });
    if (first?.sessionId) {
      const { useSessionStore } = await import('./session.store');
      await useSessionStore.getState().setActiveSession(first.sessionId);
    }
  },

  markTaskDone: async (id) => {
    await get().updateTask(id, { status: 'done' });
    if (get().pomodoroState.taskId === id && get().pomodoroState.status !== 'idle') await get().stopPomodoro();
  },

  addSubtask: (taskId, title) => remoteOperation(async () => {
    requireTask(taskId);
    await linearTaskService.createStep(taskId, title.trim());
    await refresh();
  }),

  toggleSubtask: (taskId, subtaskId) => remoteOperation(async () => {
    requireTask(taskId);
    await linearTaskService.toggleStep(taskId, subtaskId);
    await refresh();
  }),

  deleteSubtask: (taskId, subtaskId) => remoteOperation(async () => {
    requireTask(taskId);
    await linearTaskService.deleteStep(taskId, subtaskId);
    await refresh();
  }),

  startPomodoro: async (taskId, plan) => {
    const task = get().tasks.find(candidate => candidate.id === taskId);
    if (!task) throw new Error('Task not found');
    if (!plan.external && !plan.sessionId) throw new Error('Choose a Build session or Outside Build');
    const subtaskTitle = plan.subtaskTitle.trim();
    if (!subtaskTitle) throw new Error('Describe the one subtask for this focus slot');

    const subtask = { id: uuid(), title: subtaskTitle }; // Timer plan, not a Linear sub-issue.
    const tasks = get().tasks.map(candidate => {
      if (candidate.id === taskId) {
        return {
          ...candidate,
          sessionId: plan.external ? undefined : plan.sessionId,
          pomodoroExternal: plan.external,
        };
      }
      return candidate;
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
    const tasks = get().tasks;
    set({ tasks, pomodoroState, focusModeEnabled: false, activeTaskId: null });
    await persistTasks(tasks, { focusModeEnabled: false, focusModeActiveTaskId: undefined });
  },

  finishPomodoroSubtask: async () => {
    const current = get().pomodoroState;
    if (!current.taskId || !current.subtaskId) return null;
    // A focus-slot plan is local timer metadata, not an issue/sub-issue status.
    await get().stopPomodoro();
    return current.taskId;
  },

  syncPomodoroState: (pomodoroState) => {
    const previous = get().pomodoroState;
    if (pomodoroState.status === 'idle' && previous.status !== 'idle') {
      const tasks = get().tasks;
      set({ tasks, pomodoroState, focusModeEnabled: false, activeTaskId: null });
      void persistTasks(tasks, { focusModeEnabled: false, focusModeActiveTaskId: undefined });
      return;
    }
    set({ pomodoroState });
  },
};
});

import { create } from 'zustand';
import { v4 as uuid } from 'uuid';
import type { FocusTask, FocusSubtask } from '../../shared/types';
import { linearTaskService } from '../services/linear-task.service';

interface TaskState {
  tasks: FocusTask[];
  focusModeEnabled: boolean;
  activeTaskId: string | null;
  isLoaded: boolean;
  remoteEnabled: boolean;
  remoteError: string | null;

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
}

const persistTasks = async (tasks: FocusTask[], extras?: Record<string, unknown>) => {
  await window.electronAPI.settings.set({
    focusTasks: tasks,
    ...extras,
  });
};

export const useTaskStore = create<TaskState>((set, get) => ({
  tasks: [],
  focusModeEnabled: false,
  activeTaskId: null,
  isLoaded: false,
  remoteEnabled: false,
  remoteError: null,

  loadTasks: async () => {
    const settings = await window.electronAPI.settings.get();
    const localTasks = (settings as any).focusTasks || [];
    set({
      tasks: localTasks,
      focusModeEnabled: (settings as any).focusModeEnabled || false,
      activeTaskId: (settings as any).focusModeActiveTaskId || null,
      isLoaded: true,
    });

    if (settings.linearTasksEnabled && settings.linearApiKey) {
      try {
        await linearTaskService.configure(settings.linearApiKey, settings.linearTeam || '');
        let remoteTasks = await linearTaskService.listTasks();
        // One-time, non-destructive migration for existing local task lists.
        if (remoteTasks.length === 0 && localTasks.length > 0) {
          for (const localTask of [...localTasks].sort((a: FocusTask, b: FocusTask) => a.order - b.order)) {
            const created = await linearTaskService.createTask(localTask.title);
            const updates: Partial<FocusTask> = {};
            if (localTask.status !== 'pending') updates.status = localTask.status;
            if (localTask.sessionId) updates.sessionId = localTask.sessionId;
            if (Object.keys(updates).length) await linearTaskService.updateTask(created, updates);
          }
          remoteTasks = await linearTaskService.listTasks();
        }
        set({ tasks: remoteTasks, remoteEnabled: true, remoteError: null });
        await persistTasks(remoteTasks);
        linearTaskService.subscribe(() => {
          void linearTaskService.listTasks().then(tasks => {
            set({ tasks, remoteError: null });
            return persistTasks(tasks);
          }).catch(error => set({ remoteError: error instanceof Error ? error.message : String(error) }));
        });
      } catch (error) {
        console.error('[TaskStore] Linear task connection failed; using local cache:', error);
        set({
          remoteEnabled: false,
          remoteError: error instanceof Error ? error.message : 'Linear task connection failed',
        });
      }
    }
  },

  addTask: async (title) => {
    const optimisticId = `pending-${uuid()}`;
    const optimisticTask: FocusTask = {
      id: optimisticId,
      title,
      order: 0,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    const insertAtTop = (tasks: FocusTask[]) => [optimisticTask, ...tasks]
      .map((task, index) => ({ ...task, order: index }));
    const optimisticTasks = insertAtTop(get().tasks);
    set({ tasks: optimisticTasks, remoteError: null });

    if (get().remoteEnabled) {
      try {
        const created = await linearTaskService.createTask(title);
        const updated = get().tasks.map(task => task.id === optimisticId ? created : task)
          .map((task, index) => ({ ...task, order: index }));
        set({ tasks: updated });
        await persistTasks(updated);
        try {
          await linearTaskService.reorderTasks(updated);
        } catch (error) {
          set({ remoteError: error instanceof Error ? error.message : String(error) });
        }
      } catch (error) {
        const rolledBack = get().tasks.filter(task => task.id !== optimisticId)
          .map((task, index) => ({ ...task, order: index }));
        set({
          tasks: rolledBack,
          remoteError: error instanceof Error ? error.message : String(error),
        });
        await persistTasks(rolledBack);
      }
      return;
    }
    await persistTasks(optimisticTasks);
  },

  updateTask: async (id, updates) => {
    const current = get().tasks.find(t => t.id === id);
    if (!current) return;
    const remote = get().remoteEnabled ? await linearTaskService.updateTask(current, updates) : null;
    const tasks = get().tasks.map(t => t.id === id ? (remote || { ...t, ...updates }) : t);
    set({ tasks });
    await persistTasks(tasks);
  },

  deleteTask: async (id) => {
    if (get().remoteEnabled) {
      const current = get().tasks.find(t => t.id === id);
      if (current) await linearTaskService.archiveTask(current);
    }
    const tasks = get().tasks.filter(t => t.id !== id);
    // Recompute order
    tasks.forEach((t, i) => t.order = i);
    set({ tasks });
    await persistTasks(tasks);
  },

  reorderTasks: async (reordered) => {
    const previousOrder = new Map(get().tasks.map(task => [task.id, task.order]));
    const normalized = reordered.map((task, index) => ({ ...task, order: index }));
    const changed = normalized.filter(task => previousOrder.get(task.id) !== task.order);
    set({ tasks: normalized, remoteError: null });
    await persistTasks(normalized);
    if (get().remoteEnabled && changed.length) {
      try {
        await linearTaskService.reorderTasks(changed);
      } catch (error) {
        set({ remoteError: error instanceof Error ? error.message : String(error) });
      }
    }
  },

  setTasks: async (tasks) => {
    const normalized = tasks.map((task, index) => ({ ...task, order: index }));
    set({ tasks: normalized, remoteError: null });
    await persistTasks(normalized);
    if (get().remoteEnabled) {
      try {
        await linearTaskService.reorderTasks(normalized);
      } catch (error) {
        set({ remoteError: error instanceof Error ? error.message : String(error) });
      }
    }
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
    const { tasks, focusModeEnabled } = get();
    let updated = tasks.map(t =>
      t.id === id ? { ...t, status: 'done' as const, completedAt: new Date().toISOString() } : t
    );
    if (get().remoteEnabled) {
      const current = tasks.find(t => t.id === id);
      if (current) {
        const remote = await linearTaskService.updateTask(current, { status: 'done' });
        updated = updated.map(t => t.id === id ? remote : t);
      }
    }

    // Find next pending task with a session
    let nextActiveId: string | null = null;
    if (focusModeEnabled) {
      const next = updated.find(t => t.status === 'pending' && t.sessionId);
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
    if (get().remoteEnabled) {
      await linearTaskService.createStep(taskId, title);
      const tasks = await linearTaskService.listTasks();
      set({ tasks });
      await persistTasks(tasks);
      return;
    }
    const tasks = get().tasks.map(t => {
      if (t.id !== taskId) return t;
      const subtask: FocusSubtask = { id: uuid(), title, done: false };
      return { ...t, subtasks: [...(t.subtasks || []), subtask] };
    });
    set({ tasks });
    await persistTasks(tasks);
  },

  toggleSubtask: async (taskId, subtaskId) => {
    if (get().remoteEnabled) {
      await linearTaskService.toggleStep(taskId, subtaskId);
      const tasks = await linearTaskService.listTasks();
      set({ tasks });
      await persistTasks(tasks);
      return;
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
    await persistTasks(tasks);
  },

  deleteSubtask: async (taskId, subtaskId) => {
    if (get().remoteEnabled) {
      await linearTaskService.deleteStep(taskId, subtaskId);
      const tasks = await linearTaskService.listTasks();
      set({ tasks });
      await persistTasks(tasks);
      return;
    }
    const tasks = get().tasks.map(t => {
      if (t.id !== taskId) return t;
      return { ...t, subtasks: (t.subtasks || []).filter(st => st.id !== subtaskId) };
    });
    set({ tasks });
    await persistTasks(tasks);
  },
}));

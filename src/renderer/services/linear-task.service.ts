import type { FocusTask } from '../../shared/types';

class LinearTaskService {
  private configured = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private removeListeners: (() => void) | null = null;
  async configure(apiKey: string, team: string): Promise<{ teamId: string; teamKey: string; teamName: string }> {
    const result = await window.electronAPI.tasks.configure(apiKey, team);
    this.configured = true;
    return result;
  }
  isConfigured(): boolean { return this.configured; }
  async clearConfiguration(): Promise<void> {
    this.configured = false;
    await window.electronAPI.tasks.disconnect();
  }
  listTasks(): Promise<FocusTask[]> { return window.electronAPI.tasks.list(); }
  createTask(title: string): Promise<FocusTask> { return window.electronAPI.tasks.create(title); }
  updateTask(task: FocusTask, updates: Partial<FocusTask>): Promise<FocusTask> { return window.electronAPI.tasks.update(task, updates); }
  reorderTasks(tasks: FocusTask[]): Promise<void> { return window.electronAPI.tasks.reorder(tasks); }
  archiveTask(task: FocusTask): Promise<void> { return window.electronAPI.tasks.archive(task); }
  createStep(taskId: string, title: string): Promise<void> { return window.electronAPI.tasks.createStep(taskId, title); }
  toggleStep(taskId: string, stepId: string): Promise<void> { return window.electronAPI.tasks.toggleStep(taskId, stepId); }
  deleteStep(taskId: string, stepId: string): Promise<void> { return window.electronAPI.tasks.deleteStep(taskId, stepId); }
  subscribe(onChange: () => void): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.removeListeners?.();
    this.pollTimer = setInterval(onChange, 30_000);
    window.addEventListener('focus', onChange);
    window.addEventListener('online', onChange);
    const unsubscribeChanges = window.electronAPI.tasks.onChanged?.(onChange);
    this.removeListeners = () => {
      window.removeEventListener('focus', onChange);
      window.removeEventListener('online', onChange);
      unsubscribeChanges?.();
    };
  }
  disconnect(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.removeListeners?.();
    this.removeListeners = null;
    this.configured = false;
    void window.electronAPI.tasks.disconnect();
  }
}

export const linearTaskService = new LinearTaskService();

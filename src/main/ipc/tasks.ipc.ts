import { BrowserWindow, type IpcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import type { FocusTask } from '../../shared/types';
import { linearTaskService } from '../services/linear-task.service';

export function registerTaskHandlers(ipcMain: IpcMain): void {
  linearTaskService.on('changed', () => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(IPC_CHANNELS.TASKS_CHANGED);
    }
  });
  ipcMain.handle(IPC_CHANNELS.TASKS_CONFIGURE, async (_event, apiKey: string, team: string) => {
    return linearTaskService.configure(apiKey, team);
  });
  ipcMain.handle(IPC_CHANNELS.TASKS_DISCONNECT, () => linearTaskService.disconnect());
  ipcMain.handle(IPC_CHANNELS.TASKS_LIST, () => linearTaskService.listTasks());
  ipcMain.handle(IPC_CHANNELS.TASKS_CREATE, (_event, title: string) => linearTaskService.createTask(title));
  ipcMain.handle(IPC_CHANNELS.TASKS_UPDATE, (_event, task: FocusTask, updates: Partial<FocusTask>) => linearTaskService.updateTask(task, updates));
  ipcMain.handle(IPC_CHANNELS.TASKS_REORDER, (_event, tasks: FocusTask[]) => linearTaskService.reorderTasks(tasks));
  ipcMain.handle(IPC_CHANNELS.TASKS_ARCHIVE, (_event, task: FocusTask) => linearTaskService.archiveTask(task));
  ipcMain.handle(IPC_CHANNELS.TASKS_CREATE_STEP, (_event, taskId: string, title: string) => linearTaskService.createStep(taskId, title));
  ipcMain.handle(IPC_CHANNELS.TASKS_TOGGLE_STEP, (_event, taskId: string, stepId: string) => linearTaskService.toggleStep(taskId, stepId));
  ipcMain.handle(IPC_CHANNELS.TASKS_DELETE_STEP, (_event, taskId: string, stepId: string) => linearTaskService.deleteStep(taskId, stepId));
}

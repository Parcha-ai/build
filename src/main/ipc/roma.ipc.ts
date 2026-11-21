import type { IpcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import { romaService } from '../services/roma.service';

/** Roma task tracker: OAuth connect/disconnect + task CRUD over Roma's hosted MCP. */
export function registerRomaHandlers(ipcMain: IpcMain, broadcast: (channel: string, ...args: unknown[]) => void): void {
  romaService.setChangeListener(() => broadcast(IPC_CHANNELS.ROMA_CHANGED));

  ipcMain.handle(IPC_CHANNELS.ROMA_STATUS, (_event, opts?: { refresh?: boolean; noFetch?: boolean }) => romaService.status(opts));
  ipcMain.handle(IPC_CHANNELS.ROMA_CONNECT, () => romaService.connect());
  ipcMain.handle(IPC_CHANNELS.ROMA_CANCEL_CONNECT, () => romaService.cancelConnect());
  ipcMain.handle(IPC_CHANNELS.ROMA_DISCONNECT, () => romaService.disconnect());
  ipcMain.handle(IPC_CHANNELS.ROMA_SELECT_LIST, (_event, listId: string) => romaService.selectList(String(listId)));
  ipcMain.handle(IPC_CHANNELS.ROMA_LIST_TASKS, () => romaService.listTasks());
  ipcMain.handle(IPC_CHANNELS.ROMA_CREATE_TASK, (_event, title: string) => romaService.createTask(String(title)));
  ipcMain.handle(IPC_CHANNELS.ROMA_CREATE_TASKS, (_event, entries: { title: string; externalId?: string }[]) =>
    romaService.createTasks(Array.isArray(entries) ? entries.filter((e) => e && typeof e.title === 'string' && e.title.trim()) : []));
  ipcMain.handle(IPC_CHANNELS.ROMA_UPDATE_TASK, (_event, itemId: string, changes: { title?: string; completed?: boolean }) =>
    romaService.updateTask(String(itemId), changes || {}));
  ipcMain.handle(IPC_CHANNELS.ROMA_DELETE_TASK, (_event, itemId: string) => romaService.deleteTask(String(itemId)));
  ipcMain.handle(IPC_CHANNELS.ROMA_OPEN, (_event, url?: string) => romaService.open(typeof url === 'string' ? url : undefined));
}

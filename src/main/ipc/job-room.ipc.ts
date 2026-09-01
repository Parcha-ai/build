import { BrowserWindow, type IpcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import type { JobRoomEntryType, ManagedJobRoom } from '../../shared/types';
import { jobRoomService } from '../services/job-room.service';

function announce(room: ManagedJobRoom): void {
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send(IPC_CHANNELS.JOB_ROOM_CHANGED, room);
  }
}

export function registerJobRoomHandlers(ipcMain: IpcMain): void {
  jobRoomService.on('changed', announce);
  ipcMain.handle(IPC_CHANNELS.JOB_ROOM_GET, (_event, rootSessionId: string) => jobRoomService.get(rootSessionId));
  ipcMain.handle(IPC_CHANNELS.JOB_ROOM_CREATE, (_event, rootSessionId: string, title: string, objective?: string) => (
    jobRoomService.create(rootSessionId, title, objective)
  ));
  ipcMain.handle(IPC_CHANNELS.JOB_ROOM_UPDATE, (_event, rootSessionId: string, updates: { title?: string; objective?: string }) => (
    jobRoomService.update(rootSessionId, updates)
  ));
  ipcMain.handle(IPC_CHANNELS.JOB_ROOM_POST, (_event, rootSessionId: string, input: {
    authorAgentId: string;
    authorLabel: string;
    type: JobRoomEntryType;
    body: string;
    addressedTo?: string[];
    relatedEntryId?: string;
  }) => jobRoomService.post(rootSessionId, input));
}

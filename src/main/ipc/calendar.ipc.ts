import type { IpcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import type { GoogleCalendarEvent } from '../../shared/types';
import { googleCalendarService } from '../services/google-calendar.service';
import { SettingsService } from '../services/settings.service';

export function registerCalendarHandlers(ipcMain: IpcMain) {
  const settings = new SettingsService();
  const configure = () => {
    const value = settings.getSettings();
    googleCalendarService.configure(value.googleCalendarClientId || '', value.googleCalendarClientSecret || '');
    if (value.googleCalendarEnabled && googleCalendarService.isConnected()) googleCalendarService.start();
  };
  configure();
  ipcMain.handle(IPC_CHANNELS.CALENDAR_CONNECT, (_e, id: string, secret: string) => googleCalendarService.connect(id, secret));
  ipcMain.handle(IPC_CHANNELS.CALENDAR_DISCONNECT, () => googleCalendarService.disconnect());
  ipcMain.handle(IPC_CHANNELS.CALENDAR_STATUS, () => { configure(); return { connected: googleCalendarService.isConnected(), pomodoro: googleCalendarService.getPomodoro() }; });
  ipcMain.handle(IPC_CHANNELS.CALENDAR_LIST_EVENTS, () => { configure(); return googleCalendarService.listEvents(); });
  ipcMain.handle(IPC_CHANNELS.CALENDAR_CREATE_EVENT, (_e, event: Partial<GoogleCalendarEvent>) => googleCalendarService.createEvent(event));
  ipcMain.handle(IPC_CHANNELS.CALENDAR_UPDATE_EVENT, (_e, event: GoogleCalendarEvent, updates: Partial<GoogleCalendarEvent>) => googleCalendarService.updateEvent(event, updates));
  ipcMain.handle(IPC_CHANNELS.POMODORO_STOP, () => googleCalendarService.stopPomodoro());
  ipcMain.handle(IPC_CHANNELS.POMODORO_SUBMIT_PLAN, (_e, chunks: string[]) => googleCalendarService.submitPomodoroPlan(chunks));
  if (process.env.DEV_INSTANCE_NAME) {
    ipcMain.handle(IPC_CHANNELS.POMODORO_PREVIEW, (_e, event: GoogleCalendarEvent) => googleCalendarService.previewPomodoro(event));
  }
}

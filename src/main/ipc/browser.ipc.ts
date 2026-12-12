import { BrowserWindow, type IpcMain, session as electronSession } from 'electron';
import { browserService } from '../services/browser.service';
import { arcBrowserImportService } from '../services/arc-browser-import.service';
import { arcSyncService } from '../services/arc-sync.service';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import type { BrowserChatInsertPayload } from '../../shared/types';
import { registerOnePasswordHandlers } from './onepassword.ipc';

function assertBrowserPartitionId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || /[\\/\0]/.test(value)) {
    throw new Error('Invalid browser profile.');
  }
}

export function registerBrowserHandlers(ipcMain: IpcMain): void {
  registerOnePasswordHandlers(ipcMain);

  // Browser previews also render in a detached window. DOM CustomEvents are
  // window-local, so relay captured screenshots/element context to every full
  // app renderer; the renderer that owns the target session accepts it.
  ipcMain.on(IPC_CHANNELS.BROWSER_CHAT_INSERT, (_event, payload: BrowserChatInsertPayload) => {
    if (!payload || typeof payload.sessionId !== 'string' || typeof payload.content !== 'string') {
      console.warn('[Browser IPC] Ignoring malformed browser chat insert');
      return;
    }

    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
      const rendererUrl = win.webContents.getURL();
      if (rendererUrl.includes('mode=browser')) continue;
      win.webContents.send(IPC_CHANNELS.BROWSER_CHAT_INSERT, payload);
    }
  });

  // Capture snapshot
  ipcMain.handle(IPC_CHANNELS.BROWSER_CAPTURE_SNAPSHOT, async (_event, sessionId: string, url: string) => {
    try {
      const snapshot = await browserService.captureSnapshot(sessionId, url);
      return snapshot;
    } catch (error) {
      console.error('[Browser IPC] Error capturing snapshot:', error);
      throw error;
    }
  });

  // Navigate to URL
  ipcMain.handle(IPC_CHANNELS.BROWSER_NAVIGATE_TO, async (_event, sessionId: string, url: string) => {
    try {
      await browserService.navigate(sessionId, url);
      return { success: true };
    } catch (error) {
      console.error('[Browser IPC] Error navigating:', error);
      throw error;
    }
  });

  // Get last snapshot
  ipcMain.handle(IPC_CHANNELS.BROWSER_GET_SNAPSHOT, async (_event, sessionId: string) => {
    try {
      const snapshot = browserService.getSnapshot(sessionId);
      return snapshot;
    } catch (error) {
      console.error('[Browser IPC] Error getting snapshot:', error);
      throw error;
    }
  });

  // Clear all storage (cookies, localStorage, etc.) for the active browser profile.
  ipcMain.handle(IPC_CHANNELS.BROWSER_CLEAR_STORAGE, async (_event, sessionId?: string) => {
    try {
      const partitionName = sessionId ? browserService.getPartitionName(sessionId) : 'persist:browser';
      const webviewSession = electronSession.fromPartition(partitionName);

      // Clear all cookies
      await webviewSession.clearStorageData({
        storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage']
      });

      console.log('[Browser IPC] Storage cleared for partition:', partitionName);
      return { success: true };
    } catch (error) {
      console.error('[Browser IPC] Error clearing storage:', error);
      throw error;
    }
  });

  ipcMain.handle(IPC_CHANNELS.BROWSER_LIST_ARC_PROFILES, async () => {
    return arcBrowserImportService.listProfiles();
  });

  // Arc sync is one app-wide setting: a sync fills every Build browser (all chat
  // browser tabs and windows, Q, Calendar), never one chat's.
  ipcMain.handle(IPC_CHANNELS.BROWSER_ARC_SYNC_STATE, () => arcSyncService.getState());
  ipcMain.handle(IPC_CHANNELS.BROWSER_ARC_SYNC_NOW, (_event, profileId: unknown) => {
    if (profileId !== undefined && typeof profileId !== 'string') throw new Error('Invalid Arc profile.');
    return arcSyncService.syncNow(profileId, { manual: true });
  });
  ipcMain.handle(IPC_CHANNELS.BROWSER_ARC_SYNC_SET_AUTO, (_event, auto: unknown) => arcSyncService.setAuto(auto === true));

  // Older entry point (import into one browser profile). The partition no longer
  // selects anything: it runs the same app-wide sync.
  ipcMain.handle(
    IPC_CHANNELS.BROWSER_IMPORT_ARC_COOKIES,
    async (_event, partitionId: unknown, profileId: unknown) => {
      assertBrowserPartitionId(partitionId);
      if (typeof profileId !== 'string') throw new Error('Invalid Arc profile.');
      return arcSyncService.syncNow(profileId, { manual: true });
    },
  );
}

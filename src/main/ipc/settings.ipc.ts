import { IpcMain, app, shell, dialog, BrowserWindow } from 'electron';
import { execFile } from 'child_process';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import { SettingsService } from '../services/settings.service';
import { APP_NAME } from '../../shared/constants/brand';

// Track the detached browser window
let browserWindow: BrowserWindow | null = null;

const settingsService = new SettingsService();

export function registerSettingsHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(IPC_CHANNELS.SETTINGS_GET, async () => {
    return settingsService.getSettings();
  });

  ipcMain.handle(IPC_CHANNELS.SETTINGS_SET, async (_, settings) => {
    const result = settingsService.setSettings(settings);
    // The default Captain model (Auto Routing tab) applies to project Captains
    // that have no model of their own, including ones already running.
    if (settings && typeof settings === 'object' && 'defaultCaptainModel' in settings) {
      try {
        // Lazy: captain.service pulls in most of the app.
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        require('../services/captain.service').captainService.syncAllCaptainModels();
      } catch (error) {
        console.warn('[Settings] Could not re-sync Captain models:', error);
      }
    }
    return result;
  });

  ipcMain.handle(IPC_CHANNELS.SETTINGS_RESET, async () => {
    return settingsService.resetSettings();
  });

  ipcMain.handle(IPC_CHANNELS.SETTINGS_GET_API_KEY, async () => {
    return settingsService.getApiKey() || '';
  });

  ipcMain.handle(IPC_CHANNELS.SETTINGS_SET_API_KEY, async (_, key: string) => {
    settingsService.setApiKey(key);
  });

  ipcMain.handle(IPC_CHANNELS.SETTINGS_GET_GOOGLE_API_KEY, async () => {
    return settingsService.getGoogleApiKey() || '';
  });

  ipcMain.handle(IPC_CHANNELS.SETTINGS_SET_GOOGLE_API_KEY, async (_, key: string) => {
    settingsService.setGoogleApiKey(key);
  });

  // App utilities
  ipcMain.handle(IPC_CHANNELS.APP_GET_VERSION, async () => {
    return app.getVersion();
  });

  ipcMain.handle(IPC_CHANNELS.APP_OPEN_EXTERNAL, async (_, url: string) => {
    try {
      await shell.openExternal(url);
    } catch (err) {
      console.error('[Settings IPC] shell.openExternal failed, falling back to open command:', err);
      execFile('open', [url]);
    }
  });

  ipcMain.handle(IPC_CHANNELS.APP_OPEN_PATH, async (_, filePath: string) => {
    return await shell.openPath(filePath);
  });

  ipcMain.handle(IPC_CHANNELS.APP_GET_PATH, async (_, name: string) => {
    return app.getPath(name as Parameters<typeof app.getPath>[0]);
  });

  ipcMain.handle(IPC_CHANNELS.APP_SHOW_DIALOG, async (_, options) => {
    return dialog.showOpenDialog(options);
  });

  // Capture the invoking Build window for on-demand Realtime voice vision.
  // Keep the encoded image small enough for a single WebRTC data-channel event
  // while retaining enough detail to read the active session and app chrome.
  ipcMain.handle(IPC_CHANNELS.APP_CAPTURE_SCREEN, async (event, requestedRegion?: {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    target?: string;
  }) => {
    const sourceWindow = BrowserWindow.fromWebContents(event.sender);
    if (!sourceWindow || sourceWindow.isDestroyed()) {
      throw new Error(`The active ${APP_NAME} window is unavailable for capture.`);
    }

    const contentBounds = sourceWindow.getContentBounds();
    const hasValidRegion = requestedRegion
      && [requestedRegion.x, requestedRegion.y, requestedRegion.width, requestedRegion.height]
        .every((value) => typeof value === 'number' && Number.isFinite(value))
      && (requestedRegion.width || 0) > 1
      && (requestedRegion.height || 0) > 1;
    const captureRect = hasValidRegion ? {
      x: Math.max(0, Math.floor(requestedRegion.x || 0)),
      y: Math.max(0, Math.floor(requestedRegion.y || 0)),
      width: Math.max(1, Math.min(
        contentBounds.width - Math.max(0, Math.floor(requestedRegion.x || 0)),
        Math.ceil(requestedRegion.width || 1),
      )),
      height: Math.max(1, Math.min(
        contentBounds.height - Math.max(0, Math.floor(requestedRegion.y || 0)),
        Math.ceil(requestedRegion.height || 1),
      )),
    } : undefined;
    const captured = await sourceWindow.webContents.capturePage(captureRect);
    const originalSize = captured.getSize();
    const maxWidth = 1280;
    const maxHeight = 900;
    const scale = Math.min(1, maxWidth / originalSize.width, maxHeight / originalSize.height);
    const width = Math.max(1, Math.round(originalSize.width * scale));
    const height = Math.max(1, Math.round(originalSize.height * scale));
    const image = scale < 1
      ? captured.resize({ width, height, quality: 'best' })
      : captured;
    const jpeg = image.toJPEG(68);

    return {
      dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
      width,
      height,
      target: captureRect ? (requestedRegion?.target || 'open panel') : `full ${APP_NAME} window`,
    };
  });

  // Browser pop-out window for Command Center mode
  ipcMain.handle(IPC_CHANNELS.APP_OPEN_BROWSER_WINDOW, async (event) => {
    if (browserWindow && !browserWindow.isDestroyed()) {
      browserWindow.focus();
      return;
    }

    const parentWindow = BrowserWindow.fromWebContents(event.sender);

    // Get preload path from parent window's webPreferences
    const parentPreload = (parentWindow?.webContents as any)?.session
      ? undefined : undefined;
    // Use the same preload as main window by reading from its webPreferences
    const mainPreloadPath = (parentWindow as any)?.__preloadPath;

    browserWindow = new BrowserWindow({
      width: 800,
      height: 600,
      minWidth: 400,
      minHeight: 300,
      title: 'Browser Preview',
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 15, y: 10 },
      backgroundColor: '#1a1a1a',
      webPreferences: {
        preload: mainPreloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        webviewTag: true,
      },
    });

    // Load the same renderer URL with a query param for browser-only mode
    const mainUrl = event.sender.getURL().split('#')[0].split('?')[0];
    browserWindow.loadURL(`${mainUrl}?mode=browser`);

    browserWindow.on('closed', () => {
      browserWindow = null;
      if (parentWindow && !parentWindow.isDestroyed()) {
        parentWindow.webContents.send('browser-window-closed');
      }
    });
  });

  ipcMain.handle(IPC_CHANNELS.APP_CLOSE_BROWSER_WINDOW, async () => {
    if (browserWindow && !browserWindow.isDestroyed()) {
      browserWindow.close();
      browserWindow = null;
    }
  });

  // Docker status
  ipcMain.handle(IPC_CHANNELS.DOCKER_STATUS, async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Docker = require('dockerode');
    const docker = new Docker();
    try {
      const info = await docker.info();
      return { available: true, version: info.ServerVersion };
    } catch {
      return { available: false };
    }
  });
}

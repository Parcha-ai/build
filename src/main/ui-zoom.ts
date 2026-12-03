/**
 * App-wide text size (Cmd+= / Cmd+- / Cmd+0), remembered across launches.
 *
 * Electron's built-in zoomIn role listens for Cmd+Plus (Shift+=), so plain
 * Cmd+= did nothing, and Chromium forgets the level on restart. This applies
 * one zoom level to every app window (not browser-preview webviews, which
 * have their own page zoom) and stores it.
 */
import { BrowserWindow, type WebContents } from 'electron';

const MIN_LEVEL = -3;
const MAX_LEVEL = 5;
const STEP = 0.5;

interface KeyValueStore {
  get(key: string, fallback?: unknown): unknown;
  set(key: string, value: unknown): void;
}

let store: KeyValueStore | null = null;
function zoomStore(): KeyValueStore {
  if (!store) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('electron-store');
    const Store = mod.default ?? mod;
    store = new Store({ name: 'claudette-ui-zoom' }) as KeyValueStore;
  }
  return store;
}

export function clampZoomLevel(level: number): number {
  if (!Number.isFinite(level)) return 0;
  return Math.min(MAX_LEVEL, Math.max(MIN_LEVEL, Math.round(level / STEP) * STEP));
}

export function savedZoomLevel(): number {
  return clampZoomLevel(Number(zoomStore().get('level', 0)));
}

function isAppWindow(contents: WebContents): boolean {
  return contents.getType() === 'window';
}

function applyToAllWindows(level: number): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && isAppWindow(win.webContents)) win.webContents.setZoomLevel(level);
  }
}

export function setAppZoomLevel(level: number): number {
  const next = clampZoomLevel(level);
  zoomStore().set('level', next);
  applyToAllWindows(next);
  return next;
}

export function stepAppZoom(direction: 1 | -1 | 0): number {
  return setAppZoomLevel(direction === 0 ? 0 : savedZoomLevel() + direction * STEP);
}

/** Give a newly created app window the remembered text size. */
export function applySavedZoom(win: BrowserWindow): void {
  win.webContents.on('did-finish-load', () => {
    if (!win.isDestroyed()) win.webContents.setZoomLevel(savedZoomLevel());
  });
}

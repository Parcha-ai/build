/**
 * Chrome extension support for Build's in-app browser.
 *
 * Every Build browser partition (`persist:browser-<rootSessionId>`) is its own
 * Electron Session, and Electron extensions are per-session. This service
 * lazily turns each guest partition into an extension-capable "browser
 * profile" the first time a <webview> attaches to it:
 *
 *   1. registers our service-worker shim preload (pre phase)
 *   2. creates an ElectronChromeExtensions instance (tabs/windows/action/
 *      native messaging APIs), which registers the library's own preloads
 *   3. registers the shim preload again (post phase)
 *   4. loads every extension from the shared userData/Extensions directory via
 *      electron-chrome-web-store (which also enables "Add to Chrome" on
 *      chromewebstore.google.com)
 *
 * Extensions are downloaded once into the shared directory. 1Password is
 * seeded on first use; if the user removes it, it is not re-added.
 *
 * Native messaging (1Password desktop "secure unlock", passkeys handoff) is
 * provided by electron-chrome-extensions, patched in
 * patches/electron-chrome-extensions+4.10.0.patch for correct framing.
 *
 * See .notes/browser-extensions.md.
 */
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  powerMonitor,
  session as electronSession,
  webContents as electronWebContents,
} from 'electron';
import type {
  BaseWindow,
  IpcMainInvokeEvent,
  ServiceWorkerMain,
  Session,
  WebContents,
} from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import type { ElectronChromeExtensions } from 'electron-chrome-extensions';
import { SettingsService } from './settings.service';
import { buildSwShimPreloadSource } from './extension-sw-shims';
import { buildHostPreloadSource, HOST_IPC } from './extension-host-preload';
import { APP_NAME } from '../../shared/constants/brand';

type EceModule = typeof import('electron-chrome-extensions');
type CwsModule = typeof import('electron-chrome-web-store');

declare const __non_webpack_require__: NodeRequire | undefined;
// The libraries resolve their own preload files relative to their install
// location, so load them with Node's real require (never bundled).
const nodeRequire: NodeRequire = typeof __non_webpack_require__ === 'function' ? __non_webpack_require__ : require;

export const ONEPASSWORD_EXTENSION_ID = 'aeblfdkhhhdcdjpifhhbdiojplfjncoa';
const DEFAULT_EXTENSION_IDS = [ONEPASSWORD_EXTENSION_ID];
const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
const CREATE_TAB_TIMEOUT_MS = 10_000;
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CWS_UPDATE_URLS = new Set([
  'https://clients2.google.com/service/update2/crx',
  'https://update.googleapis.com/service/update2/crx',
]);

const LOG = '[Extensions]';

export interface BrowserExtensionSummary {
  id: string;
  name: string;
  version: string;
  description: string;
  hasAction: boolean;
}

interface PartitionState {
  partition: string;
  session: Session;
  extensions?: ElectronChromeExtensions;
  ready: Promise<void>;
  isReady: boolean;
  error?: string;
  hostWebContents?: WebContents;
  activeTab?: WebContents;
  pendingCreates: Array<(guest: WebContents) => void>;
}

function isGuestPartition(partition: unknown): partition is string {
  return typeof partition === 'string'
    && (partition === 'persist:browser' || partition.startsWith('persist:browser-'));
}

function compareVersions(a: string, b: string): number {
  const pa = String(a).split('.').map((part) => parseInt(part, 10) || 0);
  const pb = String(b).split('.').map((part) => parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function extensionIdFromScope(scope: string): string {
  return scope.replace(/^chrome-extension:\/\//, '').replace(/\/.*$/, '');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class ChromeExtensionsService {
  private initialized = false;
  private enabled = false;
  private readonly settings = new SettingsService();
  private extensionsPath = '';
  private swPreloadPrePath = '';
  private swPreloadPostPath = '';
  private ece?: EceModule;
  private cws?: CwsModule;
  private readonly partitions = new Map<string, PartitionState>();
  private readonly bySession = new WeakMap<Session, PartitionState>();
  private readonly observedWorkers = new WeakSet<ServiceWorkerMain>();
  private readonly workerScopes = new Map<string, string>();
  private readonly keepAliveTasks = new Map<string, { end: () => void }>();
  private maintenance: Promise<void> = Promise.resolve();
  private defaultsSeeding: Promise<void> | null = null;
  private updateTimer: NodeJS.Timeout | null = null;

  /**
   * Must run after `app` is ready and BEFORE the first Build window loads, so
   * the host preload is registered for the main renderer.
   */
  init(): void {
    if (this.initialized) return;
    this.initialized = true;
    this.registerHostIpc();

    this.enabled = this.settings.getSettings().browserExtensionsEnabled !== false;
    if (!this.enabled) {
      console.log(`${LOG} Disabled (settings.browserExtensionsEnabled = false)`);
      return;
    }

    try {
      this.ece = nodeRequire('electron-chrome-extensions') as EceModule;
      this.cws = nodeRequire('electron-chrome-web-store') as CwsModule;

      const userData = app.getPath('userData');
      this.extensionsPath = path.join(userData, 'Extensions');
      const runtimeDir = path.join(userData, 'ExtensionsRuntime');
      fs.mkdirSync(this.extensionsPath, { recursive: true });
      fs.mkdirSync(runtimeDir, { recursive: true });

      // The preloads are generated from bundled code on every launch so dev,
      // packaged, and upgraded builds always run matching shims.
      this.swPreloadPrePath = path.join(runtimeDir, 'sw-shims.pre.preload.js');
      this.swPreloadPostPath = path.join(runtimeDir, 'sw-shims.post.preload.js');
      const hostPreloadPath = path.join(runtimeDir, 'host.preload.js');
      fs.writeFileSync(this.swPreloadPrePath, buildSwShimPreloadSource('pre'));
      fs.writeFileSync(this.swPreloadPostPath, buildSwShimPreloadSource('post'));
      const browserActionModule = nodeRequire.resolve('electron-chrome-extensions/browser-action');
      fs.writeFileSync(hostPreloadPath, buildHostPreloadSource(browserActionModule));

      const defaultSession = electronSession.defaultSession;
      defaultSession.registerPreloadScript({ id: 'build-extensions-host', type: 'frame', filePath: hostPreloadPath });
      // <browser-action-list> icons are served from crx:// in the host session.
      this.ece.ElectronChromeExtensions.handleCRXProtocol(defaultSession);

      app.on('web-contents-created', (_event, contents) => this.onWebContentsCreated(contents));

      this.maintenance = this.pruneOutdatedVersions().catch((error) => {
        console.warn(`${LOG} Version prune failed:`, errorMessage(error));
      });
      void this.maintenance.then(() => this.scheduleUpdateChecks());

      console.log(`${LOG} Enabled. Extensions dir: ${this.extensionsPath}`);
    } catch (error) {
      this.enabled = false;
      console.error(`${LOG} Init failed; browser extensions are unavailable:`, error);
    }
  }

  // ------------------------------------------------------------------------
  // Guest partitions
  // ------------------------------------------------------------------------

  private webStore(): CwsModule {
    if (!this.cws) throw new Error('electron-chrome-web-store is not loaded');
    return this.cws;
  }

  private onWebContentsCreated(contents: WebContents): void {
    // <webview> hosts are Build's own windows.
    if (contents.getType() !== 'window') return;
    contents.on('will-attach-webview', (_event, _prefs, params) => {
      const partition = params.partition || 'persist:browser';
      if (isGuestPartition(partition)) {
        void this.ensurePartition(partition).catch(() => undefined);
      }
    });
    contents.on('did-attach-webview', (_event, guest) => this.onGuestAttached(guest, contents));
  }

  ensurePartition(partition: string): Promise<void> {
    if (!this.enabled || !this.ece || !this.cws) {
      return Promise.reject(new Error('Browser extensions are disabled'));
    }
    if (!isGuestPartition(partition)) {
      return Promise.reject(new Error(`Not a ${APP_NAME} browser partition: ${partition}`));
    }
    const existing = this.partitions.get(partition);
    if (existing) return existing.ready;

    const ses = electronSession.fromPartition(partition);
    const state: PartitionState = {
      partition,
      session: ses,
      ready: Promise.resolve(),
      isReady: false,
      pendingCreates: [],
    };
    this.partitions.set(partition, state);
    this.bySession.set(ses, state);

    try {
      this.observeServiceWorkers(state);
      // Order matters: our "pre" shims must run before the library's preload
      // (which freezes `chrome`), and the "post" shims after it.
      ses.registerPreloadScript({ id: 'build-ext-sw-shims-pre', type: 'service-worker', filePath: this.swPreloadPrePath });
      state.extensions = new this.ece.ElectronChromeExtensions({
        session: ses,
        createTab: (details) => this.createTab(state, details),
        selectTab: (tab, win) => this.selectTabImpl(state, tab, win),
        removeTab: (tab, win) => this.removeTabImpl(state, tab, win),
        createWindow: (details) => this.createWindow(state, details),
        removeWindow: (win) => {
          if (!win.isDestroyed()) win.close();
        },
      });
      ses.registerPreloadScript({ id: 'build-ext-sw-shims-post', type: 'service-worker', filePath: this.swPreloadPostPath });

      ses.extensions.on('extension-loaded', (_event, extension) => this.onExtensionLoaded(state, extension));
      ses.extensions.on('extension-unloaded', (_event, extension) => {
        console.log(`${LOG} Unloaded ${extension.name}@${extension.version} (${extension.id}) from ${partition}`);
        this.notifyChanged(partition);
      });
    } catch (error) {
      state.error = errorMessage(error);
      console.error(`${LOG} Failed to set up ${partition}:`, error);
      state.ready = Promise.reject(error);
      state.ready.catch(() => undefined);
      return state.ready;
    }

    const startedAt = Date.now();
    state.ready = (async () => {
      await this.maintenance;
      await this.seedDefaultExtensions();
      await this.webStore().installChromeWebStore({
        session: ses,
        extensionsPath: this.extensionsPath,
        loadExtensions: true,
        allowUnpackedExtensions: false,
        // Updates are handled once per app run (see checkForUpdates) so a
        // per-session updater never deletes files another session still uses.
        autoUpdate: false,
        beforeInstall: (details) => this.confirmWebStoreInstall(details),
      });
      state.isReady = true;
      const loaded = ses.extensions.getAllExtensions().map((ext) => `${ext.name}@${ext.version}`);
      console.log(`${LOG} ${partition} ready in ${Date.now() - startedAt}ms with ${loaded.length} extension(s): ${loaded.join(', ') || 'none'}`);
      this.notifyChanged(partition);
    })();
    state.ready.catch((error) => {
      state.error = errorMessage(error);
      console.error(`${LOG} Failed to load extensions into ${partition}:`, error);
    });
    return state.ready;
  }

  private onGuestAttached(guest: WebContents, host: WebContents): void {
    const state = this.bySession.get(guest.session);
    if (!state || !state.extensions) return;
    state.hostWebContents = host;
    const win = BrowserWindow.fromWebContents(host);
    if (!win) return;

    try {
      state.extensions.addTab(guest, win);
      state.extensions.selectTab(guest);
      state.activeTab = guest;
    } catch (error) {
      console.warn(`${LOG} addTab failed for webContents ${guest.id}:`, errorMessage(error));
      return;
    }
    guest.on('focus', () => {
      if (guest.isDestroyed() || !state.extensions) return;
      state.activeTab = guest;
      try {
        state.extensions.selectTab(guest);
      } catch {
        // Tab may have been removed concurrently.
      }
    });

    const waiter = state.pendingCreates.shift();
    if (waiter) waiter(guest);

    // Content scripts are only injected into documents committed after the
    // extension finished loading. A tab that committed its first page before
    // this partition's extensions were ready is reloaded once.
    if (!state.isReady) {
      let committedEarly = false;
      const onNavigate = () => {
        if (!state.isReady) committedEarly = true;
      };
      guest.on('did-navigate', onNavigate);
      state.ready.then(() => {
        if (guest.isDestroyed()) return;
        guest.off('did-navigate', onNavigate);
        const url = guest.getURL();
        if (committedEarly && /^https?:/i.test(url)) {
          console.log(`${LOG} Reloading tab ${guest.id} so extension content scripts attach: ${url.slice(0, 120)}`);
          guest.reload();
        }
      }).catch(() => undefined);
    }
  }

  // ------------------------------------------------------------------------
  // ElectronChromeExtensions app implementation (tabs / windows)
  // ------------------------------------------------------------------------

  private fallbackHost(): WebContents | undefined {
    const focused = BrowserWindow.getFocusedWindow();
    const candidates = [focused, ...BrowserWindow.getAllWindows()].filter(Boolean) as BrowserWindow[];
    const win = candidates.find((candidate) => !candidate.isDestroyed()
      && /\/main_window(\/|\?|#|$)/.test(candidate.webContents.getURL()));
    return win?.webContents;
  }

  private openStandaloneWindow(state: PartitionState, url: string, size?: { width?: number; height?: number; left?: number; top?: number }): BrowserWindow {
    const win = new BrowserWindow({
      width: size?.width && size.width > 100 ? size.width : 1000,
      height: size?.height && size.height > 100 ? size.height : 760,
      ...(typeof size?.left === 'number' ? { x: size.left } : {}),
      ...(typeof size?.top === 'number' ? { y: size.top } : {}),
      title: APP_NAME,
      webPreferences: {
        session: state.session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    if (url) {
      win.loadURL(url).catch((error) => console.warn(`${LOG} Window failed to load ${url}:`, errorMessage(error)));
    }
    return win;
  }

  private createTab(state: PartitionState, details: chrome.tabs.CreateProperties): Promise<[WebContents, BaseWindow]> {
    const url = details.url || '';
    console.log(`${LOG} chrome.tabs.create in ${state.partition}: ${url.slice(0, 160) || '(blank)'}`);

    // Build tabs host web pages. Extension pages (settings, onboarding) open in
    // their own window in the same session.
    const host = state.hostWebContents && !state.hostWebContents.isDestroyed()
      ? state.hostWebContents
      : this.fallbackHost();
    if (!/^https?:\/\//i.test(url) || !host) {
      const win = this.openStandaloneWindow(state, url);
      return Promise.resolve([win.webContents, win]);
    }

    return new Promise((resolve) => {
      let settled = false;
      const waiter = (guest: WebContents) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const win = BrowserWindow.fromWebContents(guest.hostWebContents || host);
        if (win) {
          resolve([guest, win]);
        } else {
          const fallback = this.openStandaloneWindow(state, url);
          resolve([fallback.webContents, fallback]);
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        state.pendingCreates = state.pendingCreates.filter((candidate) => candidate !== waiter);
        console.warn(`${LOG} No Build tab attached within ${CREATE_TAB_TIMEOUT_MS}ms; opening a window instead`);
        const fallback = this.openStandaloneWindow(state, url);
        resolve([fallback.webContents, fallback]);
      }, CREATE_TAB_TIMEOUT_MS);
      state.pendingCreates.push(waiter);
      host.send(HOST_IPC.createTab, {
        partition: state.partition,
        partitionId: state.partition.replace(/^persist:browser-?/, ''),
        url,
        active: details.active !== false,
      });
    });
  }

  private selectTabImpl(state: PartitionState, tab: WebContents, win: BaseWindow): void {
    if (tab.isDestroyed()) return;
    state.activeTab = tab;
    // Only the visible Build tab owns a live webview, so a live guest is
    // already selected in its window. The library also calls this when a tab
    // is first registered, so never steal focus for Build's own webviews; only
    // raise standalone extension windows (chrome.tabs.update({active: true})).
    if (tab.getType() === 'window' && !win.isDestroyed() && !win.isFocused()) win.focus();
  }

  private removeTabImpl(_state: PartitionState, tab: WebContents, win: BaseWindow): void {
    // The library also calls this when a tab is destroyed (e.g. Build unmounts
    // a hidden tab's webview). Only act on live tabs an extension asked to close.
    if (tab.isDestroyed()) return;
    if (tab.getType() === 'webview') {
      const host = tab.hostWebContents;
      if (host && !host.isDestroyed()) host.send(HOST_IPC.removeTab, { webContentsId: tab.id });
      return;
    }
    if (!win.isDestroyed()) win.close();
  }

  private async createWindow(state: PartitionState, details: chrome.windows.CreateData): Promise<BaseWindow> {
    const url = Array.isArray(details.url) ? details.url[0] : details.url;
    console.log(`${LOG} chrome.windows.create in ${state.partition}: ${(url || '(blank)').slice(0, 160)}`);
    const win = this.openStandaloneWindow(state, url || '', {
      width: details.width,
      height: details.height,
      left: details.left,
      top: details.top,
    });
    try {
      state.extensions?.addTab(win.webContents, win);
    } catch (error) {
      console.warn(`${LOG} addTab for extension window failed:`, errorMessage(error));
    }
    return win;
  }

  // ------------------------------------------------------------------------
  // Service workers: logging, keep-alive, shim bridge
  // ------------------------------------------------------------------------

  private observeServiceWorkers(state: PartitionState): void {
    const ses = state.session;
    ses.serviceWorkers.on('running-status-changed', ({ versionId, runningStatus }) => {
      const key = `${state.partition}|${versionId}`;
      const worker = ses.serviceWorkers.getWorkerFromVersionID(versionId);
      const scope = worker?.scope || this.workerScopes.get(key) || '';
      if (!scope.startsWith('chrome-extension://')) return;
      this.workerScopes.set(key, scope);
      const extensionId = extensionIdFromScope(scope);

      if (runningStatus === 'starting' && worker && !this.observedWorkers.has(worker)) {
        this.observedWorkers.add(worker);
        worker.ipc.handle('build-ext-sw', (_event, method: string, ...args: unknown[]) => (
          this.handleWorkerCall(state, method, args)
        ));
        worker.ipc.on('build-ext-sw-log', (_event, kind: string, detail: string) => {
          console.log(`${LOG} ${extensionId} (${state.partition}) ${kind}: ${detail}`);
        });
      }

      if (runningStatus === 'running') {
        console.log(`${LOG} SW start ${extensionId} (${state.partition}) version=${versionId}`);
        // Chrome keeps a worker alive while it holds a native-messaging port;
        // Electron does not know about those ports. Keep extension workers
        // alive for the session so 1Password stays connected to its app.
        if (worker && !this.keepAliveTasks.has(key) && typeof worker.startTask === 'function') {
          try {
            this.keepAliveTasks.set(key, worker.startTask());
          } catch (error) {
            console.warn(`${LOG} keep-alive unavailable for ${extensionId}:`, errorMessage(error));
          }
        }
      } else if (runningStatus === 'stopping' || runningStatus === 'stopped') {
        if (runningStatus === 'stopped') {
          console.log(`${LOG} SW stop ${extensionId} (${state.partition}) version=${versionId}`);
          this.workerScopes.delete(key);
        }
        const task = this.keepAliveTasks.get(key);
        if (task) {
          this.keepAliveTasks.delete(key);
          try {
            task.end();
          } catch {
            // Worker already gone.
          }
        }
      }
    });
  }

  private async handleWorkerCall(state: PartitionState, method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case 'idle.queryState': {
        const threshold = Math.max(15, Math.floor(Number(args[0]) || 60));
        const result = powerMonitor.getSystemIdleState(threshold);
        return result === 'unknown' ? 'active' : result;
      }
      case 'tabs.captureVisibleTab': {
        const options = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as { format?: string; quality?: number };
        const tab = state.activeTab && !state.activeTab.isDestroyed() ? state.activeTab : undefined;
        if (!tab) throw new Error('No active tab to capture');
        const image = await tab.capturePage();
        if (options.format === 'png') return image.toDataURL();
        const quality = typeof options.quality === 'number' ? Math.max(0, Math.min(100, options.quality)) : 92;
        return `data:image/jpeg;base64,${image.toJPEG(quality).toString('base64')}`;
      }
      default:
        console.warn(`${LOG} Unsupported shim bridge call: ${method}`);
        throw new Error(`Unsupported: ${method}`);
    }
  }

  // ------------------------------------------------------------------------
  // Install / update / uninstall
  // ------------------------------------------------------------------------

  private onExtensionLoaded(state: PartitionState, extension: Electron.Extension): void {
    console.log(`${LOG} Loaded ${this.displayName(extension)}@${extension.version} (${extension.id}) in ${state.partition}`);
    this.notifyChanged(state.partition);
    // An extension installed at runtime (Chrome Web Store page, toolbar menu)
    // becomes available to every other ready partition immediately.
    if (!state.isReady || !extension.path.startsWith(this.extensionsPath)) return;
    for (const other of this.partitions.values()) {
      if (other === state || !other.isReady || other.session.extensions.getExtension(extension.id)) continue;
      void this.loadIntoPartition(other, extension.path, extension.id);
    }
  }

  private async loadIntoPartition(state: PartitionState, extensionPath: string, extensionId: string): Promise<void> {
    try {
      if (state.session.extensions.getExtension(extensionId)) return;
      const loaded = await state.session.extensions.loadExtension(extensionPath);
      if (loaded.manifest?.manifest_version === 3 && loaded.manifest?.background?.service_worker) {
        await state.session.serviceWorkers.startWorkerForScope(`chrome-extension://${loaded.id}`).catch(() => undefined);
      }
    } catch (error) {
      console.warn(`${LOG} Could not load ${extensionId} into ${state.partition}:`, errorMessage(error));
    }
  }

  private async confirmWebStoreInstall(details: { id: string; localizedName: string; icon: Electron.NativeImage; browserWindow?: BrowserWindow }): Promise<{ action: 'allow' | 'deny' }> {
    const options: Electron.MessageBoxOptions = {
      type: 'question',
      buttons: ['Add extension', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      message: `Add "${details.localizedName}" to ${APP_NAME}?`,
      detail: `It will be available in ${APP_NAME}'s browser for every session.`,
      icon: details.icon,
    };
    const parent = details.browserWindow || BrowserWindow.getFocusedWindow();
    const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
    const action = response === 0 ? 'allow' : 'deny';
    console.log(`${LOG} Web Store install ${details.id} (${details.localizedName}): ${action}`);
    return { action };
  }

  private seedMarkerPath(): string {
    return path.join(this.extensionsPath, '.build-default-extensions.json');
  }

  private hasInstalledCopy(extensionId: string): boolean {
    const dir = path.join(this.extensionsPath, extensionId);
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
        .some((entry) => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, 'manifest.json')));
    } catch {
      return false;
    }
  }

  /** Download default extensions (1Password) once. A user removal sticks. */
  private seedDefaultExtensions(): Promise<void> {
    if (this.defaultsSeeding) return this.defaultsSeeding;
    this.defaultsSeeding = (async () => {
      let seeded: string[] = [];
      try {
        seeded = JSON.parse(fs.readFileSync(this.seedMarkerPath(), 'utf8')).seeded || [];
      } catch {
        // First run.
      }
      let changed = false;
      for (const id of DEFAULT_EXTENSION_IDS) {
        if (seeded.includes(id)) continue;
        if (!this.hasInstalledCopy(id)) {
          console.log(`${LOG} Downloading default extension ${id} from the Chrome Web Store...`);
          const installedPath = await this.webStore().downloadExtension(id, this.extensionsPath);
          console.log(`${LOG} Downloaded ${id} to ${installedPath}`);
        }
        seeded.push(id);
        changed = true;
      }
      if (changed) fs.writeFileSync(this.seedMarkerPath(), JSON.stringify({ seeded }, null, 2));
    })();
    // Offline first launch: retry on the next partition rather than never.
    this.defaultsSeeding.catch((error) => {
      console.warn(`${LOG} Could not seed default extensions:`, errorMessage(error));
      this.defaultsSeeding = null;
    });
    return this.defaultsSeeding.catch(() => undefined);
  }

  /** Latest installed version directory per extension id. */
  private installedVersions(): Map<string, { version: string; dir: string; manifest: chrome.runtime.Manifest; others: string[] }> {
    const result = new Map<string, { version: string; dir: string; manifest: chrome.runtime.Manifest; others: string[] }>();
    let ids: fs.Dirent[] = [];
    try {
      ids = fs.readdirSync(this.extensionsPath, { withFileTypes: true });
    } catch {
      return result;
    }
    for (const idEntry of ids) {
      if (!idEntry.isDirectory() || !EXTENSION_ID_PATTERN.test(idEntry.name)) continue;
      const idDir = path.join(this.extensionsPath, idEntry.name);
      const versions: Array<{ version: string; dir: string; manifest: chrome.runtime.Manifest }> = [];
      for (const versionEntry of fs.readdirSync(idDir, { withFileTypes: true })) {
        if (!versionEntry.isDirectory()) continue;
        const dir = path.join(idDir, versionEntry.name);
        try {
          const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
          if (typeof manifest.version === 'string') versions.push({ version: manifest.version, dir, manifest });
        } catch {
          // Incomplete download; ignore.
        }
      }
      if (versions.length === 0) continue;
      versions.sort((a, b) => compareVersions(b.version, a.version));
      const [latest, ...older] = versions;
      result.set(idEntry.name, { ...latest, others: older.map((entry) => entry.dir) });
    }
    return result;
  }

  /** Runs before any session loads extensions, so nothing is in use yet. */
  private async pruneOutdatedVersions(): Promise<void> {
    for (const [id, info] of this.installedVersions()) {
      for (const dir of info.others) {
        console.log(`${LOG} Removing outdated ${id} version dir ${path.basename(dir)} (latest ${info.version})`);
        await fs.promises.rm(dir, { recursive: true, force: true });
      }
    }
  }

  private scheduleUpdateChecks(): void {
    if (this.updateTimer) return;
    const run = () => {
      void this.checkForUpdates().catch((error) => {
        console.warn(`${LOG} Update check failed:`, errorMessage(error));
      });
    };
    setTimeout(run, 60_000);
    this.updateTimer = setInterval(run, UPDATE_CHECK_INTERVAL_MS);
    this.updateTimer.unref?.();
  }

  /**
   * Download newer Chrome Web Store versions next to the current ones. They
   * are picked up by partitions created later in this run and by every
   * partition on the next launch (old versions are pruned at startup).
   */
  private async checkForUpdates(): Promise<void> {
    const installed = Array.from(this.installedVersions().entries())
      .filter(([, info]) => Boolean((info.manifest as { key?: string }).key)
        && CWS_UPDATE_URLS.has(String((info.manifest as { update_url?: string }).update_url || '')));
    if (installed.length === 0) return;
    const chromeVersion = process.versions.chrome;
    const body = {
      request: {
        '@updater': 'electron-chrome-web-store',
        acceptformat: 'crx3',
        app: installed.map(([id]) => ({ appid: id, updatecheck: {} })),
        os: {
          platform: process.platform === 'darwin' ? 'Mac' : process.platform === 'win32' ? 'Win' : 'Linux',
          arch: process.arch === 'arm64' ? 'arm64' : 'x64',
        },
        prodversion: chromeVersion,
        protocol: '3.1',
        requestid: crypto.randomUUID(),
      },
    };
    const response = await fetch('https://update.googleapis.com/service/update2/json', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Goog-Update-Interactivity': 'bg',
        'X-Goog-Update-AppId': installed.map(([id]) => id).join(','),
        'X-Goog-Update-Updater': `chromiumcrx-${chromeVersion}`,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    const json = JSON.parse(text.replace(/^\)\]\}'\n?/, ''));
    const apps: Array<{ appid: string; updatecheck?: { status?: string; manifest?: { version?: string } } }> = json?.response?.app || [];
    const localById = new Map(installed);
    for (const entry of apps) {
      const local = localById.get(entry.appid);
      const remoteVersion = entry.updatecheck?.manifest?.version;
      if (!local || entry.updatecheck?.status !== 'ok' || !remoteVersion) continue;
      if (compareVersions(local.version, remoteVersion) >= 0) continue;
      console.log(`${LOG} Update available for ${entry.appid}: ${local.version} -> ${remoteVersion}; downloading`);
      const dir = await this.webStore().downloadExtension(entry.appid, this.extensionsPath);
      console.log(`${LOG} Downloaded ${entry.appid}@${remoteVersion} to ${dir}; applies to new partitions and on next launch`);
    }
  }

  private async install(extensionId: string): Promise<{ ok: true; name: string; version: string }> {
    if (!EXTENSION_ID_PATTERN.test(extensionId)) throw new Error('Invalid Chrome extension ID');
    if (!this.hasInstalledCopy(extensionId)) {
      console.log(`${LOG} Installing ${extensionId} from the Chrome Web Store...`);
      await this.webStore().downloadExtension(extensionId, this.extensionsPath);
    }
    const info = this.installedVersions().get(extensionId);
    if (!info) throw new Error('Download finished but no manifest was found');
    for (const state of this.partitions.values()) {
      if (state.isReady) await this.loadIntoPartition(state, info.dir, extensionId);
    }
    for (const partition of this.partitions.keys()) this.notifyChanged(partition);
    return { ok: true, name: String(info.manifest.name), version: info.version };
  }

  private async uninstall(extensionId: string): Promise<{ ok: true }> {
    if (!EXTENSION_ID_PATTERN.test(extensionId)) throw new Error('Invalid Chrome extension ID');
    for (const state of this.partitions.values()) {
      if (state.session.extensions.getExtension(extensionId)) {
        state.session.extensions.removeExtension(extensionId);
      }
    }
    await fs.promises.rm(path.join(this.extensionsPath, extensionId), { recursive: true, force: true });
    console.log(`${LOG} Uninstalled ${extensionId}`);
    for (const partition of this.partitions.keys()) this.notifyChanged(partition);
    return { ok: true };
  }

  // ------------------------------------------------------------------------
  // Host renderer IPC (window.buildExtensions)
  // ------------------------------------------------------------------------

  private displayName(extension: Electron.Extension): string {
    const raw = extension.name || '';
    const match = /^__MSG_(\w+)__$/.exec(raw);
    if (!match) return raw;
    const manifest = extension.manifest as { default_locale?: string; short_name?: string };
    for (const locale of [app.getLocale().replace('-', '_'), manifest.default_locale, 'en']) {
      if (!locale) continue;
      try {
        const messages = JSON.parse(fs.readFileSync(path.join(extension.path, '_locales', locale, 'messages.json'), 'utf8'));
        const entry = messages[match[1]] || messages[Object.keys(messages).find((key) => key.toLowerCase() === match[1].toLowerCase()) || ''];
        if (entry?.message) return String(entry.message);
      } catch {
        // Try the next locale.
      }
    }
    return manifest.short_name || raw;
  }

  private listExtensions(partition: string): BrowserExtensionSummary[] {
    const state = this.partitions.get(partition);
    if (!state) return [];
    return state.session.extensions.getAllExtensions().map((extension) => {
      const manifest = extension.manifest as { action?: unknown; browser_action?: unknown; description?: string };
      return {
        id: extension.id,
        name: this.displayName(extension),
        version: extension.version,
        description: typeof manifest.description === 'string' && !manifest.description.startsWith('__MSG_') ? manifest.description : '',
        hasAction: Boolean(manifest.action || manifest.browser_action),
      };
    });
  }

  private notifyChanged(partition: string): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(HOST_IPC.changed, { partition });
    }
  }

  private registerHostIpc(): void {
    const fromHost = (event: IpcMainInvokeEvent) => {
      if (event.sender.session !== electronSession.defaultSession || event.sender.getType() !== 'window') {
        throw new Error('Not allowed');
      }
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handle = (channel: string, handler: (event: IpcMainInvokeEvent, ...args: any[]) => unknown) => {
      ipcMain.handle(channel, async (event, ...args) => {
        fromHost(event);
        return handler(event, ...args);
      });
    };

    handle(HOST_IPC.status, () => ({
      enabled: this.enabled,
      enabledSetting: this.settings.getSettings().browserExtensionsEnabled !== false,
      extensionsPath: this.extensionsPath,
    }));
    handle(HOST_IPC.ensurePartition, async (_event, partition: unknown) => {
      if (!isGuestPartition(partition)) throw new Error('Invalid partition');
      if (!this.enabled) return { enabled: false, ready: false };
      try {
        await this.ensurePartition(partition);
        return { enabled: true, ready: true };
      } catch (error) {
        return { enabled: true, ready: false, error: errorMessage(error) };
      }
    });
    handle(HOST_IPC.list, (_event, partition: unknown) => (
      isGuestPartition(partition) ? this.listExtensions(partition) : []
    ));
    handle(HOST_IPC.install, (_event, extensionId: unknown) => {
      if (!this.enabled) throw new Error('Browser extensions are disabled');
      return this.install(String(extensionId || '').trim());
    });
    handle(HOST_IPC.uninstall, (_event, extensionId: unknown) => {
      if (!this.enabled) throw new Error('Browser extensions are disabled');
      return this.uninstall(String(extensionId || '').trim());
    });
    handle(HOST_IPC.setEnabled, (_event, enabled: unknown) => {
      const next = enabled !== false;
      this.settings.setSettings({ browserExtensionsEnabled: next });
      console.log(`${LOG} Setting browserExtensionsEnabled=${next} (takes effect after restart)`);
      return { enabled: this.enabled, enabledSetting: next, restartRequired: next !== this.enabled };
    });
    handle(HOST_IPC.selectTab, (_event, webContentsId: unknown) => {
      const contents = typeof webContentsId === 'number' ? electronWebContents.fromId(webContentsId) : undefined;
      if (!contents || contents.isDestroyed()) return false;
      const state = this.bySession.get(contents.session);
      if (!state?.extensions) return false;
      state.activeTab = contents;
      try {
        state.extensions.selectTab(contents);
        return true;
      } catch {
        return false;
      }
    });
  }
}

export const chromeExtensionsService = new ChromeExtensionsService();

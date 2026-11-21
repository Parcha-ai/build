/**
 * Service-worker shims for Chrome extensions running in Build's browser.
 *
 * Electron (plus electron-chrome-extensions) implements most of the
 * chrome.* surface that extension background service workers need, but not
 * all of it. 1Password's MV3 worker, for example, calls chrome.alarms,
 * chrome.idle, chrome.privacy.services.autofillEnabled and
 * chrome.tabs.captureVisibleTab during startup and throws when they are
 * missing.
 *
 * `installExtensionShims` runs in the service worker's MAIN world (via
 * contextBridge.executeInMainWorld from a session service-worker preload).
 * It is serialised with Function.prototype.toString, so it must be fully
 * self-contained: no imports, no references to module scope.
 *
 * Every shim is feature-detected: a real implementation (Electron's or
 * electron-chrome-extensions') always wins.
 *
 * The preload is registered twice per session:
 *  - "pre"  before electron-chrome-extensions' own preload, so new top-level
 *           namespaces (alarms, idle, ...) can still be added. The library
 *           freezes `chrome` once it has installed its APIs.
 *  - "post" after it, to fill in missing methods on the namespaces the library
 *           replaced (their objects are not frozen, only `chrome` itself).
 */

export type ShimPhase = 'pre' | 'post';

export interface ExtensionShimBridge {
  invoke: (method: string, ...args: unknown[]) => Promise<unknown>;
  log: (kind: string, detail: string) => void;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export function installExtensionShims(bridge: ExtensionShimBridge, phase: ShimPhase): void {
  const chromeObj: any = (globalThis as any).chrome;
  if (!chromeObj || !chromeObj.runtime || !chromeObj.runtime.id) return;

  const g: any = globalThis as any;
  const state: any = g.__buildExtensionShimState || (g.__buildExtensionShimState = { hits: {}, installed: {} });

  const hit = (api: string) => {
    if (state.hits[api]) return;
    state.hits[api] = true;
    try {
      bridge.log('shim-call', api);
    } catch {
      // Logging is best effort.
    }
  };

  class ShimEvent {
    private listeners = new Set<(...args: any[]) => void>();
    addListener(listener: (...args: any[]) => void) {
      if (typeof listener === 'function') this.listeners.add(listener);
    }
    removeListener(listener: (...args: any[]) => void) {
      this.listeners.delete(listener);
    }
    hasListener(listener: (...args: any[]) => void) {
      return this.listeners.has(listener);
    }
    hasListeners() {
      return this.listeners.size > 0;
    }
    dispatch(...args: any[]) {
      for (const listener of Array.from(this.listeners)) {
        try {
          listener(...args);
        } catch (error) {
          console.error('[Extensions] shim listener failed', error);
        }
      }
    }
  }

  // chrome.* methods accept an optional trailing callback and otherwise
  // return a Promise (MV3).
  const api = (name: string, impl: (...args: any[]) => any) => {
    return function shimmed(...args: any[]) {
      hit(name);
      const callback = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
      const result = Promise.resolve().then(() => impl(...args));
      if (callback) {
        result.then(
          (value) => callback(value),
          (error) => {
            console.error(`[Extensions] ${name} failed`, error);
            callback(undefined);
          },
        );
        return undefined;
      }
      return result;
    };
  };

  const event = (name: string) => {
    const ev = new ShimEvent();
    const add = ev.addListener.bind(ev);
    ev.addListener = (listener: (...args: any[]) => void) => {
      hit(name);
      add(listener);
    };
    return ev;
  };

  const canAddNamespace = !Object.isFrozen(chromeObj);
  const defineNamespace = (name: string, factory: () => any) => {
    if (chromeObj[name] !== undefined && chromeObj[name] !== null) return;
    if (!canAddNamespace) {
      bridge.log('shim-missing', `chrome.${name} (chrome is frozen; shim must run in the pre phase)`);
      return;
    }
    try {
      Object.defineProperty(chromeObj, name, {
        value: factory(),
        enumerable: true,
        configurable: true,
        writable: true,
      });
      bridge.log('shim-install', `chrome.${name} [${phase}]`);
    } catch (error) {
      bridge.log('shim-error', `chrome.${name}: ${String(error)}`);
    }
  };

  const defineMember = (target: any, path: string, name: string, value: any) => {
    if (!target || typeof target !== 'object') return;
    if (target[name] !== undefined) return;
    try {
      Object.defineProperty(target, name, { value, enumerable: true, configurable: true, writable: true });
      bridge.log('shim-install', `${path}.${name} [${phase}]`);
    } catch (error) {
      bridge.log('shim-error', `${path}.${name}: ${String(error)}`);
    }
  };

  const chromeSetting = (name: string, value: unknown) => ({
    get: api(`${name}.get`, () => ({ value, levelOfControl: 'controllable_by_this_extension' })),
    set: api(`${name}.set`, () => undefined),
    clear: api(`${name}.clear`, () => undefined),
    onChange: event(`${name}.onChange`),
  });

  // ---------------------------------------------------------------- alarms
  defineNamespace('alarms', () => {
    type AlarmEntry = { alarm: { name: string; scheduledTime: number; periodInMinutes?: number }; timer: any };
    const alarms = new Map<string, AlarmEntry>();
    const onAlarm = new ShimEvent();
    const MAX_DELAY = 2 ** 31 - 1;

    const arm = (entry: AlarmEntry, delay: number) => {
      entry.timer = setTimeout(() => fire(entry), Math.min(Math.max(0, delay), MAX_DELAY));
    };
    const fire = (entry: AlarmEntry) => {
      const current = alarms.get(entry.alarm.name);
      if (current !== entry) return;
      const remaining = entry.alarm.scheduledTime - Date.now();
      if (remaining > 1000) {
        // Delay was clamped to the setTimeout maximum.
        arm(entry, remaining);
        return;
      }
      const snapshot = { ...entry.alarm };
      if (entry.alarm.periodInMinutes) {
        const periodMs = entry.alarm.periodInMinutes * 60_000;
        entry.alarm.scheduledTime = Date.now() + periodMs;
        arm(entry, periodMs);
      } else {
        alarms.delete(entry.alarm.name);
      }
      onAlarm.dispatch(snapshot);
    };

    const create = (nameOrInfo?: any, maybeInfo?: any) => {
      const name = typeof nameOrInfo === 'string' ? nameOrInfo : '';
      const info = (typeof nameOrInfo === 'string' ? maybeInfo : nameOrInfo) || {};
      const existing = alarms.get(name);
      if (existing) clearTimeout(existing.timer);
      const now = Date.now();
      const period = typeof info.periodInMinutes === 'number' && info.periodInMinutes > 0 ? info.periodInMinutes : undefined;
      const delayMinutes = typeof info.delayInMinutes === 'number' ? info.delayInMinutes : (period ?? 0);
      const scheduledTime = typeof info.when === 'number' ? info.when : now + delayMinutes * 60_000;
      const entry: AlarmEntry = { alarm: { name, scheduledTime, ...(period ? { periodInMinutes: period } : {}) }, timer: null };
      alarms.set(name, entry);
      arm(entry, scheduledTime - now);
    };
    const clear = (name?: string) => {
      const key = typeof name === 'string' ? name : '';
      const entry = alarms.get(key);
      if (!entry) return false;
      clearTimeout(entry.timer);
      alarms.delete(key);
      return true;
    };

    return {
      create: api('alarms.create', create),
      get: api('alarms.get', (name?: string) => {
        const entry = alarms.get(typeof name === 'string' ? name : '');
        return entry ? { ...entry.alarm } : undefined;
      }),
      getAll: api('alarms.getAll', () => Array.from(alarms.values()).map((entry) => ({ ...entry.alarm }))),
      clear: api('alarms.clear', clear),
      clearAll: api('alarms.clearAll', () => {
        const had = alarms.size > 0;
        for (const entry of alarms.values()) clearTimeout(entry.timer);
        alarms.clear();
        return had;
      }),
      onAlarm,
    };
  });

  // ------------------------------------------------------------------ idle
  defineNamespace('idle', () => {
    let detectionIntervalSec = 60;
    let lastState = 'active';
    let poller: any = null;
    const onStateChanged = new ShimEvent();
    const query = async (threshold: number) => {
      try {
        const result = await bridge.invoke('idle.queryState', threshold);
        return typeof result === 'string' ? result : 'active';
      } catch {
        return 'active';
      }
    };
    const ensurePolling = () => {
      if (poller) return;
      poller = setInterval(async () => {
        if (!onStateChanged.hasListeners()) return;
        const next = await query(detectionIntervalSec);
        if (next !== lastState) {
          lastState = next;
          onStateChanged.dispatch(next);
        }
      }, 15_000);
    };
    const add = onStateChanged.addListener.bind(onStateChanged);
    onStateChanged.addListener = (listener: (...args: any[]) => void) => {
      hit('idle.onStateChanged');
      add(listener);
      ensurePolling();
    };
    return {
      IdleState: { ACTIVE: 'active', IDLE: 'idle', LOCKED: 'locked' },
      queryState: api('idle.queryState', (threshold: number) => query(typeof threshold === 'number' ? threshold : 60)),
      setDetectionInterval: (seconds: number) => {
        hit('idle.setDetectionInterval');
        if (typeof seconds === 'number' && seconds >= 15) detectionIntervalSec = Math.floor(seconds);
      },
      getAutoLockDelay: api('idle.getAutoLockDelay', () => 0),
      onStateChanged,
    };
  });

  // ------------------------------------------------- declarativeNetRequest
  defineNamespace('declarativeNetRequest', () => ({
    MAX_NUMBER_OF_DYNAMIC_RULES: 30000,
    MAX_NUMBER_OF_SESSION_RULES: 5000,
    MAX_NUMBER_OF_ENABLED_STATIC_RULESETS: 50,
    MAX_NUMBER_OF_REGEX_RULES: 1000,
    GUARANTEED_MINIMUM_STATIC_RULES: 30000,
    updateDynamicRules: api('declarativeNetRequest.updateDynamicRules', () => undefined),
    getDynamicRules: api('declarativeNetRequest.getDynamicRules', () => []),
    updateSessionRules: api('declarativeNetRequest.updateSessionRules', () => undefined),
    getSessionRules: api('declarativeNetRequest.getSessionRules', () => []),
    updateEnabledRulesets: api('declarativeNetRequest.updateEnabledRulesets', () => undefined),
    getEnabledRulesets: api('declarativeNetRequest.getEnabledRulesets', () => []),
    updateStaticRules: api('declarativeNetRequest.updateStaticRules', () => undefined),
    getDisabledRuleIds: api('declarativeNetRequest.getDisabledRuleIds', () => []),
    isRegexSupported: api('declarativeNetRequest.isRegexSupported', () => ({ isSupported: true })),
    getAvailableStaticRuleCount: api('declarativeNetRequest.getAvailableStaticRuleCount', () => 30000),
    getMatchedRules: api('declarativeNetRequest.getMatchedRules', () => ({ rulesMatchedInfo: [] })),
    setExtensionActionOptions: api('declarativeNetRequest.setExtensionActionOptions', () => undefined),
    testMatchOutcome: api('declarativeNetRequest.testMatchOutcome', () => ({ matchedRules: [] })),
    onRuleMatchedDebug: event('declarativeNetRequest.onRuleMatchedDebug'),
  }));

  // -------------------------------------------------------------- commands
  defineNamespace('commands', () => ({
    getAll: api('commands.getAll', () => []),
    onCommand: event('commands.onCommand'),
  }));
  defineMember(chromeObj.commands, 'chrome.commands', 'update', api('commands.update', () => undefined));
  defineMember(chromeObj.commands, 'chrome.commands', 'reset', api('commands.reset', () => undefined));

  // ------------------------------------------------------------ management
  const selfInfo = () => {
    const manifest = chromeObj.runtime.getManifest ? chromeObj.runtime.getManifest() : {};
    return {
      id: chromeObj.runtime.id,
      name: manifest.name,
      shortName: manifest.short_name || manifest.name,
      description: manifest.description || '',
      version: manifest.version,
      enabled: true,
      mayDisable: true,
      installType: 'normal',
      type: 'extension',
      offlineEnabled: false,
      optionsUrl: '',
      permissions: manifest.permissions || [],
      hostPermissions: manifest.host_permissions || [],
      isApp: false,
    };
  };
  defineNamespace('management', () => ({}));
  defineMember(chromeObj.management, 'chrome.management', 'getSelf', api('management.getSelf', selfInfo));
  defineMember(chromeObj.management, 'chrome.management', 'getAll', api('management.getAll', () => [selfInfo()]));
  defineMember(chromeObj.management, 'chrome.management', 'get', api('management.get', () => selfInfo()));
  defineMember(chromeObj.management, 'chrome.management', 'setEnabled', api('management.setEnabled', () => undefined));
  defineMember(chromeObj.management, 'chrome.management', 'onEnabled', event('management.onEnabled'));
  defineMember(chromeObj.management, 'chrome.management', 'onDisabled', event('management.onDisabled'));
  defineMember(chromeObj.management, 'chrome.management', 'onInstalled', event('management.onInstalled'));
  defineMember(chromeObj.management, 'chrome.management', 'onUninstalled', event('management.onUninstalled'));

  // --------------------------------------------------------------- privacy
  defineNamespace('privacy', () => ({ network: {}, services: {}, websites: {} }));
  if (chromeObj.privacy) {
    for (const group of ['network', 'services', 'websites']) {
      if (!chromeObj.privacy[group]) defineMember(chromeObj.privacy, 'chrome.privacy', group, {});
    }
    const services = chromeObj.privacy.services;
    for (const setting of ['autofillEnabled', 'autofillAddressEnabled', 'autofillCreditCardEnabled', 'passwordSavingEnabled']) {
      defineMember(services, 'chrome.privacy.services', setting, chromeSetting(`privacy.services.${setting}`, false));
    }
  }

  // ----------------------------------------------------------- permissions
  if (chromeObj.permissions) {
    defineMember(chromeObj.permissions, 'chrome.permissions', 'addHostAccessRequest', api('permissions.addHostAccessRequest', () => undefined));
    defineMember(chromeObj.permissions, 'chrome.permissions', 'removeHostAccessRequest', api('permissions.removeHostAccessRequest', () => undefined));
    defineMember(chromeObj.permissions, 'chrome.permissions', 'contains', api('permissions.contains', () => true));
    defineMember(chromeObj.permissions, 'chrome.permissions', 'onAdded', event('permissions.onAdded'));
    defineMember(chromeObj.permissions, 'chrome.permissions', 'onRemoved', event('permissions.onRemoved'));
  }

  // ---------------------------------------------------------------- action
  if (chromeObj.action) {
    defineMember(chromeObj.action, 'chrome.action', 'getUserSettings', api('action.getUserSettings', () => ({ isOnToolbar: true })));
    defineMember(chromeObj.action, 'chrome.action', 'isEnabled', api('action.isEnabled', () => true));
  }

  // ---------------------------------------------------------- contextMenus
  if (chromeObj.contextMenus) {
    defineMember(chromeObj.contextMenus, 'chrome.contextMenus', 'update', api('contextMenus.update', () => undefined));
  }

  // --------------------------------------------------------- notifications
  if (chromeObj.notifications) {
    defineMember(chromeObj.notifications, 'chrome.notifications', 'onButtonClicked', event('notifications.onButtonClicked'));
    defineMember(chromeObj.notifications, 'chrome.notifications', 'onShowSettings', event('notifications.onShowSettings'));
    defineMember(chromeObj.notifications, 'chrome.notifications', 'onPermissionLevelChanged', event('notifications.onPermissionLevelChanged'));
  }

  // ------------------------------------------------------------------ tabs
  if (chromeObj.tabs) {
    defineMember(chromeObj.tabs, 'chrome.tabs', 'captureVisibleTab', api('tabs.captureVisibleTab', (windowIdOrOptions?: any, maybeOptions?: any) => {
      const options = typeof windowIdOrOptions === 'object' && windowIdOrOptions !== null ? windowIdOrOptions : (maybeOptions || {});
      return bridge.invoke('tabs.captureVisibleTab', options);
    }));
    defineMember(chromeObj.tabs, 'chrome.tabs', 'onMoved', event('tabs.onMoved'));
    defineMember(chromeObj.tabs, 'chrome.tabs', 'onHighlighted', event('tabs.onHighlighted'));
    defineMember(chromeObj.tabs, 'chrome.tabs', 'onAttached', event('tabs.onAttached'));
    defineMember(chromeObj.tabs, 'chrome.tabs', 'onDetached', event('tabs.onDetached'));
    defineMember(chromeObj.tabs, 'chrome.tabs', 'onZoomChange', event('tabs.onZoomChange'));
  }

  // --------------------------------------------------------------- runtime
  defineMember(chromeObj.runtime, 'chrome.runtime', 'requestUpdateCheck', api('runtime.requestUpdateCheck', () => ({ status: 'no_update' })));
  defineMember(chromeObj.runtime, 'chrome.runtime', 'setUninstallURL', api('runtime.setUninstallURL', () => undefined));
  defineMember(chromeObj.runtime, 'chrome.runtime', 'onMessageExternal', event('runtime.onMessageExternal'));
  defineMember(chromeObj.runtime, 'chrome.runtime', 'onConnectExternal', event('runtime.onConnectExternal'));
  defineMember(chromeObj.runtime, 'chrome.runtime', 'onUpdateAvailable', event('runtime.onUpdateAvailable'));
  defineMember(chromeObj.runtime, 'chrome.runtime', 'onRestartRequired', event('runtime.onRestartRequired'));

  // --------------------------------------------------------------- storage
  if (chromeObj.storage) {
    const storage = chromeObj.storage;
    const managedArea = () => ({
      get: api('storage.managed.get', () => ({})),
      getBytesInUse: api('storage.managed.getBytesInUse', () => 0),
      onChanged: event('storage.managed.onChanged'),
    });
    // electron-chrome-extensions aliases `managed` to `local`. Reading the
    // extension's own local data back as "admin policy" is wrong, so present an
    // empty, read-only managed area instead.
    if (!storage.managed || (storage.local && storage.managed === storage.local)) {
      try {
        Object.defineProperty(storage, 'managed', { value: managedArea(), enumerable: true, configurable: true, writable: true });
        bridge.log('shim-install', `chrome.storage.managed [${phase}]`);
      } catch (error) {
        bridge.log('shim-error', `chrome.storage.managed: ${String(error)}`);
      }
    }
    if (!storage.session) {
      const data = new Map<string, unknown>();
      const onChanged = new ShimEvent();
      const pick = (keys: any) => {
        const out: Record<string, unknown> = {};
        if (keys === null || keys === undefined) {
          for (const [key, value] of data) out[key] = value;
        } else if (typeof keys === 'string') {
          if (data.has(keys)) out[keys] = data.get(keys);
        } else if (Array.isArray(keys)) {
          for (const key of keys) if (data.has(key)) out[key] = data.get(key);
        } else if (typeof keys === 'object') {
          for (const key of Object.keys(keys)) out[key] = data.has(key) ? data.get(key) : keys[key];
        }
        return out;
      };
      defineMember(storage, 'chrome.storage', 'session', {
        get: api('storage.session.get', (keys: any) => pick(keys)),
        set: api('storage.session.set', (items: Record<string, unknown>) => {
          const changes: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(items || {})) {
            changes[key] = { oldValue: data.get(key), newValue: value };
            data.set(key, value);
          }
          onChanged.dispatch(changes, 'session');
        }),
        remove: api('storage.session.remove', (keys: string | string[]) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) data.delete(key);
        }),
        clear: api('storage.session.clear', () => data.clear()),
        getBytesInUse: api('storage.session.getBytesInUse', () => 0),
        setAccessLevel: api('storage.session.setAccessLevel', () => undefined),
        onChanged,
        QUOTA_BYTES: 10485760,
      });
    }
  }

  // ------------------------------------------------------------ webRequest
  if (chromeObj.webRequest) {
    for (const name of ['onAuthRequired', 'onBeforeRedirect', 'onBeforeRequest', 'onCompleted', 'onErrorOccurred', 'onHeadersReceived', 'onResponseStarted', 'onSendHeaders', 'onBeforeSendHeaders']) {
      defineMember(chromeObj.webRequest, 'chrome.webRequest', name, event(`webRequest.${name}`));
    }
  }

  // ------------------------------------------------------------- downloads
  defineNamespace('downloads', () => ({
    download: api('downloads.download', () => undefined),
    search: api('downloads.search', () => []),
    onChanged: event('downloads.onChanged'),
    onCreated: event('downloads.onCreated'),
    onErased: event('downloads.onErased'),
  }));

  state.installed[phase] = true;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * Source of the service-worker preload that installs the shims for `phase`.
 * Written to disk by ChromeExtensionsService and registered per session.
 */
export function buildSwShimPreloadSource(phase: ShimPhase): string {
  return `"use strict";
// Generated by Build (chrome-extensions.service). Do not edit.
(() => {
  try {
    if (process.type !== "service-worker") return;
    const { contextBridge, ipcRenderer } = require("electron");
    // Service-worker preloads run in a separate realm without \`location\`, so ask
    // the worker's own realm for its URL. Website service workers in the same
    // partition must never receive the IPC bridge.
    const scope = String(contextBridge.executeInMainWorld({
      func: () => String((globalThis.location && globalThis.location.href) || ""),
    }) || "");
    if (!scope.startsWith("chrome-extension://")) return;
    const bridge = {
      invoke: (method, ...args) => ipcRenderer.invoke("build-ext-sw", method, ...args),
      log: (kind, detail) => ipcRenderer.send("build-ext-sw-log", String(kind), String(detail)),
    };
    contextBridge.executeInMainWorld({
      func: ${installExtensionShims.toString()},
      args: [bridge, ${JSON.stringify(phase)}],
    });
  } catch (error) {
    console.error("[Extensions] service-worker shim preload (${phase}) failed", error);
  }
})();
`;
}

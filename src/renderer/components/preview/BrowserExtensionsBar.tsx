/**
 * Chrome extension toolbar for Build's browser (1Password et al.).
 *
 * Renders electron-chrome-extensions' <browser-action-list> (extension
 * buttons; clicking opens the extension popup) plus a small menu to manage
 * extensions. The `window.buildExtensions` bridge is injected by the host
 * preload registered in src/main/services/chrome-extensions.service.ts, so
 * this component renders nothing when extensions are unavailable.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Loader2, Puzzle, Trash2 } from 'lucide-react';
import { useUIStore } from '../../stores/ui.store';
import { useSessionStore } from '../../stores/session.store';
import { getBrowserPartitionId } from '../../../shared/utils/browser-partition';
import { APP_NAME } from '../../../shared/constants/brand';

interface BrowserExtensionSummary {
  id: string;
  name: string;
  version: string;
  description: string;
  hasAction: boolean;
}

interface BuildExtensionsBridge {
  status: () => Promise<{ enabled: boolean; enabledSetting: boolean; extensionsPath: string }>;
  ensurePartition: (partition: string) => Promise<{ enabled: boolean; ready: boolean; error?: string }>;
  list: (partition: string) => Promise<BrowserExtensionSummary[]>;
  install: (extensionId: string) => Promise<{ ok: true; name: string; version: string }>;
  uninstall: (extensionId: string) => Promise<{ ok: true }>;
  setEnabled: (enabled: boolean) => Promise<{ enabled: boolean; enabledSetting: boolean; restartRequired: boolean }>;
  selectTab: (webContentsId: number) => Promise<boolean>;
  onCreateTab: (callback: (payload: { partition: string; partitionId: string; url: string; active: boolean }) => void) => () => void;
  onRemoveTab: (callback: (payload: { webContentsId: number }) => void) => () => void;
  onChanged: (callback: (payload: { partition: string }) => void) => () => void;
}

declare global {
  interface Window {
    buildExtensions?: BuildExtensionsBridge;
  }
}

const CHROME_WEB_STORE_URL = 'https://chromewebstore.google.com/category/extensions';
const MENU_WIDTH = 300;
const VIEWPORT_MARGIN = 8;
const STYLE_ID = 'build-browser-action-list-style';

// webContentsId -> Build browser tab id, for chrome.tabs.remove.
const mountedTabs = new Map<number, string>();
let bridgeSubscribers = 0;
let unsubscribeBridge: (() => void) | null = null;

function openBrowserTab(partitionId: string, url: string): void {
  const sessionState = useSessionStore.getState();
  const sessions = sessionState.sessions;
  const owner = sessions.find((candidate) => candidate.id === partitionId)
    || sessions.find((candidate) => getBrowserPartitionId(candidate.id, sessions) === partitionId)
    || sessions.find((candidate) => candidate.id === sessionState.activeSessionId);
  if (!owner) return;
  let name = url;
  try {
    name = new URL(url).hostname.replace(/^www\./, '') || url;
  } catch {
    // Keep raw URL as the tab name.
  }
  useUIStore.getState().createBrowserTab(owner.id, partitionId || getBrowserPartitionId(owner.id, sessions), url, name);
}

function subscribeBridge(bridge: BuildExtensionsBridge): () => void {
  bridgeSubscribers += 1;
  if (bridgeSubscribers === 1) {
    const offCreate = bridge.onCreateTab(({ partitionId, url }) => {
      console.log('[Extensions] chrome.tabs.create ->', url);
      openBrowserTab(partitionId, url);
    });
    const offRemove = bridge.onRemoveTab(({ webContentsId }) => {
      const tabId = mountedTabs.get(webContentsId);
      if (tabId) useUIStore.getState().closeBrowserTab(tabId);
    });
    unsubscribeBridge = () => {
      offCreate();
      offRemove();
    };
  }
  return () => {
    bridgeSubscribers -= 1;
    if (bridgeSubscribers === 0) {
      unsubscribeBridge?.();
      unsubscribeBridge = null;
    }
  };
}

function ensureActionListStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    browser-action-list { display: flex; align-items: center; gap: 0; height: 28px; }
    browser-action-list::part(action) {
      width: 28px; height: 28px; padding: 0; border: 0; border-radius: 0;
      background-color: transparent; background-size: 16px 16px;
      background-position: center; background-repeat: no-repeat;
    }
    browser-action-list::part(action):hover { background-color: rgba(255, 255, 255, 0.06); }
    browser-action-list::part(badge) { font-size: 8px; line-height: 10px; padding: 0 2px; }
  `;
  document.head.appendChild(style);
}

function readableError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function parseExtensionId(input: string): string | null {
  const trimmed = input.trim();
  const match = /([a-p]{32})/.exec(trimmed);
  return match ? match[1] : null;
}

interface BrowserExtensionsBarProps {
  partition: string;
  partitionId: string;
  browserTabId?: string;
  webContentsId: number | null;
  isVisible: boolean;
}

export default function BrowserExtensionsBar({
  partition,
  partitionId,
  browserTabId,
  webContentsId,
  isVisible,
}: BrowserExtensionsBarProps) {
  const bridge = typeof window !== 'undefined' ? window.buildExtensions : undefined;
  const actionHostRef = useRef<HTMLDivElement>(null);
  const actionListRef = useRef<HTMLElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [enabledSetting, setEnabledSetting] = useState(true);
  const [runtimeEnabled, setRuntimeEnabled] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState<{ top: number; left: number; width: number } | null>(null);
  const [extensions, setExtensions] = useState<BrowserExtensionSummary[]>([]);
  const [installInput, setInstallInput] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Global chrome.tabs.create / chrome.tabs.remove handling (once per renderer).
  useEffect(() => (bridge ? subscribeBridge(bridge) : undefined), [bridge]);

  useEffect(() => {
    if (!browserTabId || webContentsId === null) return undefined;
    mountedTabs.set(webContentsId, browserTabId);
    return () => {
      if (mountedTabs.get(webContentsId) === browserTabId) mountedTabs.delete(webContentsId);
    };
  }, [browserTabId, webContentsId]);

  // Prepare this partition (loads 1Password etc.) before showing actions:
  // <browser-action-list> only refreshes for partitions that exist when it connects.
  useEffect(() => {
    if (!bridge) return undefined;
    let cancelled = false;
    setReady(false);
    setLoadError(null);
    void (async () => {
      try {
        const status = await bridge.status();
        if (cancelled) return;
        setEnabledSetting(status.enabledSetting);
        setRuntimeEnabled(status.enabled);
        if (!status.enabled) return;
        const result = await bridge.ensurePartition(partition);
        if (cancelled) return;
        if (result.ready) setReady(true);
        else if (result.error) setLoadError(result.error);
      } catch (statusError) {
        if (!cancelled) setLoadError(readableError(statusError));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge, partition]);

  // Mount the custom element imperatively (it is defined by the host preload).
  useEffect(() => {
    const host = actionHostRef.current;
    if (!ready || !host || !customElements.get('browser-action-list')) return undefined;
    ensureActionListStyles();
    const element = document.createElement('browser-action-list');
    element.setAttribute('partition', partition);
    element.setAttribute('alignment', 'bottom left');
    host.appendChild(element);
    actionListRef.current = element;
    return () => {
      element.remove();
      if (actionListRef.current === element) actionListRef.current = null;
    };
  }, [partition, ready]);

  useEffect(() => {
    const element = actionListRef.current;
    if (!element) return;
    if (webContentsId !== null) element.setAttribute('tab', String(webContentsId));
    else element.removeAttribute('tab');
  }, [ready, webContentsId]);

  // Keep the extension system's notion of the active tab in sync.
  useEffect(() => {
    if (!bridge || !ready || !isVisible || webContentsId === null) return;
    void bridge.selectTab(webContentsId).catch(() => undefined);
  }, [bridge, isVisible, ready, webContentsId]);

  const refreshList = useCallback(async () => {
    if (!bridge) return;
    try {
      setExtensions(await bridge.list(partition));
    } catch (listError) {
      setError(readableError(listError));
    }
  }, [bridge, partition]);

  useEffect(() => {
    if (!bridge || !open) return undefined;
    void refreshList();
    return bridge.onChanged((payload) => {
      if (payload.partition === partition) void refreshList();
    });
  }, [bridge, open, partition, refreshList]);

  const updateMenuPosition = useCallback(() => {
    const button = buttonRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    const width = Math.min(MENU_WIDTH, window.innerWidth - (VIEWPORT_MARGIN * 2));
    const left = Math.min(
      Math.max(VIEWPORT_MARGIN, rect.right - width),
      window.innerWidth - width - VIEWPORT_MARGIN,
    );
    setMenuPosition({ top: rect.bottom + VIEWPORT_MARGIN, left, width });
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const closeOnOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!buttonRef.current?.contains(target) && !popoverRef.current?.contains(target)) setOpen(false);
    };
    const reposition = () => updateMenuPosition();
    document.addEventListener('mousedown', closeOnOutsideClick);
    window.addEventListener('resize', reposition);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      window.removeEventListener('resize', reposition);
    };
  }, [open, updateMenuPosition]);

  if (!bridge) return null;

  const install = async () => {
    const extensionId = parseExtensionId(installInput);
    if (!extensionId) {
      setError('Paste a Chrome Web Store link or a 32-letter extension ID.');
      return;
    }
    setBusy(extensionId);
    setError(null);
    try {
      await bridge.install(extensionId);
      setInstallInput('');
      await refreshList();
    } catch (installError) {
      setError(readableError(installError));
    } finally {
      setBusy(null);
    }
  };

  const uninstall = async (extension: BrowserExtensionSummary) => {
    if (!window.confirm(`Remove ${extension.name} from ${APP_NAME}'s browser in every session?`)) return;
    setBusy(extension.id);
    setError(null);
    try {
      await bridge.uninstall(extension.id);
      await refreshList();
    } catch (uninstallError) {
      setError(readableError(uninstallError));
    } finally {
      setBusy(null);
    }
  };

  const toggleEnabled = async () => {
    try {
      const result = await bridge.setEnabled(!enabledSetting);
      setEnabledSetting(result.enabledSetting);
    } catch (toggleError) {
      setError(readableError(toggleError));
    }
  };

  return (
    <div className="relative flex flex-shrink-0 items-center">
      <div ref={actionHostRef} data-testid="browser-extension-actions" className="flex items-center" />
      <button
        ref={buttonRef}
        type="button"
        onClick={() => {
          const next = !open;
          if (next) updateMenuPosition();
          setOpen(next);
        }}
        className={`w-7 h-7 flex items-center justify-center transition-colors ${open ? 'bg-[rgb(var(--accent-rgb)/0.13)] text-accent-text' : 'text-fg-4 hover:text-fg hover:bg-claude-surface-hover'}`}
        title="Extensions"
        aria-label="Extensions"
        aria-expanded={open}
      >
        <Puzzle size={16} />
      </button>

      {open && menuPosition && createPortal(
        <div
          ref={popoverRef}
          data-testid="browser-extensions-menu"
          className="fixed z-[10000] overflow-hidden bg-ink-1 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1),0_12px_40px_rgba(0,0,0,0.45)]"
          style={{ top: menuPosition.top, left: menuPosition.left, width: menuPosition.width }}
        >
          <div className="border-b border-line px-3 py-2.5">
            <div className="text-[13px] font-semibold tracking-[-0.01em] text-fg">Extensions</div>
            <div className="mt-0.5 text-[11.5px] leading-4 text-fg-4">
              Chrome extensions for {APP_NAME}'s browser, shared by every session.
            </div>
          </div>

          <div className="max-h-72 overflow-y-auto p-2 space-y-1.5">
            {!runtimeEnabled ? (
              <div className="px-1 py-3 text-[12px] text-fg-4">Extensions are turned off.</div>
            ) : !ready && !loadError ? (
              <div className="flex items-center justify-center gap-2 py-5 text-[12px] text-fg-4">
                <Loader2 size={14} className="animate-spin" />
                Loading extensions…
              </div>
            ) : extensions.length === 0 ? (
              <div className="px-1 py-3 text-[12px] text-fg-4">No extensions installed.</div>
            ) : extensions.map((extension) => (
              <div
                key={extension.id}
                className="flex items-center gap-2 bg-ink-2 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.07)] px-2.5 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-fg" title={extension.description || extension.name}>
                    {extension.name}
                  </div>
                  <div className="font-mono text-[11px] text-fg-4">{extension.version}</div>
                </div>
                <button
                  type="button"
                  onClick={() => void uninstall(extension)}
                  disabled={busy !== null}
                  className="p-1 text-fg-4 hover:bg-claude-surface-hover hover:text-diff-del-text disabled:opacity-40"
                  title={`Remove ${extension.name}`}
                  aria-label={`Remove ${extension.name}`}
                >
                  {busy === extension.id ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                </button>
              </div>
            ))}

            {(loadError || error) && (
              <div className="flex gap-2 bg-[rgba(248,81,73,0.09)] shadow-[inset_0_0_0_1px_rgba(248,81,73,0.3)] px-2.5 py-2 text-[11.5px] leading-4 text-diff-del-text">
                <AlertCircle size={14} className="mt-0.5 flex-shrink-0" />
                <span>{error || loadError}</span>
              </div>
            )}
          </div>

          {runtimeEnabled && (
            <form
              className="flex gap-1.5 border-t border-line p-2"
              onSubmit={(event) => {
                event.preventDefault();
                void install();
              }}
            >
              <input
                type="text"
                value={installInput}
                onChange={(event) => setInstallInput(event.target.value)}
                placeholder="Web Store link or extension ID"
                spellCheck={false}
                className="min-w-0 flex-1 h-7 bg-ink-2 px-2 text-[12px] text-fg placeholder:text-fg-4 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)] focus:outline-none focus:shadow-[inset_0_0_0_1px_rgb(var(--accent-rgb)/0.45)]"
              />
              <button
                type="submit"
                disabled={busy !== null || !installInput.trim()}
                className="flex items-center gap-1 h-7 bg-[#EDEDED] px-2.5 text-[12px] font-semibold text-[#0F0F0F] hover:bg-white disabled:opacity-50"
              >
                {busy && busy === parseExtensionId(installInput) && <Loader2 size={11} className="animate-spin" />}
                Add
              </button>
            </form>
          )}

          <div className="flex items-center justify-between border-t border-line px-3 py-2 text-[12px]">
            <button
              type="button"
              onClick={() => {
                openBrowserTab(partitionId, CHROME_WEB_STORE_URL);
                setOpen(false);
              }}
              disabled={!runtimeEnabled}
              className="text-accent-text hover:underline disabled:opacity-40"
            >
              Browse Chrome Web Store
            </button>
            <label className="flex items-center gap-1.5 text-fg-4" title={`Takes effect after restarting ${APP_NAME}`}>
              <input type="checkbox" checked={enabledSetting} onChange={() => void toggleEnabled()} />
              Enabled
            </label>
          </div>
          {enabledSetting !== runtimeEnabled && (
            <div className="border-t border-line px-3 py-2 text-[11.5px] text-fg-4">Restart {APP_NAME} to apply.</div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Check, KeyRound, Loader2, RefreshCw, Search } from 'lucide-react';
import type { OnePasswordLoginSummary, OnePasswordStatus } from '../../../shared/types';

interface OnePasswordMenuProps {
  sessionId: string;
  /** URL currently shown in this browser tab. */
  pageUrl: string;
  /** Live guest webContents id of this tab's <webview>, or null before dom-ready. */
  getWebContentsId: () => number | null;
  /** Incremented when Cmd+\ is pressed inside this tab's webview. */
  shortcutSignal: number;
}

interface MenuPosition {
  top: number;
  left: number;
  width: number;
}

interface PendingMismatch {
  login: OnePasswordLoginSummary;
  message: string;
}

const MENU_WIDTH = 340;
const VIEWPORT_MARGIN = 8;
const MAX_SEARCH_RESULTS = 50;

function readableError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/^Error invoking remote method '[^']+': Error:\s*/, '')
    .replace(/^Error:\s*/, '');
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** Mirrors pickUnambiguousLogin in onepassword-match.ts: one item alone in the best tier. */
function unambiguousBest(matches: OnePasswordLoginSummary[]): OnePasswordLoginSummary | null {
  if (matches.length === 0) return null;
  const top = matches[0].matchScore;
  const tied = matches.filter((login) => login.matchScore === top);
  return tied.length === 1 ? tied[0] : null;
}

export default function OnePasswordMenu({ sessionId, pageUrl, getWebContentsId, shortcutSignal }: OnePasswordMenuProps) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState<MenuPosition | null>(null);
  const [status, setStatus] = useState<OnePasswordStatus | null>(null);
  const [logins, setLogins] = useState<OnePasswordLoginSummary[] | null>(null);
  const [loadedForUrl, setLoadedForUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [fillingKey, setFillingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const [mismatch, setMismatch] = useState<PendingMismatch | null>(null);
  const [justFilled, setJustFilled] = useState(false);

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

  /** Loads status + logins. Returns the logins (sorted, matches first) or null on failure. */
  const load = useCallback(async (refresh = false): Promise<OnePasswordLoginSummary[] | null> => {
    setLoading(true);
    setError(null);
    try {
      const nextStatus = await window.electronAPI.browser.onePasswordStatus();
      setStatus(nextStatus);
      if (nextStatus.error) {
        setLogins(null);
        return null;
      }
      const result = await window.electronAPI.browser.onePasswordListForUrl(pageUrl, { includeAll: true, refresh });
      setLogins(result.logins);
      setWarnings(result.warnings);
      setLoadedForUrl(pageUrl);
      return result.logins;
    } catch (loadError) {
      setLogins(null);
      setError(readableError(loadError));
      return null;
    } finally {
      setLoading(false);
    }
  }, [pageUrl]);

  const openMenu = useCallback((skipLoad = false) => {
    updateMenuPosition();
    setOpen(true);
    setQuery('');
    setHighlight(0);
    setMismatch(null);
    if (!skipLoad && loadedForUrl !== pageUrl && !loading) void load();
  }, [load, loadedForUrl, loading, pageUrl, updateMenuPosition]);

  const fill = useCallback(async (login: OnePasswordLoginSummary, allowSiteMismatch = false) => {
    const webContentsId = getWebContentsId();
    if (!webContentsId) {
      setError('The page is still loading. Try again in a moment.');
      return;
    }
    setFillingKey(login.key);
    setError(null);
    setMismatch(null);
    try {
      const result = await window.electronAPI.browser.fillCredentials({
        sessionId,
        webContentsId,
        itemKey: login.key,
        allowSiteMismatch,
      });
      if (result.success) {
        setOpen(false);
        setJustFilled(true);
        window.setTimeout(() => setJustFilled(false), 1600);
        return;
      }
      if (result.siteMismatch) {
        updateMenuPosition();
        setOpen(true);
        setMismatch({ login, message: result.error || 'This login is saved for a different website.' });
        return;
      }
      updateMenuPosition();
      setOpen(true);
      setError(result.error || 'Could not fill this login.');
    } catch (fillError) {
      setError(readableError(fillError));
    } finally {
      setFillingKey(null);
    }
  }, [getWebContentsId, sessionId, updateMenuPosition]);

  // Cmd+\ inside the page: fill the single obvious login, otherwise show the picker.
  const lastShortcut = useRef(shortcutSignal);
  useEffect(() => {
    if (shortcutSignal === lastShortcut.current) return;
    lastShortcut.current = shortcutSignal;
    void (async () => {
      const current = loadedForUrl === pageUrl && logins ? logins : await load();
      const best = current ? unambiguousBest(current.filter((login) => login.matchScore > 0)) : null;
      if (best) {
        void fill(best);
      } else {
        openMenu(true);
      }
    })();
  }, [fill, load, loadedForUrl, logins, openMenu, pageUrl, shortcutSignal]);

  useEffect(() => {
    if (!open) return undefined;
    const closeOnOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!buttonRef.current?.contains(target) && !popoverRef.current?.contains(target)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const reposition = () => updateMenuPosition();
    document.addEventListener('mousedown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [open, updateMenuPosition]);

  useEffect(() => {
    if (open && logins) searchRef.current?.focus();
  }, [open, logins]);

  const pageHost = hostOf(pageUrl);
  const visible = useMemo(() => {
    if (!logins) return [];
    const needle = query.trim().toLowerCase();
    if (!needle) return logins.filter((login) => login.matchScore > 0);
    return logins
      .filter((login) => [login.title, login.username || '', login.vault, ...login.urls].some((text) => text.toLowerCase().includes(needle)))
      .slice(0, MAX_SEARCH_RESULTS);
  }, [logins, query]);

  useEffect(() => {
    setHighlight(0);
  }, [query, logins]);

  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setHighlight((current) => Math.min(current + 1, Math.max(visible.length - 1, 0)));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlight((current) => Math.max(current - 1, 0));
    } else if (event.key === 'Enter' && visible[highlight] && !fillingKey) {
      event.preventDefault();
      void fill(visible[highlight]);
    }
  };

  const statusError = status?.error;

  return (
    <div className="relative flex-shrink-0">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => (open ? setOpen(false) : openMenu())}
        className={`w-7 h-7 flex items-center justify-center transition-colors ${
          open ? 'bg-[rgb(var(--accent-rgb)/0.13)] text-accent-text' : justFilled ? 'text-diff-add-text' : 'text-fg-4 hover:text-fg hover:bg-claude-surface-hover'
        }`}
        title="Fill from 1Password (⌘\)"
        aria-label="Fill from 1Password"
        aria-expanded={open}
        data-testid="onepassword-button"
      >
        {justFilled ? <Check size={16} /> : fillingKey && !open ? <Loader2 size={16} className="animate-spin" /> : <KeyRound size={16} />}
      </button>

      {open && menuPosition && createPortal(
        <div
          ref={popoverRef}
          data-testid="onepassword-menu"
          className="build-composer-menu fixed z-[10000] rounded-lg"
          style={{ top: menuPosition.top, left: menuPosition.left, width: menuPosition.width }}
        >
          <div className="flex items-center justify-between gap-2 px-2.5 pb-1.5 pt-1">
            <div className="min-w-0">
              <div className="text-[13px] font-semibold tracking-[-0.01em] text-fg">1Password</div>
              <div className="truncate text-[11.5px] text-fg-4">{pageHost ? `Logins for ${pageHost}` : 'Logins'}</div>
            </div>
            <button
              type="button"
              onClick={() => void load(true)}
              disabled={loading || fillingKey !== null}
              className="rounded-md p-1 text-fg-4 hover:bg-claude-surface-hover hover:text-fg disabled:opacity-40"
              title="Refresh 1Password logins"
              aria-label="Refresh 1Password logins"
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>

          {loading && !logins ? (
            <div className="flex items-center justify-center gap-2 py-6 text-[12px] text-fg-4">
              <Loader2 size={14} className="animate-spin" />
              Waiting for 1Password… approve with Touch ID if asked.
            </div>
          ) : statusError ? (
            <div className="mx-1 mb-1 flex gap-2 rounded-md bg-[rgba(240,180,41,0.08)] px-2.5 py-2 text-[11.5px] leading-4 text-fg-2 shadow-[inset_0_0_0_1px_rgba(240,180,41,0.28)]">
              <AlertCircle size={14} className="mt-0.5 flex-shrink-0 text-amber" />
              <span>{statusError}</span>
            </div>
          ) : logins ? (
            <>
              <div className="max-h-72 overflow-y-auto" role="listbox" aria-label="1Password logins">
                {visible.length === 0 ? (
                  <div className="px-2.5 py-5 text-center text-[12px] text-fg-4">
                    {query.trim() ? 'No logins match your search.' : `No saved logins for ${pageHost || 'this page'}.`}
                  </div>
                ) : visible.map((login, index) => {
                  const filling = fillingKey === login.key;
                  return (
                    <button
                      key={login.key}
                      type="button"
                      role="option"
                      aria-selected={index === highlight}
                      onMouseEnter={() => setHighlight(index)}
                      onClick={() => void fill(login)}
                      disabled={fillingKey !== null}
                      className={`build-composer-menu-item rounded-md ${index === highlight ? 'is-selected' : ''}`}
                    >
                      <KeyRound size={14} className={`flex-shrink-0 ${login.matchScore > 0 ? 'text-accent' : 'text-fg-5'}`} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] text-fg">{login.title}</span>
                        <span className="block truncate text-[11.5px] text-fg-4">
                          {login.username || 'No username'}
                          {login.matchScore === 0 && login.urls[0] ? ` · ${hostOf(login.urls[0]) || login.urls[0]}` : ''}
                        </span>
                      </span>
                      {filling && <Loader2 size={13} className="flex-shrink-0 animate-spin text-fg-4" />}
                    </button>
                  );
                })}
              </div>

              {mismatch && (
                <div className="mx-1 mt-1.5 rounded-md bg-[rgba(240,180,41,0.08)] px-2.5 py-2 text-[11.5px] leading-4 text-fg-2 shadow-[inset_0_0_0_1px_rgba(240,180,41,0.28)]">
                  <div className="flex gap-2">
                    <AlertCircle size={14} className="mt-0.5 flex-shrink-0 text-amber" />
                    <span>{mismatch.message} Only fill it if you trust this page.</span>
                  </div>
                  <div className="mt-2 flex justify-end gap-1.5">
                    <button type="button" onClick={() => setMismatch(null)} className="rounded-md px-2 py-1 text-[12px] text-fg-3 hover:bg-claude-surface-hover hover:text-fg">
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => void fill(mismatch.login, true)}
                      className="rounded-md bg-[#EDEDED] px-2.5 py-1 text-[12px] font-semibold text-[#0F0F0F] hover:bg-white"
                    >
                      Fill anyway
                    </button>
                  </div>
                </div>
              )}

              <div className="build-composer-menu-divider" />
              <label className="mx-1 flex h-8 items-center gap-2 rounded-md bg-ink-3 px-2 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.07)] focus-within:shadow-[inset_0_0_0_1px_rgb(var(--accent-rgb)/0.45)]">
                <Search size={13} className="flex-shrink-0 text-fg-4" />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={onSearchKeyDown}
                  placeholder="Search all logins…"
                  className="min-w-0 flex-1 bg-transparent text-[12.5px] text-fg placeholder:text-fg-5 focus:outline-none"
                  aria-label="Search all 1Password logins"
                />
              </label>
            </>
          ) : null}

          {error && (
            <div className="mx-1 mt-1.5 flex gap-2 rounded-md bg-[rgba(248,81,73,0.09)] px-2.5 py-2 text-[11.5px] leading-4 text-diff-del-text shadow-[inset_0_0_0_1px_rgba(248,81,73,0.3)]">
              <AlertCircle size={14} className="mt-0.5 flex-shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {warnings.length > 0 && !error && (
            <div className="mx-1 mt-1.5 text-[11px] leading-4 text-fg-5">{warnings.join(' ')}</div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import type { ArcBrowserProfile, ArcSyncResult, ArcSyncState } from '../../../shared/types';
import { APP_NAME } from '../../../shared/constants/brand';
import { relativeTime } from '../../../shared/utils/factory-columns';

/**
 * Arc sync menu. The sync is one app-wide setting (main: arc-sync.service):
 * a sync fills every Build browser at once and Build then keeps following Arc.
 * This menu only shows and drives that setting from the browser toolbar.
 */
interface ArcImportMenuProps {
  /** Reload the page in view once new sign-ins are in. */
  onImported: () => void;
}

interface MenuPosition {
  top: number;
  left: number;
  width: number;
}

const MENU_WIDTH = 320;
const VIEWPORT_MARGIN = 8;

function readableError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/^Error invoking remote method '[^']+': Error:\s*/, '')
    .replace(/^Error:\s*/, '');
}

export default function ArcImportMenu({ onImported }: ArcImportMenuProps) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState<MenuPosition | null>(null);
  const [profiles, setProfiles] = useState<ArcBrowserProfile[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [importingProfileId, setImportingProfileId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ArcSyncResult | null>(null);
  const [sync, setSync] = useState<ArcSyncState | null>(null);

  // The setting is shared by every browser view and window: follow it live.
  useEffect(() => {
    let alive = true;
    void window.electronAPI.browser.arcSyncState().then((state) => { if (alive) setSync(state); }).catch(() => undefined);
    const off = window.electronAPI.browser.onArcSyncChanged((state) => setSync(state));
    return () => { alive = false; off(); };
  }, []);

  const loadProfiles = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setProfiles(await window.electronAPI.browser.listArcProfiles());
    } catch (loadError) {
      setProfiles([]);
      setError(readableError(loadError));
    } finally {
      setLoading(false);
    }
  }, []);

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

  const toggleMenu = () => {
    const nextOpen = !open;
    if (nextOpen) updateMenuPosition();
    setOpen(nextOpen);
    if (nextOpen && profiles === null && !loading) void loadProfiles();
  };

  useEffect(() => {
    if (!open) return undefined;
    const closeOnOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!buttonRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const reposition = () => updateMenuPosition();
    document.addEventListener('mousedown', closeOnOutsideClick);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [open, updateMenuPosition]);

  const importProfile = async (profile: ArcBrowserProfile) => {
    setImportingProfileId(profile.id);
    setError(null);
    setResult(null);
    try {
      const importResult = await window.electronAPI.browser.arcSyncNow(profile.id);
      setResult(importResult);
      onImported();
    } catch (importError) {
      setError(readableError(importError));
    } finally {
      setImportingProfileId(null);
    }
  };

  const following = !!sync?.profileId;

  return (
    <div className="relative flex-shrink-0">
      <button
        ref={buttonRef}
        type="button"
        onClick={toggleMenu}
        className={`relative w-7 h-7 flex items-center justify-center transition-colors ${open ? 'bg-[rgb(var(--accent-rgb)/0.13)] text-accent-text' : 'text-fg-4 hover:text-fg hover:bg-claude-surface-hover'}`}
        title={following
          ? `Signed in from Arc (${sync?.profileName || 'profile'})${sync?.auto ? ', kept in sync' : ''}. Applies to every ${APP_NAME} browser.`
          : `Sync sign-ins from Arc into every ${APP_NAME} browser`}
        aria-label="Sync sign-ins from Arc"
        aria-expanded={open}
        data-arc-sync={following ? (sync?.auto ? 'auto' : 'manual') : 'off'}
      >
        <Download size={16} />
        {following && sync?.auto && !sync.lastError && (
          <span className="absolute right-1 top-1 h-[5px] w-[5px] rounded-full bg-accent" />
        )}
      </button>

      {open && menuPosition && createPortal(
        <div
          ref={popoverRef}
          data-testid="arc-import-menu"
          className="fixed z-[10000] overflow-hidden bg-ink-1 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1),0_12px_40px_rgba(0,0,0,0.45)]"
          style={{ top: menuPosition.top, left: menuPosition.left, width: menuPosition.width }}
        >
          <div className="flex items-start justify-between gap-3 border-b border-line px-3 py-2.5">
            <div>
              <div className="text-[13px] font-semibold tracking-[-0.01em] text-fg">Sync sign-ins from Arc</div>
              <div className="mt-0.5 text-[11.5px] leading-4 text-fg-4">
                Copies cookies and sign-ins into every {APP_NAME} browser: all chats and windows, Q and Calendar. Arc stays unchanged.
              </div>
            </div>
            <button
              type="button"
              onClick={() => void loadProfiles()}
              disabled={loading || importingProfileId !== null}
              className="p-1 text-fg-4 hover:bg-claude-surface-hover hover:text-fg disabled:opacity-40"
              title="Refresh Arc profiles"
              aria-label="Refresh Arc profiles"
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>

          <div className="max-h-64 overflow-y-auto p-2">
            {loading && profiles === null ? (
              <div className="flex items-center justify-center gap-2 py-6 text-[12px] text-fg-4">
                <Loader2 size={14} className="animate-spin" />
                Finding Arc profiles…
              </div>
            ) : profiles && profiles.length > 0 ? (
              <div className="space-y-1.5">
                {profiles.map((profile) => {
                  const importing = importingProfileId === profile.id;
                  const followed = sync?.profileId === profile.id;
                  const syncedAgo = followed && sync?.lastSyncAt ? relativeTime(sync.lastSyncAt) : null;
                  return (
                    <div
                      key={profile.id}
                      className="flex items-center gap-3 bg-ink-2 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.07)] px-2.5 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium text-fg">
                          {profile.name}
                          {profile.isDefault && (
                            <span className="ml-1.5 font-mono text-[9.5px] uppercase text-fg-3 px-1 py-px shadow-[inset_0_0_0_1px_rgba(255,255,255,0.16)]">Default</span>
                          )}
                        </div>
                        <div className="font-mono text-[11px] text-fg-4">
                          {profile.cookieCount.toLocaleString()} cookies
                          {followed && (
                            <span className="text-accent-text" data-arc-followed={profile.id}>
                              {' · '}{syncedAgo ? (syncedAgo === 'now' ? 'synced just now' : `synced ${syncedAgo} ago`) : 'following'}
                            </span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void importProfile(profile)}
                        disabled={importingProfileId !== null}
                        className="flex items-center gap-1 h-7 bg-[#EDEDED] px-2.5 text-[12px] font-semibold text-[#0F0F0F] hover:bg-white disabled:opacity-50"
                      >
                        {importing && <Loader2 size={11} className="animate-spin" />}
                        {importing ? 'Syncing' : followed ? 'Sync now' : 'Sync'}
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : !error ? (
              <div className="py-6 text-center text-[12px] text-fg-4">No Arc profiles found.</div>
            ) : null}

            {following && sync && (
              <button
                type="button"
                role="switch"
                aria-checked={sync.auto}
                onClick={() => { void window.electronAPI.browser.setArcSyncAuto(!sync.auto).then(setSync).catch((e) => setError(readableError(e))); }}
                className="mt-2 flex w-full items-start gap-2.5 px-2.5 py-2 text-left hover:bg-white/[0.04]"
                data-arc-auto={sync.auto ? 'on' : 'off'}
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-[12.5px] text-fg">Keep in sync with Arc</span>
                  <span className="block text-[11px] leading-[1.4] text-fg-4">
                    Picks up new Arc sign-ins on launch, every 15 minutes and when you come back to {APP_NAME}. No need to sync per chat.
                  </span>
                </span>
                <span className={`mt-0.5 flex h-[16px] w-[28px] flex-shrink-0 items-center rounded-full p-[2px] transition-colors ${sync.auto ? 'bg-accent' : 'bg-white/[0.14]'}`}>
                  <span className={`h-[12px] w-[12px] rounded-full bg-white transition-transform ${sync.auto ? 'translate-x-[12px]' : ''}`} />
                </span>
              </button>
            )}

            {result && (
              <div className="mt-2 flex gap-2 bg-[rgba(63,185,80,0.09)] shadow-[inset_0_0_0_1px_rgba(63,185,80,0.3)] px-2.5 py-2 text-[11.5px] leading-4 text-diff-add-text">
                <CheckCircle2 size={14} className="mt-0.5 flex-shrink-0" />
                <span>
                  Synced {result.imported.toLocaleString()} cookies from {result.profileName} into {result.browsers === 1 ? '1 browser' : `${result.browsers} browsers`}.
                  {result.skipped > 0 ? ` ${result.skipped.toLocaleString()} incompatible or expired cookies were skipped.` : ''}
                  {result.failed > 0 ? ` ${result.failed.toLocaleString()} could not be written.` : ''}
                </span>
              </div>
            )}

            {!error && !result && sync?.lastError && (
              <div className="mt-2 flex gap-2 bg-[rgba(240,180,41,0.09)] shadow-[inset_0_0_0_1px_rgba(240,180,41,0.3)] px-2.5 py-2 text-[11.5px] leading-4 text-amber">
                <AlertCircle size={14} className="mt-0.5 flex-shrink-0" />
                <span>Last background sync failed: {sync.lastError} Sync now to try again.</span>
              </div>
            )}

            {error && (
              <div className="mt-2 flex gap-2 bg-[rgba(248,81,73,0.09)] shadow-[inset_0_0_0_1px_rgba(248,81,73,0.3)] px-2.5 py-2 text-[11.5px] leading-4 text-diff-del-text">
                <AlertCircle size={14} className="mt-0.5 flex-shrink-0" />
                <span>{error}</span>
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

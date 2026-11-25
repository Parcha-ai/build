import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Cookie, ExternalLink, RefreshCw, X } from 'lucide-react';
import type { ArcBrowserProfile } from '../../../shared/types';
import { useDotStore } from '../../stores/dot.store';
import { useUIStore } from '../../stores/ui.store';
import { TOPBAR_HEIGHT_CLASS } from '../layout/topbar';
import { Q_PANEL_FALLBACK_URL, Q_PANEL_PARTITION } from '../../../shared/constants/dot';

const dragStyle = { WebkitAppRegion: 'drag' } as React.CSSProperties;
const noDragStyle = { WebkitAppRegion: 'no-drag' } as React.CSSProperties;

/**
 * Q (ChatGPT Dot) docked as a third column. It hosts the official chatgpt.com Dot page
 * in its own persistent partition, so the user signs in once and OpenAI's own client
 * handles sending (Build never imitates OpenAI's send attestation).
 */
export default function QPanel() {
  const state = useDotStore((s) => s.state);
  const init = useDotStore((s) => s.init);
  const refreshDot = useDotStore((s) => s.refresh);
  const width = useUIStore((s) => s.qPanelWidth);
  const setWidth = useUIStore((s) => s.setQPanelWidth);
  const toggleQPanel = useUIStore((s) => s.toggleQPanel);
  const webviewRef = useRef<any>(null);
  const [resizing, setResizing] = useState(false);
  const [arcProfiles, setArcProfiles] = useState<ArcBrowserProfile[] | null>(null);
  const [arcStatus, setArcStatus] = useState<string | null>(null);

  const openArcMenu = useCallback(async () => {
    if (arcProfiles) { setArcProfiles(null); return; }
    try {
      const profiles = await window.electronAPI.dot.listArcProfiles();
      if (profiles.length === 0) setArcStatus('No Arc profiles found on this Mac.');
      else setArcProfiles(profiles);
    } catch (error) {
      setArcStatus(error instanceof Error ? error.message : 'Could not read Arc profiles.');
    }
  }, [arcProfiles]);

  const importArcLogin = useCallback(async (profile: ArcBrowserProfile) => {
    setArcProfiles(null);
    setArcStatus(`Copying ChatGPT login from Arc (${profile.name})…`);
    try {
      const result = await window.electronAPI.dot.importArcLogin(profile.id);
      if (result.imported === 0) {
        setArcStatus(`No ChatGPT login found in Arc profile ${profile.name}.`);
        return;
      }
      setArcStatus(null);
      webviewRef.current?.loadURL(useDotStore.getState().state?.webUrl || Q_PANEL_FALLBACK_URL);
    } catch (error) {
      setArcStatus(error instanceof Error ? error.message : 'Could not copy the Arc login.');
    }
  }, []);
  // Pin the first URL so later status polls don't reload the page mid-conversation.
  const [src] = useState(() => state?.webUrl || Q_PANEL_FALLBACK_URL);

  useEffect(() => { init(); }, [init]);
  // If the panel opened before Q's address was known, move from the generic /dots page to Q.
  const webUrl = state?.webUrl;
  useEffect(() => {
    const view = webviewRef.current;
    if (!view || !webUrl) return;
    try {
      const current = view.getURL?.() || '';
      if (/^https:\/\/chatgpt\.com\/dots\/?$/.test(current)) view.loadURL(webUrl);
    } catch { /* webview not ready yet */ }
  }, [webUrl]);
  // Opening the panel shows Q's messages; re-read the receipt so the unread dot clears.
  useEffect(() => {
    const timer = setInterval(() => { void refreshDot(); }, 20_000);
    return () => clearInterval(timer);
  }, [refreshDot]);

  const onResizeStart = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    setResizing(true);
    const startX = event.clientX;
    const startWidth = width;
    const onMove = (e: MouseEvent) => setWidth(startWidth + (startX - e.clientX));
    const onUp = () => {
      setResizing(false);
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }, [width, setWidth]);

  const name = state?.name || 'Q';

  return (
    <div className="relative flex h-full min-h-0 flex-shrink-0" style={{ width }} data-q-panel>
      <div
        className={`w-px flex-shrink-0 cursor-col-resize bg-line transition-colors hover:bg-accent/60 ${resizing ? 'bg-accent/60' : ''}`}
        onMouseDown={onResizeStart}
        role="separator"
        aria-orientation="vertical"
        title="Drag to resize"
      />
      <div className="flex min-w-0 flex-1 flex-col bg-ink-0">
        <div className={`titlebar-drag-region ${TOPBAR_HEIGHT_CLASS} flex flex-shrink-0 items-center gap-2 border-b border-line pl-3 pr-2`} style={dragStyle}>
          <span className="truncate text-[13.5px] font-semibold text-fg" style={{ letterSpacing: '-0.02em' }}>{name}</span>
          <span className="text-[11.5px] text-fg-5">ChatGPT Dot</span>
          <div className="flex-1" />
          <div className="titlebar-no-drag flex items-center gap-0.5" style={noDragStyle}>
            <button type="button" onClick={() => void openArcMenu()} className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-fg-3 hover:bg-white/[0.06] hover:text-fg" title="Use ChatGPT login from Arc" data-q-arc-login>
              <Cookie size={13} />
            </button>
            <button type="button" onClick={() => webviewRef.current?.reload()} className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-fg-3 hover:bg-white/[0.06] hover:text-fg" title="Reload">
              <RefreshCw size={13} />
            </button>
            <button type="button" onClick={() => void window.electronAPI.app.openExternal(state?.webUrl || Q_PANEL_FALLBACK_URL)} className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-fg-3 hover:bg-white/[0.06] hover:text-fg" title="Open in browser">
              <ExternalLink size={13} />
            </button>
            <button type="button" onClick={() => toggleQPanel(false)} className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-fg-3 hover:bg-white/[0.06] hover:text-fg" title={`Hide ${name}`}>
              <X size={14} />
            </button>
          </div>
        </div>
        {arcProfiles && (
          <div className="flex flex-shrink-0 flex-col gap-0.5 border-b border-line bg-ink-1 p-1.5" data-q-arc-menu>
            <div className="px-2 py-1 text-[11px] text-fg-4">Copy ChatGPT login from Arc profile</div>
            {arcProfiles.map((profile) => (
              <button key={profile.id} type="button" onClick={() => void importArcLogin(profile)} className="flex h-7 items-center rounded-md px-2 text-left text-[12.5px] text-fg-2 hover:bg-white/[0.06] hover:text-fg">
                {profile.name}{profile.isDefault ? ' · default' : ''}
              </button>
            ))}
          </div>
        )}
        {arcStatus && (
          <div className="flex flex-shrink-0 items-center gap-2 border-b border-line px-3 py-1.5 text-[11.5px] text-fg-3">
            <span className="flex-1">{arcStatus}</span>
            <button type="button" onClick={() => setArcStatus(null)} className="text-fg-5 hover:text-fg-2"><X size={12} /></button>
          </div>
        )}
        <div className="relative min-h-0 flex-1">
          <webview
            ref={webviewRef}
            src={src}
            partition={Q_PANEL_PARTITION}
            className="absolute inset-0 h-full w-full"
            webpreferences="contextIsolation=yes"
            allowpopups={'true' as any}
          />
          {/* Keep the webview from swallowing mouse events while dragging the divider. */}
          {resizing && <div className="absolute inset-0 z-10 cursor-col-resize" />}
        </div>
      </div>
    </div>
  );
}

import React, { forwardRef, useEffect, useImperativeHandle, useState } from 'react';
import { Copy, ExternalLink, Loader2, RadioTower, X } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { useSessionStore } from '../../stores/session.store';
import type { RemoteVoiceDeploymentStatus } from '../../../shared/types/realtime-voice';
import { APP_NAME } from '../../../shared/constants/brand';

interface VoiceComposerControlProps {
  active: boolean;
  disabled?: boolean;
  sessionId: string;
  /** When false the Remote Agent button is not rendered inline (the composer
   *  exposes it through its overflow menu via the imperative handle). */
  showRemoteButton?: boolean;
  onRemoteStateChange?: (state: VoiceComposerRemoteState) => void;
}

export interface VoiceComposerRemoteState {
  /** Remote Agent can be deployed (SSH sessions only). */
  available: boolean;
  /** Remote Agent is live for this session. */
  active: boolean;
  busy: boolean;
}

export interface VoiceComposerControlHandle {
  /** Same action as clicking the Remote Agent button. */
  triggerRemoteVoice: () => void;
}

/**
 * Remote Agent control for a chat composer (deploy voice + chat to an SSH host).
 * The app-level voice agent itself is switched on from the side nav
 * (SidebarVoiceAgentRow); the composer mic is dictation (DictationButton).
 */
export const VoiceComposerControl = forwardRef<VoiceComposerControlHandle, VoiceComposerControlProps>(({
  active,
  disabled = false,
  sessionId,
  showRemoteButton = true,
  onRemoteStateChange,
}, ref) => {
  const sessionIsSsh = useSessionStore((state) => Boolean(
    state.sessions.find((candidate) => candidate.id === sessionId)?.sshConfig,
  ));
  const [remoteVoice, setRemoteVoice] = useState<RemoteVoiceDeploymentStatus>({ active: false });
  const [showRemoteVoice, setShowRemoteVoice] = useState(false);
  const [remoteVoiceBusy, setRemoteVoiceBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void window.electronAPI.voice.getRemoteAgentStatus().then((status) => {
      if (!cancelled) setRemoteVoice(status);
    });
    return () => { cancelled = true; };
  }, []);

  const deployRemoteVoice = async () => {
    if (disabled || remoteVoiceBusy || !sessionIsSsh) return;
    if (!active) await Promise.resolve(useSessionStore.getState().setActiveSession(sessionId));
    setRemoteVoiceBusy(true);
    setShowRemoteVoice(true);
    setRemoteVoice((current) => ({
      ...current,
      active: false,
      deploying: true,
      sessionId,
      error: undefined,
    }));
    try {
      const status = await window.electronAPI.voice.deployRemoteAgent(sessionId);
      setRemoteVoice(status);
      if (status.url) await navigator.clipboard.writeText(status.url).catch(() => undefined);
    } catch (deployError) {
      setRemoteVoice({
        active: false,
        sessionId,
        error: deployError instanceof Error ? deployError.message : 'Remote Voice deployment failed.',
      });
    } finally {
      setRemoteVoiceBusy(false);
    }
  };

  const stopRemoteVoice = async () => {
    if (remoteVoiceBusy) return;
    setRemoteVoiceBusy(true);
    try {
      const status = await window.electronAPI.voice.stopRemoteAgent();
      setRemoteVoice(status);
      setShowRemoteVoice(false);
    } finally {
      setRemoteVoiceBusy(false);
    }
  };

  const remoteVoiceOwnsSession = remoteVoice.active && remoteVoice.sessionId === sessionId;

  const triggerRemoteVoice = () => {
    if (remoteVoiceOwnsSession && remoteVoice.url) setShowRemoteVoice((visible) => !visible);
    else void deployRemoteVoice();
  };

  useImperativeHandle(ref, () => ({ triggerRemoteVoice }));

  useEffect(() => {
    onRemoteStateChange?.({ available: sessionIsSsh, active: remoteVoiceOwnsSession, busy: remoteVoiceBusy });
  }, [onRemoteStateChange, sessionIsSsh, remoteVoiceOwnsSession, remoteVoiceBusy]);

  return (
    <div className="build-voice-composer-control">
      {showRemoteButton && <button
        type="button"
        onClick={triggerRemoteVoice}
        disabled={disabled || remoteVoiceBusy || !sessionIsSsh}
        className="build-voice-composer-toggle build-remote-voice-toggle"
        title={!sessionIsSsh
          ? 'Remote Agent currently supports SSH sessions'
          : remoteVoiceOwnsSession
            ? 'Remote Agent is live — show QR code and Tailnet URL'
            : 'Deploy Remote Agent with voice and chat to this SSH session'}
        aria-label={remoteVoiceOwnsSession ? 'Show Remote Agent QR code' : 'Deploy Remote Agent to this SSH session'}
        aria-pressed={remoteVoiceOwnsSession}
        data-testid="remote-voice-control"
      >
        {remoteVoiceBusy ? <Loader2 size={15} className="animate-spin" /> : <RadioTower size={15} />}
        {remoteVoiceOwnsSession && <span className="build-voice-composer-toggle-dot" aria-hidden="true" />}
      </button>}

      {showRemoteVoice && (
        <div className="build-remote-voice-popover" data-testid="remote-voice-popover">
          <div className="build-remote-voice-popover-head">
            <div>
              <span className={`build-remote-voice-status-dot ${remoteVoice.active ? 'is-live' : ''}`} />
              {remoteVoice.deploying || remoteVoiceBusy ? 'Deploying Remote Agent' : remoteVoice.active ? 'Remote Agent is live' : 'Remote Agent failed'}
            </div>
            <button type="button" onClick={() => setShowRemoteVoice(false)} aria-label="Close Remote Agent details"><X size={13} /></button>
          </div>
          {remoteVoice.url ? (
            <>
              <div className="build-remote-voice-session">{remoteVoice.sessionName} · {remoteVoice.host}</div>
              <div className="build-remote-voice-share">
                <div className="build-remote-voice-qr" aria-label="Scan to open Remote Agent">
                  <QRCodeSVG
                    value={remoteVoice.url}
                    size={128}
                    level="M"
                    marginSize={1}
                    bgColor="#ffffff"
                    fgColor="#090b10"
                  />
                </div>
                <div className="build-remote-voice-share-copy">
                  <div className="build-remote-voice-scan-label">Scan for voice + chat</div>
                  <code className="build-remote-voice-url">{remoteVoice.url}</code>
                  <div className="build-remote-voice-actions">
                    <button type="button" onClick={() => { void navigator.clipboard.writeText(remoteVoice.url || ''); }}><Copy size={12} /> Copy</button>
                    <button type="button" onClick={() => { if (remoteVoice.url) void window.electronAPI.app.openExternal(remoteVoice.url); }}><ExternalLink size={12} /> Open</button>
                  </div>
                </div>
              </div>
              <div className="build-remote-voice-popover-foot">
                <div className="build-remote-voice-note">Tailnet only. Runs on the SSH host even after {APP_NAME} closes.</div>
                <button type="button" className="build-remote-voice-stop" onClick={() => { void stopRemoteVoice(); }}>Stop</button>
              </div>
            </>
          ) : remoteVoice.error ? (
            <div className="build-remote-voice-error">{remoteVoice.error}</div>
          ) : (
            <div className="build-remote-voice-progress"><Loader2 size={14} className="animate-spin" /> Installing the standalone Build CLI on the SSH host…</div>
          )}
        </div>
      )}
    </div>
  );
});

VoiceComposerControl.displayName = 'VoiceComposerControl';

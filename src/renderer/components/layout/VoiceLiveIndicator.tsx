import React from 'react';
import { Loader2, Mic } from 'lucide-react';
import { useAudioStore } from '../../stores/audio.store';
import { useUIStore } from '../../stores/ui.store';
import { APP_VOICE_SESSION_ID } from '../../utils/voice-session-directory';
import { voiceIndicatorState } from '../../utils/voice-indicator';

const BARS = [0.55, 1, 0.7, 0.9, 0.5];

/**
 * App-wide "voice is on" pill for the top bar. Voice is a single app-level
 * session, so it keeps running when the user changes chats or opens a view with
 * no composer. Its home is the side nav (SidebarVoiceAgentRow); this pill only
 * stands in while the sidebar is hidden, so "voice is on" is always visible.
 */
export function VoiceLiveIndicator() {
  const voice = useAudioStore((state) => state.voiceModeStates[APP_VOICE_SESSION_ID]);
  const sidebarOpen = useUIStore((state) => state.isSidebarOpen);
  const indicator = voiceIndicatorState(voice);
  if (!indicator || sidebarOpen) return null;

  const shortcut = /mac/i.test(navigator.platform) ? '⌘⇧Y' : 'Ctrl+Shift+Y';
  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new CustomEvent('grep-voice-toggle'))}
      disabled={indicator.state === 'is-connecting'}
      className={`titlebar-no-drag build-voice-presence build-voice-live-pill ${indicator.state}`}
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      title={`${indicator.title} (${shortcut})`}
      aria-label={indicator.title}
      data-testid="voice-live-indicator"
    >
      {indicator.state === 'is-connecting'
        ? <Loader2 size={12} className="animate-spin" />
        : <Mic size={12} strokeWidth={2} />}
      <span className="build-voice-live-label">{indicator.label}</span>
      {indicator.state !== 'is-connecting' && indicator.state !== 'is-error' && (
        <span className="build-voice-composer-bars build-voice-live-bars" aria-hidden="true">
          {BARS.map((_, index) => <span key={index} style={{ animationDelay: `${-index * 97}ms` }} />)}
        </span>
      )}
    </button>
  );
}

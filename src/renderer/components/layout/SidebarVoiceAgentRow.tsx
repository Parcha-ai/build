import React from 'react';
import { AudioLines, Loader2 } from 'lucide-react';
import { useAudioStore } from '../../stores/audio.store';
import { APP_VOICE_SESSION_ID } from '../../utils/voice-session-directory';
import { voiceIndicatorState } from '../../utils/voice-indicator';
import { APP_SHORT_NAME } from '../../../shared/constants/brand';

const BARS = [0.55, 1, 0.7, 0.9, 0.5];

/**
 * Side-nav home of the voice agent. Voice is ONE app-level realtime session
 * (it follows you across chats), so it is switched on here, not per chat; the
 * composer mic is dictation only. While voice is on, this row is the
 * "voice is on" indicator: live state, what is being heard or said, bars.
 */
export function SidebarVoiceAgentRow({ className }: { className: string }) {
  const voice = useAudioStore((state) => state.voiceModeStates[APP_VOICE_SESSION_ID]);
  const voiceEnabled = useAudioStore((state) => state.settings?.voiceModeEnabled !== false);
  const indicator = voiceIndicatorState(voice);
  const shortcut = /mac/i.test(navigator.platform) ? '⇧⌘Y' : 'Ctrl+Shift+Y';
  const on = Boolean(indicator);
  const connecting = indicator?.state === 'is-connecting';
  const detail = indicator && !connecting
    ? (voice?.error
      || (voice?.isSpeaking ? voice?.agentResponse : '')
      || (voice?.isUserSpeaking ? voice?.transcript : '')
      || '')
    : '';

  const title = !voiceEnabled
    ? 'Enable OpenAI Realtime voice in Settings'
    : indicator?.title || `Talk to ${APP_SHORT_NAME}: one voice agent across all chats`;

  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new CustomEvent('grep-voice-toggle'))}
      disabled={!voiceEnabled || connecting}
      className={`${className} build-voice-presence ${indicator?.state || 'is-idle'} ${on ? 'build-voice-nav-on' : ''} ${detail ? '!h-auto min-h-8 py-1' : ''} disabled:opacity-50`}
      title={`${title} (${shortcut})`}
      aria-label={title}
      aria-pressed={on}
      data-testid="sidebar-voice-agent"
    >
      {connecting
        ? <Loader2 size={15} strokeWidth={1.8} className="animate-spin" />
        : <AudioLines size={15} strokeWidth={1.8} className={on ? 'text-accent' : ''} />}
      <span className="flex min-w-0 flex-1 flex-col leading-tight">
        <span className={on ? 'text-fg' : ''}>{on ? indicator?.label : 'Voice agent'}</span>
        {detail && <span className="truncate text-[11px] text-fg-4" data-testid="sidebar-voice-detail">{detail}</span>}
      </span>
      {on && !connecting && indicator?.state !== 'is-error' ? (
        <span className="build-voice-composer-bars build-voice-live-bars" aria-hidden="true">
          {BARS.map((_, index) => <span key={index} style={{ animationDelay: `${-index * 97}ms` }} />)}
        </span>
      ) : (
        <span className="font-mono text-[11px] text-fg-5">{shortcut}</span>
      )}
    </button>
  );
}

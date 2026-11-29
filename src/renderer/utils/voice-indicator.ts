import { APP_SHORT_NAME } from '../../shared/constants/brand';
export interface VoiceIndicatorInput {
  isConnected?: boolean;
  isConnecting?: boolean;
  isSpeaking?: boolean;
  isUserSpeaking?: boolean;
  error?: string | null;
}

export interface VoiceIndicator {
  state: 'is-connecting' | 'is-agent-speaking' | 'is-user-speaking' | 'is-listening' | 'is-error';
  label: string;
  title: string;
}

/** What the top-bar voice pill shows, or null when voice is off. */
export function voiceIndicatorState(voice: VoiceIndicatorInput | undefined): VoiceIndicator | null {
  if (!voice) return null;
  if (voice.isConnecting) return { state: 'is-connecting', label: 'Voice connecting', title: 'Connecting voice…' };
  if (!voice.isConnected) return null;
  if (voice.error) return { state: 'is-error', label: 'Voice error', title: `Voice is on but hit an error: ${voice.error}. Click to turn it off` };
  if (voice.isSpeaking) return { state: 'is-agent-speaking', label: 'Voice · speaking', title: `Voice is on and ${APP_SHORT_NAME} is speaking. Click to turn it off` };
  if (voice.isUserSpeaking) return { state: 'is-user-speaking', label: 'Voice · hearing you', title: 'Voice is on and hearing you. Click to turn it off' };
  return { state: 'is-listening', label: 'Voice on', title: 'Voice is on and listening across all chats. Click to turn it off' };
}

import { voiceIndicatorState } from '../src/renderer/utils/voice-indicator';

let failed = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  if (actual !== expected) { failed++; console.error(`FAIL ${name}: got ${actual}, want ${expected}`); } else console.log(`ok ${name}`);
}
eq('hidden when voice never started', voiceIndicatorState(undefined), null);
eq('hidden when voice is off', voiceIndicatorState({ isConnected: false }), null);
eq('hidden after a failed connect', voiceIndicatorState({ isConnected: false, error: 'bad key' }), null);
eq('connecting', voiceIndicatorState({ isConnecting: true })?.state, 'is-connecting');
eq('listening', voiceIndicatorState({ isConnected: true })?.label, 'Voice on');
eq('speaking', voiceIndicatorState({ isConnected: true, isSpeaking: true })?.state, 'is-agent-speaking');
eq('hearing you', voiceIndicatorState({ isConnected: true, isUserSpeaking: true })?.state, 'is-user-speaking');
eq('error while on still shows', voiceIndicatorState({ isConnected: true, error: 'x' })?.state, 'is-error');
if (failed) process.exit(1);

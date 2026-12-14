import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Mic, Square } from 'lucide-react';
import { useAudioStore } from '../../stores/audio.store';
import { APP_VOICE_SESSION_ID } from '../../utils/voice-session-directory';

interface DictationButtonProps {
  sessionId: string;
  disabled?: boolean;
  /** Receives the transcribed text, to put into this chat's composer. */
  onTranscript: (text: string) => void;
}

type Phase = 'idle' | 'recording' | 'transcribing';

/**
 * Composer mic = dictation into this chat's input. Click to record, click again
 * to transcribe (OpenAI, via the main process) and insert the text; Esc while
 * recording discards. The conversational voice agent lives in the side nav.
 */
export function DictationButton({ sessionId, disabled = false, onTranscript }: DictationButtonProps) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const discardRef = useRef(false);
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;
  // The voice agent already holds the mic and hears everything said.
  const voiceAgentOn = useAudioStore((s) => Boolean(
    s.voiceModeStates[APP_VOICE_SESSION_ID]?.isConnected || s.voiceModeStates[APP_VOICE_SESSION_ID]?.isConnecting,
  ));

  const releaseMic = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    recorderRef.current = null;
    useAudioStore.getState().stopRecording(sessionId);
  }, [sessionId]);

  const start = useCallback(async () => {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
      const recorder = new MediaRecorder(stream, { mimeType });
      chunksRef.current = [];
      discardRef.current = false;
      recorder.ondataavailable = (event) => { if (event.data.size > 0) chunksRef.current.push(event.data); };
      recorder.onstop = async () => {
        const blob = new Blob(chunksRef.current, { type: 'audio/webm' });
        chunksRef.current = [];
        releaseMic();
        if (discardRef.current || blob.size === 0) { setPhase('idle'); return; }
        setPhase('transcribing');
        try {
          const response = await window.electronAPI.audio.transcribe(await blob.arrayBuffer());
          const text = response.result?.text?.trim();
          if (!response.success) throw new Error(response.error || 'Transcription failed');
          if (text) onTranscriptRef.current(text);
        } catch (transcribeError) {
          setError(transcribeError instanceof Error ? transcribeError.message : 'Transcription failed');
        } finally {
          setPhase('idle');
        }
      };
      recorderRef.current = recorder;
      recorder.start();
      useAudioStore.getState().startRecording(sessionId);
      setPhase('recording');
    } catch (micError) {
      releaseMic();
      setPhase('idle');
      setError(micError instanceof Error ? micError.message : 'Microphone unavailable');
    }
  }, [releaseMic, sessionId]);

  const stop = useCallback((discard = false) => {
    discardRef.current = discard;
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    else releaseMic();
  }, [releaseMic]);

  // Esc while recording discards the take.
  useEffect(() => {
    if (phase !== 'recording') return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); stop(true); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [phase, stop]);

  // Never leave the mic open when the composer goes away.
  useEffect(() => () => {
    discardRef.current = true;
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    streamRef.current?.getTracks().forEach((track) => track.stop());
  }, []);

  const title = voiceAgentOn
    ? 'Dictation is off while the voice agent is listening'
    : error
      ? `Dictation error: ${error}`
      : phase === 'recording'
        ? 'Stop and insert the text (Esc to discard)'
        : phase === 'transcribing'
          ? 'Transcribing…'
          : 'Dictate into this message';

  return (
    <button
      type="button"
      onClick={() => { if (phase === 'recording') stop(); else if (phase === 'idle') void start(); }}
      disabled={disabled || voiceAgentOn || phase === 'transcribing'}
      className={`build-voice-composer-toggle ${phase === 'recording' ? 'build-dictation-recording' : ''}`}
      title={title}
      aria-label={title}
      aria-pressed={phase === 'recording'}
      data-testid="composer-dictation"
      data-phase={phase}
    >
      {phase === 'transcribing'
        ? <Loader2 size={15} className="animate-spin" />
        : phase === 'recording'
          ? <Square size={11} fill="currentColor" strokeWidth={0} className="text-diff-del" />
          : <Mic size={15} />}
      {error && phase === 'idle' && <span className="build-voice-composer-toggle-dot" aria-hidden="true" />}
    </button>
  );
}

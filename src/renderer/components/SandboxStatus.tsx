import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { SandboxState } from '../../shared/types/agentrun';

const starting: SandboxState = { kind: 'starting' };

// Only mounted workspace panels probe the run. A late reply from the previous
// chat or an in-flight poll must never override a newer explicit wake.
export function useSandboxNotice(sessionId?: string) {
  const [result, setResult] = useState<{ id: string; state: SandboxState }>();
  const wake = useRef<() => void>();
  useEffect(() => {
    setResult(undefined);
    if (!sessionId) return;
    let generation = 0;
    let timer: ReturnType<typeof setTimeout>;
    const check = async (explicit = false) => {
      clearTimeout(timer);
      const request = ++generation;
      if (explicit) setResult({ id: sessionId, state: starting });
      let state: SandboxState;
      try {
        state = explicit
          ? await window.electronAPI.sandbox.wake(sessionId)
          : await window.electronAPI.sandbox.state(sessionId);
      } catch (error) {
        state = { kind: 'refused', reason: error instanceof Error ? error.message : String(error) };
      }
      if (generation !== request) return;
      setResult({ id: sessionId, state });
      if (state.kind !== 'gone') {
        timer = setTimeout(() => void check(), state.kind === 'starting' ? 1500 : 5000);
      }
    };
    wake.current = () => void check(true);
    void check();
    return () => {
      ++generation;
      clearTimeout(timer);
      wake.current = undefined;
    };
  }, [sessionId]);
  const state = sessionId ? (result?.id === sessionId ? result.state : starting) : undefined;
  return useMemo(() => state && state.kind !== 'ready'
    ? <SandboxStatus state={state} onWake={() => wake.current?.()} />
    : undefined, [state]);
}

export function SandboxStatus({ state, onWake }: { state: SandboxState; onWake: () => void }) {
  const labels = {
    starting: 'Starting…', asleep: 'Asleep', gone: 'This run has ended.',
    refused: 'Sandbox unavailable', ready: '',
  };
  if (state.kind === 'ready' && !state.processesEnded) return null;
  return (
    <div role="status" className="flex flex-col items-center justify-center gap-2 p-4 text-center text-[13px] text-fg-4">
      {labels[state.kind] && <span className="text-fg-2">{labels[state.kind]}</span>}
      {state.reason && <span className="break-words">{state.reason}</span>}
      {state.processesEnded && <span>Processes ended when the sandbox stopped.</span>}
      {state.kind === 'asleep' && state.canWake && (
        <button type="button" className="rounded-lg border border-line px-3 py-1.5 text-fg-2 hover:bg-white/5" onClick={onWake}>Wake</button>
      )}
    </div>
  );
}

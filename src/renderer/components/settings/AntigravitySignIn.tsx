import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, ExternalLink, Loader2, LogIn } from 'lucide-react';
import { useWorkspaceStore } from '../../stores/workspace.store';

type Phase =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'starting' }
  | { kind: 'awaiting-code'; loginId: string; url: string }
  | { kind: 'submitting'; loginId: string; url: string }
  | { kind: 'done' };

interface MachineStatus {
  signedIn: boolean;
  installed: boolean;
  detail?: string;
}

/**
 * Google sign-in for the Antigravity CLI on This Mac or any SSH machine.
 * Build runs `agy acp --login` on the chosen machine, opens the Google link
 * here, and pipes the code you paste back to that machine.
 */
export default function AntigravitySignIn({ onSignedIn }: { onSignedIn?: () => void }) {
  const machines = useWorkspaceStore((s) => s.snapshot?.machines);
  const options = useMemo(() => {
    const list = machines || [];
    const local = { id: 'local', label: 'This Mac' };
    const remotes = list.filter((m) => m.id !== 'local').map((m) => ({ id: m.id, label: m.displayName }));
    return [local, ...remotes];
  }, [machines]);

  const [machineId, setMachineId] = useState('local');
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [status, setStatus] = useState<Record<string, MachineStatus | undefined>>({});
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const api = window.electronAPI.auth.antigravitySignIn;

  const check = useCallback(async (id: string) => {
    setPhase({ kind: 'checking' });
    setError(null);
    const result = await api.status(id);
    if (result.ok) setStatus((prev) => ({ ...prev, [id]: result }));
    else setError(result.error);
    setPhase({ kind: 'idle' });
  }, [api]);

  useEffect(() => {
    if (status[machineId] === undefined) void check(machineId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machineId]);

  const cancelPending = useCallback(() => {
    if (phase.kind === 'awaiting-code' || phase.kind === 'submitting') void api.cancel(phase.loginId);
  }, [api, phase]);

  useEffect(() => () => cancelPending(), [cancelPending]);

  const start = async () => {
    setError(null);
    setCode('');
    setPhase({ kind: 'starting' });
    const result = await api.start(machineId);
    if (!result.ok) {
      setError(result.error);
      setPhase({ kind: 'idle' });
      return;
    }
    if (result.alreadySignedIn || !result.loginId || !result.url) {
      await check(machineId);
      return;
    }
    setPhase({ kind: 'awaiting-code', loginId: result.loginId, url: result.url });
    void window.electronAPI.app?.openExternal?.(result.url);
  };

  const submit = async () => {
    if (phase.kind !== 'awaiting-code' || !code.trim()) return;
    setError(null);
    setPhase({ ...phase, kind: 'submitting' });
    const result = await api.submit(phase.loginId, code);
    if (!result.ok) {
      setError(result.error);
      setPhase({ kind: 'idle' });
      return;
    }
    setStatus((prev) => ({ ...prev, [machineId]: result }));
    setPhase({ kind: 'done' });
    if (result.signedIn) onSignedIn?.();
  };

  const cancel = () => {
    cancelPending();
    setPhase({ kind: 'idle' });
  };

  const current = status[machineId];
  const busy = phase.kind === 'checking' || phase.kind === 'starting' || phase.kind === 'submitting';
  const machineLabel = options.find((o) => o.id === machineId)?.label || machineId;

  return (
    <div className="space-y-2" data-testid="antigravity-signin">
      <div className="flex items-center gap-2">
        <select
          value={machineId}
          onChange={(e) => { cancel(); setMachineId(e.target.value); }}
          disabled={busy}
          className="flex-1 min-w-0 px-2 py-1.5 bg-ink-term border border-line text-[12px] text-fg-2 rounded-md"
          aria-label="Machine to sign in on"
        >
          {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </select>
        <button
          type="button"
          onClick={start}
          disabled={busy || phase.kind === 'awaiting-code'}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[12px] rounded-md bg-accent text-white disabled:opacity-50"
        >
          {phase.kind === 'starting' ? <Loader2 size={12} className="animate-spin" /> : <LogIn size={12} />}
          {current?.signedIn ? 'Sign in again' : 'Sign in'}
        </button>
      </div>

      <div className="text-[11px] text-fg-4" data-testid="antigravity-signin-status">
        {phase.kind === 'checking' ? `Checking ${machineLabel}…`
          : !current ? ''
          : !current.installed ? `Not installed on ${machineLabel}.`
          : current.signedIn ? <span className="inline-flex items-center gap-1 text-fg-3"><Check size={11} /> Signed in on {machineLabel}</span>
          : `Installed on ${machineLabel}, not signed in.`}
      </div>

      {(phase.kind === 'awaiting-code' || phase.kind === 'submitting') && (
        <div className="space-y-2 p-2 border border-line rounded-md">
          <div className="text-[11px] text-fg-3">
            Finish the Google sign-in in your browser, then paste the code (or the full URL of the page you land on).{' '}
            <button type="button" className="inline-flex items-center gap-0.5 text-accent-text hover:underline" onClick={() => window.electronAPI.app?.openExternal?.(phase.url)}>
              Open link again <ExternalLink size={10} />
            </button>
          </div>
          <div className="flex items-center gap-2">
            <input
              value={code}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }}
              placeholder="Authorization code"
              autoFocus
              className="flex-1 min-w-0 px-2 py-1.5 bg-ink-term border border-line text-[12px] font-mono text-fg-2 rounded-md"
            />
            <button type="button" onClick={submit} disabled={!code.trim() || phase.kind === 'submitting'} className="px-2.5 py-1.5 text-[12px] rounded-md bg-accent text-white disabled:opacity-50">
              {phase.kind === 'submitting' ? <Loader2 size={12} className="animate-spin" /> : 'Submit'}
            </button>
            <button type="button" onClick={cancel} className="px-2 py-1.5 text-[12px] text-fg-3 hover:text-fg">Cancel</button>
          </div>
        </div>
      )}

      {error && <div className="text-[11px] text-red-400 break-words">{error}</div>}
    </div>
  );
}

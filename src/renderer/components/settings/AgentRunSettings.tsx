import React, { useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { Machine, MachineDraft } from '../../../shared/types/workspace';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { btnGhost, btnPrimary, inputClass } from '../projects/workspace-ui';

// Electron includes the IPC channel and the main-process exception class in rejections.
export const agentRunConnectionMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))
  .replace(/^Error invoking remote method '[^']+':\s*/, '')
  .replace(/^(?:[\w$]*Error:\s*)+/, '');

export function AgentRunForm({ machine, onClose }: { machine?: Machine; onClose: () => void }) {
  const [displayName, setName] = useState(machine?.displayName ?? '');
  const [address, setAddress] = useState(machine?.serverUrl ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const changingAddress = machine && address.trim() !== machine.serverUrl;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !address.trim() || !displayName.trim()) return;
    setBusy(true);
    setError('');
    const draft: MachineDraft = { kind: 'agentrun', displayName: displayName.trim(), serverUrl: address.trim() };
    try {
      const ws = useWorkspaceStore.getState();
      if (machine) await ws.updateMachine(machine.id, draft);
      else await ws.addMachine(draft);
      onClose();
    } catch (err) {
      setError(agentRunConnectionMessage(err));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={save} className="mb-2 rounded-xl bg-ink-1 p-4 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.07)]">
      <h3 className="text-[13.5px] font-semibold text-fg">{machine ? 'Edit AgentRun connection' : 'Add AgentRun connection'}</h3>
      <p className="mt-1 text-[12px] text-fg-4">Use a self-hosted AgentRun server. Sign in from its row after you add it.</p>
      <div className="mt-3 grid grid-cols-3 gap-3 text-[12px] text-fg-3">
        <label>Display name
          <input autoFocus className={`${inputClass} mt-1`} value={displayName} onChange={(e) => setName(e.target.value)} placeholder="M" required />
        </label>
        <label className="col-span-2">Server address
          <input className={`${inputClass} mt-1`} value={address} disabled={busy}
            onChange={(e) => { setAddress(e.target.value); setError(''); }}
            placeholder="https://agentrun.example.com" spellCheck={false} required />
        </label>
      </div>
      {changingAddress && <p role="alert" className="mt-3 text-[12px] text-amber">
        A different server address signs you out and hides the old projects. Your old chats stay offline.
      </p>}
      {error && <p role="alert" className="mt-2 break-words text-[12px] text-diff-del-text">{error}</p>}
      <div className="mt-4 flex items-center justify-end gap-2">
        <button type="button" className={btnGhost} disabled={busy} onClick={onClose}>Cancel</button>
        <button type="submit" className={btnPrimary} disabled={busy || !displayName.trim() || !address.trim()}>
          {busy ? 'Checking server…' : machine ? 'Save changes' : 'Add machine'}
        </button>
      </div>
    </form>
  );
}

/** Credentials go straight to the self-hosted sign-in IPC, never into the workspace store. */
export function AgentRunSignIn({ serverId, onClose }: { serverId: string; onClose: () => void }) {
  const [useKey, setUseKey] = useState(false);
  const [credential, setCredential] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const signIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!credential || busy) return;
    setBusy(true);
    setError('');
    setCredential('');
    try {
      if (useKey) await window.electronAPI.agentrun.useApiKey({ serverId, apiKey: credential });
      else await window.electronAPI.agentrun.signIn({ serverId, password: credential });
      await useWorkspaceStore.getState().load();
      onClose();
    } catch (err) {
      setError(agentRunConnectionMessage(err));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={signIn} className="ml-7 mt-3 text-[12px] text-fg-3">
      <div className="flex items-end gap-2">
        <label className="min-w-0 flex-1">{useKey ? 'API key' : 'Owner password'}
          <input type="password" autoComplete="off" autoFocus className={`${inputClass} mt-1`} value={credential}
            disabled={busy} onChange={(e) => { setCredential(e.target.value); setError(''); }} />
        </label>
        <button type="button" className={btnGhost} disabled={busy} onClick={onClose}>Cancel</button>
        <button type="submit" className={btnPrimary} disabled={!credential || busy}>
          {busy ? <Loader2 size={13} className="animate-spin" /> : 'Sign in'}
        </button>
      </div>
      <p className="mt-1.5 text-fg-4">
        {useKey ? 'API keys cannot approve requests.' : 'Build saves the encrypted session, never your password.'}{' '}
        <button type="button" className="text-accent-text hover:underline" disabled={busy}
          onClick={() => { setUseKey(!useKey); setCredential(''); setError(''); }}>
          {useKey ? 'Use owner password' : 'Use an API key'}
        </button>
      </p>
      {error && <div role="alert" className="mt-2 break-words text-diff-del-text">{error}</div>}
    </form>
  );
}

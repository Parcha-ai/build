import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { AgentRunServer } from '../../../shared/types';
import { useSessionStore } from '../../stores/session.store';
import { focusComposer, type AgentRunChatTarget, useWorkspaceStore } from '../../stores/workspace.store';
import { agentRunChatOptions } from '../../utils/agentrun-chat-options';
import { btnGhost, btnPrimary, DialogShell, inputClass } from './workspace-ui';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))
  .replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** Pick a harness and model before binding the chat to the server's agent. */
export default function AgentRunChatDialog({ machine, project }: AgentRunChatTarget) {
  const setTarget = useWorkspaceStore((s) => s.setAgentRunChat);
  const createChat = useWorkspaceStore((s) => s.createChatInProject);
  const [server, setServer] = useState<AgentRunServer>();
  const [name, setName] = useState('');
  const [harness, setHarness] = useState('');
  const [model, setModel] = useState('');
  const [requestedBox, setRequestedBox] = useState('');
  const [acceptedFor, setAcceptedFor] = useState('');
  const [savedFor, setSavedFor] = useState('');
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    if (!machine.serverId) {
      setError('This AgentRun connection has no server ID.');
      setLoading(false);
      return;
    }
    window.electronAPI.agentrun.refreshServer(machine.serverId).then((fresh) => {
      if (cancelled) return;
      setServer(fresh);
    }).catch((e) => { if (!cancelled) setError(message(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [machine.serverId]);

  const { harnesses, active, models, selected, box, payer, controls } = agentRunChatOptions(
    server?.capabilities, harness, model || project?.lastModel, project ? undefined : requestedBox,
  );
  const route = JSON.stringify([server?.id, project?.repo, active?.id, selected, box]);
  const conflict = !payer && active?.payers?.some(p => p.model === selected && p.box === box);
  const confirmUnknownPayer = acceptedFor === route;
  const canStart = !!selected && !conflict && (!!payer || confirmUnknownPayer || savedFor === route);
  useEffect(() => {
    let cancelled = false;
    setAcceptedFor('');
    setSavedFor('');
    if (server && active && selected && !payer && !conflict) {
      window.electronAPI.agentrun.billingConfirmed({
        serverId: server.id, repo: project?.repo, harness: active.id, model: selected, box, name: '',
      }).then(saved => { if (!cancelled && saved) setSavedFor(route); })
        .catch(() => { /* Without a saved decision the user must confirm again. */ });
    }
    return () => { cancelled = true; };
  }, [server, active, selected, payer, conflict, project?.repo, box, route]);
  const boxes = server?.capabilities?.boxes.filter((b) => b.available) || [];
  const problem = server?.lastError || (server && !server.signedIn ? `Sign in to ${machine.displayName} in Connections first.`
    : server && !active ? 'No harness is available on this server.' : '');
  const close = () => { if (!creating) setTarget(null); };

  const start = async () => {
    if (creating || !active || !server || problem || !canStart) return;
    setCreating(true);
    setError('');
    try {
      if (project) {
        await createChat(project.id, { harness: active.id, model: selected, box, payer, confirmUnknownPayer, name: name.trim() || undefined });
      } else {
        const session = await window.electronAPI.agentrun.createSession({
          serverId: server.id, name: name.trim() || `${active.label} on ${server.label}`,
          harness: active.id, model: selected, box, payer, confirmUnknownPayer,
        });
        useSessionStore.getState().addSession(session);
        await useSessionStore.getState().setActiveSession(session.id);
        focusComposer(session.id);
      }
      setTarget(null);
    } catch (err) {
      setCreating(false);
      setError(message(err));
    }
  };

  return (
    <DialogShell
      title="New chat"
      subtitle={`${machine.displayName} · ${project?.repo || 'AgentRun'}`}
      onClose={close}
      footer={<>
        <button className={btnGhost} disabled={creating} onClick={close}>Cancel</button>
        {problem || (!server && !loading) ? (
          <button className={btnPrimary} onClick={() => { close(); useWorkspaceStore.getState().editConnection(null); }}>Open Connections</button>
        ) : (
          <button className={btnPrimary} disabled={loading || creating || !active || !canStart} onClick={start}>
            {creating ? 'Starting…' : 'Start chat'}
          </button>
        )}
      </>}
    >
      {loading && <div role="status" className="flex items-center gap-2 text-[13px] text-fg-3"><Loader2 size={13} className="animate-spin" /> Checking server…</div>}
      {active && (!problem || server?.connectionState === 'signed-out') && (
        <fieldset className="grid min-w-0 grid-cols-[1fr_2fr] gap-3 text-[12px] text-fg-3" disabled={creating || !!problem}>
          <label className="col-span-2">Chat name
            <input autoFocus className={`${inputClass} mt-1`} value={name} onChange={(e) => setName(e.target.value)} placeholder="Optional" />
          </label>
          <label className="min-w-0">Harness
            <select className={`${inputClass} mt-1`} value={active.id} onChange={(e) => { setHarness(e.target.value); setModel(''); setError(''); }}>
              {harnesses.map((h) => <option key={h.id} value={h.id}>{h.label}</option>)}
            </select>
          </label>
          <label className="min-w-0">Model
            <select className={`${inputClass} mt-1`} disabled={!models.length} value={selected || ''} onChange={(e) => { setModel(e.target.value); setError(''); }}>
              {!models.length && <option value="">No ready models</option>}
              {models.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </label>
          {!project && boxes.length > 0 && (
            <label className="col-span-2">Runs in
              <select className={`${inputClass} mt-1`} value={box} onChange={(e) => { setRequestedBox(e.target.value); setError(''); }}>
                <option value="runner">Runner (no shell)</option>
                {boxes.map((b) => <option key={b.id} value={b.id}>{b.id} sandbox</option>)}
              </select>
            </label>
          )}
          <div aria-live="polite" className="col-span-2 border-t border-line pt-3 space-y-1.5">
            <div className="break-words">{server?.url}
              {(project || !boxes.length) && <> · {box === 'runner' ? 'Runner (no shell)' : `${box} sandbox`}</>}
            </div>
            <div>{controls.join(' · ')}</div>
            <div className="flex items-baseline gap-2">{payer && 'Payer'}
              <strong className="font-medium text-fg break-words min-w-0">{payer || 'Unknown payer'}</strong>
            </div>
            {!payer && !problem && (
              !selected ? <p>Select a harness with a ready model to start.</p>
                : conflict ? <p role="alert">The server reported conflicting or unsupported payer information.</p>
                : <>
                  <p>This server does not say who pays. Its own provider account or plan may be charged.</p>
                  {savedFor === route ? <p>Confirmed for this server, agent and model.</p> :
                    <label className="flex items-center gap-2 text-fg">
                      <input type="checkbox" checked={confirmUnknownPayer}
                        onChange={e => setAcceptedFor(e.target.checked ? route : '')} />
                      I accept possible charges for this server, agent and model.
                    </label>}
                </>
            )}
          </div>
        </fieldset>
      )}
      {(error || problem) && <p role="alert" className="mt-2 text-[12px] text-diff-del-text break-words">{error || problem}</p>}
    </DialogShell>
  );
}

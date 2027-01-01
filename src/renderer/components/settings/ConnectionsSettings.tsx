import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle, Check, ChevronRight, ExternalLink, Folder, HardDrive, KeyRound, ListTodo, Loader2, Plus, RefreshCw, Search, X,
} from 'lucide-react';
import type { AppSettings, RomaStatus } from '../../../shared/types';
import { useTaskStore } from '../../stores/task.store';
import type { DiscoveredSshHost, Machine, MachineDraft } from '../../../shared/types/workspace';
import {
  useWorkspaceStore, isRemoteMachine, machineState, machineTarget, needsPassphrase, ADD_MACHINE_FOCUS, type TestResult,
} from '../../stores/workspace.store';
import {
  ConnectionDot, ConfirmDialog, connectionLabel, btnPrimary, btnSecondary, btnGhost, inputClass,
} from '../projects/workspace-ui';
import { useUIStore } from '../../stores/ui.store';
import { agentRunConnectionMessage, AgentRunForm, AgentRunSignIn } from './AgentRunSettings';
import { APP_NAME } from '../../../shared/constants/brand';

type Panel = { kind: 'none' } | { kind: 'discover' } | { kind: 'form' | 'agentrun'; machine?: Machine };

const sectionLabel = 'text-[11px] uppercase tracking-[0.04em] text-fg-4';
const card = 'rounded-xl bg-ink-1 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.07)]';

/** Settings → Connections: SSH and self-hosted AgentRun machines. */
export default function ConnectionsSettings() {
  const snapshot = useWorkspaceStore((s) => s.snapshot);
  const loaded = useWorkspaceStore((s) => s.loaded);
  const loadError = useWorkspaceStore((s) => s.error);
  const focusId = useWorkspaceStore((s) => s.connectionsFocusMachineId);
  const clearFocus = useWorkspaceStore((s) => s.clearConnectionsFocus);
  const [panel, setPanel] = useState<Panel>({ kind: 'none' });

  useEffect(() => { useWorkspaceStore.getState().init(); }, []);

  const machines = useMemo(() => (snapshot?.machines ?? []).filter(isRemoteMachine), [snapshot]);

  // "Edit connection…" from a project menu / "Add a machine…" from Add project.
  useEffect(() => {
    if (!focusId) return;
    if (focusId === ADD_MACHINE_FOCUS) {
      setPanel({ kind: 'none' });
      clearFocus();
      return;
    }
    const m = machines.find((x) => x.id === focusId);
    if (m) { setPanel({ kind: m.kind === 'agentrun' ? 'agentrun' : 'form', machine: m }); clearFocus(); }
  }, [focusId, machines, clearFocus]);

  if (!loaded) {
    return <div className="flex items-center gap-2 text-[13px] text-fg-4"><Loader2 size={13} className="animate-spin" /> Loading connections…</div>;
  }
  if (!snapshot) {
    return (
      <div className={`${card} p-4 text-[13px] text-fg-3`}>
        Connections aren't available in this build yet.
        {loadError && <div className="mt-1 font-mono text-[11px] text-fg-5">{loadError}</div>}
      </div>
    );
  }

  return (
    <div className="max-w-[720px] flex flex-col gap-5">
      <p className="text-[13px] leading-relaxed text-fg-3">
        Connect over SSH to work in a remote folder, or use a self-hosted AgentRun server for GitHub repositories.
      </p>

      <div>
        <div className="mb-2 flex items-center gap-2">
          <span className={`flex-1 ${sectionLabel}`}>Machines</span>
          <button className={`${btnSecondary} flex items-center gap-1.5`} onClick={() => setPanel({ kind: 'discover' })}>
            <Search size={13} /> Add SSH connection
          </button>
          <button className={`${btnSecondary} flex items-center gap-1.5`} onClick={() => setPanel({ kind: 'agentrun' })}>
            <Plus size={13} /> Add AgentRun connection
          </button>
        </div>

        {panel.kind === 'discover' && <DiscoverPanel onClose={() => setPanel({ kind: 'none' })} onManual={() => setPanel({ kind: 'form' })} />}
        {panel.kind === 'agentrun' && (
          <AgentRunForm key={panel.machine?.id || 'new'} machine={panel.machine} onClose={() => setPanel({ kind: 'none' })} />
        )}
        {panel.kind === 'form' && (
          <MachineForm
            key={panel.machine?.id || 'new'}
            machine={panel.machine}
            existingNames={machines.filter((m) => m.id !== panel.machine?.id).map((m) => m.displayName.toLowerCase())}
            onClose={() => setPanel({ kind: 'none' })}
          />
        )}

        <div className={`${card} mt-2 divide-y divide-[rgba(255,255,255,0.06)]`}>
          {machines.length === 0 && (
            <div className="px-4 py-5 text-[13px] text-fg-4">No machines yet. Add an SSH or AgentRun connection.</div>
          )}
          {machines.map((m) => (
            <MachineItem key={m.id} machine={m} editing={panel.kind === 'agentrun' && panel.machine?.id === m.id}
              onEdit={() => setPanel({ kind: m.kind === 'agentrun' ? 'agentrun' : 'form', machine: m })} />
          ))}
        </div>
      </div>

      <RomaSection />
    </div>
  );
}

/** Settings → Connections → Task tracker: Build's to-do list backed by Roma (roma.app). */
function RomaSection() {
  const [status, setStatus] = useState<RomaStatus | null>(null);
  const [useRoma, setUseRoma] = useState(false);
  const [localOpenCount, setLocalOpenCount] = useState(0);
  const [busy, setBusy] = useState<'connect' | 'import' | 'list' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  const reloadTasks = () => useTaskStore.getState().loadTasks();
  const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

  const refresh = async (opts?: { refresh?: boolean }) => {
    const [next, settings] = await Promise.all([
      window.electronAPI.roma.status(opts),
      window.electronAPI.settings.get() as Promise<AppSettings>,
    ]);
    setStatus(next);
    setUseRoma(settings.taskProvider === 'roma');
    setLocalOpenCount((settings.focusTasks || []).filter((t) => t.status !== 'done').length);
  };

  useEffect(() => {
    void refresh().catch((err) => setError(message(err)));
    return window.electronAPI.roma.onChanged(() => { void refresh().catch(() => undefined); });
  }, []);

  const connect = async () => {
    setBusy('connect');
    setError(null);
    setNotice(null);
    try {
      const next = await window.electronAPI.roma.connect();
      setStatus(next);
      if (next.connected) {
        // Default on after connecting; the local list stays untouched.
        await window.electronAPI.settings.set({ taskProvider: 'roma' });
        setUseRoma(true);
        await reloadTasks();
      } else if (next.error) {
        setError(next.error);
      }
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async () => {
    setConfirmDisconnect(false);
    try {
      await window.electronAPI.roma.disconnect();
      await window.electronAPI.settings.set({ taskProvider: 'local' });
      setUseRoma(false);
      setNotice(null);
      await refresh();
      await reloadTasks();
    } catch (err) {
      setError(message(err));
    }
  };

  const toggleUseRoma = async (next: boolean) => {
    setUseRoma(next);
    await window.electronAPI.settings.set({ taskProvider: next ? 'roma' : 'local' });
    await reloadTasks();
  };

  const selectList = async (listId: string) => {
    setBusy('list');
    setError(null);
    try {
      setStatus(await window.electronAPI.roma.selectList(listId));
      await reloadTasks();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };

  const importLocal = async () => {
    setBusy('import');
    setError(null);
    setNotice(null);
    try {
      const count = await useTaskStore.getState().importLocalTasksToRoma();
      setNotice(`${count} to-do${count === 1 ? '' : 's'} copied to ${status?.selectedListName || 'Roma'}. Your local list is unchanged.`);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };

  const connected = !!status?.connected;
  const connecting = busy === 'connect' || !!status?.connecting;
  const dotState = connecting ? 'connecting' : connected ? (status?.error ? 'error' : 'connected') : status?.error ? 'error' : 'disconnected';
  const shownError = error || status?.error;
  const lists = status?.lists ?? [];

  return (
    <div>
      <div className="mb-2 flex items-center gap-2">
        <span className={`flex-1 ${sectionLabel}`}>Task tracker</span>
      </div>
      <div className={`${card} px-4 py-3`}>
        <div className="flex items-center gap-3">
          <ListTodo size={16} className="flex-shrink-0 text-fg-4" />
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-[13.5px] font-medium text-fg truncate">Roma — task tracker</span>
              <ConnectionDot state={dotState} />
              <span className="text-[11.5px] text-fg-4">{connecting ? 'Waiting for browser…' : connected ? 'Connected' : 'Not connected'}</span>
            </div>
            <div className="mt-0.5 text-[11.5px] text-fg-5 truncate">
              {connected
                ? [status?.account, status?.selectedListName && `List: ${status.selectedListName}`].filter(Boolean).join('  ·  ') || 'Signed in'
                : 'Keep the TODAY list in Roma, so tasks follow you to your phone and your agents.'}
            </div>
          </div>
          {!connected && (
            connecting ? (
              <>
                <span className="flex items-center gap-1.5 text-[12px] text-fg-3"><Loader2 size={12} className="animate-spin" /> Waiting for browser…</span>
                <button className={`${btnGhost} !h-7 text-[12px]`} onClick={() => void window.electronAPI.roma.cancelConnect()}>Cancel</button>
              </>
            ) : (
              <button className={`${btnPrimary} !h-7 text-[12px]`} onClick={() => void connect()}>Connect</button>
            )
          )}
          {connected && (
            <>
              <button className={`${btnGhost} !h-7 text-[12px] flex items-center gap-1`} onClick={() => void window.electronAPI.roma.open()}>
                Open Roma <ExternalLink size={11} />
              </button>
              <button className={`${btnGhost} !h-7 text-[12px] hover:!text-diff-del-text`} onClick={() => setConfirmDisconnect(true)}>Disconnect</button>
            </>
          )}
        </div>

        {connected && (
          <div className="mt-3 ml-7 flex flex-col gap-3">
            {lists.length > 1 && (
              <label className="flex items-center gap-3">
                <span className="w-[72px] text-[12px] text-fg-4">List</span>
                <select
                  className={`${inputClass} !w-auto min-w-[200px]`}
                  value={status?.selectedListId ?? ''}
                  disabled={busy === 'list'}
                  onChange={(e) => void selectList(e.target.value)}
                >
                  {lists.map((l) => (
                    <option key={l.id} value={l.id}>{l.name}{typeof l.itemCount === 'number' ? ` (${l.itemCount})` : ''}</option>
                  ))}
                </select>
              </label>
            )}
            <Toggle
              checked={useRoma}
              onChange={(v) => void toggleUseRoma(v)}
              label="Use Roma for to-dos"
              hint={`The TODAY list reads and writes Roma. Pomodoro, session links and subtasks stay in ${APP_NAME}.`}
            />
            <div className="flex items-center gap-2">
              <button
                className={`${btnSecondary} !h-7 text-[12px] flex items-center gap-1.5`}
                disabled={busy === 'import' || localOpenCount === 0}
                onClick={() => void importLocal()}
                title={localOpenCount === 0 ? 'No open local to-dos' : 'Copies open local to-dos into Roma. Running it again will not duplicate them.'}
              >
                {busy === 'import' ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                Import {localOpenCount} local to-do{localOpenCount === 1 ? '' : 's'} into Roma
              </button>
              <button className={`${btnGhost} !h-7 text-[12px]`} onClick={() => void refresh({ refresh: true }).catch((err) => setError(message(err)))}>
                Refresh
              </button>
            </div>
          </div>
        )}

        {notice && <div className="mt-2 ml-7 flex items-center gap-1 text-[12px] text-diff-add-text"><Check size={12} /> {notice}</div>}
        {shownError && !connecting && (
          <div className="mt-2 ml-7 font-mono text-[11.5px] text-diff-del-text break-words">{shownError}</div>
        )}
      </div>

      {confirmDisconnect && (
        <ConfirmDialog
          title="Disconnect Roma?"
          body={<>{APP_NAME} signs out of Roma and goes back to your Linear issues. Your tasks stay in Roma.</>}
          confirmLabel="Disconnect"
          danger
          onCancel={() => setConfirmDisconnect(false)}
          onConfirm={() => void disconnect()}
        />
      )}
    </div>
  );
}

function MachineItem({ machine, editing, onEdit }: { machine: Machine; editing: boolean; onEdit: () => void }) {
  const snapshot = useWorkspaceStore((s) => s.snapshot);
  const testMachine = useWorkspaceStore((s) => s.testMachine);
  const connectMachine = useWorkspaceStore((s) => s.connectMachine);
  const removeMachine = useWorkspaceStore((s) => s.removeMachine);
  const [busy, setBusy] = useState<'test' | 'connect' | 'signout' | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const agentRun = machine.kind === 'agentrun';
  const [result, setResult] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [showProjects, setShowProjects] = useState(false);
  const state = machineState(snapshot, machine.id);
  const projects = (snapshot?.projects ?? []).filter((p) => p.machineId === machine.id && !p.hidden);
  const lastErr = result?.error || error || snapshot?.statuses?.[machine.id]?.error || machine.lastError;
  // The snapshot still describes the previous attempt until the next probe finishes.
  const showError = agentRun
    ? !busy && !signingIn && !editing
    : state === 'error' || state === 'refused' || state === 'unreachable' || result?.error || error;
  const askPassphrase = !agentRun && needsPassphrase(lastErr);

  // A remembered sign-in can expire between launches.
  useEffect(() => {
    if (!agentRun) return;
    let active = true;
    setBusy('test');
    void testMachine(machine.id)
      .catch((err) => { if (active) setError(agentRunConnectionMessage(err)); })
      .finally(() => { if (active) setBusy(null); });
    return () => { active = false; };
  }, [agentRun, machine.id, testMachine]);

  const signOut = async () => {
    if (!machine.serverId) return;
    setBusy('signout');
    setError(null);
    try {
      await window.electronAPI.agentrun.signOut(machine.serverId);
      await useWorkspaceStore.getState().load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const run = async (kind: 'test' | 'connect') => {
    setBusy(kind);
    setError(null);
    setResult(null);
    try {
      if (kind === 'test') {
        const status = await testMachine(machine.id);
        if (!agentRun) setResult(status);
      } else {
        const s = await connectMachine(machine.id);
        if (s.error) setError(s.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="px-4 py-3">
      <div className="flex items-center gap-3">
        <HardDrive size={16} className="flex-shrink-0 text-fg-4" />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-[13.5px] font-medium text-fg truncate">{machine.displayName}</span>
            <ConnectionDot state={state} />
            <span className="text-[11.5px] text-fg-4">{connectionLabel(state)}</span>
          </div>
          <div className="mt-0.5 font-mono text-[11.5px] text-fg-5 truncate">
            {agentRun ? 'AgentRun · ' : 'SSH · '}{machineTarget(machine)}
            {machine.alias && machine.alias !== machine.hostname ? `  ·  Host ${machine.alias}` : ''}
          </div>
        </div>
        <button className={`${btnGhost} !h-7 text-[12px]`} disabled={!!busy || signingIn || editing} onClick={() => run('test')}>
          {busy === 'test' ? <Loader2 size={12} className="animate-spin" /> : agentRun ? 'Check status' : 'Test'}
        </button>
        {agentRun ? (
          <button className={`${btnGhost} !h-7 text-[12px] ${state === 'signed-out' ? '!text-accent-text' : ''}`}
            disabled={!!busy || !machine.serverId || signingIn || editing}
            onClick={() => {
              setError(null);
              if (state === 'connected') void signOut();
              else setSigningIn(true);
            }}>
            {state === 'connected' ? 'Sign out' : 'Sign in'}
          </button>
        ) : (
          <button className={`${btnGhost} !h-7 text-[12px]`} disabled={!!busy} onClick={() => run('connect')}>
            {busy === 'connect' ? <Loader2 size={12} className="animate-spin" /> : 'Reconnect'}
          </button>
        )}
        <button className={`${btnGhost} !h-7 text-[12px]`} onClick={() => { setSigningIn(false); onEdit(); }}>Edit</button>
        <button className={`${btnGhost} !h-7 text-[12px] hover:!text-diff-del-text`} onClick={() => setConfirmRemove(true)}>Remove</button>
      </div>

      {agentRun && machine.serverId && signingIn && (
        <AgentRunSignIn serverId={machine.serverId} onClose={() => setSigningIn(false)} />
      )}
      {result && !result.error && (
        <div className="mt-2 ml-7 flex items-center gap-3 text-[12px] text-fg-3">
          <span className="flex items-center gap-1 text-diff-add-text"><Check size={12} /> Reachable</span>
          {result.homeDir && <span className="font-mono text-fg-5">{result.homeDir}</span>}
          {result.claudeInstalled !== undefined && <span>claude {result.claudeInstalled ? '✓' : '—'}</span>}
          {result.codexInstalled !== undefined && <span>codex {result.codexInstalled ? '✓' : '—'}</span>}
        </div>
      )}
      {lastErr && showError && (
        <div role="alert" className={`mt-2 ml-7 text-diff-del-text break-words ${agentRun ? 'text-[12px]' : 'font-mono text-[11.5px]'}`}>
          {agentRun ? agentRunConnectionMessage(lastErr) : lastErr}
        </div>
      )}
      {askPassphrase && <PassphrasePrompt machineId={machine.id} onDone={() => run('test')} />}

      {agentRun && machine.serverId && (
        <button className="mt-2 ml-7 text-[12px] text-accent-text" disabled={!!busy} onClick={() => {
          useUIStore.getState().closeSettings();
          useWorkspaceStore.getState().setAgentRunChat({ machine, existing: true });
        }}>Open existing chat…</button>
      )}
      <button
        onClick={() => setShowProjects((v) => !v)}
        className="mt-2 ml-7 flex items-center gap-1 text-[12px] text-fg-4 hover:text-fg-2"
      >
        <ChevronRight size={12} className={`transition-transform ${showProjects ? 'rotate-90' : ''}`} />
        Projects on this machine ({projects.length})
      </button>
      {showProjects && (
        <div className="mt-1 ml-7 flex flex-col gap-0.5">
          {agentRun && (
            <div className="flex items-center gap-4 text-[12px] text-accent-text">
              <button onClick={() => {
                useUIStore.getState().closeSettings();
                useWorkspaceStore.getState().openAddProject({ machineId: machine.id });
              }}>Add repository</button>
              {state === 'connected' && <button onClick={() => {
                useUIStore.getState().closeSettings();
                useWorkspaceStore.getState().setAgentRunChat({ machine });
              }}>New chat without a project</button>}
            </div>
          )}
          {projects.length === 0 && <span className="text-[12px] text-fg-5">None yet.</span>}
          {projects.map((p) => (
            <div key={p.id} className="flex items-center gap-2 text-[12px]">
              <Folder size={12} className="text-fg-5" />
              <span className="text-fg-2">{p.name}</span>
              <span className="font-mono text-fg-5 truncate">{p.repo ?? p.path}</span>
            </div>
          ))}
        </div>
      )}

      {confirmRemove && (
        <ConfirmDialog
          title={`Remove ${machine.displayName}?`}
          body={
            <>
              {APP_NAME} forgets this connection{projects.length ? ` and hides its ${projects.length} project${projects.length === 1 ? '' : 's'}` : ''}.
              Files on the machine and existing chats won't be deleted.
            </>
          }
          confirmLabel="Remove machine"
          danger
          onCancel={() => setConfirmRemove(false)}
          onConfirm={() => { setConfirmRemove(false); void removeMachine(machine.id).catch((e) => setError(String(e?.message || e))); }}
        />
      )}
    </div>
  );
}

function PassphrasePrompt({ machineId, onDone }: { machineId: string; onDone: () => void }) {
  const setPassphrase = useWorkspaceStore((s) => s.setPassphrase);
  const [value, setValue] = useState('');
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (!value) return;
    setBusy(true);
    setError(null);
    try {
      await setPassphrase(machineId, value, remember);
      setValue('');
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-2 ml-7 p-3 rounded-lg bg-ink-3 shadow-[inset_0_0_0_1px_rgba(240,180,41,0.35)]">
      <div className="flex items-center gap-2 text-[12.5px] text-fg-2">
        <KeyRound size={13} className="text-amber" /> This key needs a passphrase.
      </div>
      <div className="mt-2 flex items-center gap-2">
        <input
          type="password"
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }}
          placeholder="Key passphrase"
          className={inputClass}
        />
        <button className={btnPrimary} disabled={!value || busy} onClick={submit}>
          {busy ? <Loader2 size={13} className="animate-spin" /> : 'Unlock'}
        </button>
      </div>
      <label className="mt-2 flex items-center gap-2 text-[12px] text-fg-3">
        <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="accent-accent" />
        Remember in Keychain
      </label>
      {error && <div className="mt-1 text-[12px] text-diff-del-text">{error}</div>}
    </div>
  );
}

function DiscoverPanel({ onClose, onManual }: { onClose: () => void; onManual: () => void }) {
  const discover = useWorkspaceStore((s) => s.discover);
  const addDiscovered = useWorkspaceStore((s) => s.addDiscovered);
  const [hosts, setHosts] = useState<DiscoveredSshHost[] | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    setError(null);
    setHosts(null);
    try {
      setHosts(await discover());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setHosts([]);
    }
  };
  // Scan once on open.
  useEffect(() => { void refresh(); }, []);

  const toggle = (alias: string) => setChecked((prev) => {
    const next = new Set(prev);
    if (next.has(alias)) next.delete(alias); else next.add(alias);
    return next;
  });

  const add = async () => {
    setBusy(true);
    setError(null);
    try {
      await addDiscovered(Array.from(checked));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`${card} mb-2 p-4`}>
      <div className="flex items-center gap-2">
        <span className="flex-1 text-[13.5px] font-semibold text-fg">Add SSH connection</span>
        <button className="w-7 h-7 flex items-center justify-center rounded-md text-fg-4 hover:text-fg hover:bg-claude-surface-hover" onClick={() => void refresh()} title="Rescan ~/.ssh/config">
          <RefreshCw size={13} className={hosts === null ? 'animate-spin' : ''} />
        </button>
        <button className="w-7 h-7 flex items-center justify-center rounded-md text-fg-4 hover:text-fg hover:bg-claude-surface-hover" onClick={onClose} title="Close">
          <X size={14} />
        </button>
      </div>
      <p className="mt-0.5 text-[12px] text-fg-4">Hosts from ~/.ssh/config.</p>

      <div className="mt-3 flex flex-col gap-px">
        {hosts === null && (
          <div className="h-10 flex items-center gap-2 text-[12px] text-fg-4"><Loader2 size={13} className="animate-spin" /> Reading SSH config…</div>
        )}
        {hosts?.length === 0 && !error && <div className="h-10 flex items-center text-[12px] text-fg-5">No hosts found in ~/.ssh/config.</div>}
        {hosts?.map((h) => {
          const target = `${h.username ? `${h.username}@` : ''}${h.hostname || h.alias}${h.port && h.port !== 22 ? `:${h.port}` : ''}`;
          return (
            <label
              key={h.alias}
              className={`min-h-9 px-2.5 py-1.5 flex items-start gap-3 rounded-lg ${h.alreadyAdded ? 'opacity-50' : 'hover:bg-claude-surface-hover cursor-pointer'}`}
            >
              <input
                type="checkbox"
                disabled={h.alreadyAdded}
                checked={h.alreadyAdded || checked.has(h.alias)}
                onChange={() => toggle(h.alias)}
                className="mt-[3px] accent-accent"
              />
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-[13px] text-fg">{h.alias}</span>
                  <span className="font-mono text-[11.5px] text-fg-5 truncate">{target}</span>
                  {h.alreadyAdded && <span className="text-[11px] text-fg-4">Added</span>}
                </div>
                {h.proxyJump && (
                  <div className="mt-0.5 flex items-center gap-1.5 text-[11.5px] text-amber">
                    <AlertTriangle size={11} />
                    Uses ProxyJump ({h.proxyJump}) — not supported yet; connecting may fail.
                  </div>
                )}
              </div>
            </label>
          );
        })}
      </div>
      {error && <div className="mt-2 text-[12px] text-diff-del-text break-words">{error}</div>}
      <div className="mt-3 flex items-center gap-2">
        <button className={`${btnGhost} mr-auto`} onClick={onManual}>Add manually instead</button>
        <button className={btnGhost} onClick={onClose}>Cancel</button>
        <button className={btnPrimary} disabled={checked.size === 0 || busy} onClick={add}>
          {busy ? <Loader2 size={13} className="animate-spin" /> : checked.size ? `Add ${checked.size} machine${checked.size === 1 ? '' : 's'}` : 'Add machines'}
        </button>
      </div>
    </div>
  );
}

function parseHost(raw: string): { username?: string; hostname?: string } {
  const v = raw.trim();
  if (!v) return {};
  const at = v.lastIndexOf('@');
  return at > 0 ? { username: v.slice(0, at), hostname: v.slice(at + 1) } : { hostname: v };
}

function MachineForm({ machine, existingNames, onClose }: { machine?: Machine; existingNames: string[]; onClose: () => void }) {
  const addMachine = useWorkspaceStore((s) => s.addMachine);
  const updateMachine = useWorkspaceStore((s) => s.updateMachine);
  const testMachine = useWorkspaceStore((s) => s.testMachine);
  const [displayName, setDisplayName] = useState(machine?.displayName || '');
  const [host, setHost] = useState(machine ? `${machine.username ? `${machine.username}@` : ''}${machine.hostname || ''}` : '');
  const [port, setPort] = useState(machine?.port ? String(machine.port) : '');
  const [identityFile, setIdentityFile] = useState(machine?.identityFile || '');
  const [alias, setAlias] = useState(machine?.alias || '');
  const [syncSettings, setSyncSettings] = useState(machine?.syncSettings ?? true);
  const [forwardGitHub, setForwardGitHub] = useState(machine?.forwardGitHubCredentials ?? false);
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [result, setResult] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const nameTaken = existingNames.includes(displayName.trim().toLowerCase());
  const portNum = port.trim() ? Number(port) : undefined;
  const portInvalid = port.trim() !== '' && (!Number.isInteger(portNum) || (portNum as number) < 1 || (portNum as number) > 65535);
  const valid = !!displayName.trim() && !nameTaken && (!!host.trim() || !!alias.trim()) && !portInvalid;

  const draft = (): MachineDraft => {
    const { username, hostname } = parseHost(host);
    return {
      displayName: displayName.trim(),
      hostname,
      username,
      port: portNum,
      identityFile: identityFile.trim() || undefined,
      alias: alias.trim() || undefined,
      syncSettings,
      forwardGitHubCredentials: forwardGitHub,
    };
  };

  const test = async () => {
    setBusy('test');
    setError(null);
    setResult(null);
    try {
      setResult(await testMachine(draft()));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    setBusy('save');
    setError(null);
    try {
      if (machine) await updateMachine(machine.id, draft());
      else await addMachine(draft());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(null);
    }
  };

  const testError = result?.error;

  return (
    <div className={`${card} mb-2 p-4`}>
      <div className="flex items-center gap-2">
        <span className="flex-1 text-[13.5px] font-semibold text-fg">{machine ? `Edit ${machine.displayName}` : 'Add SSH connection manually'}</span>
        <button className="w-7 h-7 flex items-center justify-center rounded-md text-fg-4 hover:text-fg hover:bg-claude-surface-hover" onClick={onClose} title="Close">
          <X size={14} />
        </button>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-3">
        <Field label="Display name" required error={nameTaken ? 'Another machine already uses this name.' : undefined}>
          <input className={inputClass} value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="M" autoFocus />
        </Field>
        <Field label="Hostname">
          <input className={`${inputClass} font-mono`} value={host} onChange={(e) => setHost(e.target.value)} placeholder="host.com or user@host.com" />
        </Field>
        <Field label="SSH port" error={portInvalid ? 'Port must be 1–65535.' : undefined}>
          <input className={`${inputClass} font-mono`} value={port} onChange={(e) => setPort(e.target.value)} placeholder="22" inputMode="numeric" />
        </Field>
        <Field label="Alias" hint="~/.ssh/config Host, if any">
          <input className={`${inputClass} font-mono`} value={alias} onChange={(e) => setAlias(e.target.value)} placeholder="my-server" />
        </Field>
        <div className="col-span-2">
          <Field label="Identity file" hint="Optional. Leave blank to use ssh-agent / your ssh config.">
            <input className={`${inputClass} font-mono`} value={identityFile} onChange={(e) => setIdentityFile(e.target.value)} placeholder="~/.ssh/id_ed25519" />
          </Field>
        </div>
      </div>
      <div className="mt-3 flex flex-col gap-2">
        <Toggle checked={syncSettings} onChange={setSyncSettings} label="Sync settings" hint="Copy ~/.claude settings to the machine before the first chat." />
        <Toggle checked={forwardGitHub} onChange={setForwardGitHub} label="Forward GitHub credentials" hint="Lets chats on this machine push and open PRs as you. Off by default." />
      </div>

      {result && !testError && (
        <div className="mt-3 flex items-center gap-3 text-[12px] text-fg-3">
          <span className="flex items-center gap-1 text-diff-add-text"><Check size={12} /> Reachable</span>
          {result.homeDir && <span className="font-mono text-fg-5">{result.homeDir}</span>}
          {result.claudeInstalled !== undefined && <span>claude {result.claudeInstalled ? '✓' : '—'}</span>}
          {result.codexInstalled !== undefined && <span>codex {result.codexInstalled ? '✓' : '—'}</span>}
        </div>
      )}
      {(testError || error) && <div className="mt-3 font-mono text-[11.5px] text-diff-del-text break-words">{testError || error}</div>}
      {machine && needsPassphrase(testError) && <PassphrasePrompt machineId={machine.id} onDone={() => void test()} />}
      {!machine && needsPassphrase(testError) && (
        <div className="mt-2 text-[12px] text-fg-4">Save the machine, then enter the key passphrase from its row.</div>
      )}

      <div className="mt-4 flex items-center gap-2">
        <button className={`${btnSecondary} mr-auto`} disabled={!valid || !!busy} onClick={test}>
          {busy === 'test' ? <Loader2 size={13} className="animate-spin" /> : 'Test connection'}
        </button>
        <button className={btnGhost} onClick={onClose}>Cancel</button>
        <button className={btnPrimary} disabled={!valid || !!busy} onClick={save}>
          {busy === 'save' ? <Loader2 size={13} className="animate-spin" /> : machine ? 'Save' : 'Add machine'}
        </button>
      </div>
    </div>
  );
}

function Field({ label, hint, error, required, children }: { label: string; hint?: string; error?: string; required?: boolean; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block mb-1 text-[12px] text-fg-3">
        {label}{required && <span className="text-fg-5"> *</span>}
      </span>
      {children}
      {error ? <span className="block mt-1 text-[11.5px] text-diff-del-text">{error}</span>
        : hint ? <span className="block mt-1 text-[11.5px] text-fg-5">{hint}</span> : null}
    </label>
  );
}

function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <button type="button" onClick={() => onChange(!checked)} className="flex items-start gap-3 text-left">
      <span className={`mt-0.5 w-7 h-4 flex-shrink-0 rounded-full p-0.5 transition-colors ${checked ? 'bg-accent' : 'bg-ink-4'}`}>
        <span className={`block w-3 h-3 rounded-full bg-white transition-transform ${checked ? 'translate-x-3' : ''}`} />
      </span>
      <span>
        <span className="block text-[13px] text-fg-2">{label}</span>
        {hint && <span className="block text-[11.5px] text-fg-5">{hint}</span>}
      </span>
    </button>
  );
}

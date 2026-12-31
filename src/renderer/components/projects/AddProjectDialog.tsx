import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft, ChevronRight, Folder, GitBranch, HardDrive, Laptop, Loader2, Plus, RefreshCw, Server,
} from 'lucide-react';
import type { Machine, Project, RemoteDirEntry } from '../../../shared/types/workspace';
import {
  useWorkspaceStore, isRemoteMachine, machineState, machineTarget, ADD_MACHINE_FOCUS, type BrowseResult,
} from '../../stores/workspace.store';
import { normalizeGitHubRepo } from '../../../shared/utils/agentrun-project';
import { inputClass, DialogShell, ConnectionDot, connectionLabel, btnPrimary, btnGhost, btnSecondary } from './workspace-ui';

type Step = 'type' | 'machine' | 'browse' | 'repo';

/**
 * Codex "Create project → Project type": Local (native folder picker) or
 * Remote (choose an SSH folder or an AgentRun repository).
 */
export default function AddProjectDialog() {
  const options = useWorkspaceStore((s) => s.addProjectDialog);
  if (!options) return null;
  return <AddProjectDialogInner key={JSON.stringify(options)} />;
}

function AddProjectDialogInner() {
  const options = useWorkspaceStore((s) => s.addProjectDialog) || {};
  const close = useWorkspaceStore((s) => s.closeAddProject);
  const snapshot = useWorkspaceStore((s) => s.snapshot);
  const pickLocalProject = useWorkspaceStore((s) => s.pickLocalProject);
  const addProject = useWorkspaceStore((s) => s.addProject);
  const browse = useWorkspaceStore((s) => s.browse);
  const connectMachine = useWorkspaceStore((s) => s.connectMachine);
  const editConnection = useWorkspaceStore((s) => s.editConnection);
  const requestChat = useWorkspaceStore((s) => s.requestChat);

  const remoteMachines = useMemo(() => (snapshot?.machines ?? []).filter(isRemoteMachine), [snapshot]);

  const [step, setStep] = useState<Step>(options.machineId?.startsWith('agentrun:') ? 'repo'
    : options.machineId ? 'browse' : options.remote ? 'machine' : 'type');
  const [repoInput, setRepoInput] = useState('');
  const repo = normalizeGitHubRepo(repoInput.trim());
  const [machineId, setMachineId] = useState<string | null>(options.machineId ?? null);
  const [listing, setListing] = useState<BrowseResult | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const machine = remoteMachines.find((m) => m.id === machineId);

  const finish = useCallback(async (project: Project) => {
    close();
    if (options.thenCreateChat) {
      try { await requestChat(project); } catch (err) { console.error('[AddProject] chat create failed', err); }
    }
  }, [close, requestChat, options.thenCreateChat]);

  const chooseLocal = async () => {
    setBusy(true);
    setError(null);
    try {
      const project = await pickLocalProject();
      if (project) await finish(project);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const load = useCallback(async (path?: string) => {
    if (!machineId) return;
    setBusy(true);
    setError(null);
    setSelected(null);
    try {
      setListing(await browse(machineId, path));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [browse, machineId]);

  useEffect(() => {
    if (step === 'browse' && machineId && !listing) void load();
  }, [step, machineId, listing, load]);

  const useFolder = async () => {
    if (!machineId || !listing) return;
    const path = selected || listing.path;
    setBusy(true);
    setError(null);
    try {
      const project = await addProject({ machineId, path });
      await finish(project);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  const addRepo = async () => {
    if (!machineId || !repo || busy) return;
    setBusy(true);
    setError(null);
    try {
      await finish(await addProject({ machineId, repo }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  const title = step === 'type' ? 'Create project' : step === 'machine' ? 'Choose a machine' : machine?.displayName || 'Choose a folder';
  const subtitle = step === 'type' ? 'Project type' : step === 'machine' ? 'Choose an SSH or AgentRun machine.'
    : step === 'repo' ? 'Add a repository that this server can access through its GitHub App.' : 'Choose a folder on this machine.';

  const back = step !== 'type' && (
    <button
      className={`${btnGhost} mr-auto flex items-center gap-1.5`}
      onClick={() => {
        setError(null);
        if (step === 'browse' || step === 'repo') { setListing(null); setRepoInput(''); setStep('machine'); } else setStep('type');
      }}
    >
      <ArrowLeft size={13} /> Back
    </button>
  );

  return (
    <DialogShell
      title={title}
      subtitle={subtitle}
      onClose={close}
      width={step === 'browse' ? 600 : 520}
      footer={
        <>
          {back}
          <button className={btnGhost} onClick={close}>Cancel</button>
          {step === 'repo' && (
            <button className={btnPrimary} disabled={!repo || busy} onClick={addRepo}>Add project</button>
          )}
          {step === 'browse' && (
            <button className={btnPrimary} disabled={!listing || busy} onClick={useFolder}>
              Use folder
            </button>
          )}
        </>
      }
    >
      {step === 'type' && (
        <div className="grid grid-cols-2 gap-2.5">
          <TypeCard
            icon={<Laptop size={18} />}
            title="Local"
            body="Edit, run, and test files on your computer"
            busy={busy}
            onClick={chooseLocal}
          />
          <TypeCard
            icon={<Server size={18} />}
            title="Remote"
            body="Use an SSH folder or an AgentRun repository"
            onClick={() => { setError(null); setStep('machine'); }}
          />
        </div>
      )}

      {step === 'machine' && (
        <div className="flex flex-col gap-1">
          {remoteMachines.length === 0 && (
            <div className="px-3 py-4 rounded-lg bg-ink-1 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.07)] text-[13px] text-fg-3">
              No machines yet. Add an SSH or AgentRun connection.
            </div>
          )}
          {remoteMachines.map((m) => (
            <MachineRow
              key={m.id}
              machine={m}
              state={machineState(snapshot, m.id)}
              onChoose={() => { setMachineId(m.id); setListing(null); setStep(m.kind === 'agentrun' ? 'repo' : 'browse'); }}
              onReconnect={() => void connectMachine(m.id).catch((e) => setError(String(e?.message || e)))}
            />
          ))}
          <button
            onClick={() => { close(); editConnection(ADD_MACHINE_FOCUS); }}
            className="mt-1 h-9 px-3 flex items-center gap-2 rounded-lg text-[13px] text-fg-3 hover:text-fg hover:bg-claude-surface-hover"
          >
            <Plus size={14} /> Add a machine…
          </button>
        </div>
      )}

      {step === 'repo' && (
        <label className="block text-[12px] text-fg-3">
          GitHub repository
          <input
            className={`${inputClass} mt-1`}
            autoFocus
            placeholder="owner/name"
            value={repoInput}
            onChange={(e) => { setRepoInput(e.target.value); setError(null); }}
            onKeyDown={(e) => { if (e.key === 'Enter') void addRepo(); }}
          />
          {repoInput && !repo && <span className="block mt-1 text-diff-del-text">Enter the owner and repository name, for example acme/widget.</span>}
        </label>
      )}

      {step === 'browse' && (
        <FolderBrowser
          listing={listing}
          busy={busy}
          selected={selected}
          onSelect={setSelected}
          onOpen={(p) => void load(p)}
          onRefresh={() => void load(listing?.path)}
        />
      )}

      {error && (
        <div className="mt-3 px-3 py-2 rounded-lg text-[12px] text-diff-del-text bg-[rgba(248,81,73,0.09)] break-words">
          {error}
        </div>
      )}
    </DialogShell>
  );
}

function TypeCard({ icon, title, body, onClick, busy }: { icon: React.ReactNode; title: string; body: string; onClick: () => void; busy?: boolean }) {
  return (
    <button
      onClick={onClick}
      disabled={busy}
      className="group p-4 rounded-lg text-left bg-ink-1 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.08)] hover:bg-claude-surface-hover hover:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.16)] transition-colors disabled:opacity-60"
    >
      <div className="w-8 h-8 mb-3 flex items-center justify-center rounded-md bg-ink-4 text-fg-2">
        {busy ? <Loader2 size={16} className="animate-spin" /> : icon}
      </div>
      <div className="text-[13.5px] font-semibold text-fg">{title}</div>
      <div className="mt-0.5 text-[12px] leading-snug text-fg-4">{body}</div>
    </button>
  );
}

function MachineRow({ machine, state, onChoose, onReconnect }: {
  machine: Machine;
  state: ReturnType<typeof machineState>;
  onChoose: () => void;
  onReconnect: () => void;
}) {
  const canRetry = state === 'error' || state === 'disconnected';
  return (
    <div className="group h-11 px-3 flex items-center gap-3 rounded-lg hover:bg-claude-surface-hover transition-colors">
      <HardDrive size={15} className="flex-shrink-0 text-fg-4" />
      <button onClick={onChoose} className="flex-1 min-w-0 flex flex-col items-start text-left">
        <span className="text-[13px] text-fg truncate max-w-full">{machine.displayName}</span>
        <span className="font-mono text-[11px] text-fg-5 truncate max-w-full">{machine.kind === 'agentrun' ? 'AgentRun · ' : 'SSH · '}{machineTarget(machine)}</span>
      </button>
      <span className="flex items-center gap-1.5 text-[11.5px] text-fg-4" title={machine.lastError || undefined}>
        <ConnectionDot state={state} />
        {connectionLabel(state)}
      </span>
      {canRetry && (
        <button className={`${btnSecondary} !h-7 !px-2.5 text-[12px]`} onClick={onReconnect}>Reconnect</button>
      )}
      <button onClick={onChoose} className="text-fg-4 hover:text-fg" aria-label={`Choose ${machine.displayName}`}>
        <ChevronRight size={15} />
      </button>
    </div>
  );
}

function FolderBrowser({ listing, busy, selected, onSelect, onOpen, onRefresh }: {
  listing: BrowseResult | null;
  busy: boolean;
  selected: string | null;
  onSelect: (p: string | null) => void;
  onOpen: (p: string) => void;
  onRefresh: () => void;
}) {
  const crumbs = useMemo(() => {
    if (!listing) return [];
    const parts = listing.path.split('/').filter(Boolean);
    const out = [{ label: '/', path: '/' }];
    parts.forEach((part, i) => out.push({ label: part, path: '/' + parts.slice(0, i + 1).join('/') }));
    return out;
  }, [listing]);
  const dirs: RemoteDirEntry[] = (listing?.entries ?? [])
    .filter((e) => e.isDirectory && !e.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1 min-h-[28px]">
        <div className="flex-1 min-w-0 flex items-center flex-wrap gap-0.5 font-mono text-[12px]">
          {crumbs.map((c, i) => (
            <React.Fragment key={c.path}>
              {i > 1 && <ChevronRight size={11} className="text-fg-5" />}
              <button
                onClick={() => onOpen(c.path)}
                className={`px-1.5 h-6 rounded-sm hover:bg-claude-surface-hover ${i === crumbs.length - 1 ? 'text-fg' : 'text-fg-4 hover:text-fg-2'}`}
              >
                {c.label}
              </button>
            </React.Fragment>
          ))}
        </div>
        <button onClick={onRefresh} className="w-7 h-7 flex items-center justify-center rounded-md text-fg-4 hover:text-fg hover:bg-claude-surface-hover" title="Refresh">
          <RefreshCw size={13} className={busy ? 'animate-spin' : ''} />
        </button>
      </div>
      <div className="h-[320px] overflow-y-auto rounded-lg bg-ink-1 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.07)] p-1">
        {!listing && busy && (
          <div className="h-full flex items-center justify-center gap-2 text-[12px] text-fg-4">
            <Loader2 size={13} className="animate-spin" /> Connecting…
          </div>
        )}
        {listing?.parent && (
          <button
            onClick={() => listing.parent && onOpen(listing.parent)}
            className="w-full h-8 px-2.5 flex items-center gap-2 rounded-md text-[13px] text-fg-4 hover:bg-claude-surface-hover"
          >
            <Folder size={14} /> ..
          </button>
        )}
        {dirs.map((d) => (
          <button
            key={d.path}
            onClick={() => onSelect(selected === d.path ? null : d.path)}
            onDoubleClick={() => onOpen(d.path)}
            className={`w-full h-8 px-2.5 flex items-center gap-2 rounded-md text-[13px] text-left transition-colors ${
              selected === d.path ? 'bg-[rgb(var(--accent-rgb)/0.13)] text-fg shadow-[inset_0_0_0_1px_rgb(var(--accent-rgb)/0.35)]' : 'text-fg-2 hover:bg-claude-surface-hover'
            }`}
          >
            <Folder size={14} className="flex-shrink-0 text-fg-4" />
            <span className="flex-1 min-w-0 truncate">{d.name}</span>
            {d.isGitRepo && (
              <span className="flex items-center gap-1 px-1.5 h-[18px] rounded-sm font-mono text-[10px] uppercase text-fg-3 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.16)]">
                <GitBranch size={10} /> git
              </span>
            )}
            <ChevronRight
              size={13}
              className="text-fg-5 hover:text-fg"
              onClick={(e) => { e.stopPropagation(); onOpen(d.path); }}
            />
          </button>
        ))}
        {listing && dirs.length === 0 && (
          <div className="h-16 flex items-center justify-center text-[12px] text-fg-5">No folders here</div>
        )}
      </div>
      <div className="font-mono text-[11px] text-fg-5 truncate">
        {listing ? `Will add: ${selected || listing.path}` : ''}
      </div>
    </div>
  );
}

import React, { useEffect, useMemo, useState } from 'react';
import { Folder, Loader2, Plus } from 'lucide-react';
import { useWorkspaceStore, machineState, isRemoteMachine } from '../../stores/workspace.store';
import type { Project } from '../../../shared/types/workspace';
import AgentRunChatDialog from './AgentRunChatDialog';
import AgentRunPicker from './AgentRunPicker';
import AddProjectDialog from './AddProjectDialog';
import { ConnectionDot, DialogShell, inputClass } from './workspace-ui';

/** App-level mount point for the workspace dialogs (Add project, ⌘N project picker). */
export default function WorkspaceDialogs() {
  useEffect(() => { useWorkspaceStore.getState().init(); }, []);
  const agentRunChat = useWorkspaceStore((s) => s.agentRunChat);
  const pickerOpen = useWorkspaceStore((s) => s.projectPickerOpen);
  return (
    <>
      <AddProjectDialog />
      {pickerOpen && <ProjectPicker />}
      {agentRunChat && (agentRunChat.existing
        ? <AgentRunPicker key={agentRunChat.machine.id} machine={agentRunChat.machine} />
        : <AgentRunChatDialog key={agentRunChat.project?.id ?? agentRunChat.machine.id} {...agentRunChat} />)}
    </>
  );
}

/** ⌘N with no current project: choose where the new chat goes. */
function ProjectPicker() {
  const snapshot = useWorkspaceStore((s) => s.snapshot);
  const setOpen = useWorkspaceStore((s) => s.setProjectPickerOpen);
  const openAddProject = useWorkspaceStore((s) => s.openAddProject);
  const requestChat = useWorkspaceStore((s) => s.requestChat);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const machines = useMemo(() => new Map((snapshot?.machines ?? []).map((m) => [m.id, m])), [snapshot]);
  const projects = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (snapshot?.projects ?? [])
      .filter((p) => !p.hidden && !p.missing)
      .filter((p) => !q || p.name.toLowerCase().includes(q) || (p.repo ?? p.path).toLowerCase().includes(q))
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || (b.lastOpenedAt || b.updatedAt) - (a.lastOpenedAt || a.updatedAt));
  }, [snapshot, query]);

  const choose = async (project: Project) => {
    setBusyId(project.id);
    setError(null);
    try {
      await requestChat(project);
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusyId(null);
    }
  };

  return (
    <DialogShell title="New chat" subtitle="Choose a project for this chat." onClose={() => setOpen(false)} width={460}>
      <input
        autoFocus
        value={query}
        placeholder="Search projects"
        className={inputClass}
        onChange={(e) => { setQuery(e.target.value); setIndex(0); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setIndex((i) => Math.min(i + 1, projects.length - 1)); }
          if (e.key === 'ArrowUp') { e.preventDefault(); setIndex((i) => Math.max(i - 1, 0)); }
          if (e.key === 'Enter' && projects[index]) void choose(projects[index]);
        }}
      />
      <div className="mt-2 max-h-[320px] overflow-y-auto flex flex-col gap-px">
        {projects.map((p, i) => {
          const m = machines.get(p.machineId);
          return (
            <button
              key={p.id}
              onMouseEnter={() => setIndex(i)}
              onClick={() => void choose(p)}
              className={`h-8 px-2.5 flex items-center gap-2 rounded-md text-[13px] text-left ${i === index ? 'bg-claude-surface-hover text-fg' : 'text-fg-2'}`}
            >
              {busyId === p.id ? <Loader2 size={14} className="animate-spin text-fg-4" /> : <Folder size={14} className="text-fg-4" />}
              <span className="flex-1 min-w-0 truncate">{p.name}</span>
              {isRemoteMachine(m) && (
                <span className="flex items-center gap-1.5 text-[12px] text-fg-5">
                  {m?.displayName}
                  <ConnectionDot state={machineState(snapshot, p.machineId)} />
                </span>
              )}
            </button>
          );
        })}
        <button
          onClick={() => openAddProject({ thenCreateChat: true })}
          className="h-8 px-2.5 flex items-center gap-2 rounded-md text-[13px] text-fg-3 hover:text-fg hover:bg-claude-surface-hover"
        >
          <Plus size={14} /> Add new project…
        </button>
      </div>
      {error && <div className="mt-2 px-3 py-2 rounded-lg text-[12px] text-diff-del-text bg-[rgba(248,81,73,0.09)]">{error}</div>}
    </DialogShell>
  );
}

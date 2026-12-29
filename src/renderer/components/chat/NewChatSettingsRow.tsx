import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, FolderGit2, GitBranch, Loader2, Monitor, MoreHorizontal, Server, Split } from 'lucide-react';
import type { ChatBranchList } from '../../../shared/types/workspace';
import { useSessionStore } from '../../stores/session.store';
import { useChatDraftStore } from '../../stores/chat-draft.store';
import { useWorkspaceStore, isRemoteMachine, machineState, projectForSession } from '../../stores/workspace.store';
import { hasStartedSdkSession } from '../../../shared/utils/sdk-session';
import { AnchoredPopover, ConnectionDot } from '../projects/workspace-ui';

/**
 * Codex-style strip above a fresh project chat's composer: machine · project · "…".
 * The "…" opens Additional settings — New worktree + Branch. With New worktree on,
 * the first send creates the worktree (session.store ensureDraftWorktree) before the turn.
 * Hidden once the chat has messages, and for Captains.
 */
const cleanIpcError = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

export default function NewChatSettingsRow({ sessionId }: { sessionId: string }) {
  const session = useSessionStore((s) => s.sessions.find((x) => x.id === sessionId));
  const messages = useSessionStore((s) => s.messages[sessionId]);
  const isStreaming = useSessionStore((s) => Boolean(s.isStreaming[sessionId]));
  const snapshot = useWorkspaceStore((s) => s.snapshot);
  const updateProject = useWorkspaceStore((s) => s.updateProject);
  const draft = useChatDraftStore((s) => s.drafts[sessionId]);
  const preparing = useChatDraftStore((s) => Boolean(s.preparing[sessionId]));
  const error = useChatDraftStore((s) => s.errors[sessionId]);
  const setDraft = useChatDraftStore((s) => s.setDraft);
  const setError = useChatDraftStore((s) => s.setError);
  const clearDraft = useChatDraftStore((s) => s.clearDraft);
  const moreRef = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<'closed' | 'settings' | 'branches'>('closed');
  const [branches, setBranches] = useState<ChatBranchList | null>(null);
  const [branchError, setBranchError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  useEffect(() => { useWorkspaceStore.getState().init(); }, []);

  const project = useMemo(
    () => (session && snapshot ? projectForSession(session, snapshot) : undefined),
    [session, snapshot],
  );
  const machine = project ? snapshot?.machines.find((m) => m.id === project.machineId) : undefined;

  const agentRun = !!session?.agentrunConfig || !!project?.repo;
  const fresh = Boolean(
    session
      && project
      && session.role !== 'captain'
      && !hasStartedSdkSession(session.sdkSessionId)
      // A brand-new chat has never been loaded (messages undefined) and has no recorded activity.
      && !session.lastActivityAt
      && (messages?.length ?? 0) === 0
      && !isStreaming,
  );

  // Seed the draft from the project's remembered run mode.
  useEffect(() => {
    if (!agentRun && fresh && project && !draft && !session?.isWorktree) {
      setDraft(sessionId, { worktree: project.runMode === 'worktree' });
    }
  }, [agentRun, fresh, project, draft, session?.isWorktree, sessionId, setDraft]);

  // Once the chat is no longer fresh (history loaded, first turn sent), a
  // leftover draft would make the next send try to create a worktree.
  useEffect(() => {
    if ((!fresh || agentRun) && draft) clearDraft(sessionId);
  }, [agentRun, fresh, draft, clearDraft, sessionId]);

  // Branch list, loaded when the settings menu first opens.
  useEffect(() => {
    if (agentRun || menu === 'closed' || branches) return;
    let cancelled = false;
    window.electronAPI.workspace.listChatBranches(sessionId)
      .then((list) => { if (!cancelled) setBranches(list); })
      .catch((e) => { if (!cancelled) setBranchError(cleanIpcError(e)); });
    return () => { cancelled = true; };
  }, [agentRun, menu, branches, sessionId]);

  const config = session?.agentrunConfig;
  if (config && !config.runId && !isStreaming && !messages?.length) {
    return (
      <div className="mx-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-t-[10px] bg-ink-1 px-3 py-2 text-[12px] text-fg-3" data-new-chat-settings>
        <span className="flex min-w-0 items-center gap-1.5" title={config.serverUrl}>
          <Server size={13} />
          <span className="truncate">{machine?.displayName || config.serverUrl}</span>
        </span>
        {config.repo && <span className="truncate">{config.repo}</span>}
        <span className="truncate">{config.harness} · {config.model}</span>
        <span className="break-words text-fg">{config.payer || 'Unknown payer. Open New Chat to review billing.'}</span>
      </div>
    );
  }
  if (!fresh || !session || !project) return null;

  const remote = isRemoteMachine(machine) || project.machineId !== 'local';
  const machineName = machine?.displayName || (remote ? project.machineId.replace(/^ssh-(discovered|managed):/, '') : 'This Mac');
  const already = Boolean(session.isWorktree);
  const worktreeOn = already || Boolean(draft?.worktree);
  const current = branches?.current || session.branch;
  const shownBranch = already ? session.branch : worktreeOn ? (draft?.baseBranch || current) : current;

  const toggleWorktree = () => {
    if (already || preparing) return;
    const next = !worktreeOn;
    setDraft(sessionId, { worktree: next });
    void updateProject(project.id, { runMode: next ? 'worktree' : 'local' }).catch(() => { /* remembered next time */ });
  };

  const close = () => { setMenu('closed'); setFilter(''); };
  const visibleBranches = (branches?.branches || []).filter((b) => !filter || b.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div className="mx-3 -mb-px" data-new-chat-settings>
      <div className="flex items-center gap-1 rounded-t-[10px] bg-[#161616] px-2 pt-1 pb-1.5 text-[12px] text-fg-3 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.06),inset_1px_0_0_0_rgba(255,255,255,0.06),inset_-1px_0_0_0_rgba(255,255,255,0.06)]">
        <span className="flex h-6 items-center gap-1.5 rounded-md px-1.5" title={remote ? `Runs on ${machineName}` : 'Runs on this Mac'}>
          {remote ? <Server size={12.5} className="text-fg-4" /> : <Monitor size={12.5} className="text-fg-4" />}
          <span className="truncate">{machineName}</span>
          {remote && machine && <ConnectionDot state={machineState(snapshot, machine.id)} size={5} />}
        </span>
        <span className="flex h-6 min-w-0 items-center gap-1.5 rounded-md px-1.5" title={project.repo ?? project.path}>
          <FolderGit2 size={12.5} className="text-fg-4" />
          <span className="truncate">{project.name}</span>
        </span>
        {!agentRun && <button
          ref={moreRef}
          type="button"
          onClick={() => setMenu(menu === 'closed' ? 'settings' : 'closed')}
          className={`flex h-6 w-6 items-center justify-center rounded-md text-fg-3 hover:bg-white/[0.06] hover:text-fg ${menu !== 'closed' ? 'bg-white/[0.06] text-fg' : ''}`}
          title="Additional settings"
          data-new-chat-settings-more
        >
          <MoreHorizontal size={14} />
        </button>}
        {!agentRun && worktreeOn && (
          <span className="flex h-6 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-fg-4" data-new-chat-worktree-chip>
            <Split size={12} />
            <span className="truncate">{preparing ? 'Creating worktree…' : `Worktree from ${shownBranch || 'HEAD'}`}</span>
            {preparing && <Loader2 size={11} className="animate-spin" />}
          </span>
        )}
      </div>
      {error && (
        <div className="flex items-start gap-2 bg-[#161616] px-3 pb-1.5 text-[11.5px] text-diff-del-text">
          <span className="flex-1">{error}</span>
          <button type="button" className="text-fg-5 hover:text-fg-2" onClick={() => setError(sessionId, undefined)}>Dismiss</button>
        </div>
      )}

      {!agentRun && menu !== 'closed' && (
        <AnchoredPopover key={menu} anchor={moreRef.current} onClose={close} align="left" prefer="above" width={280}>
          {menu === 'settings' ? (
            <div className="py-1" data-new-chat-settings-menu>
              <div className="px-2.5 pb-1 pt-0.5 text-[11.5px] text-fg-4">Additional settings</div>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={worktreeOn}
                disabled={already || preparing}
                onClick={toggleWorktree}
                className="build-composer-menu-item"
                title={already ? 'This chat already runs in its own worktree' : 'Create a Git worktree on a new build/ branch before the first message'}
                data-new-chat-worktree-toggle
              >
                <span className="flex w-[14px] flex-shrink-0 items-center justify-center text-fg-4"><Split size={13} /></span>
                <span className="flex-1 text-left">New worktree</span>
                <span
                  className={`relative inline-flex h-[16px] w-[28px] flex-shrink-0 items-center rounded-full transition-colors ${worktreeOn ? 'bg-accent' : 'bg-white/[0.14]'}`}
                  aria-hidden
                >
                  <span className={`absolute h-[12px] w-[12px] rounded-full bg-white transition-transform ${worktreeOn ? 'translate-x-[14px]' : 'translate-x-[2px]'}`} />
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!worktreeOn || already}
                onClick={() => setMenu('branches')}
                className="build-composer-menu-item"
                title={worktreeOn ? 'Branch the worktree starts from' : 'Turn on New worktree to start from another branch; the project folder stays on its current branch'}
                data-new-chat-branch
              >
                <span className="flex w-[14px] flex-shrink-0 items-center justify-center text-fg-4"><GitBranch size={13} /></span>
                <span className="flex-shrink-0">Branch</span>
                <span className="min-w-0 flex-1 truncate text-right text-fg-4">{shownBranch || (branchError ? 'unavailable' : '…')}</span>
                {worktreeOn && !already && <ChevronRight size={13} className="flex-shrink-0 text-fg-5" />}
              </button>
              {!worktreeOn && (
                <div className="px-2.5 pb-1 pt-0.5 text-[11px] leading-snug text-fg-5">
                  Runs in the project folder on its current branch.
                </div>
              )}
            </div>
          ) : (
            <div className="flex max-h-[320px] flex-col py-1" data-new-chat-branch-menu>
              <div className="flex items-center gap-1 px-1.5 pb-1">
                <button type="button" onClick={() => setMenu('settings')} className="flex h-6 w-6 items-center justify-center rounded-md text-fg-4 hover:bg-white/[0.06] hover:text-fg" title="Back">
                  <ChevronLeft size={14} />
                </button>
                <input
                  autoFocus
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="Base branch…"
                  className="h-7 min-w-0 flex-1 rounded-md bg-white/[0.04] px-2 text-[12.5px] text-fg outline-none placeholder:text-fg-5"
                />
              </div>
              <div className="min-h-0 overflow-y-auto">
                {!branches && !branchError && <div className="px-3 py-1.5 text-[12px] text-fg-4">Loading branches…</div>}
                {branchError && <div className="px-3 py-1.5 text-[12px] text-diff-del-text">{branchError}</div>}
                {branches && visibleBranches.length === 0 && <div className="px-3 py-1.5 text-[12px] text-fg-4">No matching branches</div>}
                {visibleBranches.map((b) => {
                  const selected = b === (draft?.baseBranch || current);
                  return (
                    <button
                      key={b}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      onClick={() => { setDraft(sessionId, { baseBranch: b === current ? undefined : b }); setMenu('settings'); setFilter(''); }}
                      className={`build-composer-menu-item ${selected ? 'is-selected' : ''}`}
                    >
                      <span className="flex w-[14px] flex-shrink-0 items-center justify-center text-fg-4"><GitBranch size={12} /></span>
                      <span className="min-w-0 flex-1 truncate text-left">{b}</span>
                      {b === current && <span className="flex-shrink-0 text-[11px] text-fg-5">current</span>}
                      {selected && <Check size={13} className="flex-shrink-0 text-accent" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </AnchoredPopover>
      )}
    </div>
  );
}

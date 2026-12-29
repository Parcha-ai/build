import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { create } from 'zustand';
import { withMaterializedSession } from '../../stores/session.store';
import {
  GitBranch,
  GitCommit,
  GitMerge,
  ChevronDown,
  Clock,
  User,
  FileCode,
  RefreshCw,
  Upload,
  Download,
} from 'lucide-react';
import type { Session, Commit, Branch, FileChange, GitIdentity } from '../../../shared/types';
import { gitCapabilities } from '../../../shared/utils/session-backend';
import { OwnerGitControls } from './OwnerGitControls';

interface GitExplorerProps {
  session: Session;
}

// Sleep unmounts the panel. Keep unsent text and explicitly entered identity
// in this window only, isolated by chat and run. Never persist these values.
type GitDraft = GitIdentity & { message: string };
const emptyDraft: GitDraft = { name: '', email: '', message: '' };
const useGitDrafts = create<Record<string, GitDraft>>(() => ({}));

const field = 'min-w-0 rounded border border-line bg-ink-1 px-2 py-1.5 text-xs text-fg placeholder:text-fg-4';
const action = 'shrink-0 rounded border border-line px-2 py-1 text-xs text-fg-2 hover:bg-white/5 disabled:opacity-50';
const iconButton = 'w-7 h-7 flex items-center justify-center text-fg-4 hover:text-fg hover:bg-claude-surface-hover disabled:opacity-50';

// A staged deletion may coexist with an untracked file at the same path.
function gitFileKey(file: FileChange) {
  return JSON.stringify([file.path, !!file.untracked]);
}

export function selectedGitFile(files: FileChange[], selected?: FileChange) {
  if (!selected) return undefined;
  // The one remaining row can change kind when the user stages a new file.
  const samePath = files.filter(item => item.path === selected.path);
  return samePath.length === 1 ? samePath[0] : samePath.find(item => gitFileKey(item) === gitFileKey(selected));
}

export default function GitExplorer({ session }: GitExplorerProps) {
  return (
    <GitPanelErrorBoundary key={JSON.stringify([session.id, session.agentrunConfig?.runId])}>
      <GitExplorerContent session={session} />
    </GitPanelErrorBoundary>
  );
}

function GitExplorerContent({ session }: GitExplorerProps) {
  const { id } = session;
  const can = gitCapabilities(session);
  const sandbox = !!session.agentrunConfig;
  const running = sandbox || session.status === 'running';
  const [activeTab, setActiveTab] = useState<'history' | 'branches' | 'changes'>(can.stage ? 'changes' : 'history');
  const [selectedCommit, setSelectedCommit] = useState<string | null>(null);
  const [selection, setSelection] = useState<FileChange>();
  const draftKey = JSON.stringify([id, session.agentrunConfig?.runId]);
  const { name, email, message } = useGitDrafts(state => state[draftKey] ?? emptyDraft);
  const updateDraft = (change: Partial<GitDraft>) => useGitDrafts.setState(state => ({
    [draftKey]: { ...(state[draftKey] ?? emptyDraft), ...change },
  }));
  const [newBranch, setNewBranch] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const client = useQueryClient();
  const key = ['git', id, session.agentrunConfig?.runId ?? ''];
  // Only the sandbox state probe should poll. Even a read-only Git command
  // counts as activity and would keep an idle run alive.
  const opts = sandbox ? { refetchOnWindowFocus: false, refetchOnReconnect: false, retry: false } : {};
  const statusQuery = useQuery({
    ...opts, queryKey: [...key, 'status'],
    queryFn: () => withMaterializedSession(id, () => window.electronAPI.git.getStatus(id)),
    enabled: running,
    refetchInterval: sandbox ? false : 5000,
  });
  const status = statusQuery.data;
  const files: FileChange[] = Array.isArray(status?.files) ? status.files : [];
  const file = selectedGitFile(files, selection);
  const history = running && can.history && activeTab === 'history';
  const branches = running && can.branches && activeTab === 'branches';
  const changes = running && can.changes && activeTab === 'changes';
  const logQuery = useQuery({
    ...opts, queryKey: [...key, 'log'],
    queryFn: () => withMaterializedSession(id, () => window.electronAPI.git.getLog(id, 100)),
    enabled: history,
  });
  const branchQuery = useQuery({
    ...opts, queryKey: [...key, 'branches'],
    queryFn: () => withMaterializedSession(id, () => window.electronAPI.git.getBranches(id)),
    enabled: branches,
  });
  const identity = useQuery({
    ...opts, queryKey: [...key, 'identity'],
    queryFn: () => window.electronAPI.git.getIdentity(id),
    enabled: changes && can.stage,
  });
  const hash = history ? selectedCommit ?? undefined : undefined;
  const selectedFile = changes ? file : undefined;
  const showDiff = !!hash || (changes && (sandbox ? !!selectedFile : !!files.length));
  const diffQuery = useQuery({
    ...opts, queryKey: [...key, 'diff', hash, selectedFile],
    queryFn: () => withMaterializedSession(id, () => window.electronAPI.git.getDiff(id, hash, selectedFile)),
    enabled: showDiff,
  });
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const perform = async (task: () => Promise<unknown>, onSuccess?: () => void) => {
    if (busy) return;
    setBusy(true);
    setFailure('');
    try {
      await task();
      onSuccess?.();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      await refresh();
      setBusy(false);
    }
  };

  if (!running) {
    return (
      <div className="h-full flex items-center justify-center bg-ink-1 text-fg-4 text-[13px]">
        <p>Start the session to view git</p>
      </div>
    );
  }

  const error = statusQuery.error || (history && logQuery.error) || (branches && branchQuery.error)
    || (changes && identity.error) || (showDiff && diffQuery.error);
  const diff = showDiff && !diffQuery.error && (
    diffQuery.isLoading ? <p className="p-2 text-xs text-fg-4">Loading diff…</p>
      : <DiffPreview key={hash ?? (file && gitFileKey(file))} text={diffQuery.data || ''} />
  );
  const validIdentity = !!identity.data || (identity.data === null && !!name.trim() && !!email.trim());

  return (
    <div className="h-full overflow-y-auto bg-ink-1">
      <div className="h-11 flex items-center justify-between px-3 border-b border-line">
        <div className="flex items-center gap-2 min-w-0">
          <GitBranch size={14} className="text-fg-4 flex-shrink-0" />
          <span className="font-mono text-[12px] text-fg-2 truncate">{status?.current || (sandbox ? 'HEAD' : session.branch)}</span>
          {(status?.ahead ?? 0) > 0 && <span className="font-mono text-[11px] text-diff-add">↑{status?.ahead}</span>}
          {(status?.behind ?? 0) > 0 && <span className="font-mono text-[11px] text-amber">↓{status?.behind}</span>}
        </div>
        <div className="flex items-center gap-1">
          {can.sync && (
            <>
              <button disabled={busy} onClick={() => perform(() => withMaterializedSession(id, () => window.electronAPI.git.pull(id)))} className={iconButton} title="Pull">
                <Download size={14} />
              </button>
              <button disabled={busy} onClick={() => perform(() => withMaterializedSession(id, () => window.electronAPI.git.push(id)))} className={iconButton} title="Push">
                <Upload size={14} />
              </button>
            </>
          )}
          <button disabled={busy} onClick={() => { setFailure(''); void refresh(); }} className={iconButton} title="Refresh">
            <RefreshCw size={14} className={statusQuery.isFetching ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>
      {can.ownerSync ? (
        <OwnerGitControls sessionId={id} queryKey={key} busy={busy} setBusy={setBusy} refresh={refresh} />
      ) : !can.sync && (
        <p className="px-3 py-2 text-xs text-fg-4 border-b border-line">
          {sandbox ? 'Pull and push are unavailable. This run has no protected GitHub credential.'
            : 'Only the current branch is available over SSH.'}
        </p>
      )}
      {(failure || error) && <p role="alert" className="p-3 break-words text-xs text-diff-del-text">{failure || (error && error.message)}</p>}
      {(can.history || can.branches || can.changes) && (
        <div className="flex flex-wrap items-center gap-1 px-2 py-1.5 border-b border-line">
          {can.history && <TabButton active={history} onClick={() => setActiveTab('history')} icon={<GitCommit size={14} />} label="History" />}
          {can.branches && <TabButton active={branches} onClick={() => setActiveTab('branches')} icon={<GitMerge size={14} />} label="Branches" />}
          {can.changes && <TabButton active={changes} onClick={() => setActiveTab('changes')} icon={<FileCode size={14} />} label={files.length ? `Changes (${files.length})` : 'Changes'} />}
        </div>
      )}
      {history && (
        <CommitHistory
          commits={Array.isArray(logQuery.data) ? logQuery.data : []}
          isLoading={logQuery.isLoading}
          selectedCommit={selectedCommit}
          onSelectCommit={setSelectedCommit}
          diff={diff}
        />
      )}
      <fieldset disabled={busy} className="min-w-0">
        {branches && (
          <>
            {can.createBranch && (
              <form className="flex gap-2 p-2" onSubmit={event => {
                event.preventDefault();
                void perform(() => window.electronAPI.git.createBranch(id, newBranch.trim()), () => setNewBranch(''));
              }}>
                <input aria-label="New branch" className={field + ' flex-1'} placeholder="New branch" required value={newBranch} onChange={event => setNewBranch(event.target.value)} />
                <button className={action} disabled={!newBranch.trim()}>Create and switch</button>
              </form>
            )}
            <BranchList
              branches={Array.isArray(branchQuery.data) ? branchQuery.data : []}
              currentBranch={status?.current}
              onCheckout={branch => perform(() => window.electronAPI.git.checkout(id, branch.name, branch.remote))}
            />
          </>
        )}
        {changes && !statusQuery.error && (
          <div className="p-2">
            {can.stage && (
              <form className="flex flex-col gap-2 mb-3" onSubmit={event => {
                event.preventDefault();
                void perform(() => window.electronAPI.git.commit(id, message, identity.data ? undefined : { name, email }), () => updateDraft({ message: '' }));
              }}>
                {identity.data ? (
                  <p className="text-xs text-fg-3 break-words">Commit as {identity.data.name} &lt;{identity.data.email}&gt;</p>
                ) : identity.data === null && (
                  <>
                    <p className="text-xs text-fg-3">No Git identity is set. Enter a name and email for this chat only.</p>
                    <div className="flex flex-wrap gap-2">
                      <input className={field + ' flex-1'} aria-label="Commit name" placeholder="Name" required value={name}
                        onChange={event => updateDraft({ name: event.target.value })} />
                      <input className={field + ' flex-1'} aria-label="Commit email" type="email" placeholder="Email" required value={email}
                        onChange={event => updateDraft({ email: event.target.value })} />
                    </div>
                  </>
                )}
                <textarea className={field} aria-label="Commit message" rows={2} placeholder="Commit message" required value={message} onChange={event => updateDraft({ message: event.target.value })} />
                <button className={action} disabled={!message.trim() || !validIdentity || !!identity.error || !files.some(item => item.staged)}>Commit staged</button>
              </form>
            )}
            {statusQuery.isLoading && <p className="p-2 text-xs text-fg-4">Loading changes…</p>}
            {status && !files.length && <p className="p-2 text-xs text-fg-4 text-center">No changes</p>}
            {files.map(item => {
              const paths = item.originalPath ? [item.originalPath, item.path] : [item.path];
              const displayPath = paths.map(path => JSON.stringify(path).slice(1, -1)).join(' → ');
              const selected = item === file;
              return (
                <React.Fragment key={gitFileKey(item)}>
                  <div className="flex items-center gap-1 py-1 text-xs text-fg-2">
                    <StatusIcon status={item.status} />
                    {can.stage ? (
                      <>
                        <button className="flex items-center gap-1 min-w-0 flex-1 hover:text-fg" title={displayPath} aria-expanded={selected} onClick={() => setSelection(selected ? undefined : item)}>
                          <ChevronDown size={12} className={selected ? 'shrink-0' : 'shrink-0 -rotate-90'} />
                          <span className="font-mono truncate whitespace-pre">{displayPath}</span>
                        </button>
                        {item.unstaged && <button className={action} onClick={() => perform(() => window.electronAPI.git.stage(id, [item.path]))}>Stage</button>}
                        {item.staged && <button className={action} onClick={() => perform(() => window.electronAPI.git.unstage(id, paths))}>Unstage</button>}
                      </>
                    ) : <span className="font-mono truncate">{displayPath}</span>}
                  </div>
                  {selected && diff}
                </React.Fragment>
              );
            })}
            {!sandbox && diff}
          </div>
        )}
      </fieldset>
    </div>
  );
}

function DiffPreview({ text }: { text: string }) {
  const chunk = 64 * 1024;
  const [limit, setLimit] = useState(chunk);
  return (
    <div className="my-2 text-xs text-fg-3" onClick={event => event.stopPropagation()}>
      <pre className="overflow-auto max-h-96 p-2 bg-ink-0 font-mono leading-relaxed">{text.slice(0, limit) || 'No diff available.'}</pre>
      {text.length > limit && <button className={action} onClick={() => setLimit(limit + chunk)}>Show more diff</button>}
    </div>
  );
}

function TabButton({
  active,
  onClick,
  icon,
  label,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
}) {
  return (
    <button
      onClick={onClick}
      className={`flex items-center gap-1.5 px-2.5 py-1 text-[12.5px] transition-colors ${
        active
          ? 'bg-[#262626] text-fg'
          : 'text-fg-4 hover:text-fg-2'
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

function CommitHistory({
  commits,
  isLoading,
  selectedCommit,
  onSelectCommit,
  diff,
}: {
  commits: Commit[];
  isLoading: boolean;
  selectedCommit: string | null;
  diff: React.ReactNode;
  onSelectCommit: (hash: string | null) => void;
}) {
  if (isLoading) {
    return (
      <div className="p-4 text-fg-4 text-[13px] text-center">
        Loading commits...
      </div>
    );
  }

  return (
    <div className="relative pl-6">
      {/* Timeline line */}
      <div className="absolute left-4 top-0 bottom-0 w-px bg-line-strong" />

      {commits.map((commit) => (
        <div
          key={commit.hash}
          onClick={() => onSelectCommit(selectedCommit === commit.hash ? null : commit.hash)}
          className={`relative py-2.5 px-4 cursor-pointer transition-colors ${
            selectedCommit === commit.hash
              ? 'bg-claude-surface-hover'
              : 'hover:bg-claude-surface-hover'
          }`}
        >
          {/* Commit dot */}
          <div className="absolute left-[13px] top-[17px] w-[7px] h-[7px] rounded-full bg-fg-4" />

          <div className="ml-4">
            <div className="flex items-center gap-2 font-mono text-[11px] text-fg-4 mb-1">
              <code className="text-accent-text">{commit.hash.slice(0, 7)}</code>
              <span className="flex items-center gap-1">
                <Clock size={12} />
                {formatDate(commit.date)}
              </span>
            </div>
            <p className="text-[13px] text-fg line-clamp-2">{commit.message}</p>
            <div className="flex items-center gap-1 mt-1 text-[11.5px] text-fg-4">
              <User size={12} />
              {commit.author}
            </div>
            {selectedCommit === commit.hash && diff}
          </div>
        </div>
      ))}
    </div>
  );
}

function BranchList({
  branches,
  currentBranch,
  onCheckout,
}: {
  branches: Branch[];
  currentBranch?: string | null;
  onCheckout: (branch: Branch) => void;
}) {
  const localBranches = branches.filter((b) => !b.remote);
  const remoteBranches = branches.filter((b) => b.remote);

  return (
    <div className="p-2">
      {localBranches.length > 0 && (
        <div className="mb-4">
          <h4 className="text-[11px] text-fg-4 uppercase tracking-[0.04em] px-2 mb-1.5">
            Local Branches
          </h4>
          {localBranches.map((branch) => (
            <BranchItem
              key={branch.name}
              branch={branch}
              isCurrent={branch.name === currentBranch}
              onCheckout={() => onCheckout(branch)}
            />
          ))}
        </div>
      )}

      {remoteBranches.length > 0 && (
        <div>
          <h4 className="text-[11px] text-fg-4 uppercase tracking-[0.04em] px-2 mb-1.5">
            Remote Branches
          </h4>
          {remoteBranches.map((branch) => (
            <BranchItem
              key={JSON.stringify([branch.remote, branch.name])}
              branch={branch}
              isCurrent={false}
              onCheckout={() => onCheckout(branch)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function BranchItem({
  branch,
  isCurrent,
  onCheckout,
}: {
  branch: Branch;
  isCurrent: boolean;
  onCheckout: () => void;
}) {
  return (
    <button
      onClick={onCheckout}
      disabled={isCurrent}
      className={`w-full h-8 flex items-center gap-2 px-2 text-left text-[13px] transition-colors ${
        isCurrent
          ? 'bg-claude-surface-hover text-fg'
          : 'text-fg-2 hover:bg-claude-surface-hover'
      }`}
    >
      <GitBranch size={14} />
      <span className="font-mono text-[12px] truncate">{branch.remote && branch.remote + '/'}{branch.name}</span>
      {isCurrent && (
        <span className="ml-auto font-mono text-[9.5px] uppercase text-fg-3 px-1.5 py-0.5 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.16)]">
          current
        </span>
      )}
    </button>
  );
}

function StatusIcon({ status }: { status: string }) {
  switch (status) {
    case 'added':
      return <span className="w-3.5 flex-shrink-0 text-center font-mono text-[11px] font-medium text-diff-add" title="Added">A</span>;
    case 'deleted':
      return <span className="w-3.5 flex-shrink-0 text-center font-mono text-[11px] font-medium text-diff-del" title="Deleted">D</span>;
    case 'modified':
      return <span className="w-3.5 flex-shrink-0 text-center font-mono text-[11px] font-medium text-amber" title="Modified">M</span>;
    default:
      return (
        <span className="w-3.5 flex-shrink-0 text-center font-mono text-[11px] font-medium text-fg-4" title={status}>
          {(status || '?').charAt(0).toUpperCase()}
        </span>
      );
  }
}

// Contains crashes to the git panel so a render error here can never
// unmount the whole app (React tears down to the nearest boundary).
class GitPanelErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    console.error('[GitExplorer] Panel crashed:', error, errorInfo);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="h-full flex flex-col items-center justify-center gap-2 bg-ink-1 text-fg-3 p-4">
          <p className="text-[13px]">Git panel hit an error.</p>
          <p className="text-[11.5px] font-mono text-diff-del-text text-center break-all">
            {this.state.error.message}
          </p>
          <button
            onClick={() => this.setState({ error: null })}
            className="mt-2 h-8 px-3 text-[12.5px] text-fg-2 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.14)] hover:bg-white/5"
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function formatDate(date: Date): string {
  const now = new Date();
  const d = new Date(date);
  const diff = now.getTime() - d.getTime();
  const days = Math.floor(diff / (1000 * 60 * 60 * 24));

  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  if (days < 30) return `${Math.floor(days / 7)} weeks ago`;
  return d.toLocaleDateString();
}

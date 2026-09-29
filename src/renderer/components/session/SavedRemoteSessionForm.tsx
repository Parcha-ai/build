import React, { useEffect, useRef, useState } from 'react';
import { FolderSearch, Loader2, Settings } from 'lucide-react';
import type { RemoteProfile, RemoteWorktreeConfig, SSHConfig, SSHResumeCandidate } from '../../../shared/types';
import { remoteProfileToSSHConfig } from '../../../shared/utils/remote-profile';
import RemoteFileBrowser from './RemoteFileBrowser';

interface Props {
  mode?: 'session' | 'worktree';
  onBack: () => void;
  onManageRemotes: () => void;
  onBusyChange?: (busy: boolean) => void;
  onConnect: (config: SSHConfig, name: string, resumeSessionId?: string, worktree?: RemoteWorktreeConfig) => Promise<void>;
}
const inputStyle = 'w-full min-w-0 border border-claude-border bg-claude-bg px-3 py-2 text-xs text-claude-text focus:outline-none focus:border-claude-accent';
const buttonStyle = 'border border-claude-border px-3 py-2 text-xs hover:bg-claude-bg disabled:opacity-40';

export default function SavedRemoteSessionForm({ mode = 'session', onBack, onManageRemotes, onBusyChange, onConnect }: Props) {
  const worktreeMode = mode === 'worktree';
  const [remotes, setRemotes] = useState<RemoteProfile[]>([]);
  const [remoteId, setRemoteId] = useState('');
  const [directory, setDirectory] = useState('');
  const [root, setRoot] = useState('~/.build/worktrees');
  const [branch, setBranch] = useState('');
  const [baseRef, setBaseRef] = useState('');
  const [name, setName] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [browser, setBrowser] = useState<'directory' | 'root' | null>(null);
  const [candidates, setCandidates] = useState<SSHResumeCandidate[]>([]);
  const [resumeId, setResumeId] = useState('');
  const [finding, setFinding] = useState(false);
  const [resumeLoaded, setResumeLoaded] = useState(false);
  const request = useRef(0);
  const remote = remotes.find(item => item.id === remoteId);

  const select = (profile: RemoteProfile) => {
    setRemoteId(profile.id); setDirectory(profile.defaultDirectory); setRoot(profile.worktreeRoot);
    setBranch(''); setBaseRef(''); setName(''); setPassphrase(''); setError(''); setBrowser(null);
  };
  useEffect(() => {
    let cancelled = false;
    window.electronAPI.ssh.listRemotes().then(items => {
      if (cancelled) return;
      setRemotes(items);
      if (items[0]) select(items[0]);
    }).catch(error => { if (!cancelled) setError(String(error)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; request.current += 1; };
  }, []);
  const identity = JSON.stringify([remoteId, directory, passphrase]);
  const currentIdentity = useRef(identity);
  currentIdentity.current = identity;
  useEffect(() => {
    request.current += 1; setCandidates([]); setResumeId(''); setFinding(false); setResumeLoaded(false);
  }, [identity]);

  const findSessions = async () => {
    if (!remote || !directory.trim()) return;
    const sequence = ++request.current;
    const requestedIdentity = identity;
    setFinding(true); setError('');
    try {
      const found = await window.electronAPI.ssh.listResumeCandidates(remoteProfileToSSHConfig(remote, directory.trim(), passphrase));
      if (sequence !== request.current || requestedIdentity !== currentIdentity.current) return;
      setCandidates(found); setResumeLoaded(true);
    } catch (error) {
      if (sequence === request.current) setError(error instanceof Error ? error.message : String(error));
    } finally { if (sequence === request.current) setFinding(false); }
  };
  const create = async () => {
    if (!remote || !directory.trim() || creating) return;
    setCreating(true); onBusyChange?.(true); setError('');
    try {
      // Re-read the selected saved connection, so removal or editing in Settings
      // cannot silently use stale credentials from an already-open dialog.
      const latest = (await window.electronAPI.ssh.listRemotes()).find(item => item.id === remote.id);
      if (!latest) throw new Error('This remote was removed. Choose another remote or add it in Settings.');
      const connectionChanged = ['host', 'port', 'username', 'privateKeyPath'].some(key => latest[key as keyof RemoteProfile] !== remote[key as keyof RemoteProfile]);
      if (connectionChanged) {
        setRemotes(items => items.map(item => item.id === latest.id ? latest : item));
        select(latest);
        throw new Error('This remote connection changed in Settings. Review its directory and create the session again.');
      }
      await onConnect(remoteProfileToSSHConfig(latest, directory.trim(), passphrase), name.trim() || (worktreeMode ? branch.trim() : `${latest.name}: ${directory.trim().split('/').filter(Boolean).pop() || '~'}`), worktreeMode ? undefined : resumeId || undefined,
        worktreeMode ? { branch: branch.trim(), baseRef: baseRef.trim() || undefined, rootPath: root.trim() } : undefined);
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setCreating(false); onBusyChange?.(false); }
  };

  if (loading) return <div className="py-8 text-xs text-claude-text-secondary flex items-center justify-center gap-2"><Loader2 size={16} className="animate-spin" />Loading remotes…</div>;
  return <fieldset disabled={creating} className="min-w-0 space-y-4">
    <div className="flex items-center justify-between gap-2"><label htmlFor="saved-remote" className="text-xs font-semibold">Remote</label><button onClick={onManageRemotes} className="flex items-center gap-1 text-xs text-claude-text-secondary hover:text-claude-text"><Settings size={12} />Manage remotes</button></div>
    {remotes.length ? <>
      <select id="saved-remote" value={remoteId} onChange={event => { const chosen = remotes.find(item => item.id === event.target.value); if (chosen) select(chosen); }} className={inputStyle}>{remotes.map(item => <option key={item.id} value={item.id}>{item.name} — {item.username}@{item.host}:{item.port}</option>)}</select>
      <label className="block space-y-1 text-xs">{worktreeMode ? 'Source repository' : 'Remote directory'}<div className="flex gap-2"><input value={directory} onChange={event => setDirectory(event.target.value)} className={inputStyle} placeholder="~/dev/project" /><button type="button" aria-label="Browse remote directory" onClick={() => setBrowser('directory')} className={buttonStyle}><FolderSearch size={14} /></button></div></label>
      {worktreeMode && <>
        <label className="block space-y-1 text-xs">New branch<input value={branch} onChange={event => setBranch(event.target.value)} className={inputStyle} placeholder="aj/my-feature" /></label>
        <label className="block space-y-1 text-xs">Start from <span className="text-claude-text-secondary">(optional)</span><input value={baseRef} onChange={event => setBaseRef(event.target.value)} className={inputStyle} placeholder="HEAD" /></label>
        <p className="text-[11px] text-claude-text-secondary">Starts from the source repository's current commit. Uncommitted changes stay in the source checkout.</p>
        <label className="block space-y-1 text-xs">Worktree root<div className="flex gap-2"><input value={root} onChange={event => setRoot(event.target.value)} className={inputStyle} /><button type="button" aria-label="Browse worktree root" onClick={() => setBrowser('root')} className={buttonStyle}><FolderSearch size={14} /></button></div></label>
      </>}
      <label className="block space-y-1 text-xs">Session name <span className="text-claude-text-secondary">(optional)</span><input value={name} onChange={event => setName(event.target.value)} className={inputStyle} placeholder={worktreeMode ? 'Use the branch name' : 'Use the remote and directory name'} /></label>
      <details className="text-xs text-claude-text-secondary"><summary className="cursor-pointer">Encrypted private key</summary><label className="block mt-2 space-y-1">Key passphrase<input type="password" autoComplete="off" value={passphrase} onChange={event => setPassphrase(event.target.value)} className={inputStyle} /></label></details>
      {!worktreeMode && <div className="space-y-2"><button onClick={findSessions} disabled={finding || !directory.trim()} className={buttonStyle}>{finding ? 'Finding sessions…' : 'Find existing sessions'}</button>{resumeLoaded && (!candidates.length ? <p className="text-xs text-claude-text-secondary">No resumable Claude sessions found in this directory.</p> : <label className="block space-y-1 text-xs">Conversation<select value={resumeId} onChange={event => setResumeId(event.target.value)} className={inputStyle}><option value="">New conversation</option>{candidates.map(candidate => <option key={candidate.sessionId} value={candidate.sessionId}>{candidate.localSessionName || candidate.sessionId}</option>)}</select></label>)}</div>}
    </> : <div className="border border-claude-border p-4 space-y-3"><p className="text-xs text-claude-text-secondary">Add a remote connection in Settings before starting a remote session.</p><button onClick={onManageRemotes} className={buttonStyle}>Add remote in Settings</button></div>}
    {error && <p role="alert" className="text-xs text-red-400 whitespace-pre-wrap">{error}</p>}
    <div className="flex items-center justify-between border-t border-claude-border pt-4"><button onClick={onBack} className={buttonStyle}>Back</button><button onClick={create} disabled={!remote || !directory.trim() || (worktreeMode && (!branch.trim() || !root.trim()))} className={`${buttonStyle} bg-claude-accent text-white flex items-center gap-2`}>{creating && <Loader2 size={12} className="animate-spin" />}{creating ? 'Creating…' : worktreeMode ? 'Create worktree' : 'Create session'}</button></div>
    {browser && remote && <RemoteFileBrowser key={`${remote.id}-${browser}`} sshConfig={remoteProfileToSSHConfig(remote, directory || '~', passphrase)} initialPath={browser === 'root' ? root : directory} directoryMode onSelect={value => { if (browser === 'root') setRoot(value); else setDirectory(value); setBrowser(null); }} onClose={() => setBrowser(null)} />}
  </fieldset>;
}

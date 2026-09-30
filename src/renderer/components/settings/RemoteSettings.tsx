import React, { useEffect, useState } from 'react';
import { Loader2, Plus, FolderOpen } from 'lucide-react';
import type { RemoteProfile } from '../../../shared/types';
import { remoteProfileToSSHConfig } from '../../../shared/utils/remote-profile';

type Draft = Omit<RemoteProfile, 'id'> & { id?: string };
const emptyRemote = (): Draft => ({ name: '', host: '', port: 22, username: '', privateKeyPath: '', defaultDirectory: '~', worktreeRoot: '~/.build/worktrees', syncSettings: true, forwardGitHubCredentials: false });
const inputStyle = 'w-full border border-line bg-ink-0 px-3 py-2 text-xs text-claude-text focus:outline-none focus:border-claude-accent';
const buttonStyle = 'border border-line px-3 py-2 text-xs hover:bg-ink-3 disabled:opacity-40';

export default function RemoteSettings() {
  const [remotes, setRemotes] = useState<RemoteProfile[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState<'load' | 'save' | 'test' | 'remove' | null>('load');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    let cancelled = false;
    window.electronAPI.ssh.listRemotes().then(items => { if (!cancelled) setRemotes(items); })
      .catch(error => { if (!cancelled) setError(String(error)); })
      .finally(() => { if (!cancelled) setBusy(null); });
    return () => { cancelled = true; };
  }, []);

  const edit = (remote: Draft) => { setDraft({ ...remote }); setPassphrase(''); setMessage(''); setError(''); };
  const update = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft(current => current ? { ...current, [key]: value } : current);
    setMessage('');
  };
  const canSave = draft && draft.name.trim() && draft.host.trim() && draft.username.trim() && draft.privateKeyPath.trim() && Number.isInteger(draft.port) && draft.port > 0 && draft.port <= 65535;
  const save = async () => {
    if (!draft || !canSave) return;
    setBusy('save'); setError(''); setMessage('');
    try {
      const saved = await window.electronAPI.ssh.saveRemote(draft);
      setRemotes(items => [...items.filter(item => item.id !== saved.id), saved]);
      setDraft(saved);
      setPassphrase('');
      setMessage('Remote saved. Claude and Codex session discovery runs in the background; projects appear in the sidebar as they are found.');
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(null); }
  };
  const test = async () => {
    if (!draft) return;
    setBusy('test'); setError(''); setMessage('');
    try {
      const result = await window.electronAPI.ssh.testConnection(remoteProfileToSSHConfig({ ...draft, id: draft.id || 'test' }, draft.defaultDirectory, passphrase));
      if (!result.success) throw new Error(result.error || 'Connection failed.');
      const harnesses = Object.entries(result.cliCapabilities || {}).filter(([, available]) => available).map(([name]) => name).join(', ');
      setMessage(`Connected to ${result.hostname || draft.host}.${harnesses ? ` Available harnesses: ${harnesses}.` : ''}`);
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(null); }
  };
  const remove = async () => {
    if (!draft?.id) return;
    setBusy('remove'); setError('');
    try {
      await window.electronAPI.ssh.deleteRemote(draft.id);
      setRemotes(items => items.filter(item => item.id !== draft.id));
      setDraft(null); setPassphrase(''); setMessage('Remote removed. Existing sessions keep their connection settings.');
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(null); }
  };
  const browseKey = async () => {
    const result = await window.electronAPI.app.showDialog({ properties: ['openFile'], defaultPath: `${await window.electronAPI.app.getPath('home')}/.ssh` }) as { canceled: boolean; filePaths: string[] };
    if (!result.canceled && result.filePaths[0]) update('privateKeyPath', result.filePaths[0]);
  };

  return <div className="space-y-5 text-claude-text">
    <div><h3 className="text-[14px] font-semibold tracking-tight">Remote connections</h3><p className="mt-1 text-xs text-claude-text-secondary">Save an SSH server to discover its Claude and Codex conversations automatically. The sidebar groups them by remote project directory. You can also start a new session or worktree.</p></div>
    <fieldset disabled={!!busy} className="min-w-0 space-y-4">
      <div className="space-y-2">
        {remotes.map(remote => <button key={remote.id} onClick={() => edit(remote)} className={`w-full text-left border p-3 ${draft?.id === remote.id ? 'border-claude-accent bg-ink-0' : 'border-line hover:bg-ink-3'}`}>
          <div className="text-[14px] font-semibold tracking-tight">{remote.name}</div><div className="mt-1 text-xs font-mono text-claude-text-secondary">{remote.username}@{remote.host}:{remote.port}</div>
        </button>)}
        {!remotes.length && !busy && <p className="text-xs text-claude-text-secondary">No saved remotes yet.</p>}
        <button onClick={() => edit(emptyRemote())} className={`${buttonStyle} inline-flex items-center gap-2`}><Plus size={14} />Add remote</button>
      </div>
      {draft && <div className="space-y-4 border-t border-line pt-4">
        <label className="block space-y-1 text-xs">Name<input value={draft.name} onChange={e => update('name', e.target.value)} className={inputStyle} placeholder="Development server" /></label>
        <div className="grid grid-cols-[1fr_6rem] gap-3">
          <label className="space-y-1 text-xs">Host<input value={draft.host} onChange={e => update('host', e.target.value)} className={inputStyle} placeholder="server.example.com" /></label>
          <label className="space-y-1 text-xs">Port<input type="number" min={1} max={65535} value={draft.port || ''} onChange={e => update('port', Number(e.target.value))} className={inputStyle} /></label>
        </div>
        <label className="block space-y-1 text-xs">Username<input value={draft.username} onChange={e => update('username', e.target.value)} className={inputStyle} placeholder="ubuntu" /></label>
        <label className="block space-y-1 text-xs">Private key<div className="flex gap-2"><input value={draft.privateKeyPath} onChange={e => update('privateKeyPath', e.target.value)} className={inputStyle} placeholder="/Users/you/.ssh/id_ed25519" /><button type="button" onClick={browseKey} aria-label="Choose private key file" className={buttonStyle}><FolderOpen size={14} /></button></div></label>
        <label className="block space-y-1 text-xs">Key passphrase <span className="text-claude-text-secondary">(only for this test; never saved)</span><input type="password" autoComplete="off" value={passphrase} onChange={e => { setPassphrase(e.target.value); setMessage(''); }} className={inputStyle} /></label>
        <label className="block space-y-1 text-xs">Default repository or directory<input value={draft.defaultDirectory} onChange={e => update('defaultDirectory', e.target.value)} className={inputStyle} placeholder="~/dev/project" /></label>
        <label className="block space-y-1 text-xs">Default worktree root<input value={draft.worktreeRoot} onChange={e => update('worktreeRoot', e.target.value)} className={inputStyle} placeholder="~/.build/worktrees" /></label>
        <label className="flex items-start gap-2 text-xs"><input type="checkbox" checked={draft.syncSettings} onChange={e => update('syncSettings', e.target.checked)} />Sync local Claude settings when creating sessions</label>
        <label className="flex items-start gap-2 text-xs"><input type="checkbox" checked={draft.forwardGitHubCredentials} onChange={e => update('forwardGitHubCredentials', e.target.checked)} /><span>Forward local GitHub credentials<p className="mt-1 text-claude-text-secondary">Leave off to preserve remote or bot credentials.</p></span></label>
        <div className="flex flex-wrap gap-2"><button disabled={!canSave} onClick={test} className={buttonStyle}>Test connection</button><button disabled={!canSave} onClick={save} className={`${buttonStyle} bg-claude-accent text-white`}>Save remote</button>{draft.id && <button onClick={remove} className={`${buttonStyle} text-diff-del-text`}>Remove remote</button>}<button onClick={() => { setDraft(null); setPassphrase(''); setError(''); setMessage(''); }} className={buttonStyle}>Cancel</button></div>
      </div>}
    </fieldset>
    {busy && <div role="status" className="flex items-center gap-2 text-xs text-claude-text-secondary"><Loader2 size={14} className="animate-spin" />{busy === 'test' ? 'Testing connection…' : busy === 'save' ? 'Saving…' : busy === 'remove' ? 'Removing…' : 'Loading remotes…'}</div>}
    {error && <p role="alert" className="text-xs text-diff-del-text whitespace-pre-wrap">{error}</p>}
    {message && <p role="status" className="text-xs text-diff-add-text">{message}</p>}
  </div>;
}

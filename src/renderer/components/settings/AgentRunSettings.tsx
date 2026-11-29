import React, { useEffect, useMemo, useState } from 'react';
import { Loader2, Plus, RefreshCw } from 'lucide-react';
import type { AgentRunServer } from '../../../shared/types';
import { useSessionStore } from '../../stores/session.store';
import { useUIStore } from '../../stores/ui.store';
import { APP_NAME } from '../../../shared/constants/brand';

const inputStyle = 'w-full border border-line bg-ink-0 px-3 py-2 text-xs text-claude-text focus:outline-none focus:border-claude-accent';
const buttonStyle = 'border border-line px-3 py-2 text-xs hover:bg-ink-3 disabled:opacity-40';
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

type Busy = 'load' | 'add' | 'signin' | 'signout' | 'remove' | 'refresh' | 'create' | null;

export default function AgentRunSettings() {
  const [servers, setServers] = useState<AgentRunServer[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [newUrl, setNewUrl] = useState('');
  const [password, setPassword] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [useKey, setUseKey] = useState(false);
  const [busy, setBusy] = useState<Busy>('load');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [chatName, setChatName] = useState('');
  const [harness, setHarness] = useState('');
  const [model, setModel] = useState('');
  const [box, setBox] = useState('');
  const [repo, setRepo] = useState('');
  const { addSession, setActiveSession } = useSessionStore();
  const closeSettings = useUIStore((state) => state.closeSettings);

  const selected = servers.find((server) => server.id === selectedId) || null;
  const harnesses = useMemo(() => (selected?.capabilities?.harnesses || []).filter((h) => h.available), [selected]);
  const activeHarness = harnesses.find((h) => h.id === harness) || harnesses[0];
  const boxes = (selected?.capabilities?.boxes || []).filter((b) => b.available);

  const upsert = (server: AgentRunServer) => {
    setServers((items) => [...items.filter((item) => item.id !== server.id), server].sort((a, b) => a.addedAt.localeCompare(b.addedAt)));
    setSelectedId(server.id);
  };

  useEffect(() => {
    let cancelled = false;
    window.electronAPI.agentrun.listServers()
      .then((items) => {
        if (cancelled) return;
        setServers(items);
        setSelectedId(items[0]?.id ?? null);
        // Servers change (sandboxes turned on, sign-ins expiring): recheck each quietly.
        for (const item of items) {
          window.electronAPI.agentrun.refreshServer(item.id)
            .then((fresh) => { if (!cancelled) setServers((list) => list.map((s) => (s.id === fresh.id ? fresh : s))); })
            .catch(() => undefined);
        }
      })
      .catch((e) => { if (!cancelled) setError(errorText(e)); })
      .finally(() => { if (!cancelled) setBusy(null); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    setHarness(harnesses.find((h) => h.id === 'claude-agent')?.id || harnesses[0]?.id || '');
    setPassword(''); setApiKey(''); setError(''); setMessage('');
  }, [selectedId, harnesses]);

  useEffect(() => { setModel(activeHarness?.defaultModel || activeHarness?.models[0] || ''); }, [activeHarness]);
  // Default to a sandbox (a shell for the agent) whenever the server has one ready.
  useEffect(() => { setBox(boxes.find((b) => b.id === 'docker')?.id || boxes[0]?.id || 'runner'); }, [selectedId, boxes.length]);

  const run = async (kind: Exclude<Busy, null>, action: () => Promise<void>) => {
    setBusy(kind); setError(''); setMessage('');
    try { await action(); } catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };

  const add = () => run('add', async () => {
    const server = await window.electronAPI.agentrun.addServer({ url: newUrl });
    upsert(server);
    setNewUrl('');
    setMessage(`Found AgentRun ${server.capabilities?.serverVersion || ''} at ${server.url}.`);
  });
  const signIn = () => run('signin', async () => {
    if (!selected) return;
    const server = useKey
      ? await window.electronAPI.agentrun.useApiKey({ serverId: selected.id, apiKey })
      : await window.electronAPI.agentrun.signIn({ serverId: selected.id, password });
    setPassword(''); setApiKey('');
    upsert(server);
    setMessage(useKey ? 'Signed in with the API key. Approvals still need the owner password.' : 'Signed in.');
  });
  const signOut = () => run('signout', async () => {
    if (!selected) return;
    const server = await window.electronAPI.agentrun.signOut(selected.id);
    if (server) upsert(server);
  });
  const refresh = () => run('refresh', async () => {
    if (!selected) return;
    const server = await window.electronAPI.agentrun.refreshServer(selected.id);
    upsert(server);
    if (server.lastError) setError(server.lastError);
  });
  const remove = () => run('remove', async () => {
    if (!selected) return;
    await window.electronAPI.agentrun.removeServer(selected.id);
    setServers((items) => items.filter((item) => item.id !== selected.id));
    setSelectedId(null);
    setMessage(`Server removed. Its chats stay in ${APP_NAME} but can no longer reach it.`);
  });
  const startChat = () => run('create', async () => {
    if (!selected || !activeHarness) return;
    const session = await window.electronAPI.agentrun.createSession({
      serverId: selected.id,
      name: chatName.trim() || `${activeHarness.label} on ${selected.label}`,
      harness: activeHarness.id,
      model: model || undefined,
      box: box || undefined,
      repo: repo.trim() || undefined,
    });
    addSession(session);
    setActiveSession(session.id);
    setChatName('');
    closeSettings();
  });

  return <div className="space-y-5 text-claude-text">
    <div>
      <h3 className="text-[14px] font-semibold tracking-tight">AgentRun servers</h3>
      <p className="mt-1 text-xs text-claude-text-secondary">Connect {APP_NAME} to a self-hosted AgentRun server, sign in, and start chats whose agents run on that server. {APP_NAME} keeps the sign-in in your Keychain, never your password.</p>
    </div>
    <fieldset disabled={!!busy} className="min-w-0 space-y-4">
      <div className="space-y-2">
        {servers.map((server) => <button key={server.id} onClick={() => setSelectedId(server.id)} className={`w-full text-left border p-3 ${selectedId === server.id ? 'border-claude-accent bg-ink-0' : 'border-line hover:bg-ink-3'}`}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[14px] font-semibold tracking-tight">{server.label}</span>
            <span className={`text-[11px] ${server.signedIn ? 'text-diff-add-text' : 'text-claude-text-secondary'}`}>{server.signedIn ? (server.authKind === 'apiKey' ? 'Signed in · API key' : 'Signed in') : 'Not signed in'}</span>
          </div>
          <div className="mt-1 text-xs font-mono text-claude-text-secondary">{server.url}</div>
        </button>)}
        {!servers.length && !busy && <p className="text-xs text-claude-text-secondary">No AgentRun servers yet.</p>}
        <div className="flex gap-2">
          <input value={newUrl} onChange={(e) => setNewUrl(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && newUrl.trim()) add(); }} className={inputStyle} placeholder="agentrun.example.com or http://localhost:7340" aria-label="AgentRun server address" />
          <button disabled={!newUrl.trim()} onClick={add} className={`${buttonStyle} inline-flex items-center gap-2 whitespace-nowrap`}><Plus size={14} />Add server</button>
        </div>
      </div>

      {selected && <div className="space-y-4 border-t border-line pt-4">
        <div className="flex items-start justify-between gap-3">
          <div className="text-xs text-claude-text-secondary space-y-1">
            <div>AgentRun {selected.capabilities?.serverVersion || '?'} · {selected.capabilities?.backend === 'hosted' ? 'Cloud' : 'self-hosted'}</div>
            <div>Harnesses: {(selected.capabilities?.harnesses || []).map((h) => `${h.label}${h.available ? '' : ' (unavailable)'}`).join(', ') || 'none'}</div>
            <div>Sandboxes: {boxes.length ? boxes.map((b) => b.id).join(', ') : 'none enabled. Agents read and write files but get no shell.'}</div>
          </div>
          <button onClick={refresh} aria-label="Check server again" className={buttonStyle}><RefreshCw size={14} /></button>
        </div>

        {!selected.signedIn ? <div className="space-y-2">
          {useKey
            ? <label className="block space-y-1 text-xs">API key<input type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} className={inputStyle} placeholder="ar_key_…" /></label>
            : <label className="block space-y-1 text-xs">Owner password<input type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && password) signIn(); }} className={inputStyle} /></label>}
          <div className="flex flex-wrap gap-2">
            <button disabled={useKey ? !apiKey.trim() : !password} onClick={signIn} className={`${buttonStyle} bg-claude-accent text-white`}>Sign in</button>
            <button onClick={() => setUseKey((v) => !v)} className={buttonStyle}>{useKey ? 'Use the password instead' : 'Use an API key instead'}</button>
          </div>
          {selected.passwordSet === false && <p className="text-xs text-claude-text-secondary">This server has no owner yet. Finish its setup in the browser first.</p>}
        </div> : <div className="space-y-3">
          <div className="text-[13px] font-semibold">New chat on {selected.label}</div>
          <label className="block space-y-1 text-xs">Name<input value={chatName} onChange={(e) => setChatName(e.target.value)} className={inputStyle} placeholder={activeHarness ? `${activeHarness.label} on ${selected.label}` : ''} /></label>
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1 text-xs">Harness<select value={activeHarness?.id || ''} onChange={(e) => setHarness(e.target.value)} className={inputStyle}>{harnesses.map((h) => <option key={h.id} value={h.id}>{h.label}</option>)}</select></label>
            <label className="space-y-1 text-xs">Model<select value={model} onChange={(e) => setModel(e.target.value)} className={inputStyle}>
              {activeHarness?.defaultModel && !activeHarness.models.includes(activeHarness.defaultModel) && <option value={activeHarness.defaultModel}>{activeHarness.defaultModel} (default)</option>}
              {(activeHarness?.models || []).map((m) => <option key={m} value={m}>{m}{m === activeHarness?.defaultModel ? ' (default)' : ''}</option>)}
            </select></label>
          </div>
          {boxes.length > 0 && <label className="block space-y-1 text-xs">Runs in<select value={box} onChange={(e) => setBox(e.target.value)} className={inputStyle}><option value="runner">Runner (no shell)</option>{boxes.map((b) => <option key={b.id} value={b.id}>{b.id} sandbox</option>)}</select></label>}
          <label className="block space-y-1 text-xs">GitHub repository <span className="text-claude-text-secondary">(optional, owner/name; needs the server’s GitHub App)</span><input value={repo} onChange={(e) => setRepo(e.target.value)} className={inputStyle} placeholder="owner/name" /></label>
          <div className="flex flex-wrap gap-2">
            <button disabled={!activeHarness} onClick={startChat} className={`${buttonStyle} bg-claude-accent text-white`}>Start chat</button>
            <button onClick={signOut} className={buttonStyle}>Sign out</button>
          </div>
        </div>}
        <button onClick={remove} className={`${buttonStyle} text-diff-del-text`}>Remove server</button>
      </div>}
    </fieldset>
    {busy && busy !== 'load' && <div role="status" className="flex items-center gap-2 text-xs text-claude-text-secondary"><Loader2 size={14} className="animate-spin" />{({ add: 'Checking server…', signin: 'Signing in…', signout: 'Signing out…', remove: 'Removing…', refresh: 'Checking…', create: 'Creating the agent…' } as Record<string, string>)[busy]}</div>}
    {error && <p role="alert" className="text-xs text-diff-del-text whitespace-pre-wrap">{error}</p>}
    {message && <p role="status" className="text-xs text-diff-add-text">{message}</p>}
  </div>;
}

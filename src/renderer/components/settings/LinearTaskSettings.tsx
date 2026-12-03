import React, { useEffect, useState } from 'react';
import { useTaskStore } from '../../stores/task.store';
import { APP_NAME } from '../../../shared/constants/brand';

export default function LinearTaskSettings() {
  const [apiKey, setApiKey] = useState('');
  const [team, setTeam] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const configured = useTaskStore(state => state.remoteConfigured);
  useEffect(() => {
    void window.electronAPI.settings.get().then(settings => {
      setApiKey(settings.linearApiKey || '');
      setTeam(settings.linearTeam || '');
    }).catch(() => setMessage('Could not load Linear settings.'));
  }, []);

  const connect = async () => {
    setBusy(true);
    setMessage('');
    try {
      await window.electronAPI.tasks.configure(apiKey.trim(), team.trim());
      await window.electronAPI.settings.set({ linearApiKey: apiKey.trim(), linearTeam: team.trim(), linearTasksEnabled: true });
      await useTaskStore.getState().loadTasks();
      const error = useTaskStore.getState().remoteError;
      setMessage(error || 'Connected. Your assigned Linear issues are now synced.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not connect to Linear.');
    } finally { setBusy(false); }
  };

  return <section className="space-y-3 border-b border-line pb-5">
    <h3 className="text-[14px] font-semibold tracking-tight text-fg">Linear tasks</h3>
    <p className="text-[12px] text-claude-text-secondary">Your open assigned issues in the selected team, grouped like Linear’s My issues Focus view. Edits sync to Linear; the list refreshes every 30 seconds and when you return to {APP_NAME}.</p>
    <label className="block text-[12px] text-claude-text-secondary">Personal API key
      <input type="password" aria-label="Linear personal API key" autoComplete="off" value={apiKey} onChange={e => setApiKey(e.target.value)} disabled={busy} className="mt-1 w-full border border-line bg-ink-0 p-2 text-claude-text" />
    </label>
    <label className="block text-[12px] text-claude-text-secondary">Team for My issues and new tasks
      <input aria-label="Linear issues team" placeholder="Team key, name, or ID" value={team} onChange={e => setTeam(e.target.value)} disabled={busy} className="mt-1 w-full border border-line bg-ink-0 p-2 text-claude-text" />
    </label>
    <button type="button" disabled={busy || !apiKey.trim()} onClick={() => void connect()} className="border border-line px-3 py-2 text-xs disabled:opacity-40">{busy ? 'Connecting…' : configured ? 'Save Linear connection' : 'Connect Linear'}</button>
    {message && <p role="status" className="text-[12px] text-claude-text-secondary">{message}</p>}
  </section>;
}

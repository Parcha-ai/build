import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowRight, CheckCircle2, FileText, MessageCircleQuestion, X } from 'lucide-react';
import type { JobRoomEntryType, ManagedJobRoom, Session } from '../../../shared/types';
import { getSessionDisplayName } from '../../utils/session-display';

interface JobRoomPanelProps {
  rootSessionId: string;
  activeSession: Session;
  agents: Session[];
  onClose: () => void;
}

const ENTRY_TYPES: Array<{ value: JobRoomEntryType; label: string }> = [
  { value: 'status', label: 'Status' },
  { value: 'finding', label: 'Finding' },
  { value: 'question', label: 'Question' },
  { value: 'decision', label: 'Decision' },
  { value: 'blocker', label: 'Blocker' },
  { value: 'handoff', label: 'Handoff' },
  { value: 'artifact', label: 'Artifact' },
];

function entryIcon(type: JobRoomEntryType) {
  if (type === 'blocker') return <AlertTriangle size={12} className="text-red-400" />;
  if (type === 'question') return <MessageCircleQuestion size={12} className="text-yellow-400" />;
  if (type === 'decision') return <CheckCircle2 size={12} className="text-emerald-400" />;
  if (type === 'handoff') return <ArrowRight size={12} className="text-sky-400" />;
  return <FileText size={12} className="text-claude-text-secondary" />;
}

export default function JobRoomPanel({ rootSessionId, activeSession, agents, onClose }: JobRoomPanelProps) {
  const [room, setRoom] = useState<ManagedJobRoom | null>(null);
  const [objective, setObjective] = useState('');
  const [body, setBody] = useState('');
  const [type, setType] = useState<JobRoomEntryType>('status');
  const [addressedTo, setAddressedTo] = useState('');
  const [saving, setSaving] = useState(false);

  const agentLabel = activeSession.managedAgentLabel || getSessionDisplayName(activeSession);
  const sortedEntries = useMemo(() => [...(room?.entries || [])].reverse(), [room?.entries]);

  useEffect(() => {
    let alive = true;
    window.electronAPI.jobRoom.get(rootSessionId).then(async existing => {
      const loaded = existing || await window.electronAPI.jobRoom.create(
        rootSessionId,
        getSessionDisplayName(agents.find(agent => agent.id === rootSessionId) || activeSession),
      );
      if (alive) {
        setRoom(loaded);
        setObjective(loaded.objective);
      }
    });
    const unsubscribe = window.electronAPI.jobRoom.onChanged(next => {
      if (next.rootSessionId === rootSessionId) {
        setRoom(next);
        setObjective(next.objective);
      }
    });
    return () => { alive = false; unsubscribe(); };
  }, [activeSession, agents, rootSessionId]);

  const saveObjective = async () => {
    if (!room || objective.trim() === room.objective) return;
    setRoom(await window.electronAPI.jobRoom.update(rootSessionId, { objective }));
  };

  const post = async () => {
    if (!body.trim() || saving) return;
    setSaving(true);
    try {
      const next = await window.electronAPI.jobRoom.post(rootSessionId, {
        authorAgentId: activeSession.id,
        authorLabel: agentLabel,
        type,
        body,
        addressedTo: addressedTo ? [addressedTo] : undefined,
      });
      setRoom(next);
      setBody('');
    } finally {
      setSaving(false);
    }
  };

  return (
    <aside className="w-[360px] min-w-[300px] max-w-[42vw] border-l border-claude-border bg-claude-surface flex flex-col overflow-hidden">
      <header className="h-10 px-3 border-b border-claude-border flex items-center gap-2">
        <FileText size={14} className="text-claude-accent" />
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-mono font-bold uppercase tracking-wider text-claude-text">Job Room</div>
          <div className="text-[9px] font-mono text-claude-text-secondary truncate">{agents.length} agent{agents.length === 1 ? '' : 's'} · shared coordination</div>
        </div>
        <button onClick={onClose} className="text-claude-text-secondary hover:text-claude-text" aria-label="Close Job Room"><X size={14} /></button>
      </header>

      <div className="p-3 border-b border-claude-border space-y-2">
        <label className="text-[9px] font-mono font-bold uppercase tracking-wider text-claude-text-secondary">Objective</label>
        <textarea
          value={objective}
          onChange={event => setObjective(event.target.value)}
          onBlur={saveObjective}
          placeholder="What does success look like for this shared session?"
          className="w-full min-h-16 resize-y bg-claude-bg border border-claude-border px-2 py-1.5 text-[11px] font-mono text-claude-text outline-none focus:border-claude-accent"
        />
        <div className="flex flex-wrap gap-1">
          {agents.map(agent => (
            <span key={agent.id} className="px-1.5 py-0.5 border border-claude-border bg-claude-bg text-[9px] font-mono text-claude-text-secondary">
              {agent.managedAgentRole === 'manager' ? '◆ ' : ''}{agent.managedAgentLabel || getSessionDisplayName(agent)}
            </span>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-2">
        {sortedEntries.length === 0 && (
          <div className="p-4 text-center text-[10px] font-mono text-claude-text-secondary">
            Findings, decisions, questions and handoffs from every agent appear here.
          </div>
        )}
        {sortedEntries.map(entry => (
          <article key={entry.id} className="border border-claude-border bg-claude-bg/60 p-2">
            <div className="flex items-center gap-1.5 mb-1">
              {entryIcon(entry.type)}
              <span className="text-[9px] font-mono font-bold uppercase tracking-wider text-claude-text-secondary">{entry.type}</span>
              <span className="ml-auto text-[9px] font-mono text-claude-text-secondary">{new Date(entry.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
            </div>
            <div className="text-[10px] font-mono text-claude-accent mb-1">{entry.authorLabel}{entry.addressedTo?.length ? ` → ${entry.addressedTo.join(', ')}` : ''}</div>
            <p className="text-[11px] leading-relaxed whitespace-pre-wrap text-claude-text">{entry.body}</p>
          </article>
        ))}
      </div>

      <div className="p-2 border-t border-claude-border bg-claude-surface space-y-2">
        <div className="flex gap-1">
          <select value={type} onChange={event => setType(event.target.value as JobRoomEntryType)} className="bg-claude-bg border border-claude-border px-1.5 py-1 text-[10px] font-mono text-claude-text outline-none">
            {ENTRY_TYPES.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          <select value={addressedTo} onChange={event => setAddressedTo(event.target.value)} className="min-w-0 flex-1 bg-claude-bg border border-claude-border px-1.5 py-1 text-[10px] font-mono text-claude-text outline-none">
            <option value="">Everyone</option>
            {agents.filter(agent => agent.id !== activeSession.id).map(agent => (
              <option key={agent.id} value={agent.managedAgentLabel || getSessionDisplayName(agent)}>{agent.managedAgentLabel || getSessionDisplayName(agent)}</option>
            ))}
          </select>
        </div>
        <textarea value={body} onChange={event => setBody(event.target.value)} onKeyDown={event => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') post();
        }} placeholder={`Post as ${agentLabel}…`} className="w-full min-h-14 resize-none bg-claude-bg border border-claude-border px-2 py-1.5 text-[11px] font-mono text-claude-text outline-none focus:border-claude-accent" />
        <button onClick={post} disabled={!body.trim() || saving} className="w-full px-2 py-1.5 bg-claude-accent text-black disabled:opacity-40 text-[10px] font-mono font-bold uppercase tracking-wider">Post to room</button>
      </div>
    </aside>
  );
}

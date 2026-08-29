import React, { useEffect, useMemo, useState } from 'react';
import { Bot, Plus } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import { useUIStore } from '../../stores/ui.store';
import ChatContainer from '../chat/ChatContainer';
import TaskList from './TaskList';

export default function TasksWorkspace() {
  const sessions = useSessionStore(state => state.sessions);
  const setNewSessionDialogOpen = useUIStore(state => state.setNewSessionDialogOpen);
  const openClawSessions = useMemo(() => sessions.filter(session => Boolean(session.openclawConfig)), [sessions]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

  useEffect(() => {
    if (selectedSessionId && openClawSessions.some(session => session.id === selectedSessionId)) return;
    setSelectedSessionId(openClawSessions[0]?.id || null);
  }, [openClawSessions, selectedSessionId]);

  const agentSession = openClawSessions.find(session => session.id === selectedSessionId) || null;

  return (
    <div className="flex-1 min-h-0 flex overflow-hidden bg-claude-bg">
      <section className="w-[34%] min-w-[320px] max-w-[520px] flex flex-col overflow-hidden border-r border-claude-border">
        <header className="h-10 px-3 flex items-center gap-2 border-b border-claude-border bg-claude-surface flex-shrink-0">
          <Bot size={14} className="text-cyan-400" />
          <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-claude-text-secondary">OpenClaw agent</span>
          <div className="flex-1" />
          {openClawSessions.length > 1 && (
            <select
              aria-label="OpenClaw agent session"
              value={selectedSessionId || ''}
              onChange={event => setSelectedSessionId(event.target.value)}
              className="max-w-48 bg-claude-bg border border-claude-border px-2 py-1 text-[10px] font-mono text-claude-text focus:outline-none focus:border-cyan-500"
            >
              {openClawSessions.map(session => <option key={session.id} value={session.id}>{session.name}</option>)}
            </select>
          )}
        </header>
        {agentSession ? (
          <div className="flex-1 min-h-0 flex overflow-hidden">
            <ChatContainer session={agentSession} />
          </div>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 px-8 text-center">
            <Bot size={28} className="text-cyan-400/60" />
            <div>
              <p className="text-sm font-mono text-claude-text">Connect an OpenClaw agent</p>
              <p className="mt-1 text-[10px] font-mono text-claude-text-secondary">The conversation stays beside your Linear task list.</p>
            </div>
            <button
              type="button"
              onClick={() => setNewSessionDialogOpen(true, 'openclaw-config')}
              className="flex items-center gap-1.5 px-3 py-2 border border-cyan-500/50 text-[10px] font-mono text-cyan-400 hover:bg-cyan-500/10"
            >
              <Plus size={11} />
              New OpenClaw session
            </button>
          </div>
        )}
      </section>

      <section className="flex-1 min-w-0 flex flex-col overflow-hidden">
        <div className="flex-1 overflow-y-auto">
          <TaskList mode="workspace" />
        </div>
      </section>
    </div>
  );
}

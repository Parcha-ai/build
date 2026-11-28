import React from 'react';
import { X } from 'lucide-react';
import { useUIStore } from '../../stores/ui.store';
import { useTaskStore } from '../../stores/task.store';
import TaskList from './TaskList';
import { VoiceLiveIndicator } from '../layout/VoiceLiveIndicator';

export default function TasksWorkspace() {
  const closeTasks = useUIStore(state => state.toggleTasksView);
  const isRoma = useTaskStore(state => state.provider === 'roma');
  return <section aria-label="Full task list" className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden bg-ink-0">
    <header className="flex items-center justify-between border-b border-line px-5 py-3">
      <div>
        <h1 className="text-[14px] font-semibold tracking-tight text-fg">{isRoma ? 'Your Roma to-dos' : 'Your Linear issues'}</h1>
        <p className="mt-1 text-xs text-fg-4">{isRoma
          ? 'To-dos from your selected Roma list (Settings → Connections).'
          : 'Your assigned issues in the selected Linear team, including Backlog, Triage, and issues completed in the past day.'}</p>
      </div>
      <div className="flex items-center gap-2">
        <VoiceLiveIndicator />
        <button onClick={closeTasks} aria-label="Close task list" className="p-2 text-fg-4 hover:text-fg"><X size={16} /></button>
      </div>
    </header>
    <div className="flex-1 min-h-0 overflow-y-auto px-3 py-3"><TaskList mode="workspace" /></div>
  </section>;
}

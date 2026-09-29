import React from 'react';
import { X } from 'lucide-react';
import { useUIStore } from '../../stores/ui.store';
import TaskList from './TaskList';

export default function TasksWorkspace() {
  const closeTasks = useUIStore(state => state.toggleTasksView);
  return <section aria-label="Full task list" className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden bg-claude-bg">
    <header className="flex items-center justify-between border-b border-claude-border px-5 py-4">
      <div>
        <h1 className="text-base font-semibold text-claude-text">Your Linear issues</h1>
        <p className="mt-1 text-xs text-claude-text-secondary">Your assigned issues in the selected Linear team, including Backlog, Triage, and issues completed in the past day.</p>
      </div>
      <button onClick={closeTasks} aria-label="Close task list" className="p-2 text-claude-text-secondary hover:text-claude-text"><X size={16} /></button>
    </header>
    <div className="flex-1 min-h-0 overflow-y-auto px-2 py-3"><TaskList mode="workspace" /></div>
  </section>;
}

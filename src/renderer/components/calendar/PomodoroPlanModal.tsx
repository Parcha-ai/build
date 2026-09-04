import React, { useEffect, useState } from 'react';
import { Timer } from 'lucide-react';
import type { LegacyCalendarPomodoroState } from '../../../shared/types';

export default function PomodoroPlanModal({ pomodoro }: { pomodoro: LegacyCalendarPomodoroState }) {
  const count = pomodoro.requiredChunks || 1;
  const [chunks, setChunks] = useState<string[]>(() => Array(count).fill(''));
  const [error, setError] = useState('');
  useEffect(() => { setChunks(Array(count).fill('')); setError(''); }, [pomodoro.eventId, count]);
  const ready = chunks.every(chunk => chunk.trim());
  const submit = async () => {
    if (!ready) return;
    try { setError(''); await window.electronAPI.calendar.submitPomodoroPlan(chunks); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  return <div className="fixed inset-0 z-[10000] bg-black/95 flex items-center justify-center p-5">
    <div className="w-full max-w-xl border-4 border-red-500 bg-claude-surface p-6">
      <div className="flex items-center gap-3 text-red-300"><Timer size={24}/><h2 className="text-lg font-bold uppercase">Plan the Pomodoro first</h2></div>
      <p className="mt-2 text-sm text-claude-text">{pomodoro.title}</p>
      <p className="mt-1 text-[10px] font-mono uppercase text-red-300/80">Task {pomodoro.taskIdentifier || pomodoro.taskId}{pomodoro.sessionId ? ' · session attached' : ' · no session'}</p>
      <p className="mt-1 text-xs font-mono text-claude-text-secondary">This calendar block requires {count} concrete 25-minute chunk{count === 1 ? '' : 's'}. The timer will not start until every chunk has an outcome.</p>
      <div className="mt-5 space-y-2">{chunks.map((chunk, index) => <div key={index} className="flex items-center gap-2"><span className="w-8 text-xs font-mono text-red-300">{index + 1}.</span><input autoFocus={index === 0} value={chunk} onChange={event => setChunks(values => values.map((value, i) => i === index ? event.target.value : value))} onKeyDown={event => { if (event.key === 'Enter' && ready) void submit(); }} placeholder={`Outcome for minutes ${index * 25 + 1}–${(index + 1) * 25}`} className="flex-1 bg-claude-bg border border-claude-border px-3 py-2 text-sm font-mono focus:outline-none focus:border-red-500"/></div>)}</div>
      {error && <p className="mt-3 text-xs font-mono text-red-300">{error}</p>}
      <button disabled={!ready} onClick={() => void submit()} className="mt-5 w-full py-3 bg-red-500 text-white text-xs font-mono font-bold uppercase disabled:opacity-30">Start first 25-minute chunk</button>
    </div>
  </div>;
}

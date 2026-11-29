import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarDays, GripVertical, RefreshCw, X } from 'lucide-react';
import { useTaskStore } from '../../stores/task.store';
import { useSessionStore } from '../../stores/session.store';
import { getSessionDisplayName } from '../../utils/session-display';
import type { FocusTask } from '../../../shared/types';
import { APP_NAME } from '../../../shared/constants/brand';

const CALENDAR_URL = 'https://calendar.google.com/calendar/u/0/r/week';
const pad = (value: number) => String(value).padStart(2, '0');
const googleDate = (date: Date) => `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}T${pad(date.getHours())}${pad(date.getMinutes())}00`;

const EVENT_COLORS = [
  { id: '1', name: 'Lavender', hex: '#7986cb' },
  { id: '2', name: 'Sage', hex: '#33b679' },
  { id: '3', name: 'Grape', hex: '#8e24aa' },
  { id: '4', name: 'Flamingo', hex: '#e67c73' },
  { id: '5', name: 'Banana', hex: '#f6c026' },
  { id: '6', name: 'Tangerine', hex: '#f5511d' },
  { id: '7', name: 'Peacock', hex: '#039be5' },
  { id: '8', name: 'Graphite', hex: '#616161' },
  { id: '9', name: 'Blueberry', hex: '#3f51b5' },
  { id: '10', name: 'Basil', hex: '#0b8043' },
  { id: '11', name: 'Tomato · Pomodoro', hex: '#d60000' },
] as const;

export function suggestTaskEventColor(task: FocusTask): { colorId: string; reason: string } {
  const taskType = [
    task.title,
    task.externalProjectName,
    ...(task.externalLabels || []).map(label => label.name),
  ].filter(Boolean).join(' ').toLowerCase();

  if (task.externalPriority === 1 || /\b(pomodoro|deep work|focus)\b/.test(taskType)) return { colorId: '11', reason: 'urgent or focused work' };
  if (/\b(meeting|call|interview|demo|sync|customer|follow[ -]?up)\b/.test(taskType)) return { colorId: '7', reason: 'meeting or communication' };
  if (/\b(write|writing|content|research|report|review|draft)\b/.test(taskType)) return { colorId: '3', reason: 'writing or research' };
  if (/\b(bug|fix|code|engineering|develop|build|migrate|api|agent)\b/.test(taskType)) return { colorId: '9', reason: 'engineering work' };
  if (/\b(admin|ops|operation|finance|invoice|approval|submit)\b/.test(taskType)) return { colorId: '8', reason: 'administrative work' };
  if (/\b(plan|planning|strategy|design|roadmap)\b/.test(taskType)) return { colorId: '1', reason: 'planning or design' };
  if (/\b(personal|health|exercise|appointment)\b/.test(taskType)) return { colorId: '2', reason: 'personal time' };
  if (task.externalPriority === 2) return { colorId: '6', reason: 'high-priority work' };
  return { colorId: '5', reason: 'general task' };
}

export default function CalendarPanel({ onClose }: { onClose: () => void }) {
  const tasks = useTaskStore(state => state.tasks);
  const isLoaded = useTaskStore(state => state.isLoaded);
  const loadTasks = useTaskStore(state => state.loadTasks);
  const allSessions = useSessionStore(state => state.sessions);
  const activeSessionId = useSessionStore(state => state.activeSessionId);
  const sessions = useMemo(() => allSessions.filter(session => !session.parentSessionId), [allSessions]);
  const openTasks = useMemo(() => tasks.filter(task => task.status !== 'done').sort((a, b) => a.order - b.order), [tasks]);
  const [selectedSessionId, setSelectedSessionId] = useState(activeSessionId || '');
  const [taskColorOverrides, setTaskColorOverrides] = useState<Record<string, string>>({});
  const [draggedTask, setDraggedTask] = useState<FocusTask | null>(null);
  const [message, setMessage] = useState('');
  const webviewRef = useRef<any>(null);

  useEffect(() => { if (!isLoaded) void loadTasks(); }, [isLoaded, loadTasks]);

  const createAtDrop = async (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!draggedTask) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const dayIndex = Math.max(0, Math.min(6, Math.floor(((event.clientX - rect.left) / rect.width) * 7)));
    const halfHour = Math.max(0, Math.min(23, Math.floor(((event.clientY - rect.top) / rect.height) * 24)));
    const start = new Date();
    const mondayOffset = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - mondayOffset + dayIndex);
    start.setHours(8 + Math.floor(halfHour / 2), halfHour % 2 ? 30 : 0, 0, 0);
    const end = new Date(start.getTime() + 30 * 60_000);
    const session = sessions.find(candidate => candidate.id === selectedSessionId);
    const colorId = taskColorOverrides[draggedTask.id] || suggestTaskEventColor(draggedTask).colorId;
    const color = EVENT_COLORS.find(candidate => candidate.id === colorId) || EVENT_COLORS[4];
    const details = [`${APP_NAME} task: ${draggedTask.externalIdentifier || draggedTask.id}`, session ? `Session: ${getSessionDisplayName(session)}` : 'Session: none'].join('\n');
    setMessage(`Scheduling “${draggedTask.title}” at ${start.toLocaleString()}…`);
    try {
      await window.electronAPI.calendar.createEvent({ calendarId: 'primary', title: draggedTask.title, start: start.toISOString(), end: end.toISOString(), colorId, taskId: draggedTask.id, taskIdentifier: draggedTask.externalIdentifier, sessionId: selectedSessionId || undefined });
      webviewRef.current?.reload();
      setMessage(`Created a linked 30-minute ${color.name} event${colorId === '11' ? ' with a Pomodoro trigger' : ''}.`);
    } catch {
      // The real Google Calendar remains useful before API OAuth is configured:
      // open a pre-filled event draft and let Google save it in the signed-in webview.
      const draft = `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(draggedTask.title)}&dates=${googleDate(start)}/${googleDate(end)}&details=${encodeURIComponent(details)}`;
      webviewRef.current?.loadURL(draft);
      setMessage(`Event draft opened in Google Calendar. Save it there and choose ${color.name}; connect Calendar API to preserve the selected color automatically.`);
    } finally { setDraggedTask(null); }
  };

  return <div className="fixed inset-0 z-[9000] bg-claude-bg flex flex-col">
    <header className="h-12 px-4 border-b border-claude-border bg-claude-surface flex items-center gap-3 flex-shrink-0">
      <CalendarDays size={16} className="text-red-400"/><b className="text-xs font-mono uppercase">Calendar workspace</b>
      <span className="text-[10px] font-mono text-claude-text-secondary">Choose a color, then drag a task → 30-minute event</span>
      <div className="flex-1"/>
      <select aria-label="Optional session for scheduled tasks" value={selectedSessionId} onChange={event => setSelectedSessionId(event.target.value)} className="max-w-64 bg-claude-bg border border-claude-border px-2 py-1 text-xs font-mono">
        <option value="">No session (optional)</option>{sessions.map(session => <option key={session.id} value={session.id}>{getSessionDisplayName(session)}</option>)}
      </select>
      <button title="Reload Google Calendar" onClick={() => webviewRef.current?.reload()}><RefreshCw size={14}/></button>
      <button title="Close calendar" onClick={onClose}><X size={16}/></button>
    </header>
    {message && <div className="h-7 px-4 flex items-center bg-amber-500/10 border-b border-amber-500/20 text-[10px] font-mono text-amber-200">{message}</div>}
    <div className="flex-1 min-h-0 flex">
      <aside className="w-72 flex-shrink-0 border-r border-claude-border bg-claude-surface overflow-y-auto">
        <div className="sticky top-0 px-3 py-2 bg-claude-surface border-b border-claude-border text-[10px] font-mono uppercase text-claude-text-secondary">Open tasks · {openTasks.length}</div>
        {openTasks.map(task => {
          const suggestion = suggestTaskEventColor(task);
          const colorId = taskColorOverrides[task.id] || suggestion.colorId;
          const color = EVENT_COLORS.find(candidate => candidate.id === colorId) || EVENT_COLORS[4];
          return <div key={task.id} draggable onDragStart={event => { setDraggedTask(task); event.dataTransfer.effectAllowed = 'copy'; }} onDragEnd={() => setDraggedTask(null)} className="group h-10 px-2 border-b border-claude-border/60 flex items-center gap-1.5 cursor-grab hover:bg-claude-surface-hover">
            <GripVertical size={11} className="flex-shrink-0 text-claude-text-secondary/60"/>
            <div className="min-w-0 flex-1 truncate text-[11px] font-mono text-claude-text" title={task.title}>{task.title}</div>
            <label className="relative flex h-6 w-7 flex-shrink-0 items-center justify-center rounded hover:bg-claude-bg" title={`Suggested ${color.name}: ${suggestion.reason}. Red events trigger Pomodoro planning.`}>
              <span className="h-3 w-3 rounded-full border border-white/20" style={{ backgroundColor: color.hex }}/>
              <select
                aria-label={`Calendar color for ${task.title}`}
                value={colorId}
                onChange={event => setTaskColorOverrides(current => ({ ...current, [task.id]: event.target.value }))}
                onClick={event => event.stopPropagation()}
                onPointerDown={event => event.stopPropagation()}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
              >
                {EVENT_COLORS.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
              </select>
            </label>
          </div>;
        })}
        <div className="px-3 py-2 text-[9px] leading-4 font-mono text-claude-text-secondary">Colors are suggested from task type and remain editable here or in Google Calendar. Red events trigger Pomodoro planning.</div>
      </aside>
      <main className="flex-1 min-w-0 relative bg-white">
        <webview ref={webviewRef} src={CALENDAR_URL} partition="persist:google-calendar" className="absolute inset-0 w-full h-full" webpreferences="contextIsolation=yes" allowpopups />
        {draggedTask && <div onDragOver={event => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }} onDrop={event => void createAtDrop(event)} className="absolute inset-0 z-20 grid grid-cols-7 bg-slate-950/60 backdrop-blur-[1px]">
          {['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(day => <div key={day} className="relative border-r border-white/30"><div className="h-8 flex items-center justify-center bg-red-500/80 text-white text-xs font-mono font-bold">{day}</div><div className="absolute inset-x-0 top-8 bottom-0 grid grid-rows-12">{Array.from({ length: 12 }, (_, hour) => <div key={hour} className="border-t border-white/20 px-1 text-[9px] text-white/70">{8 + hour}:00</div>)}</div></div>)}
          <div className="absolute inset-0 pointer-events-none flex items-center justify-center"><div className="px-4 py-2 bg-black/80 border border-red-400 text-white text-xs font-mono">Drop “{draggedTask.title}” at a day and time</div></div>
        </div>}
      </main>
    </div>
  </div>;
}

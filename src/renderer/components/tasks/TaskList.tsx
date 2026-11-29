import React, { useEffect, useState, useCallback } from 'react';
import { Clock3, ListTodo, Pause, Play, Plus, StopCircle, RefreshCw, ChevronRight } from 'lucide-react';
import { useUIStore } from '../../stores/ui.store';
import { useTaskStore } from '../../stores/task.store';
import { useSessionStore } from '../../stores/session.store';
import { formatPomodoroTime } from '../../../shared/utils/pomodoro';
import { getLinearFocusGroupLabel } from '../../../shared/utils/linear-focus';
import { selectTaskPreview } from '../../../shared/utils/task-preview';
import TaskItem from './TaskItem';
import PomodoroCompletionDialog from './PomodoroCompletionDialog';
import PomodoroSetupDialog from './PomodoroSetupDialog';
import { APP_NAME } from '../../../shared/constants/brand';

export default function TaskList({ mode = 'workspace' }: { mode?: 'snapshot' | 'workspace' }) {
  const isSnapshot = mode === 'snapshot';
  const openTasksView = useUIStore(state => state.openTasksView);
  const isTasksViewActive = useUIStore(state => state.isTasksViewActive);
  const {
    tasks,
    focusModeEnabled,
    activeTaskId,
    pomodoroState,
    isLoaded,
    loadTasks,
    refreshTasks,
    remoteConfigured,
    remoteError,
    isSyncing,
    addTask,
    updateTask,
    deleteTask,
    reorderTasks,
    markTaskDone,
    addSubtask,
    toggleSubtask,
    deleteSubtask,
    pausePomodoro,
    resumePomodoro,
    stopPomodoro,
    syncPomodoroState,
    provider,
    romaSyncError,
    refreshRemote,
  } = useTaskStore();
  const setActiveSession = useSessionStore((state) => state.setActiveSession);
  const isRoma = provider === 'roma';
  // Whether the active task source can take writes (Roma, or a verified Linear key).
  const sourceReady = isRoma || remoteConfigured;

  const [isAdding, setIsAdding] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [setupTaskId, setSetupTaskId] = useState<string | null>(null);

  useEffect(() => {
    if (!isLoaded) {
      loadTasks();
    }
  }, [isLoaded, loadTasks]);

  // Roma connected/disconnected/list changed → reload from the right provider.
  useEffect(() => window.electronAPI.roma?.onChanged?.(() => { void loadTasks(); }), [loadTasks]);

  // Roma-backed to-dos: refresh when the window regains focus and every 60s.
  useEffect(() => {
    if (provider !== 'roma') return;
    const onFocus = () => { void refreshRemote(); };
    window.addEventListener('focus', onFocus);
    const timer = window.setInterval(onFocus, 60_000);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(timer);
    };
  }, [provider, refreshRemote]);

  useEffect(() => {
    if (isSnapshot && isTasksViewActive) return;
    const stopStateListener = window.electronAPI.pomodoro.onStateChanged(syncPomodoroState);
    const stopUIListener = window.electronAPI.pomodoro.onUIRequested((request) => {
      if (request.sessionId) setActiveSession(request.sessionId);
      if (request.action === 'start-first') {
        const firstTask = [...useTaskStore.getState().tasks]
          .sort((a, b) => a.order - b.order)
          .find((task) => task.status !== 'done');
        if (firstTask) setSetupTaskId(firstTask.id);
        else if (isSnapshot) openTasksView();
        else setIsAdding(true);
      }
    });
    return () => {
      stopStateListener();
      stopUIListener();
    };
  }, [setActiveSession, syncPomodoroState, isSnapshot, isTasksViewActive, openTasksView]);

  const sortedTasks = [...tasks].sort((a, b) => a.order - b.order);
  const assignedTaskIds = new Set(tasks.map(task => task.id));

  const handleAddTask = useCallback(async () => {
    const trimmed = newTaskTitle.trim();
    if (trimmed) {
      try { await addTask(trimmed); } catch { return; }
      setNewTaskTitle('');
      setIsAdding(false);
    }
  }, [newTaskTitle, addTask]);

  const handleAddKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      handleAddTask();
    } else if (e.key === 'Escape') {
      setNewTaskTitle('');
      setIsAdding(false);
    }
  }, [handleAddTask]);

  const handleToggleDone = useCallback((id: string) => {
    const task = tasks.find(t => t.id === id);
    if (!task) return;

    if (task.status === 'done') {
      // Un-complete: set back to pending
      void updateTask(id, { status: 'pending', completedAt: undefined }).catch(() => undefined);
    } else {
      void markTaskDone(id).catch(() => undefined);
    }
  }, [tasks, updateTask, markTaskDone]);

  const handleDragStart = useCallback((e: React.DragEvent, id: string) => {
    setDraggedId(id);
    e.dataTransfer.effectAllowed = 'move';
  }, []);

  const handleDragEnd = useCallback(() => {
    setDraggedId(null);
    setDragOverId(null);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  }, []);

  const handleDragEnter = useCallback((id: string) => {
    setDragOverId(id);
  }, []);

  const handleDragLeave = useCallback(() => {
    setDragOverId(null);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent, targetId: string) => {
    e.preventDefault();
    if (tasks.some(task => task.externalFocusGroup) || !draggedId || draggedId === targetId) {
      setDraggedId(null);
      setDragOverId(null);
      return;
    }

    const sorted = [...tasks].sort((a, b) => a.order - b.order);
    const fromIdx = sorted.findIndex(t => t.id === draggedId);
    const toIdx = sorted.findIndex(t => t.id === targetId);
    if (fromIdx < 0 || toIdx < 0) return;

    const reordered = [...sorted];
    const [moved] = reordered.splice(fromIdx, 1);
    reordered.splice(toIdx, 0, moved);

    void reorderTasks(reordered).catch(() => undefined);
    setDraggedId(null);
    setDragOverId(null);
  }, [draggedId, tasks, reorderTasks]);

  const pendingCount = tasks.filter(t => t.status !== 'done').length;
  const totalCount = tasks.length;
  const doneCount = totalCount - pendingCount;
  const setupTask = setupTaskId ? tasks.find((task) => task.id === setupTaskId) : undefined;

  const startFirstTask = useCallback(() => {
    if (pomodoroState.status !== 'idle') {
      if (pomodoroState.sessionId) setActiveSession(pomodoroState.sessionId);
      return;
    }
    const firstTask = [...tasks]
      .sort((a, b) => a.order - b.order)
      .find((task) => task.status !== 'done');
    if (firstTask) setSetupTaskId(firstTask.id);
    else setIsAdding(true);
  }, [pomodoroState, setActiveSession, tasks]);

  const finishTaskAndMoveNext = useCallback(async (taskId: string) => {
    await markTaskDone(taskId);
    const nextTask = [...useTaskStore.getState().tasks]
      .sort((a, b) => a.order - b.order)
      .find((task) => task.status !== 'done');
    if (nextTask) setSetupTaskId(nextTask.id);
  }, [markTaskDone]);

  if (isSnapshot) {
    const preview = selectTaskPreview(tasks);
    return <section aria-label="Task preview" className="bg-ink-1 py-2.5 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.05)]">
      <button onClick={openTasksView} title="Open full task list" className="w-full flex items-center gap-2 px-3 pb-1.5 text-left text-[11px] uppercase tracking-[0.04em] text-fg-4 hover:text-claude-text">
        <ListTodo size={12} className="text-accent" />
        <span className="flex-1">{isRoma ? 'Roma to-dos' : 'Linear issues'} <span className="text-accent">{tasks.length}</span></span>
        <ChevronRight size={12} />
      </button>
      {preview.map(task => <button key={task.id} onClick={openTasksView} title={task.title} className="w-full flex min-w-0 items-center gap-2 px-3 py-1.5 text-left hover:bg-claude-surface-hover">
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${task.status === 'active' ? 'bg-accent' : 'bg-claude-text-secondary'}`} />
        <span className="truncate text-[12px] text-fg">{task.title}</span>
      </button>)}
      {!preview.length && <p className="px-3 py-1 text-[11px] text-fg-4">{isRoma ? 'No open to-dos.' : isSyncing ? 'Loading issues…' : !remoteConfigured ? 'Connect Linear in Settings.' : 'No issues outside Backlog or Triage.'}</p>}
      {(isRoma ? romaSyncError : remoteError) && <p role="alert" className="px-3 text-[10px] text-amber">{isRoma ? 'Roma' : 'Linear'} sync needs attention.</p>}
      <button onClick={openTasksView} className="px-3 pt-1.5 text-[11px] text-accent hover:underline">{isRoma ? 'Show all to-dos' : 'Show all issues'} ({tasks.length})</button>
      {setupTask && <PomodoroSetupDialog task={setupTask} onClose={() => setSetupTaskId(null)} />}
      {!isTasksViewActive && <PomodoroCompletionDialog onPlanNextSlot={setSetupTaskId} onFinishTask={taskId => { void finishTaskAndMoveNext(taskId).catch(() => undefined); }} />}
    </section>;
  }

  return (
    <div className="group/today bg-ink-1 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.05)] pt-2.5 pb-2">
      {/* Header */}
      <div className="px-3 py-1.5 flex items-center gap-2">
        <ListTodo size={12} className="text-accent" />
        <span className="text-[11px] text-fg-4 uppercase tracking-[0.04em] flex-1">
          {isRoma ? 'Today' : 'Linear issues'}
          {isRoma && (
            <span className="ml-1.5 normal-case tracking-normal text-fg-5" title="To-dos are synced with Roma">· Roma</span>
          )}
          {pendingCount > 0 && (
            <span className="ml-1.5 text-[9px] text-accent">
              {pendingCount}
            </span>
          )}
        </span>
        <button onClick={() => void refreshTasks().catch(() => undefined)} disabled={isSyncing || !sourceReady} title={isRoma ? 'Refresh Roma to-dos' : 'Refresh Linear issues'} className="p-0.5 text-claude-text-secondary disabled:opacity-40">
          <RefreshCw size={12} className={isSyncing ? 'animate-spin' : ''} />
        </button>
        <button
          onClick={startFirstTask}
          className={`transition-colors ${
            pomodoroState.status !== 'idle'
              ? 'text-accent hover:text-accent-text'
              : 'text-fg-5 hover:text-fg-2 opacity-0 group-hover/today:opacity-100'
          }`}
          title={pomodoroState.status === 'idle' ? 'Start first task Pomodoro' : 'Open active focus session'}
        >
          <Clock3 size={11} />
        </button>
        <button
          onClick={() => setIsAdding(true)}
          disabled={!sourceReady}
          className="text-fg-5 hover:text-fg-2 transition-colors opacity-0 group-hover/today:opacity-100"
          title={isRoma ? 'Add to-do' : 'Create Linear issue'}
        >
          <Plus size={12} />
        </button>
        {totalCount > 0 && (
          <span className="font-mono text-[11px] text-fg-4 tabular-nums" title={`${pendingCount} remaining`}>
            {doneCount} / {totalCount}
          </span>
        )}
      </div>

      {isRoma && romaSyncError && (
        <div className="mx-2.5 mb-1.5 flex items-start gap-1.5 text-[11px] leading-snug text-amber/90" title={romaSyncError}>
          <span className="mt-[5px] inline-block h-[5px] w-[5px] flex-shrink-0 rounded-full bg-amber" />
          <span className="line-clamp-2">{romaSyncError}</span>
        </div>
      )}

      {!isRoma && !remoteConfigured && isLoaded && <div className="px-3 pb-2 text-[12px] text-fg-secondary">
        Connect Linear to show your assigned issues.
        <button className="ml-1 underline" onClick={() => useUIStore.getState().openSettings('general')}>Connect Linear</button>
      </div>}
      {!isRoma && remoteError && <p role="alert" className="px-3 pb-2 text-[11px] text-amber">Linear sync failed: {remoteError}</p>}
      {!isRoma && remoteConfigured && !isSyncing && !remoteError && tasks.length === 0 && <p className="px-3 pb-2 text-[12px] text-fg-secondary">No open issues assigned to you.</p>}

      {/* Active timer — the same clock is also kept alive in the system menu bar. */}
      {pomodoroState.status !== 'idle' && (
        <div className="mx-2 mb-1.5 shadow-[inset_0_0_0_1px_rgb(var(--accent-rgb)/0.35)] bg-[rgb(var(--accent-rgb)/0.08)] px-2.5 py-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => pomodoroState.status === 'paused' ? void resumePomodoro() : void pausePomodoro()}
              disabled={pomodoroState.status === 'completed'}
              className="text-accent hover:text-accent-text disabled:opacity-30"
              title={pomodoroState.status === 'paused' ? 'Resume' : 'Pause'}
            >
              {pomodoroState.status === 'paused' ? <Play size={12} /> : <Pause size={12} />}
            </button>
            <button
              type="button"
              onClick={() => pomodoroState.sessionId && setActiveSession(pomodoroState.sessionId)}
              className="min-w-0 flex-1 text-left"
              title={pomodoroState.sessionId ? 'Open focus session' : `Outside ${APP_NAME} focus`}
            >
              <span className="block truncate text-[12px] font-medium text-fg">{pomodoroState.taskTitle}</span>
              <span className="block truncate text-[11px] text-fg-3">{pomodoroState.subtaskTitle}</span>
            </button>
            <span className="font-mono text-[12px] font-medium tabular-nums text-accent-text">
              {formatPomodoroTime(pomodoroState.remainingSeconds)}
            </span>
            <button
              type="button"
              onClick={() => void stopPomodoro()}
              className="text-fg-4 hover:text-diff-del"
              title="Stop Pomodoro"
            >
              <StopCircle size={11} />
            </button>
          </div>
          {pomodoroState.external && (
            <div className="mt-1 text-[10px] uppercase tracking-[0.04em] text-amber/80">Outside {APP_NAME} · menu bar active</div>
          )}
        </div>
      )}

      {/* Task list */}
      <div>
        {sortedTasks.map((task, index) => {
          const isCurrent = task.id === activeTaskId;

          return (
            <div key={task.id} className={`${task.externalParent ? 'ml-4' : ''} ${focusModeEnabled && isCurrent ? 'bg-accent/5 border-l-2 border-accent py-1' : ''}`}>
              {task.externalFocusGroup && task.externalFocusGroup !== sortedTasks[index - 1]?.externalFocusGroup && <h3 className="px-3 pt-4 pb-2 text-xs font-semibold text-claude-text-secondary">{getLinearFocusGroupLabel(task)}</h3>}
              {task.externalParent && !sortedTasks.some(parent => parent.id === task.externalParent?.id && parent.externalFocusGroup === task.externalFocusGroup) && (task.externalParent.id !== sortedTasks[index - 1]?.externalParent?.id || task.externalFocusGroup !== sortedTasks[index - 1]?.externalFocusGroup) && <div className="px-3 py-1 text-xs text-claude-text-secondary" title="Parent issue (context)">{task.externalParent.identifier} · {task.externalParent.title}</div>}
              <TaskItem
                task={task}
                assignedTaskIds={assignedTaskIds}
                isActive={isCurrent}
                isDragging={draggedId === task.id}
                isDragOver={dragOverId === task.id && draggedId !== task.id}
                onUpdate={(id, updates) => { void updateTask(id, updates).catch(() => undefined); }}
                onDelete={(id) => { void deleteTask(id).catch(() => undefined); }}
                onToggleDone={handleToggleDone}
                onStartPomodoro={setSetupTaskId}
                onAddSubtask={(id, title) => { void addSubtask(id, title).catch(() => undefined); }}
                onToggleSubtask={(id, subtaskId) => { void toggleSubtask(id, subtaskId).catch(() => undefined); }}
                onDeleteSubtask={(id, subtaskId) => { void deleteSubtask(id, subtaskId).catch(() => undefined); }}
                onDragStart={handleDragStart}
                onDragEnd={handleDragEnd}
                onDragOver={handleDragOver}
                onDragEnter={handleDragEnter}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
              />
            </div>
          );
        })}
      </div>

      {/* Inline add input */}
      {isAdding && (
        <div className="px-2.5 py-1">
          <input
            type="text"
            value={newTaskTitle}
            onChange={(e) => setNewTaskTitle(e.target.value)}
            onKeyDown={handleAddKeyDown}
            onBlur={() => {
              if (!newTaskTitle.trim()) {
                setIsAdding(false);
              }
            }}
            placeholder={isRoma ? 'New to-do...' : 'New Linear issue...'}
            className="w-full bg-transparent text-[12.5px] text-fg placeholder:text-fg-5 focus:outline-none border-b border-line focus:border-accent"
            autoFocus
          />
        </div>
      )}

      {setupTask && (
        <PomodoroSetupDialog task={setupTask} onClose={() => setSetupTaskId(null)} />
      )}
      <PomodoroCompletionDialog
        onPlanNextSlot={setSetupTaskId}
        onFinishTask={(taskId) => void finishTaskAndMoveNext(taskId)}
      />
    </div>
  );
}

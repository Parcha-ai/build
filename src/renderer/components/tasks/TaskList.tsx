import React, { useEffect, useState, useCallback, useMemo } from 'react';
import { ListTodo, Plus, Focus, Square, CheckSquare, RotateCcw } from 'lucide-react';
import { useTaskStore } from '../../stores/task.store';
import { useUIStore } from '../../stores/ui.store';
import TaskItem, { PriorityIcon } from './TaskItem';
import type { FocusTask } from '../../../shared/types';

export default function TaskList({ mode = 'workspace' }: { mode?: 'snapshot' | 'workspace' }) {
  const {
    tasks,
    focusModeEnabled,
    activeTaskId,
    isLoaded,
    loadTasks,
    addTask,
    updateTask,
    deleteTask,
    reorderTasks,
    markTaskDone,
    toggleFocusMode,
    addSubtask,
    toggleSubtask,
    deleteSubtask,
  } = useTaskStore();
  const openTasksView = useUIStore(state => state.openTasksView);

  const [isAdding, setIsAdding] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | FocusTask['status']>('all');
  const [teamFilter, setTeamFilter] = useState('all');
  const [projectFilter, setProjectFilter] = useState('all');
  const [priorityFilter, setPriorityFilter] = useState('all');
  const [labelFilter, setLabelFilter] = useState('all');
  const [cycleFilter, setCycleFilter] = useState('current');

  useEffect(() => {
    if (!isLoaded) {
      loadTasks();
    }
  }, [isLoaded, loadTasks]);

  const teamOptions = useMemo(() => Array.from(new Map(tasks
    .filter(task => task.externalTeamId)
    .map(task => [task.externalTeamId!, task.externalTeamKey || task.externalTeamName || 'Team'])).entries()), [tasks]);
  const projectOptions = useMemo(() => Array.from(new Map(tasks
    .filter(task => task.externalProjectId)
    .map(task => [task.externalProjectId!, task.externalProjectName || 'Project'])).entries()), [tasks]);
  const labelOptions = useMemo(() => Array.from(new Map(tasks
    .flatMap(task => task.externalLabels || [])
    .map(label => [label.id, label.name])).entries()).sort((a, b) => a[1].localeCompare(b[1])), [tasks]);
  const cycleOptions = useMemo(() => Array.from(new Map(tasks
    .filter(task => task.externalCycleId)
    .map(task => [task.externalCycleId!, task.externalCycleName || `Cycle ${task.externalCycleNumber}`])).entries()), [tasks]);
  const isInCurrentCycle = useCallback((task: FocusTask) => {
    if (!task.externalCycleId) return false;
    const now = Date.now();
    const starts = task.externalCycleStartsAt ? new Date(task.externalCycleStartsAt).getTime() : Number.NEGATIVE_INFINITY;
    const ends = task.externalCycleEndsAt ? new Date(task.externalCycleEndsAt).getTime() : Number.POSITIVE_INFINITY;
    return starts <= now && now <= ends;
  }, []);
  const filteredTasks = useMemo(() => [...tasks]
    .filter(task => task.status !== 'done')
    .filter(task => statusFilter === 'all' || task.status === statusFilter)
    .filter(task => teamFilter === 'all' || task.externalTeamId === teamFilter)
    .filter(task => projectFilter === 'all' || (projectFilter === 'none' ? !task.externalProjectId : task.externalProjectId === projectFilter))
    .filter(task => priorityFilter === 'all' || String(task.externalPriority ?? 0) === priorityFilter)
    .filter(task => labelFilter === 'all' || (labelFilter === 'none' ? !(task.externalLabels?.length) : task.externalLabels?.some(label => label.id === labelFilter)))
    .filter(task => cycleFilter === 'all' || (cycleFilter === 'current' ? isInCurrentCycle(task) : cycleFilter === 'none' ? !task.externalCycleId : task.externalCycleId === cycleFilter))
    .sort((a, b) => a.order - b.order), [tasks, statusFilter, teamFilter, projectFilter, priorityFilter, labelFilter, cycleFilter, isInCurrentCycle]);
  const displayedTasks = useMemo(() => {
    if (mode === 'workspace') return filteredTasks;
    return [...tasks]
      .filter(task => task.status !== 'done')
      .filter(isInCurrentCycle)
      // The compact list mirrors the first five items in the manually ordered
      // Linear queue, so dragging in the workspace directly controls this view.
      .sort((a, b) => a.order - b.order)
      .slice(0, 5);
  }, [filteredTasks, isInCurrentCycle, mode, tasks]);
  const filtersActive = statusFilter !== 'all' || teamFilter !== 'all' || projectFilter !== 'all' || priorityFilter !== 'all' || labelFilter !== 'all' || cycleFilter !== 'current';
  const resetFilters = useCallback(() => {
    setStatusFilter('all');
    setTeamFilter('all');
    setProjectFilter('all');
    setPriorityFilter('all');
    setLabelFilter('all');
    setCycleFilter('current');
  }, []);

  const urgencyGroups = useMemo(() => {
    const definitions = [
      { priority: 1, label: 'Urgent' }, { priority: 2, label: 'High' },
      { priority: 3, label: 'Normal' }, { priority: 4, label: 'Low' },
      { priority: 0, label: 'No priority' },
    ];
    return definitions.map(group => ({ ...group, tasks: displayedTasks.filter(task => (task.externalPriority ?? 0) === group.priority) })).filter(group => group.tasks.length);
  }, [displayedTasks]);
  const renderEntries = useMemo(() => mode === 'workspace'
    ? urgencyGroups.flatMap(group => group.tasks.map((task, index) => ({ task, group: index === 0 ? group : null })))
    // Keep this defensive cap even if the upstream filtering changes. The
    // global sidebar is a priority snapshot, never the full task browser.
    : displayedTasks.slice(0, 5).map(task => ({ task, group: null })), [displayedTasks, mode, urgencyGroups]);

  const handleAddTask = useCallback(async () => {
    const trimmed = newTaskTitle.trim();
    if (trimmed) {
      await addTask(trimmed);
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
      updateTask(id, { status: 'pending', completedAt: undefined });
    } else {
      markTaskDone(id);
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
    if (!draggedId || draggedId === targetId) {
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

    reorderTasks(reordered);
    setDraggedId(null);
    setDragOverId(null);
  }, [draggedId, tasks, reorderTasks]);

  const pendingCount = tasks.filter(t => t.status !== 'done').length;

  return (
    <div className={mode === 'snapshot' ? 'min-w-0 overflow-hidden' : 'mb-3 min-w-0'}>
      <div className={mode === 'workspace' ? 'sticky top-0 z-30 border-b border-claude-border bg-claude-surface/95 backdrop-blur' : ''}>
      {/* Header */}
      <div className="h-8 px-3 flex items-center gap-2">
        <ListTodo size={12} className="text-emerald-400" />
        <button
          type="button"
          onClick={mode === 'snapshot' ? openTasksView : undefined}
          className="text-left text-[10px] font-bold text-claude-text-secondary hover:text-claude-text uppercase tracking-wider flex-1"
          title={mode === 'snapshot' ? 'Open Tasks workspace' : undefined}
        >
          Tasks
          {pendingCount > 0 && (
            <span className="ml-1.5 text-[9px] text-emerald-400">
              {pendingCount}
            </span>
          )}
        </button>
        {mode === 'workspace' && filtersActive && (
          <button onClick={resetFilters} title="Reset filters" className="p-0.5 text-claude-text-secondary hover:text-claude-text">
            <RotateCcw size={11} />
          </button>
        )}
        <button
          onClick={toggleFocusMode}
          className={`p-0.5 transition-colors ${
            focusModeEnabled
              ? 'text-green-400 hover:text-green-300'
              : 'text-claude-text-secondary hover:text-claude-text'
          }`}
          title={focusModeEnabled ? 'Disable Focus Mode' : 'Enable Focus Mode'}
        >
          <Focus size={12} />
        </button>
        <button
          onClick={() => setIsAdding(true)}
          className="p-0.5 text-claude-text-secondary hover:text-claude-text transition-colors"
          title="Add Task"
        >
          <Plus size={12} />
        </button>
      </div>

      {mode === 'workspace' && (
        <div className="px-2 pb-2 grid grid-cols-6 gap-1">
          <select
            aria-label="Filter tasks by status"
            value={statusFilter}
            onChange={event => setStatusFilter(event.target.value as 'all' | FocusTask['status'])}
            className="min-w-0 bg-claude-bg border border-claude-border px-1 py-1 text-[9px] font-mono text-claude-text focus:outline-none focus:border-emerald-500"
          >
            <option value="all">All statuses</option>
            <option value="pending">Pending</option>
            <option value="active">Active</option>
          </select>
          <select
            aria-label="Filter tasks by team"
            value={teamFilter}
            onChange={event => setTeamFilter(event.target.value)}
            className="min-w-0 bg-claude-bg border border-claude-border px-1 py-1 text-[9px] font-mono text-claude-text focus:outline-none focus:border-emerald-500"
          >
            <option value="all">All teams</option>
            {teamOptions.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <select
            aria-label="Filter tasks by project"
            value={projectFilter}
            onChange={event => setProjectFilter(event.target.value)}
            className="min-w-0 bg-claude-bg border border-claude-border px-1 py-1 text-[9px] font-mono text-claude-text focus:outline-none focus:border-emerald-500"
          >
            <option value="all">All projects</option>
            <option value="none">No project</option>
            {projectOptions.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <select aria-label="Filter tasks by priority" value={priorityFilter} onChange={event => setPriorityFilter(event.target.value)} className="min-w-0 bg-claude-bg border border-claude-border px-1 py-1 text-[9px] font-mono text-claude-text focus:outline-none focus:border-emerald-500">
            <option value="all">All priorities</option><option value="1">Urgent</option><option value="2">High</option><option value="3">Normal</option><option value="4">Low</option><option value="0">No priority</option>
          </select>
          <select aria-label="Filter tasks by tag" value={labelFilter} onChange={event => setLabelFilter(event.target.value)} className="min-w-0 bg-claude-bg border border-claude-border px-1 py-1 text-[9px] font-mono text-claude-text focus:outline-none focus:border-emerald-500">
            <option value="all">All tags</option><option value="none">No tags</option>{labelOptions.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <select aria-label="Filter tasks by cycle" value={cycleFilter} onChange={event => setCycleFilter(event.target.value)} className="min-w-0 bg-claude-bg border border-claude-border px-1 py-1 text-[9px] font-mono text-claude-text focus:outline-none focus:border-emerald-500">
            <option value="current">Current cycle</option><option value="all">All cycles</option><option value="none">No cycle</option>{cycleOptions.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </div>
      )}
      </div>

      {/* Task list */}
      <div className={mode === 'snapshot' ? 'max-h-40 overflow-hidden' : undefined}>
        {displayedTasks.length === 0 && mode === 'workspace' && (
          <div className="px-3 py-2 text-[9px] font-mono text-claude-text-secondary">No open assigned tasks{filtersActive ? ' match these filters' : ''}.</div>
        )}
        {renderEntries.map(({ task, group }) => {
          const isCurrent = task.id === activeTaskId;
          const isDimmed = focusModeEnabled && !isCurrent && task.status !== 'done';

          // In focus mode: active task is prominent, others are collapsed
          if (focusModeEnabled && !isCurrent) {
            return (
              <div
                key={task.id}
                className="px-2 py-0.5 flex items-center gap-1.5 opacity-30"
              >
                {task.status === 'done' ? (
                  <CheckSquare size={9} className="text-green-500/50 flex-shrink-0" />
                ) : (
                  <Square size={9} className="text-claude-text-secondary/50 flex-shrink-0" />
                )}
                <span className={`text-[9px] font-mono truncate ${
                  task.status === 'done' ? 'line-through text-claude-text-secondary/30' : 'text-claude-text-secondary/50'
                }`}>
                  {task.title}
                </span>
              </div>
            );
          }

          return (
            <React.Fragment key={task.id}>
            {group && <div className="sticky top-[58px] z-20 h-7 px-3 flex items-center gap-2 border-y border-claude-border/50 bg-claude-surface text-[9px] font-mono font-semibold uppercase tracking-wider text-claude-text-secondary"><PriorityIcon priority={group.priority} /><span>{group.label}</span><span className="text-claude-text-secondary/50">{group.tasks.length}</span><div className="h-px flex-1 bg-claude-border/50" /></div>}
            <div className={focusModeEnabled && isCurrent ? 'bg-green-500/5 border-l-2 border-green-500 py-1' : ''}>
              <TaskItem
                task={task}
                isActive={isCurrent}
                isDragging={draggedId === task.id}
                isDragOver={dragOverId === task.id && draggedId !== task.id}
                onUpdate={updateTask}
                onDelete={deleteTask}
                onToggleDone={handleToggleDone}
                onAddSubtask={addSubtask}
                onToggleSubtask={toggleSubtask}
                onDeleteSubtask={deleteSubtask}
                onDragStart={handleDragStart}
                onDragEnd={handleDragEnd}
                onDragOver={handleDragOver}
                onDragEnter={handleDragEnter}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
              />
            </div>
            </React.Fragment>
          );
        })}
      </div>

      {mode === 'snapshot' && pendingCount > displayedTasks.length && (
        <button
          type="button"
          onClick={openTasksView}
          className="w-full px-3 py-1 text-left text-[9px] font-mono text-emerald-400/80 hover:text-emerald-300 hover:bg-claude-surface-hover"
        >
          View all {pendingCount} assigned tasks →
        </button>
      )}

      {/* Inline add input */}
      {isAdding && (
        <div className="px-2 py-1">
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
            placeholder="New task..."
            className="w-full bg-transparent text-[11px] font-mono text-claude-text placeholder:text-claude-text-secondary focus:outline-none border-b border-claude-border focus:border-emerald-500"
            autoFocus
          />
        </div>
      )}
    </div>
  );
}

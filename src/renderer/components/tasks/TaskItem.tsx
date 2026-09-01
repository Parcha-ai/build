import React, { useState, useRef, useEffect } from 'react';
import { GripVertical, X, Square, CheckSquare, Link2, Unlink, Plus, ChevronDown, ChevronRight, AlertCircle } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import type { FocusTask } from '../../../shared/types';

interface TaskItemProps {
  task: FocusTask;
  isActive: boolean;
  onUpdate: (id: string, updates: Partial<FocusTask>) => void;
  onDelete: (id: string) => void;
  onToggleDone: (id: string) => void;
  onAddSubtask: (taskId: string, title: string) => void;
  onToggleSubtask: (taskId: string, subtaskId: string) => void;
  onDeleteSubtask: (taskId: string, subtaskId: string) => void;
  isDragging: boolean;
  isDragOver: boolean;
  onDragStart: (e: React.DragEvent, id: string) => void;
  onDragEnd: () => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragEnter: (id: string) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent, id: string) => void;
}

export function PriorityIcon({ priority }: { priority: number }) {
  if (priority === 1) return <AlertCircle size={13} className="text-orange-400" strokeWidth={2.4} />;
  const activeBars = priority === 2 ? 3 : priority === 3 ? 2 : priority === 4 ? 1 : 0;
  return (
    <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true" className={activeBars ? 'text-claude-text-secondary' : 'text-claude-text-secondary/40'}>
      {[4, 7, 10].map((height, index) => (
        <rect key={height} x={1 + index * 4} y={13 - height} width="2.5" height={height} rx="1" fill="currentColor" opacity={index < activeBars ? 1 : 0.25} />
      ))}
    </svg>
  );
}

export default function TaskItem({
  task,
  isActive,
  onUpdate,
  onDelete,
  onToggleDone,
  onAddSubtask,
  onToggleSubtask,
  onDeleteSubtask,
  isDragging,
  isDragOver,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragEnter,
  onDragLeave,
  onDrop,
}: TaskItemProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState(task.title);
  const [showSessionPicker, setShowSessionPicker] = useState(false);
  const [showSubtasks, setShowSubtasks] = useState(false);
  const [addingSubtask, setAddingSubtask] = useState(false);
  const [newSubtaskTitle, setNewSubtaskTitle] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const subtaskInputRef = useRef<HTMLInputElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const sessions = useSessionStore((s) => s.sessions);

  // Close session picker on outside click
  useEffect(() => {
    if (!showSessionPicker) return;
    const handleClick = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setShowSessionPicker(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [showSessionPicker]);

  const linkedSession = task.sessionId ? sessions.find(s => s.id === task.sessionId) : null;
  // Sessions available to link (exclude forks)
  const linkableSessions = sessions.filter(s => !s.parentSessionId);

  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing]);

  const handleSave = () => {
    const trimmed = editValue.trim();
    if (trimmed && trimmed !== task.title) {
      onUpdate(task.id, { title: trimmed });
    } else {
      setEditValue(task.title);
    }
    setIsEditing(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      handleSave();
    } else if (e.key === 'Escape') {
      setEditValue(task.title);
      setIsEditing(false);
    }
  };

  const isDone = task.status === 'done';

  return (
    <>
    <div
      draggable
      onDragStart={(e) => onDragStart(e, task.id)}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragEnter={() => onDragEnter(task.id)}
      onDragLeave={onDragLeave}
      onDrop={(e) => onDrop(e, task.id)}
      className={`group flex h-8 min-w-0 max-w-full items-center gap-1 overflow-hidden px-2 transition-colors border-b border-claude-border/20 ${
        isDragging ? 'opacity-30' : 'hover:bg-claude-surface-hover'
      } ${isDragOver ? 'border-t-2 border-emerald-400' : ''} ${
        isActive ? 'border-l-2 border-green-500 bg-green-500/5' : 'border-l-2 border-transparent'
      }`}
    >
      {/* Linear-style first column: disclosure when nested, drag affordance otherwise. */}
      <div className="flex h-5 w-3 flex-shrink-0 items-center justify-center">
        {(task.subtasks?.length || 0) > 0 ? (
          <button
            onClick={(e) => { e.stopPropagation(); setShowSubtasks(!showSubtasks); }}
            className="flex h-5 w-3 items-center justify-center text-claude-text-secondary/70 hover:text-claude-text"
            aria-label={showSubtasks ? 'Collapse subissues' : 'Expand subissues'}
          >
            {showSubtasks ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          </button>
        ) : (
          <GripVertical size={10} className="cursor-grab text-claude-text-secondary opacity-0 transition-opacity group-hover:opacity-40" />
        )}
      </div>

      {/* Linear-style priority glyph. The native select remains the compact editor. */}
      {task.externalIdentifier && (
        <label className="relative flex h-5 w-5 flex-shrink-0 items-center justify-center" title={`Priority: ${task.externalPriorityLabel || 'None'}`}>
          <PriorityIcon priority={task.externalPriority ?? 0} />
          <select
            aria-label={`Priority for ${task.externalIdentifier}`}
            value={task.externalPriority ?? 0}
            onChange={(event) => onUpdate(task.id, { externalPriority: Number(event.target.value) })}
            onClick={(event) => event.stopPropagation()}
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          >
            <option value={0}>No priority</option><option value={1}>Urgent</option><option value={2}>High</option><option value={3}>Normal</option><option value={4}>Low</option>
          </select>
        </label>
      )}

      {/* Checkbox */}
      <button
        onClick={() => onToggleDone(task.id)}
        className="w-4 flex items-center justify-center flex-shrink-0 opacity-0 group-hover:opacity-100 focus:opacity-100 text-claude-text-secondary hover:text-emerald-400 transition-opacity"
        title="Mark complete"
      >
        {isDone ? (
          <CheckSquare size={13} className="text-green-500" />
        ) : (
          <Square size={13} />
        )}
      </button>

      {/* Title */}
      {isEditing ? (
        <input
          ref={inputRef}
          type="text"
          value={editValue}
          onChange={(e) => setEditValue(e.target.value)}
          onBlur={handleSave}
          onKeyDown={handleKeyDown}
          className="flex-1 min-w-0 bg-transparent text-xs font-mono text-claude-text focus:outline-none border-b border-claude-accent"
        />
      ) : (
        <span
          onClick={() => setIsEditing(true)}
          title="Click to edit task title"
          className={`block flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[11px] leading-4 font-mono cursor-text ${
            isDone
              ? 'line-through text-claude-text-secondary/50'
              : 'text-claude-text'
          }`}
        >
          {task.title}
        </span>
      )}

      {/* Keep issue IDs in task metadata; only compact subissue progress is visible. */}
      {(task.subtasks?.length || 0) > 0 && (
        <span className="flex-shrink-0 rounded-full border border-claude-border/60 px-1.5 py-px text-[9px] leading-3 text-claude-text-secondary">
          {task.subtasks!.filter(st => st.done).length}/{task.subtasks!.length}
        </span>
      )}

      {/* Session link indicator / button */}
      <div className="relative flex-shrink-0" ref={pickerRef}>
        {linkedSession ? (
          <button
            onClick={() => setShowSessionPicker(!showSessionPicker)}
            className="opacity-60 group-hover:opacity-100 transition-opacity text-cyan-400 hover:text-cyan-300"
            title={`Linked: ${linkedSession.name}`}
          >
            <Link2 size={10} />
          </button>
        ) : (
          <button
            onClick={() => setShowSessionPicker(!showSessionPicker)}
            className="opacity-0 group-hover:opacity-100 transition-opacity text-claude-text-secondary hover:text-cyan-400"
            title="Link to session"
          >
            <Link2 size={10} />
          </button>
        )}

        {/* Session picker dropdown */}
        {showSessionPicker && (
          <div className="absolute right-0 top-5 z-50 w-56 max-h-48 overflow-y-auto bg-claude-surface border border-claude-border shadow-lg">
            {linkedSession && (
              <button
                onClick={() => {
                  onUpdate(task.id, { sessionId: undefined });
                  setShowSessionPicker(false);
                }}
                className="w-full text-left px-3 py-1.5 text-[10px] font-mono text-red-400 hover:bg-claude-bg flex items-center gap-1.5"
              >
                <Unlink size={9} />
                Unlink session
              </button>
            )}
            <div className="border-t border-claude-border" />
            {linkableSessions.map(s => (
              <button
                key={s.id}
                onClick={() => {
                  onUpdate(task.id, { sessionId: s.id });
                  setShowSessionPicker(false);
                }}
                className={`w-full text-left px-3 py-1.5 text-[10px] font-mono hover:bg-claude-bg truncate ${
                  s.id === task.sessionId ? 'text-cyan-400' : 'text-claude-text'
                }`}
              >
                {s.name}
              </button>
            ))}
            {linkableSessions.length === 0 && (
              <div className="px-3 py-2 text-[9px] font-mono text-claude-text-secondary">
                No sessions available
              </div>
            )}
          </div>
        )}
      </div>

      {/* Add subtask button */}
      <button
        onClick={(e) => { e.stopPropagation(); setAddingSubtask(true); setShowSubtasks(true); }}
        className="flex-shrink-0 opacity-0 group-hover:opacity-100 transition-opacity text-claude-text-secondary hover:text-emerald-400"
        title="Add subtask"
      >
        <Plus size={10} />
      </button>

      {/* Delete button */}
      <button
        onClick={() => onDelete(task.id)}
        className="flex-shrink-0 opacity-0 group-hover:opacity-100 transition-opacity text-claude-text-secondary hover:text-red-400"
      >
        <X size={10} />
      </button>
    </div>

    {/* Subtasks */}
    {showSubtasks && (task.subtasks?.length || addingSubtask) && (
      <div className="ml-8 border-l border-claude-border/30 pl-2 pb-1">
        {(task.subtasks || []).map(st => (
          <div key={st.id} className="group/sub flex items-center gap-1.5 py-0.5">
            <button
              onClick={() => onToggleSubtask(task.id, st.id)}
              className="flex-shrink-0 text-claude-text-secondary hover:text-claude-text"
            >
              {st.done ? (
                <CheckSquare size={11} className="text-green-500/70" />
              ) : (
                <Square size={11} />
              )}
            </button>
            <span className={`text-[11px] font-mono flex-1 ${st.done ? 'line-through text-claude-text-secondary/40' : 'text-claude-text-secondary'}`}>
              {st.title}
            </span>
            <button
              onClick={() => onDeleteSubtask(task.id, st.id)}
              className="opacity-0 group-hover/sub:opacity-100 text-claude-text-secondary hover:text-red-400"
            >
              <X size={8} />
            </button>
          </div>
        ))}
        {addingSubtask && (
          <input
            ref={subtaskInputRef}
            type="text"
            value={newSubtaskTitle}
            onChange={(e) => setNewSubtaskTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && newSubtaskTitle.trim()) {
                onAddSubtask(task.id, newSubtaskTitle.trim());
                setNewSubtaskTitle('');
              } else if (e.key === 'Escape') {
                setAddingSubtask(false);
                setNewSubtaskTitle('');
              }
            }}
            onBlur={() => {
              if (newSubtaskTitle.trim()) {
                onAddSubtask(task.id, newSubtaskTitle.trim());
              }
              setNewSubtaskTitle('');
              setAddingSubtask(false);
            }}
            placeholder="Subtask..."
            className="w-full bg-transparent text-[11px] font-mono text-claude-text placeholder:text-claude-text-secondary/50 focus:outline-none border-b border-claude-border/30 focus:border-emerald-500 py-0.5"
            autoFocus
          />
        )}
      </div>
    )}
    </>
  );
}

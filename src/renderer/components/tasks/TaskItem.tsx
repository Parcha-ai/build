import React, { useState, useRef, useEffect } from 'react';
import { GripVertical, X, Square, CheckSquare, Plus, ChevronDown, ChevronRight, Clock3 } from 'lucide-react';
import type { FocusTask } from '../../../shared/types';
import TaskSessionPicker from './TaskSessionPicker';

interface TaskItemProps {
  task: FocusTask;
  assignedTaskIds?: Set<string>;
  isActive: boolean;
  onUpdate: (id: string, updates: Partial<FocusTask>) => void;
  onDelete: (id: string) => void;
  onToggleDone: (id: string) => void;
  onStartPomodoro: (id: string) => void;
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

export default function TaskItem({
  task,
  assignedTaskIds,
  isActive,
  onUpdate,
  onDelete,
  onToggleDone,
  onStartPomodoro,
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
  const [showSubtasks, setShowSubtasks] = useState(Boolean(task.externalFocusGroup));
  const [addingSubtask, setAddingSubtask] = useState(false);
  const [newSubtaskTitle, setNewSubtaskTitle] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const subtaskInputRef = useRef<HTMLInputElement>(null);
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
  // Assigned children already have their own full rows in the Focus list.
  const visibleSubtasks = (task.subtasks || []).filter(child => !assignedTaskIds?.has(child.id));

  return (
    <>
    <div
      draggable={!task.externalFocusGroup}
      onDragStart={(e) => onDragStart(e, task.id)}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragEnter={() => onDragEnter(task.id)}
      onDragLeave={onDragLeave}
      onDrop={(e) => onDrop(e, task.id)}
      className={`group flex items-center gap-1.5 px-2 py-1 transition-colors ${
        isDragging ? 'opacity-30' : 'hover:bg-claude-surface-hover'
      } ${isDragOver ? 'border-t-2 border-emerald-400' : ''} ${
        isActive ? 'border-l-2 border-green-500 bg-green-500/5' : 'border-l-2 border-transparent'
      }`}
    >
      {/* Drag handle */}
      <div className={`${task.externalFocusGroup ? 'invisible' : 'cursor-grab opacity-0 group-hover:opacity-40'} transition-opacity flex-shrink-0`}>
        <GripVertical size={10} className="text-claude-text-secondary" />
      </div>

      {/* Checkbox */}
      <button
        onClick={() => onToggleDone(task.id)}
        className="flex-shrink-0 text-claude-text-secondary hover:text-claude-text transition-colors"
      >
        {isDone ? (
          <CheckSquare size={14} className="text-green-500" />
        ) : (
          <Square size={14} />
        )}
      </button>

      {/* Subtask expand toggle */}
      {visibleSubtasks.length > 0 && (
        <button
          onClick={(e) => { e.stopPropagation(); setShowSubtasks(!showSubtasks); }}
          className="flex-shrink-0 text-claude-text-secondary hover:text-claude-text"
        >
          {showSubtasks ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
        </button>
      )}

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
          className={`flex-1 min-w-0 text-xs font-mono break-words cursor-text ${
            isDone
              ? 'line-through text-claude-text-secondary/50'
              : 'text-claude-text'
          }`}
        >
          {task.title}
          {task.externalIdentifier && <span className="ml-1 text-[9px] text-claude-text-secondary">{task.externalIdentifier}</span>}
          {(task.subtasks?.length || 0) > 0 && (
            <span className="ml-1 text-[9px] text-claude-text-secondary">
              {(task.subtasks || []).filter(st => st.done).length}/{(task.subtasks || []).length}
            </span>
          )}
        </span>
      )}

      {/* Session link / outside-Build location */}
      <TaskSessionPicker
        selectedSessionId={task.sessionId}
        external={Boolean(task.pomodoroExternal)}
        onSelect={(selection) => onUpdate(task.id, {
          sessionId: selection.external ? undefined : selection.sessionId,
          pomodoroExternal: selection.external,
        })}
      />

      {/* Start a focus slot for this task */}
      {!isDone && (
        <button
          type="button"
          onClick={() => onStartPomodoro(task.id)}
          className={`shrink-0 transition-opacity ${
            isActive
              ? 'text-emerald-400 opacity-100'
              : 'text-claude-text-secondary opacity-0 hover:text-emerald-400 group-hover:opacity-100'
          }`}
          title="Start Pomodoro for this task"
        >
          <Clock3 size={10} />
        </button>
      )}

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
        title="Archive issue in Linear"
        className="flex-shrink-0 opacity-0 group-hover:opacity-100 transition-opacity text-claude-text-secondary hover:text-red-400"
      >
        <X size={10} />
      </button>
    </div>

    {/* Subtasks */}
    {showSubtasks && (visibleSubtasks.length > 0 || addingSubtask) && (
      <div className="ml-8 border-l border-claude-border/30 pl-2 pb-1">
        {visibleSubtasks.map(st => (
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
              title="Archive sub-issue in Linear"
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

import type { FocusTask } from '../types';

export type LinearFocusGroup = 'urgent' | 'cycle' | 'active' | 'triage' | 'backlog' | 'completed';
const groupOrder: Record<LinearFocusGroup, number> = { urgent: 0, cycle: 1, active: 2, triage: 3, backlog: 4, completed: 5 };
const stateOrder: Record<string, number> = { started: 0, unstarted: 1, triage: 2, backlog: 3, completed: 4, canceled: 5 };

/** Linear's default Focus view: urgent issues take precedence even in triage. */
export function getLinearFocusGroup(task: FocusTask): LinearFocusGroup {
  if (task.externalStateType === 'completed') return 'completed';
  if (task.externalPriority === 1) return 'urgent';
  if (task.externalCycleIsActive) return 'cycle';
  if (task.externalStateType === 'triage') return 'triage';
  if (task.externalStateType === 'backlog') return 'backlog';
  return 'active';
}

export function compareLinearFocusTasks(a: FocusTask, b: FocusTask): number {
  const groupDifference = groupOrder[getLinearFocusGroup(a)] - groupOrder[getLinearFocusGroup(b)];
  if (groupDifference) return groupDifference;
  const aFamily = a.externalParent?.id || a.id;
  const bFamily = b.externalParent?.id || b.id;
  if (aFamily === bFamily) {
    // A visible assigned parent owns its row; its children follow in Importance
    // order, rather than the unrelated manual subIssueSortOrder or UUID order.
    if (!a.externalParent && b.externalParent) return -1;
    if (a.externalParent && !b.externalParent) return 1;
    return (stateOrder[a.externalStateType || ''] ?? 1) - (stateOrder[b.externalStateType || ''] ?? 1)
      || (a.externalPriority || 5) - (b.externalPriority || 5)
      || (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)
      || a.id.localeCompare(b.id);
  }
  const aRow = a.externalParent;
  const bRow = b.externalParent;
  // Nested issues occupy their parent row's place within the child's focus group.
  return (stateOrder[aRow?.stateType || a.externalStateType || ''] ?? 1) - (stateOrder[bRow?.stateType || b.externalStateType || ''] ?? 1)
    || ((aRow?.priority ?? a.externalPriority) || 5) - ((bRow?.priority ?? b.externalPriority) || 5)
    || (Date.parse(bRow?.createdAt || b.createdAt) || 0) - (Date.parse(aRow?.createdAt || a.createdAt) || 0)
    || aFamily.localeCompare(bFamily);
}

export function getLinearFocusGroupLabel(task: FocusTask): string {
  switch (getLinearFocusGroup(task)) {
    case 'urgent': return 'Urgent issues';
    case 'cycle': return task.externalCycleName || (task.externalCycleNumber ? `Cycle ${task.externalCycleNumber}` : 'Current cycle');
    case 'active': return 'Other active issues';
    case 'triage': return 'Triage';
    case 'backlog': return 'Backlog';
    case 'completed': return 'Completed';
  }
}

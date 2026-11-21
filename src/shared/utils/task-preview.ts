import type { FocusTask } from '../types';

/** Keep Linear's ordering while limiting the sidebar to actionable open issues. */
export function selectTaskPreview(tasks: FocusTask[]): FocusTask[] {
  return [...tasks]
    .filter(task => task.status !== 'done' && !['backlog', 'triage', 'completed', 'canceled'].includes(task.externalStateType || ''))
    .sort((a, b) => a.order - b.order)
    .slice(0, 3);
}

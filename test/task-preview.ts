import assert from 'assert';
import type { FocusTask } from '../src/shared/types';
import { selectTaskPreview } from '../src/shared/utils/task-preview';

const issue = (id: string, order: number, state: string): FocusTask => ({ id, order, title: id, externalStateType: state, status: state === 'completed' ? 'done' : 'pending', createdAt: '2026-09-27' });
const tasks = [issue('triage', 0, 'triage'), issue('backlog', 1, 'backlog'), issue('fourth', 9, 'unstarted'), issue('second', 4, 'unstarted'), issue('done', 2, 'completed'), issue('first', 3, 'started'), issue('third', 5, 'started')];
const before = tasks.map(task => task.id);
assert.deepEqual(selectTaskPreview(tasks).map(task => task.id), ['first', 'second', 'third']);
assert.deepEqual(tasks.map(task => task.id), before, 'sidebar selection must not filter or reorder the full issue list');
assert.equal(tasks.length, 7, 'full list retains backlog and triage');
assert.deepEqual(selectTaskPreview([issue('only', 1, 'started')]).map(task => task.id), ['only']);
assert.deepEqual(selectTaskPreview(tasks.filter(task => ['backlog', 'triage'].includes(task.externalStateType!))), []);
console.log('Task preview: top three eligible issues, ordering, and full-list preservation passed.');

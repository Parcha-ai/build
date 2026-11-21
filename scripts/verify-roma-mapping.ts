/**
 * Pure-function checks for the Roma task-tracker integration (no network).
 * Run: npx tsx scripts/verify-roma-mapping.ts
 */
import assert from 'assert';
import type { FocusTask } from '../src/shared/types';
import {
  diffForRoma,
  fromRomaTaskId,
  isRomaTaskId,
  mergeRomaTasks,
  normalizeRomaItem,
  normalizeRomaItems,
  normalizeRomaLists,
  overlayFromTasks,
  pickTaskList,
  pruneOverlay,
  romaTaskToFocusTask,
  sanitizeToolArgs,
  startOfLocalDayIso,
  toRomaTaskId,
  type RomaTask,
  type RomaTaskOverlay,
} from '../src/shared/utils/roma-mapping';

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
};

// ── ids ──────────────────────────────────────────────────────────────────
test('task id prefix round-trips', () => {
  assert.equal(toRomaTaskId('abc'), 'roma:abc');
  assert.equal(fromRomaTaskId('roma:abc'), 'abc');
  assert.equal(fromRomaTaskId('3f1e-local-uuid'), null);
  assert.ok(isRomaTaskId('roma:x'));
  assert.ok(!isRomaTaskId('pending-roma-x'));
});

// ── item normalisation ───────────────────────────────────────────────────
test('list_items row → RomaTask (open)', () => {
  const t = normalizeRomaItem({
    id: 'i1', title: 'Ship it', taskStatus: 'inProgress', dueAt: '2026-11-20',
    createdAt: '2026-11-18T10:00:00Z', updatedAt: '2026-11-19T10:00:00Z', identifier: 'TASK-12',
  }, 'https://roma.app/');
  assert.ok(t);
  assert.equal(t!.id, 'i1');
  assert.equal(t!.completed, false);
  assert.equal(t!.status, 'inProgress');
  assert.equal(t!.webUrl, 'https://roma.app/artifacts/i1');
  assert.equal(t!.identifier, 'TASK-12');
});

test('completed status and completedAt-only rows are done', () => {
  assert.equal(normalizeRomaItem({ id: 'a', title: 'x', taskStatus: 'completed' })!.completed, true);
  assert.equal(normalizeRomaItem({ id: 'b', title: 'x', completedAt: '2026-11-19T09:00:00Z' })!.completed, true);
  assert.equal(normalizeRomaItem({ id: 'c', title: 'x', taskStatus: 'todo', completedAt: null })!.completed, false);
});

test('rows without an id are dropped; duplicates collapse; webUrl kept when given', () => {
  const rows = normalizeRomaItems([
    { title: 'no id' },
    { id: 'd', title: 'first' },
    { id: 'd', title: 'second', webUrl: 'https://roma.app/artifacts/d' },
    null,
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'second');
  assert.equal(rows[0].webUrl, 'https://roma.app/artifacts/d');
  assert.deepEqual(normalizeRomaItems(undefined), []);
});

test('untitled items get a label', () => {
  assert.equal(normalizeRomaItem({ id: 'e', label: 'Row label' })!.title, 'Row label');
  assert.equal(normalizeRomaItem({ id: 'f' })!.title, '(untitled)');
});

// ── list selection ───────────────────────────────────────────────────────
const listsResult = {
  tasksListId: 'L-tasks',
  notesListId: 'L-notes',
  lists: [
    { id: 'L-tasks', name: 'Tasks', statusPropertyId: 'status', dueDatePropertyId: 'dueDate', itemCount: 73 },
    { id: 'L-notes', name: 'Notes' },
    { id: 'L-work', name: 'Work', statusPropertyId: 'status', dueDatePropertyId: 'dueDate' },
    { id: 'L-books', name: 'Books' },
  ],
};

test('list_lists → task-shaped lists flagged, notes excluded', () => {
  const { lists, tasksListId } = normalizeRomaLists(listsResult);
  assert.equal(tasksListId, 'L-tasks');
  assert.deepEqual(lists.filter((l) => l.isTaskList).map((l) => l.id), ['L-tasks', 'L-work']);
  assert.equal(lists.find((l) => l.id === 'L-tasks')!.itemCount, 73);
});

test('pickTaskList honours a valid selection, else Tasks, else first task list', () => {
  const { lists, tasksListId } = normalizeRomaLists(listsResult);
  assert.equal(pickTaskList(lists, tasksListId, 'L-work'), 'L-work');
  assert.equal(pickTaskList(lists, tasksListId, 'L-books'), 'L-tasks', 'non-task list selection is ignored');
  assert.equal(pickTaskList(lists, tasksListId, 'gone'), 'L-tasks');
  assert.equal(pickTaskList(lists.filter((l) => l.id !== 'L-tasks'), null, null), 'L-work');
  assert.equal(pickTaskList([], 'L-tasks', null), 'L-tasks');
  assert.equal(pickTaskList([], null, null), null);
});

// ── mapping + overlay ────────────────────────────────────────────────────
const romaTasks: RomaTask[] = [
  { id: 'a', title: 'A', status: 'todo', completed: false, dueAt: null, completedAt: null, createdAt: '2026-11-10T00:00:00Z', updatedAt: null },
  { id: 'b', title: 'B', status: 'completed', completed: true, dueAt: null, completedAt: '2026-11-19T08:00:00Z', createdAt: '2026-11-11T00:00:00Z', updatedAt: null },
  { id: 'c', title: 'C', status: 'todo', completed: false, dueAt: '2026-11-21', completedAt: null, createdAt: '2026-11-12T00:00:00Z', updatedAt: null },
  { id: 'd', title: 'D', status: 'inProgress', completed: false, dueAt: '2026-11-20', completedAt: null, createdAt: '2026-11-13T00:00:00Z', updatedAt: null },
];

test('Roma task → FocusTask: done when completed, overlay fields applied', () => {
  const f = romaTaskToFocusTask(romaTasks[1], { sessionId: 's1', subtasks: [{ id: 'x', title: 'sub', done: false }], pomodoroExternal: true }, 3);
  assert.equal(f.id, 'roma:b');
  assert.equal(f.status, 'done');
  assert.equal(f.completedAt, '2026-11-19T08:00:00Z');
  assert.equal(f.sessionId, 's1');
  assert.equal(f.subtasks!.length, 1);
  assert.equal(f.pomodoroExternal, true);
  assert.equal(f.order, 3);
  const active = romaTaskToFocusTask(romaTasks[0], { active: true }, 0);
  assert.equal(active.status, 'active');
  const inProgress = romaTaskToFocusTask(romaTasks[3], undefined, 0);
  assert.equal(inProgress.status, 'pending', "Roma's inProgress is not Build's focus-mode active");
});

test('merge: stored order first, new items after by due date then creation', () => {
  const overlay: RomaTaskOverlay = { 'roma:c': { order: 0 }, 'roma:a': { order: 1 } };
  const merged = mergeRomaTasks(romaTasks, overlay);
  assert.deepEqual(merged.map((t) => t.id), ['roma:c', 'roma:a', 'roma:d', 'roma:b']);
  assert.deepEqual(merged.map((t) => t.order), [0, 1, 2, 3]);
});

test('merge: hidden completed items are left out, hidden reopened items come back', () => {
  const overlay: RomaTaskOverlay = { 'roma:b': { hidden: true }, 'roma:a': { hidden: true } };
  const ids = mergeRomaTasks(romaTasks, overlay).map((t) => t.id);
  assert.ok(!ids.includes('roma:b'));
  assert.ok(ids.includes('roma:a'));
});

test('overlayFromTasks keeps Build-only fields, ignores local tasks, keeps hidden markers', () => {
  const tasks: FocusTask[] = [
    { id: 'roma:a', title: 'A', order: 0, status: 'active', createdAt: '', sessionId: 's9' },
    { id: 'local-1', title: 'local', order: 1, status: 'pending', createdAt: '' },
    { id: 'roma:c', title: 'C', order: 2, status: 'pending', createdAt: '', subtasks: [{ id: 'q', title: 'q', done: true }] },
  ];
  const prev: RomaTaskOverlay = { 'roma:b': { hidden: true }, 'roma:zzz': { order: 9 } };
  const next = overlayFromTasks(tasks, prev);
  assert.deepEqual(Object.keys(next).sort(), ['roma:a', 'roma:b', 'roma:c']);
  assert.equal(next['roma:a'].active, true);
  assert.equal(next['roma:a'].sessionId, 's9');
  assert.equal(next['roma:c'].order, 2);
  assert.equal(next['roma:c'].subtasks!.length, 1);
  assert.equal(next['roma:b'].hidden, true);
});

test('pruneOverlay drops entries for items Roma no longer returns', () => {
  const pruned = pruneOverlay({ 'roma:a': { order: 0 }, 'roma:gone': { order: 1 } }, ['a', 'b']);
  assert.deepEqual(Object.keys(pruned), ['roma:a']);
});

test('diffForRoma reports title edits and done toggles only for Roma tasks', () => {
  const before: FocusTask[] = [
    { id: 'roma:a', title: 'A', order: 0, status: 'pending', createdAt: '' },
    { id: 'roma:b', title: 'B', order: 1, status: 'done', createdAt: '' },
    { id: 'roma:c', title: 'C', order: 2, status: 'pending', createdAt: '' },
    { id: 'local', title: 'L', order: 3, status: 'pending', createdAt: '' },
  ];
  const after: FocusTask[] = [
    { ...before[0], title: 'A2', status: 'done' },
    { ...before[1], status: 'pending' },
    { ...before[2], status: 'active', order: 9, sessionId: 's' },
    { ...before[3], title: 'L2' },
    { id: 'roma:new', title: 'N', order: 4, status: 'pending', createdAt: '' },
  ];
  assert.deepEqual(diffForRoma(before, after), [
    { itemId: 'a', title: 'A2', completed: true },
    { itemId: 'b', completed: false },
  ]);
});

test('startOfLocalDayIso is local midnight', () => {
  const iso = startOfLocalDayIso(new Date(2026, 10, 19, 15, 30));
  const d = new Date(iso);
  assert.equal(d.getHours(), 0);
  assert.equal(d.getDate(), 19);
});

// ── tool-argument validation against tools/list schemas ─────────────────
test('sanitizeToolArgs drops unknown keys (top level and items[]) and reports missing required', () => {
  const schema = {
    type: 'object',
    properties: {
      listId: { type: 'string' },
      items: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, externalId: { type: 'string' } }, required: ['title'] } },
    },
    required: ['items'],
  };
  const out = sanitizeToolArgs(schema, { listId: 'L', bogus: 1, items: [{ title: 't', externalId: 'build:1', nope: true }, { externalId: 'x' }] });
  assert.deepEqual(out.args, { listId: 'L', items: [{ title: 't', externalId: 'build:1' }, { externalId: 'x' }] });
  assert.deepEqual(out.dropped.sort(), ['bogus', 'items[0].nope']);
  assert.deepEqual(out.missing, ['items[1].title']);
});

test('sanitizeToolArgs passes everything through when no schema is known', () => {
  const out = sanitizeToolArgs(undefined, { a: 1 });
  assert.deepEqual(out.args, { a: 1 });
  assert.deepEqual(out.dropped, []);
});

test('sanitizeToolArgs follows anyOf (nullable) wrappers', () => {
  const schema = { type: 'object', properties: { items: { anyOf: [{ type: 'array', items: { type: 'object', properties: { itemId: { type: 'string' } } } }, { type: 'null' }] } } };
  const out = sanitizeToolArgs(schema, { items: [{ itemId: 'i', junk: 1 }] });
  assert.deepEqual(out.args, { items: [{ itemId: 'i' }] });
});

console.log(`\nverify-roma-mapping: ${passed} checks passed`);

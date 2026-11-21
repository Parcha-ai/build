/**
 * Pure helpers for the Roma task-tracker integration (no Electron, no network).
 *
 * Used by the main-process Roma service (normalising MCP tool results, picking
 * the list, validating tool arguments) and by the renderer task store (mapping
 * Roma items onto FocusTask and merging Build's local overlay). Tested by
 * scripts/verify-roma-mapping.ts.
 */
import type { FocusSubtask, FocusTask } from '../types';

/** Prefix that marks a FocusTask as a mirror of a Roma item. */
export const ROMA_TASK_PREFIX = 'roma:';

export const toRomaTaskId = (itemId: string): string => `${ROMA_TASK_PREFIX}${itemId}`;
export const isRomaTaskId = (taskId: string): boolean => taskId.startsWith(ROMA_TASK_PREFIX);
export const fromRomaTaskId = (taskId: string): string | null =>
  isRomaTaskId(taskId) ? taskId.slice(ROMA_TASK_PREFIX.length) : null;

/** A Roma item reduced to what Build's to-do list needs. */
export interface RomaTask {
  id: string;
  title: string;
  /** Roma's status id (todo, inProgress, completed, …), when the list keeps one. */
  status: string | null;
  completed: boolean;
  dueAt: string | null;
  completedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  webUrl?: string;
  identifier?: string | null;
}

/** A Roma list as list_lists reports it, reduced. */
export interface RomaList {
  id: string;
  name: string;
  isTaskList: boolean;
  itemCount?: number;
}

/**
 * Build-only fields Roma has no place for, kept locally per task id
 * (`roma:<itemId>`). Pomodoro, session linking, subtasks and manual order keep
 * working on Roma-backed to-dos through this.
 */
export interface RomaTaskOverlayEntry {
  order?: number;
  sessionId?: string;
  subtasks?: FocusSubtask[];
  pomodoroExternal?: boolean;
  /** Build's focus-mode "active" state (Roma's inProgress is not mirrored into it). */
  active?: boolean;
  /** Cleared from Build's list locally (e.g. "Clear completed"); Roma keeps the item. */
  hidden?: boolean;
  /** First time Build saw this item, so new items sort after known ones. */
  firstSeenAt?: string;
}

export type RomaTaskOverlay = Record<string, RomaTaskOverlayEntry>;

const DONE_STATUSES = new Set(['completed', 'done', 'canceled', 'cancelled']);

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/**
 * Normalise one row from list_items / get_item / create_items into a RomaTask.
 * Roma rows have shipped with slightly different field names over time, so
 * read defensively. Returns null for anything without an id.
 */
export function normalizeRomaItem(row: unknown, webOrigin?: string | null): RomaTask | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const id = str(r.id) ?? str(r.itemId) ?? str(r.artifactId);
  if (!id) return null;
  const status = str(r.taskStatus) ?? str(r.status) ?? null;
  const completedAt = str(r.completedAt);
  const completed = (status ? DONE_STATUSES.has(status) : false) || (!status && !!completedAt) || r.completed === true;
  const title = str(r.title) ?? str(r.label) ?? '(untitled)';
  const origin = (webOrigin || '').replace(/\/+$/, '');
  const webUrl = str(r.webUrl) ?? (origin ? `${origin}/artifacts/${id}` : undefined);
  return {
    id,
    title,
    status,
    completed,
    dueAt: str(r.dueAt),
    completedAt: completedAt ?? null,
    createdAt: str(r.createdAt),
    updatedAt: str(r.updatedAt) ?? str(r.editedAt),
    webUrl: webUrl ?? undefined,
    identifier: str(r.identifier),
  };
}

/** Normalise an array of rows, dropping duplicates (last one wins) and junk. */
export function normalizeRomaItems(rows: unknown, webOrigin?: string | null): RomaTask[] {
  if (!Array.isArray(rows)) return [];
  const byId = new Map<string, RomaTask>();
  for (const row of rows) {
    const task = normalizeRomaItem(row, webOrigin);
    if (task) byId.set(task.id, task);
  }
  return Array.from(byId.values());
}

/** Reduce list_lists' answer to RomaList[] (task-shaped lists flagged). */
export function normalizeRomaLists(result: unknown): { lists: RomaList[]; tasksListId: string | null } {
  if (!result || typeof result !== 'object') return { lists: [], tasksListId: null };
  const r = result as Record<string, unknown>;
  const tasksListId = str(r.tasksListId);
  const notesListId = str(r.notesListId);
  const rawLists = Array.isArray(r.lists) ? r.lists : [];
  const lists: RomaList[] = [];
  for (const raw of rawLists) {
    if (!raw || typeof raw !== 'object') continue;
    const l = raw as Record<string, unknown>;
    const id = str(l.id);
    if (!id) continue;
    const kind = str(l.kind);
    const isTaskList =
      id === tasksListId ||
      kind === 'tasks' ||
      (l.statusPropertyId === 'status' && l.dueDatePropertyId === 'dueDate');
    lists.push({
      id,
      name: str(l.name) ?? (id === tasksListId ? 'Tasks' : id === notesListId ? 'Notes' : 'Untitled list'),
      isTaskList: isTaskList && id !== notesListId,
      itemCount: typeof l.itemCount === 'number' ? l.itemCount : undefined,
    });
  }
  return { lists, tasksListId };
}

/**
 * The list Build should read/write: the user's choice when it still exists
 * and keeps tasks, else Roma's Tasks list, else the first task-shaped list.
 */
export function pickTaskList(lists: RomaList[], tasksListId: string | null, selectedListId?: string | null): string | null {
  const taskLists = lists.filter((l) => l.isTaskList);
  if (selectedListId && taskLists.some((l) => l.id === selectedListId)) return selectedListId;
  if (tasksListId && (taskLists.some((l) => l.id === tasksListId) || lists.length === 0)) return tasksListId;
  return taskLists[0]?.id ?? tasksListId ?? null;
}

/** Map one Roma task onto a FocusTask, applying its overlay entry. */
export function romaTaskToFocusTask(task: RomaTask, entry: RomaTaskOverlayEntry | undefined, fallbackOrder: number): FocusTask {
  const status: FocusTask['status'] = task.completed ? 'done' : entry?.active ? 'active' : 'pending';
  const focus: FocusTask = {
    id: toRomaTaskId(task.id),
    title: task.title,
    order: typeof entry?.order === 'number' ? entry.order : fallbackOrder,
    status,
    createdAt: task.createdAt ?? entry?.firstSeenAt ?? new Date(0).toISOString(),
  };
  if (task.completed) focus.completedAt = task.completedAt ?? task.updatedAt ?? undefined;
  if (entry?.sessionId) focus.sessionId = entry.sessionId;
  if (entry?.subtasks?.length) focus.subtasks = entry.subtasks;
  if (entry?.pomodoroExternal) focus.pomodoroExternal = true;
  return focus;
}

function sortKey(task: RomaTask): string {
  // Due items first by due date, then the rest by creation.
  return `${task.dueAt ? '0' : '1'}|${task.dueAt ?? ''}|${task.createdAt ?? ''}|${task.id}`;
}

/**
 * Merge Roma tasks with the local overlay into Build's FocusTask list.
 * Hidden items are left out. Items with a stored order keep it; new ones are
 * appended after them (due date, then creation). Orders are re-packed 0..n-1.
 */
export function mergeRomaTasks(tasks: RomaTask[], overlay: RomaTaskOverlay): FocusTask[] {
  // "Hidden" only applies to completed items: one reopened in Roma shows again.
  const visible = tasks.filter((t) => !(t.completed && overlay[toRomaTaskId(t.id)]?.hidden));
  const known = visible
    .filter((t) => typeof overlay[toRomaTaskId(t.id)]?.order === 'number')
    .sort((a, b) => (overlay[toRomaTaskId(a.id)]!.order! - overlay[toRomaTaskId(b.id)]!.order!));
  const fresh = visible
    .filter((t) => typeof overlay[toRomaTaskId(t.id)]?.order !== 'number')
    .sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  return [...known, ...fresh].map((task, index) => ({
    ...romaTaskToFocusTask(task, overlay[toRomaTaskId(task.id)], index),
    order: index,
  }));
}

/**
 * Derive the overlay to persist from the FocusTask list Build shows, keeping
 * hidden markers (and anything for ids in `keepIds`) from the previous overlay.
 */
export function overlayFromTasks(tasks: FocusTask[], previous: RomaTaskOverlay, keepIds?: Iterable<string>): RomaTaskOverlay {
  const next: RomaTaskOverlay = {};
  const nowIso = new Date().toISOString();
  for (const task of tasks) {
    if (!isRomaTaskId(task.id)) continue;
    const entry: RomaTaskOverlayEntry = { order: task.order, firstSeenAt: previous[task.id]?.firstSeenAt ?? nowIso };
    if (task.sessionId) entry.sessionId = task.sessionId;
    if (task.subtasks?.length) entry.subtasks = task.subtasks;
    if (task.pomodoroExternal) entry.pomodoroExternal = true;
    if (task.status === 'active') entry.active = true;
    next[task.id] = entry;
  }
  const keep = new Set(keepIds ?? []);
  for (const [id, entry] of Object.entries(previous)) {
    if (next[id]) continue;
    if (entry.hidden || keep.has(id)) next[id] = { ...entry };
  }
  return next;
}

/** Drop overlay entries for items Roma no longer returns (after a full successful fetch). */
export function pruneOverlay(overlay: RomaTaskOverlay, liveItemIds: Iterable<string>): RomaTaskOverlay {
  const live = new Set(Array.from(liveItemIds, toRomaTaskId));
  const next: RomaTaskOverlay = {};
  for (const [id, entry] of Object.entries(overlay)) if (live.has(id)) next[id] = entry;
  return next;
}

/** What changed between two FocusTask snapshots that Roma needs to hear about. */
export interface RomaTaskDiff {
  itemId: string;
  title?: string;
  completed?: boolean;
}

export function diffForRoma(before: FocusTask[], after: FocusTask[]): RomaTaskDiff[] {
  const prev = new Map(before.map((t) => [t.id, t]));
  const out: RomaTaskDiff[] = [];
  for (const task of after) {
    const itemId = fromRomaTaskId(task.id);
    if (!itemId) continue;
    const old = prev.get(task.id);
    if (!old) continue;
    const diff: RomaTaskDiff = { itemId };
    if (old.title !== task.title) diff.title = task.title;
    const wasDone = old.status === 'done';
    const isDone = task.status === 'done';
    if (wasDone !== isDone) diff.completed = isDone;
    if (diff.title !== undefined || diff.completed !== undefined) out.push(diff);
  }
  return out;
}

/** Local midnight as an ISO instant (for "completed today"). */
export function startOfLocalDayIso(now: Date = new Date()): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

/** Minimal JSON-schema shape as MCP tools/list reports it. */
export interface JsonSchemaLike {
  type?: string | string[];
  properties?: Record<string, JsonSchemaLike>;
  required?: string[];
  items?: JsonSchemaLike;
  anyOf?: JsonSchemaLike[];
}

/**
 * Check arguments against a tool's input schema from tools/list: unknown keys
 * (at the top level and inside object arrays like `items[]`) are dropped and
 * reported, missing required keys are reported. Never invents values.
 */
export function sanitizeToolArgs(
  schema: JsonSchemaLike | undefined,
  args: Record<string, unknown>,
): { args: Record<string, unknown>; dropped: string[]; missing: string[] } {
  const dropped: string[] = [];
  const missing: string[] = [];
  const visit = (s: JsonSchemaLike | undefined, value: unknown, path: string): unknown => {
    if (!s) return value;
    const objSchema = s.properties ? s : s.anyOf?.find((x) => x.properties);
    if (objSchema?.properties && value && typeof value === 'object' && !Array.isArray(value)) {
      const out: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        if (!(key in objSchema.properties)) {
          dropped.push(path ? `${path}.${key}` : key);
          continue;
        }
        out[key] = visit(objSchema.properties[key], v, path ? `${path}.${key}` : key);
      }
      for (const req of objSchema.required ?? []) {
        if (!(req in out)) missing.push(path ? `${path}.${req}` : req);
      }
      return out;
    }
    const arrSchema = s.items ? s : s.anyOf?.find((x) => x.items);
    if (arrSchema?.items && Array.isArray(value)) {
      return value.map((v, i) => visit(arrSchema.items, v, `${path}[${i}]`));
    }
    return value;
  };
  const cleaned = visit(schema, args, '') as Record<string, unknown>;
  return { args: cleaned ?? args, dropped, missing };
}

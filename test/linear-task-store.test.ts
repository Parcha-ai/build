import assert from 'assert';
import type { FocusTask } from '../src/shared/types';
import { useTaskStore } from '../src/renderer/stores/task.store';
import { linearTaskService } from '../src/renderer/services/linear-task.service';

const issue = (id: string, title: string): FocusTask => ({ id, title, order: 0, status: 'active', createdAt: '2026-01-01', externalIdentifier: `APP-${id}`, externalUrl: `https://linear.app/issue/${id}` });
const remote = [issue('1', 'Linear one'), issue('2', 'Linear two')];
let settings: Record<string, unknown> = {
  linearApiKey: 'test-key', linearTasksEnabled: true, linearTeam: 'APP',
  focusTasks: [{ id: 'local-only', title: 'Old local task' }, { ...remote[0], sessionId: 'linked-session', title: 'Old cached title' }],
};
let failList = false;
let failMutation = false;
let failConfigure = false;
let disconnected = false;
let listGate: (() => Promise<void>) | undefined;
const calls: string[] = [];
const listeners = new Map<string, () => void>();
const idle = { status: 'idle', external: false, durationSeconds: 1500, remainingSeconds: 1500 };
(globalThis as any).window = {
  addEventListener: (name: string, callback: () => void) => listeners.set(name, callback),
  removeEventListener: (name: string) => listeners.delete(name),
  electronAPI: {
    settings: { get: async () => settings, set: async (updates: Record<string, unknown>) => { settings = { ...settings, ...updates }; } },
    pomodoro: { getState: async () => idle, start: async (input: object) => ({ ...idle, ...input, status: 'running' }), stop: async () => idle },
    tasks: {
      configure: async () => { if (failConfigure) throw new Error('Invalid credentials'); return { teamId: 'team', teamKey: 'APP', teamName: 'App' }; }, disconnect: async () => { disconnected = true; },
      onChanged: (callback: () => void) => { listeners.set('changed', callback); return () => listeners.delete('changed'); },
      list: async () => {
        calls.push('list');
        const snapshot = remote.map(task => ({ ...task }));
        await listGate?.();
        if (failList) throw new Error('Offline');
        return snapshot;
      },
      create: async (title: string) => { calls.push('create'); const task = issue('3', title); remote.push(task); return task; },
      update: async (task: FocusTask, updates: Partial<FocusTask>) => {
        calls.push('update');
        if (failMutation) throw new Error('Rejected by Linear');
        Object.assign(remote.find(candidate => candidate.id === task.id)!, updates);
        if (updates.status === 'done') remote.splice(remote.findIndex(candidate => candidate.id === task.id), 1);
        return { ...task, ...updates };
      },
      archive: async (task: FocusTask) => { calls.push('archive'); remote.splice(remote.findIndex(candidate => candidate.id === task.id), 1); },
      reorder: async () => { calls.push('reorder'); },
      createStep: async () => { calls.push('createStep'); }, toggleStep: async () => { calls.push('toggleStep'); }, deleteStep: async () => { calls.push('deleteStep'); },
    },
  },
};

async function main(): Promise<void> {
  const store = () => useTaskStore.getState();
  failConfigure = true;
  await store().loadTasks();
  assert.equal(store().tasks.length, 0, 'persisted issues must not show before account verification');
  failConfigure = false;
  await store().loadTasks();
  assert.deepEqual(store().tasks.map(task => task.id), ['1', '2']);
  assert.equal(store().tasks[0].title, 'Linear one');
  assert.equal(store().tasks[0].sessionId, 'linked-session');
  assert.equal((settings.focusTasks as Array<{ id: string }>)[0].id, 'local-only', 'legacy local notes are preserved outside the Linear cache');
  assert.equal((settings.linearTaskCache as FocusTask[]).length, 2);
  assert.ok(listeners.has('focus') && listeners.has('online') && listeners.has('changed'));

  await store().startPomodoro('1', { external: true, subtaskTitle: 'Local focus plan', durationMinutes: 25 });
  assert.ok(store().tasks.every(task => task.status === 'active'), 'timer must not reset Linear workflow states');
  assert.equal(store().tasks[0].subtasks, undefined, 'timer plans must not create fake Linear sub-issues');
  await store().stopPomodoro();
  assert.ok(store().tasks.every(task => task.status === 'active'));

  await store().updateTask('1', { sessionId: undefined, pomodoroExternal: true });
  await store().refreshTasks();
  assert.equal(store().tasks[0].pomodoroExternal, true);
  assert.equal(store().tasks[0].sessionId, undefined);
  failMutation = true;
  await assert.rejects(store().updateTask('1', { title: 'Wrong title' }), /Rejected/);
  await assert.rejects(store().markTaskDone('1'), /Rejected/);
  assert.ok(store().tasks.some(task => task.id === '1'), 'rejected completion must retain the issue');
  assert.equal(store().tasks[0].title, 'Linear one');
  assert.match(store().remoteError || '', /Rejected/);
  failMutation = false;

  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  listGate = () => gate;
  const before = calls.filter(call => call === 'update').length;
  const refreshing = store().refreshTasks();
  assert.strictEqual(store().refreshTasks(), refreshing, 'poll/focus/events share an in-flight refresh');
  const updating = store().updateTask('1', { title: 'Fresh Linear title' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(call => call === 'update').length, before, 'mutation waits for older refresh');
  listGate = undefined;
  release();
  await Promise.all([refreshing, updating]);
  assert.equal(store().tasks[0].title, 'Fresh Linear title');

  failList = true;
  await store().refreshTasks();
  assert.match(store().remoteError || '', /Offline/);
  assert.equal(store().tasks.length, 2, 'failure retains only known remote cache');
  failList = false;
  await store().addTask('Created remotely');
  assert.ok(calls.includes('create'));
  await store().addSubtask('1', 'Step');
  await store().toggleSubtask('1', 'step');
  await store().deleteSubtask('1', 'step');
  assert.ok(calls.includes('createStep') && calls.includes('toggleStep') && calls.includes('deleteStep'));
  await store().setTasks([store().tasks[0]]);
  assert.equal(store().tasks.length, 3, 'planning cannot replace the remote issue list');
  await store().markTaskDone('1');
  assert.ok(!store().tasks.some(task => task.id === '1'));
  await store().deleteTask('2');
  assert.ok(!store().tasks.some(task => task.id === '2'));
  remote.splice(0, remote.length); // Issue unassigned elsewhere in Linear.
  await store().refreshTasks();
  assert.equal(store().tasks.length, 0, 'removed assignments disappear on refresh');
  remote.push(issue('4', 'Previous account'));
  await store().refreshTasks();
  settings.linearApiKey = 'different-account-key';
  failConfigure = true;
  await store().loadTasks();
  assert.equal(store().tasks.length, 0, 'failed credential switch must clear old-account issues');
  settings.linearTasksEnabled = false;
  await store().loadTasks();
  assert.equal(store().tasks.length, 0);
  assert.equal(store().remoteConfigured, false);
  assert.equal(disconnected, true, 'disabling Linear disconnects backend agent access');
  console.log('Linear authoritative task store verified.');
}

void main().finally(() => linearTaskService.disconnect()).catch(error => { console.error(error); process.exitCode = 1; });

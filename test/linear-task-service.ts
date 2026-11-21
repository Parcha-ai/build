import assert from 'assert';
import { compareLinearFocusTasks, getLinearFocusGroup } from '../src/shared/utils/linear-focus';
import type { FocusTask } from '../src/shared/types';
import { LinearTaskService } from '../src/main/services/linear-task.service';
const pageInfo = { hasNextPage: false, endCursor: null };
const team = (id: string) => ({ id, key: id, name: id, states: { nodes: ['unstarted', 'started', 'completed'].map(type => ({ id: `${id}-${type}`, name: type, type })) } });
const issue = (id: string, teamId = 'B', type = 'unstarted') => ({ id, identifier: id, title: id, createdAt: '2026-01-01', url: '', team: team(teamId), state: { id: type, name: type, type } });
async function main() {
  const screenshot = [
    ['GRE-2421', 'triage', -1842618, 1], ['GRE-2425', 'unstarted', -1842590, 1],
    ['GRE-2393', 'started', -1826398.74, 1], ['GRE-2494', 'started', -1843678, 1],
    ['GRE-2362', 'triage', -1810120, 1], ['cycle', 'started', -9999999, 2],
  ].map(([id, externalStateType, externalPrioritySortOrder, externalPriority]) => ({ id, externalStateType, externalPrioritySortOrder, externalPriority, externalCycleIsActive: true, createdAt: id === 'GRE-2494' ? '2026-09-25' : String(id).startsWith('GRE-24') ? '2026-09-24' : '2026-09-23' } as FocusTask));
  assert.deepEqual(screenshot.sort(compareLinearFocusTasks).map(task => task.id), ['GRE-2494', 'GRE-2393', 'GRE-2425', 'GRE-2421', 'GRE-2362', 'cycle']);
  assert.equal(getLinearFocusGroup(screenshot[0]), 'urgent');
  assert.equal(getLinearFocusGroup(screenshot[5]), 'cycle');
  const urgentTriage = [
    { id: 'GRE-2361', createdAt: '2026-09-23T01:12:31.636Z', externalPrioritySortOrder: -1810126 },
    { id: 'GRE-2362', createdAt: '2026-09-23T01:12:35.479Z', externalPrioritySortOrder: -1810120 },
  ].map(task => ({ ...task, externalStateType: 'triage', externalPriority: 1 } as FocusTask));
  assert.deepEqual(urgentTriage.sort(compareLinearFocusTasks).map(task => task.id), ['GRE-2362', 'GRE-2361']);
  const nestedCycle = [
    { id: 'GRE-2495', externalStateType: 'started', externalPriority: 2, createdAt: '2026-09-25', externalParent: { id: 'GRE-2392', stateType: 'unstarted', priority: 3, createdAt: '2026-09-23' } },
    { id: 'GRE-2314', externalStateType: 'started', externalPriority: 2, createdAt: '2026-09-20' },
    { id: 'GRE-2221', externalStateType: 'started', externalPriority: 2, createdAt: '2026-09-17' },
    { id: 'GRE-2057', externalStateType: 'started', externalPriority: 2, createdAt: '2026-09-15' },
  ].map(task => ({ ...task, externalCycleIsActive: true } as FocusTask));
  assert.deepEqual(nestedCycle.sort(compareLinearFocusTasks).map(task => task.id), ['GRE-2314', 'GRE-2221', 'GRE-2057', 'GRE-2495']);
  const parent = { id: 'parent2057', identifier: 'GRE-2057', title: 'Launch', url: '', priority: 2, stateType: 'started', createdAt: '2026-09-11T20:42:55.572Z' };
  const family = [
    { id: 'a-child2243', createdAt: '2026-09-17T05:47:27.600Z', externalParent: parent, externalStateType: 'unstarted' },
    { id: 'z-child2246', createdAt: '2026-09-17T05:47:48.457Z', externalParent: parent, externalStateType: 'unstarted' },
    { id: parent.id, createdAt: parent.createdAt, externalStateType: 'started' },
    { id: 'b-child2245', createdAt: '2026-09-17T05:47:44.247Z', externalParent: parent, externalStateType: 'unstarted' },
  ].map(task => ({ ...task, externalPriority: 2, externalCycleIsActive: true } as FocusTask));
  assert.deepEqual(family.sort(compareLinearFocusTasks).map(task => task.id), ['parent2057', 'z-child2246', 'b-child2245', 'a-child2243']);
  const requests: Array<{ query: string; variables: any; key: string }> = [];
  let failMutation = false;
  let listPage = 0;
  const service = new LinearTaskService((async (_url, init) => {
    const body = JSON.parse(init!.body as string);
    requests.push({ ...body, key: (init!.headers as any).Authorization });
    let data: any;
    if (body.query.includes('BuildTaskTeams')) data = { viewer: { id: 'me' }, teams: { nodes: [team('A'), team('B')], pageInfo } };
    else if (body.query.includes('BuildAssignedTasks')) {
      assert(!body.query.includes('parent:'));
      assert(body.query.includes('team: { id: { eq: $teamId } }'));
      assert.equal(body.variables.teamId, 'A');
      if (listPage++ === 0) { assert.equal(body.variables.after, null); data = { viewer: { assignedIssues: { nodes: [issue('parent', 'A')], pageInfo: { hasNextPage: true, endCursor: 'next' } } } }; }
      else { assert.equal(body.variables.after, 'next'); data = { viewer: { assignedIssues: { nodes: [issue('child', 'A'), issue('other-team', 'B'), { ...issue('recent-done', 'A', 'completed'), completedAt: new Date().toISOString(), priority: 1 }, issue('done', 'A', 'completed'), issue('canceled', 'A', 'canceled')], pageInfo } } }; }
    } else if (body.query.includes('BuildTaskIssue')) data = { issue: { ...issue(body.variables.id), parent: { id: 'parent' } } };
    else if (body.query.includes('issueCreate')) data = { issueCreate: { success: !failMutation, issue: issue('new') } };
    else if (body.query.includes('issueUpdate')) data = { issueUpdate: { success: !failMutation } };
    else if (body.query.includes('issueArchive')) data = { issueArchive: { success: !failMutation } };
    return new Response(JSON.stringify({ data }), { status: 200 });
  }) as typeof fetch);
  await Promise.all([service.configure('original', 'A'), service.configure('original', 'A')]);
  assert.equal(requests.length, 1, 'same in-flight configuration shares one request');
  await service.configure('original', 'A');
  assert.equal(requests.length, 1, 'same configured identity does not refetch or invalidate reads');
  const listedTasks = await service.listTasks();
  assert.deepEqual(listedTasks.map(task => task.id), ['child', 'parent', 'recent-done']);
  assert.equal(listedTasks[2].externalFocusGroup, 'completed');
  assert.deepEqual(listedTasks.map(task => [task.externalStateType, task.externalStateName]), [['unstarted', 'unstarted'], ['unstarted', 'unstarted'], ['completed', 'completed']]);
  await assert.rejects(service.configure('replacement', 'missing'), /not found/);
  let changes = 0;
  service.on('changed', () => changes++);
  await service.createStep('parent', ' new child ');
  assert.equal(requests[requests.length - 1].key, 'original');
  assert.deepEqual(requests[requests.length - 1].variables.input, { teamId: 'B', assigneeId: 'me', parentId: 'parent', title: 'new child', stateId: 'B-unstarted' });
  await service.toggleStep('parent', 'child');
  assert.equal(requests[requests.length - 1].variables.input.stateId, 'B-completed');
  await assert.rejects(service.deleteStep('wrong-parent', 'child'), /does not belong/);
  failMutation = true;
  await assert.rejects(service.createStep('parent', 'child'), /did not create/);
  await assert.rejects(service.toggleStep('parent', 'child'), /did not update/);
  await assert.rejects(service.deleteStep('parent', 'child'), /did not archive/);
  assert.equal(changes, 2);
  const requestsBeforeReorder = requests.length;
  await assert.rejects(service.reorderTasks([{ id: 'one', order: 0 }, { id: 'two', order: 1 }] as any), /focus and priority/);
  assert.equal(requests.length, requestsBeforeReorder, 'view indexes must never mutate global ordering');
  assert.equal(changes, 2);
  await assert.rejects(service.createStep('parent', ' '), /title is required/);
  const timeout = new LinearTaskService((async (_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('aborted'))))) as typeof fetch, 5);
  await assert.rejects(timeout.configure('key'), /timed out/);
  const graphqlFailure = new LinearTaskService((async () => new Response(JSON.stringify({ data: {}, errors: [{ message: 'No access' }] }))) as typeof fetch);
  await assert.rejects(graphqlFailure.configure('key'), /No access/);
  service.disconnect();
  await assert.rejects(service.listTasks(), /not configured/);
  console.log('Linear backend: pagination, assigned children, transactional configuration, team-specific steps, mutation failures, broadcasts, GraphQL errors and timeout passed.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

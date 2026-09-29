// Opt-in, read-only comparison against an independent paginated Linear query.
import assert from 'assert';
import { readFileSync } from 'fs';
import { LinearTaskService } from '../src/main/services/linear-task.service';
async function main() {
  if (process.env.BUILD_LINEAR_LIVE !== '1') throw new Error('Set BUILD_LINEAR_LIVE=1 to run this read-only integration test.');
  const settings = JSON.parse(readFileSync(process.env.BUILD_SETTINGS_PATH || '/tmp/grep-build-dev/claudette-settings.json', 'utf8')).settings;
  if (!settings.linearApiKey) throw new Error('No saved Linear key');
  const service = new LinearTaskService();
  const configured = await service.configure(settings.linearApiKey, settings.linearTeam || '');
  const actual = await service.listTasks();
  const expected = new Map<string, any>();
  let after: string | null = null;
  do {
    const response = await fetch('https://api.linear.app/graphql', {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { Authorization: settings.linearApiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'query CompareAssigned($after: String) { viewer { assignedIssues(first: 50, after: $after) { nodes { id identifier createdAt completedAt canceledAt priority prioritySortOrder cycle { isActive } parent { id identifier title url priority createdAt state { type } } team { id } state { type } } pageInfo { hasNextPage endCursor } } } }', variables: { after } }),
    });
    const body: any = await response.json();
    if (!response.ok || body.errors?.length) throw new Error('Independent Linear read failed');
    const page = body.data.viewer.assignedIssues;
    for (const issue of page.nodes) if (issue.team.id === configured.teamId && !issue.canceledAt && !['canceled', 'duplicate'].includes(issue.state.type) && (issue.state.type !== 'completed' || Date.parse(issue.completedAt) >= Date.now() - 86_400_000)) expected.set(issue.id, issue);
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  const group = (issue: any) => issue.state.type === 'completed' ? 5 : issue.priority === 1 ? 0 : issue.cycle?.isActive ? 1 : issue.state.type === 'triage' ? 3 : issue.state.type === 'backlog' ? 4 : 2;
  const state = (issue: any) => (({ started: 0, unstarted: 1, triage: 2, backlog: 3 } as Record<string, number>)[issue.parent?.state?.type || issue.state.type] ?? 1);
  const ordered = [...expected.values()].sort((a, b) => {
    const focusDifference = group(a) - group(b);
    if (focusDifference) return focusDifference;
    const aFamily = a.parent?.id || a.id;
    const bFamily = b.parent?.id || b.id;
    if (aFamily === bFamily) {
      if (!a.parent && b.parent) return -1;
      if (a.parent && !b.parent) return 1;
      return state({ ...a, parent: null }) - state({ ...b, parent: null }) || (a.priority || 5) - (b.priority || 5) || Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id);
    }
    return state(a) - state(b) || ((a.parent?.priority ?? a.priority) || 5) - ((b.parent?.priority ?? b.priority) || (5)) || (Date.parse(b.parent?.createdAt || b.createdAt) || 0) - (Date.parse(a.parent?.createdAt || a.createdAt) || 0) || aFamily.localeCompare(bFamily);
  });
  assert.deepEqual(actual.map(task => task.id), ordered.map(issue => issue.id));
  for (const task of actual) {
    const parent = expected.get(task.id).parent;
    assert.deepEqual(task.externalParent, parent ? { id: parent.id, identifier: parent.identifier, title: parent.title, url: parent.url, priority: parent.priority, createdAt: parent.createdAt, stateType: parent.state?.type } : undefined);
  }
  console.log('First assigned issues:', actual.slice(0, 10).map(task => task.externalIdentifier).join(', '));
  console.log(`Read-only Linear comparison passed: ${actual.length} assigned issues (including completed in the past day) in the selected team. No issues changed.`);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });

import assert from 'assert';
import type { Session } from '../src/shared/types';
import { getSidebarSessionGroups, getSidebarSessionDisplayName, getProjectDisplayName } from '../src/renderer/utils/session-display';

const storage = new Map<string, string>();
(globalThis as any).window = { localStorage: { getItem: (key: string) => storage.get(key) || null } };
const session = (id: string, parentSessionId?: string, extra: Partial<Session> = {}): Session => ({
  id, name: id, parentSessionId, createdAt: new Date('2026-09-27'),
  worktreePath: '/same/path', ...extra,
} as Session);

const sessions = [session('root'), session('child', 'root'), session('nested', 'child'),
  session('deep', 'nested'), session('deeper', 'deep'), session('other'),
  session('hidden', 'root', { tabHidden: true }), session('closed', 'root')];
storage.set('grep-overflow-forks-root', JSON.stringify(['closed']));
storage.set('grep-tab-order-root', JSON.stringify(['nested', 'root', 'child']));
const groups = getSidebarSessionGroups(sessions);
assert.equal(groups.length, 2, 'separate roots with matching locations must stay distinct');
assert.deepEqual(groups[0].tabs.map(tab => tab.id), ['nested', 'root', 'child', 'deep', 'deeper']);
assert.equal(sessions.length, 8, 'grouping never removes persisted sessions');
assert.deepEqual(getSidebarSessionGroups([session('orphan', 'missing')])[0].tabs.map(tab => tab.id), ['orphan']);
const cycle = getSidebarSessionGroups([session('b', 'a'), session('a', 'b'), session('c', 'b')]);
assert.equal(cycle.length, 1, 'cyclic metadata must not duplicate or lose groups');
assert.equal(cycle[0].root.id, 'a');
assert.equal(cycle[0].tabs.length, 3);
const managed = getSidebarSessionGroups([...sessions, session('manager', 'root', { managedAgentRole: 'manager' })]);
assert.equal(managed[0].tabs[0].id, 'manager', 'manager pin matches conversation tab strip');
storage.set('grep-tab-order-root', 'invalid JSON');
assert.equal(getSidebarSessionGroups(sessions)[0].tabs.length, 5, 'corrupt local preference must not hide tabs');
console.log('Sidebar groups: family depth, distinct locations, tab visibility/order, manager pin, missing parents and cycles passed.');

const namedRoot = session('project', undefined, { name: 'Build', projectName: 'Build', aiGeneratedName: 'Fix authentication' });
const namedChild = session('tab', 'project', { name: 'Debugging', manualName: 'My conversation' });
storage.set('grep-tab-order-project', JSON.stringify(['tab', 'project']));
assert.equal(getSidebarSessionDisplayName(namedChild, [namedRoot, namedChild]), 'Build');
assert.equal(getProjectDisplayName({ ...namedRoot, manualName: 'Renamed tab' }), 'Build');
assert.equal(getProjectDisplayName({ ...namedRoot, projectName: 'Imported Codex project' }), 'Imported Codex project');
assert.equal(getProjectDisplayName(session('legacy', undefined, { name: 'Original Build name', aiGeneratedName: 'Plan approved' })), 'Original Build name');
console.log('Project labels stay independent of generated titles, manual tab names and tab order.');

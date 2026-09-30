import assert from 'assert';
import type { Session } from '../src/shared/types';
import { getSidebarSessionGroups, getSidebarSessionDisplayName, getProjectDisplayName, compareSidebarSessionGroups } from '../src/renderer/utils/session-display';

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

// Remote projects aggregate harnesses by canonical endpoint + cwd, not provider or parent links.
const ssh = { host: 'Dev.EXAMPLE', username: 'aj', port: 22, remoteWorkdir: '/work/project/' } as Session['sshConfig'];
const remote = (id: string, extra: Partial<Session> = {}) => session(id, undefined, { sshConfig: ssh, ...extra });
const importedClaude = remote('claude-import', { remoteHarness: 'claude', remoteNativeSessionId: 'native-1', projectName: 'Synced project' });
const importedCodex = remote('codex-import', { remoteHarness: 'codex', remoteNativeSessionId: 'native-2', sshConfig: { ...ssh!, host: 'dev.example', remoteWorkdir: '/work//project' } });
const build = remote('build', { projectName: 'My project', projectNameManuallySet: true, createdAt: new Date('2025-01-01') });
const allRemote = getSidebarSessionGroups([importedClaude, importedCodex, build]);
assert.equal(allRemote.length, 1);
assert.equal(allRemote[0].root.id, 'build', 'explicit Build project label outranks imported metadata');
assert.equal(allRemote[0].tabs.length, 3);
assert.equal(getSidebarSessionGroups([build, importedCodex, importedClaude])[0].root.id, 'build', 'root choice independent of discovery arrival order');
for (const config of [
  { ...ssh!, host: 'other' }, { ...ssh!, username: 'someone' }, { ...ssh!, port: 2222 },
  { ...ssh!, remoteWorkdir: '/work/project-two' }, { ...ssh!, remoteWorkdir: '/work/project/worktree' },
]) {
  assert.equal(getSidebarSessionGroups([build, remote('other', { sshConfig: config })]).length, 2, 'remote identity or cwd differs');
}
assert.equal(getSidebarSessionGroups([build, session('local', undefined, { worktreePath: '/work/project' })]).length, 2);
storage.set('grep-overflow-forks-claude-import', JSON.stringify(['claude-import']));
assert.deepEqual(getSidebarSessionGroups([importedClaude, importedCodex, build])[0].tabs.map(tab => tab.id), ['codex-import', 'build'], 'per-family hidden preferences survive aggregation');
assert.equal(getSidebarSessionGroups([build, remote('worktree-child', { parentSessionId: build.id, sshConfig: { ...ssh!, remoteWorkdir: '/work/worktree' } })]).length, 2, 'remote child at different checkout remains separate project');
console.log('Remote sidebar project aggregation checks passed');

storage.clear();
const recentRemote = remote('recent', { remoteNativeSessionId: 'recent-native', updatedAt: new Date('2026-09-29') });
assert.equal(getSidebarSessionGroups([build, importedCodex, recentRemote])[0].tabs[0].id, 'recent', 'remote top three prioritize recent activity');
const renamedImport = remote('renamed', { remoteNativeSessionId: 'renamed-native', projectName: 'Custom name', remoteImportedProjectName: 'Synced name' });
assert.equal(getSidebarSessionGroups([{ ...build, projectNameManuallySet: false }, renamedImport])[0].root.id, 'renamed', 'proven imported rename beats generated metadata');

const staleBuild = remote('stale-build', { projectName: 'Skill Builder', createdAt: new Date('2025-01-01') });
const native = remote('native-project', { remoteNativeSessionId: 'native', nativeProjectName: 'Autotuner', nativeProjectPinned: true });
let project = getSidebarSessionGroups([staleBuild, native])[0];
assert.equal(getProjectDisplayName(project.root), 'Autotuner', 'native name beats stale meaningful migration labels');
assert.equal(getProjectDisplayName({ ...staleBuild, nativeProjectName: 'Autotuner' }), 'Autotuner');
assert.equal(getProjectDisplayName({ ...staleBuild, projectName: 'My explicit name', projectNameManuallySet: true, nativeProjectName: 'Autotuner' }), 'My explicit name');
assert.equal(project.isStarred, true, 'native pin pins project header');
assert.equal(project.tabs.some(tab => tab.isStarred), false, 'source pin never stars individual conversations');
const unstarred = { ...staleBuild, projectStarredOverride: false, tabHidden: true };
project = getSidebarSessionGroups([unstarred, native])[0];
assert.equal(project.isStarred, false, 'explicit unstar overrides source pin even on a hidden tab');
assert.equal(project.projectStarSessionId, staleBuild.id, 'future toggles update the durable override owner');
const renamedNative = { ...native, projectName: 'Renamed', projectNameManuallySet: true };
project = getSidebarSessionGroups([unstarred, renamedNative])[0];
assert.equal(project.root.id, native.id);
assert.equal(project.isStarred, false, 'representative changes do not lose the project override');
assert.equal(project.projectStarSessionId, staleBuild.id);
assert.equal(getSidebarSessionGroups([{ ...unstarred, projectStarredOverride: true }, { ...native, nativeProjectPinned: false }])[0].isStarred, true, 'explicit star survives source unpin');
assert.equal(getSidebarSessionGroups([staleBuild, { ...native, nativeProjectPinned: false }])[0].isStarred, false, 'source unpin follows native metadata without an override');
const unpinnedGroup = getSidebarSessionGroups([session('latest', undefined, { updatedAt: new Date('2027-01-01') })])[0];
const pinnedGroup = getSidebarSessionGroups([native])[0];
assert.equal([unpinnedGroup, pinnedGroup].sort(compareSidebarSessionGroups)[0].root.id, native.id, 'native pinned projects precede more recent unpinned projects');
assert.equal(getSidebarSessionGroups([session('local-a'), session('local-b', undefined, { nativeProjectPinned: true })]).length, 2, 'local family identity stays distinct even with native pins');
console.log('Native project label precedence, project-only pins, explicit overrides and representative changes passed');

const projectRoot = remote('saved-root', { nativeProjectPath: '/work/project', nativeProjectName: 'Licence to Kill' });
const nestedCwd = remote('nested-cwd', { nativeProjectPath: '/work/project/', sshConfig: { ...ssh!, remoteWorkdir: '/work/project/parcha' } });
const deepCwd = remote('deep-cwd', { nativeProjectPath: '/work/project', sshConfig: { ...ssh!, remoteWorkdir: '/work/project/parcha/src' } });
assert.equal(getSidebarSessionGroups([projectRoot, nestedCwd, deepCwd]).length, 1, 'cwd descendants aggregate under their matched native project root');
assert.equal(nestedCwd.sshConfig?.remoteWorkdir, '/work/project/parcha', 'grouping preserves execution cwd');
assert.equal(getSidebarSessionGroups([projectRoot, { ...nestedCwd, nativeProjectPath: '/work/project/parcha' }]).length, 2, 'more-specific saved native projects remain distinct');
assert.equal(getSidebarSessionGroups([projectRoot, { ...nestedCwd, sshConfig: { ...nestedCwd.sshConfig!, host: 'other-host' } }]).length, 2, 'native roots never conflate endpoints');
assert.equal(getSidebarSessionGroups([session('local-root', undefined, { nativeProjectPath: '/same' }), session('local-nested', undefined, { nativeProjectPath: '/same' })]).length, 1, 'saved native local project identity aggregates separate families');
assert.equal(getSidebarSessionGroups([session('local-root', undefined, { nativeProjectPath: '/same' }), session('local-nested', 'local-root', { nativeProjectPath: '/same/nested' })]).length, 2, 'separate saved nested local projects remain distinct even with parent links');
assert.equal(getSidebarSessionGroups([session('local', undefined, { nativeProjectPath: '/work/project' }), projectRoot]).length, 2, 'local and remote native identities remain separate');
console.log('Native project root descendant aggregation and nested project isolation passed');

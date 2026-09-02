import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const service = read('src/main/services/linear-task.service.ts');
const rendererService = read('src/renderer/services/linear-task.service.ts');
const store = read('src/renderer/stores/task.store.ts');
const settings = read('src/renderer/components/settings/SettingsDialog.tsx');
const taskList = read('src/renderer/components/tasks/TaskList.tsx');
const taskItem = read('src/renderer/components/tasks/TaskItem.tsx');
const tasksWorkspace = read('src/renderer/components/tasks/TasksWorkspace.tsx');
const sidebar = read('src/renderer/components/layout/Sidebar.tsx');
const mainContent = read('src/renderer/components/layout/MainContent.tsx');
const dailyReview = read('src/renderer/components/tasks/DailyReviewModal.tsx');
const openclaw = read('src/main/services/openclaw.service.ts');
const rendererHtml = read('src/renderer/index.html');
const main = read('src/main/index.ts');

assert.match(service, /https:\/\/api\.linear\.app\/graphql/, 'tasks must use the official Linear GraphQL endpoint');
for (const operation of ['issueCreate', 'issueUpdate', 'issueArchive']) {
  assert.match(service, new RegExp(operation), `Linear adapter must implement ${operation}`);
}
assert.match(service, /parentId/, 'task steps must be represented as Linear sub-issues');
assert.match(service, /viewer\s*\{[\s\S]*assignedIssues/, 'default view must load all tasks assigned to the Linear viewer');
assert.match(service, /assigneeId: this\.viewerId/, 'tasks created in Build must remain visible in the assigned-to-me view');
assert.match(service, /children\(first:/, 'Linear sub-issues must be loaded into task steps');
assert.match(service, /filter: \{ parent: \{ null: true \} \}/, 'the default task query must return only top-level issues');
assert.match(service, /labels\(first: 50\)/, 'Linear labels must be loaded for tag filtering');
assert.match(service, /cycle \{ id name number startsAt endsAt \}/, 'Linear cycle metadata must be loaded for cycle filtering');
assert.match(service, /completed.*started.*unstarted/s, 'Build statuses must map to Linear workflow types');
assert.match(rendererService, /electronAPI\.tasks/, 'renderer must keep credentials out of direct network calls');
assert.match(rendererService, /30_000/, 'Build must poll Linear for remote changes until hosted webhooks are available');
assert.match(store, /linearTasksEnabled/, 'task store must load the Linear backend');
assert.match(store, /optimisticTask[\s\S]*?insertAtTop/, 'new tasks must appear optimistically at the top of the stack');
assert.match(store, /set\(\{ tasks: normalized, remoteError: null \}\);[\s\S]*?linearTaskService\.reorderTasks/, 'manual reordering must update the UI before syncing to Linear');
for (const filter of ['statusFilter', 'teamFilter', 'projectFilter', 'priorityFilter', 'labelFilter', 'cycleFilter']) {
  assert.match(taskList, new RegExp(filter), `task list must provide ${filter}`);
}
assert.match(taskList, /\.slice\(0, 5\)/, 'compact task snapshot must show at most five tasks');
assert.match(taskList, /sticky top-0/, 'workspace filters must remain visible while tasks scroll');
assert.match(taskList, /grid-cols-6/, 'workspace filters must use a dense single-row layout');
assert.match(taskList, /useState\('current'\)/, 'task lists must default to the current Linear cycle');
assert.match(taskList, /urgencyGroups/, 'workspace tasks must be split into urgency sections');
assert.match(taskList, /group &&/, 'urgency sections must render dense group headings');
assert.match(taskItem, /h-8 min-w-0/, 'task rows must use compact fixed-height layout');
assert.match(taskItem, /truncate whitespace-nowrap/, 'task titles must consume available width without making rows taller');
assert.match(taskItem, /opacity-0 group-hover:opacity-100[^\n]*Mark complete|title="Mark complete"/, 'completion control must be hover-only');
assert.match(taskItem, /function PriorityIcon/, 'Linear priorities must use compact glyphs instead of labels');
assert.match(sidebar, /<TaskList mode="snapshot"/, 'app sidebar must use the compact task snapshot');
assert.match(tasksWorkspace, /<ChatContainer session=\{agentSession\}/, 'tasks workspace must keep OpenClaw chat beside the task list');
assert.match(tasksWorkspace, /<TaskList mode="workspace"/, 'tasks workspace must contain the full filterable task list');
assert.match(tasksWorkspace, /setNewSessionDialogOpen\(true, 'openclaw-config'\)/, 'Connect OpenClaw must bypass the generic new-session chooser');
assert.match(mainContent, /isTasksViewActive[\s\S]*<TasksWorkspace/, 'main content must route to the tasks workspace');
assert.match(service, /issue\.state\?\.type !== 'completed'/, 'completed Linear issues must be excluded');
assert.match(service, /input: \{ sortOrder: task\.order \}/, 'manual task ordering must sync to Linear');
assert.match(service, /input\.priority = updates\.externalPriority/, 'priority edits must sync to Linear');
assert.match(read('src/renderer/App.tsx'), /title="Toggle Tasks workspace"/, 'top toolbar must open the tasks workspace');
assert.match(service, /requestedTeam\.split\(','\)/, 'legacy comma-separated team settings must be accepted');
assert.match(service, /statesByTeam/, 'status updates must use each issue’s own team workflow');
assert.match(settings, /Default team for new tasks/, 'settings must describe the team as a creation destination, not a filter');
assert.match(dailyReview, /void loadTasks\(\)/, 'morning review must refresh the remote open-task list');
assert.match(dailyReview, /Pick & prioritize/, 'morning review must expose the open task prioritization flow');
assert.match(dailyReview, /priorityListRef\.current\?\.scrollTo\(\{ top: 0/, 'morning review must reveal newly captured tasks immediately');
assert.match(settings, /Production builds should use Linear OAuth/, 'settings must identify the development credential path');
assert.match(openclaw, /linearTaskService/, 'OpenClaw task tools must use the same Linear adapter');
assert.match(rendererHtml, /https:\/\/api\.linear\.app/, 'renderer CSP must allow Linear');
assert.match(main, /https:\/\/api\.linear\.app/, 'main CSP must allow Linear');

console.log('Linear task backend verifier passed');

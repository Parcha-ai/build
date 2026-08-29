import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const panel = read('src/renderer/components/calendar/CalendarPanel.tsx');
const service = read('src/main/services/google-calendar.service.ts');
const app = read('src/renderer/App.tsx');

assert.match(panel, /const allSessions = useSessionStore\(state => state\.sessions\)/, 'calendar must select stable Zustand state');
assert.match(panel, /useMemo\(\(\) => allSessions\.filter/, 'calendar session filtering must not create a new selector snapshot');
assert.match(panel, /Optional session for scheduled tasks/, 'calendar events must offer optional Build session linkage');
assert.match(panel, /<webview[\s\S]*calendar\.google\.com|src=\{CALENDAR_URL\}/, 'calendar workspace must embed the real Google Calendar');
assert.match(panel, /onDrop=\{event => void createAtDrop\(event\)\}/, 'tasks must be droppable onto the calendar');
assert.match(panel, /30 \* 60_000/, 'dropped tasks must create 30-minute events');
assert.match(panel, /taskId: draggedTask\.id/, 'dropped calendar events must preserve their source task');
assert.match(panel, /suggestTaskEventColor\(task: FocusTask\)/, 'calendar colors must be suggested from task metadata');
assert.match(panel, /Calendar color for \$\{task\.title\}/, 'each task must expose a calendar color picker');
assert.match(panel, /colorId, taskId: draggedTask\.id/, 'the selected task color must be sent to Google Calendar');
assert.match(panel, /Red events trigger Pomodoro planning/, 'the color picker must explain the red Pomodoro behavior');
assert.match(panel, /No session \(optional\)/, 'Build session linkage must remain optional');
assert.match(service, /awaitingPlan: true/, 'red events must require a Pomodoro plan');
assert.match(service, /event\.isRed && event\.taskId/, 'only task-linked red events may trigger a Pomodoro');
assert.match(service, /exactly \$\{required\} 25-minute chunk/, 'all required chunks must be supplied');
assert.match(service, /setMainWindow\(window: BrowserWindow \| null\)/, 'calendar alarms must target the existing Build window');
assert.match(service, /target\.focus\(\)/, 'calendar alarms must bring Build forward for planning');
assert.match(service, /target\.webContents\.send\(IPC_CHANNELS\.POMODORO_CHANGED/, 'Pomodoro planning must not open or broadcast into blank secondary windows');
assert.match(service, /previewPomodoro\(event: GoogleCalendarEvent\)/, 'dev alarm previews must establish the same service state as real alarms');
assert.match(app, /PomodoroPlanModal/, 'the forced planning screen must be mounted');

console.log('Calendar Pomodoro verifier passed');

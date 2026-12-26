/**
 * A Captain delegates instead of doing the work: the role says so for every kind
 * of work, and a reminder travels with each turn and each mid-turn message.
 *
 *   node -r ts-node/register/transpile-only test/captain-delegation.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildCaptainSystemPrompt, captainTurnReminder, parseCaptainShellCall } from '../src/shared/utils/captain';

const url = 'http://127.0.0.1:5000/t/tok';
const crew = captainTurnReminder({ scope: 'crew', shellToolsUrl: url });
assert.match(crew, /^<captain_reminder>[\s\S]*<\/captain_reminder>$/);
assert.match(crew, /Captain of this mission/);
assert.match(captainTurnReminder({ shellToolsUrl: url }), /Captain of this project/);
for (const tool of ['list_sessions', 'start_session', 'send_to_session']) assert.ok(crew.includes(`${url}/${tool}`), tool);

// The example call in the reminder is one the endpoint accepts.
const body = /start_session --data-binary @- <<'BUILD_EOF'\n([\s\S]*?)\nBUILD_EOF/.exec(crew)![1];
const parsed = parseCaptainShellCall('start_session', body);
assert.equal(parsed.title, 'Short task title');
assert.equal(parsed.run_mode, 'worktree');
assert.match(String(parsed.prompt), /^The full brief/);

// Without an endpoint it must not invent an address.
assert.doesNotMatch(captainTurnReminder({ scope: 'crew' }), /curl|undefined/);

const prompt = buildCaptainSystemPrompt({ projectName: 'P', projectPath: '/p', machineName: 'm', hasTools: false, shellToolsUrl: url, scope: 'crew' });
assert.doesNotMatch(prompt, /Do the small things yourself/);
assert.match(prompt, /Delegate everything that produces something/);

// Both ways a message reaches these harnesses carry the reminder.
const source = fs.readFileSync(path.join(__dirname, '../src/main/services/claude.service.ts'), 'utf8');
const inject = source.slice(source.indexOf('async injectMessage('), source.indexOf('async injectMessage(') + 700);
assert.ok(inject.indexOf('withCaptainReminder') > 0 && inject.indexOf('withCaptainReminder') < inject.indexOf('.steer('), 'mid-turn messages');
assert.match(source, /snapshot, userMessage, captainTurnReminder\(/, 'turns');

console.log('captain-delegation: ok');

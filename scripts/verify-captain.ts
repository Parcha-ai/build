/**
 * Pure checks for the Project Captain helpers (shared/utils/captain.ts) and
 * the shared session → project mapping the Captain tools rely on.
 *
 *   npx tsx scripts/verify-captain.ts
 */
import assert from 'assert';
import type { BoardPullRequest, BoardPullRequestResult, Session } from '../src/shared/types';
import type { Machine, Project, WorkspaceSnapshot } from '../src/shared/types/workspace';
import {
  CAPTAIN_MESSAGE_MAX_CHARS,
  CAPTAIN_SNAPSHOT_MAX_ROWS,
  CAPTAIN_TAIL_DEFAULT,
  CAPTAIN_TAIL_MAX,
  DEFAULT_CAPTAIN_MODEL,
  buildCaptainSystemPrompt,
  captainModelFor,
  captainTrackedSessions,
  clampTailLimit,
  formatCaptainMessage,
  formatCaptainSnapshot,
  isCaptainSession,
  isCaptainSessionActive,
  parseCaptainMessage,
  sortCaptainSummaries,
  summarizeCaptainSession,
  validateCaptainMessage,
  upsertCaptainLog,
  captainThreadsBySession,
  queuedEntriesDeliveredBy,
  formatCrewUpdate,
  parseCrewUpdate,
  isCaptainNoUpdate,
  mergeCrewEvents,
  CAPTAIN_NO_UPDATE,
  CREW_UPDATE_TAIL_CHARS,
  type CaptainSessionInput,
} from '../src/shared/utils/captain';
import type { AgentBusLogEntry } from '../src/shared/types/workspace';
import { mapSessionsToProjects } from '../src/shared/utils/session-project-map';

const NOW = Date.parse('2026-11-20T12:00:00Z');
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

function pr(overrides: Partial<BoardPullRequest> = {}): BoardPullRequest {
  return {
    number: 42,
    url: 'https://github.com/o/r/pull/42',
    title: 'Fix it',
    lifecycle: 'open',
    checks: 'passing',
    state: 'OPEN',
    isDraft: false,
    ...overrides,
  } as BoardPullRequest;
}

function prResult(p: BoardPullRequest | null, extra: Partial<BoardPullRequestResult> = {}): BoardPullRequestResult {
  return { available: true, branch: 'feat/x', pr: p, fetchedAt: NOW, ...extra };
}

function input(overrides: Partial<CaptainSessionInput> = {}): CaptainSessionInput {
  return {
    id: 's1',
    name: 'Fix login',
    model: 'claude-opus-5-5',
    branch: 'feat/x',
    updatedAt: minutesAgo(5),
    isStreaming: false,
    pendingPermissionTool: null,
    hasPendingQuestion: false,
    ...overrides,
  };
}

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

console.log('verify-captain');

check('default model + project override', () => {
  assert.strictEqual(captainModelFor(undefined), DEFAULT_CAPTAIN_MODEL);
  assert.strictEqual(captainModelFor({ captainModel: '  ' }), DEFAULT_CAPTAIN_MODEL);
  assert.strictEqual(captainModelFor({ captainModel: 'codex:gpt-6.2-sol' }), 'codex:gpt-6.2-sol');
});

check('isCaptainSession', () => {
  assert.strictEqual(isCaptainSession({ role: 'captain' }), true);
  assert.strictEqual(isCaptainSession({}), false);
  assert.strictEqual(isCaptainSession(null), false);
});

check('tail limit clamps', () => {
  assert.strictEqual(clampTailLimit(undefined), CAPTAIN_TAIL_DEFAULT);
  assert.strictEqual(clampTailLimit('nope'), CAPTAIN_TAIL_DEFAULT);
  assert.strictEqual(clampTailLimit(0), 1);
  assert.strictEqual(clampTailLimit(5.9), 5);
  assert.strictEqual(clampTailLimit(10_000), CAPTAIN_TAIL_MAX);
});

check('captain messages are tagged and round-trip', () => {
  const tagged = formatCaptainMessage('claudette', '  Please rerun CI  ');
  assert.strictEqual(tagged, '**Captain (claudette):** Please rerun CI');
  assert.deepStrictEqual(parseCaptainMessage(tagged), { projectName: 'claudette', body: 'Please rerun CI' });
  assert.strictEqual(parseCaptainMessage('hello'), null);
  // Parentheses/newlines in the project name can't break the tag.
  const odd = formatCaptainMessage('a (b)\nc', 'x');
  assert.ok(parseCaptainMessage(odd), 'odd project names still parse');
});

check('send validation', () => {
  assert.ok(validateCaptainMessage(''));
  assert.ok(validateCaptainMessage('   '));
  assert.ok(validateCaptainMessage(42));
  assert.ok(validateCaptainMessage('x'.repeat(CAPTAIN_MESSAGE_MAX_CHARS + 1)));
  assert.strictEqual(validateCaptainMessage('Rebase on master and push.'), null);
});

check('tracked sessions exclude the captain and closed fork tabs', () => {
  const rows = captainTrackedSessions([
    input({ id: 'a' }),
    input({ id: 'cap', role: 'captain' }),
    input({ id: 'fork-hidden', parentSessionId: 'a', tabHidden: true }),
    input({ id: 'fork-open', parentSessionId: 'a' }),
  ]);
  assert.deepStrictEqual(rows.map((r) => r.id), ['a', 'fork-open']);
});

check('summary: columns follow the Factory board rules', () => {
  assert.strictEqual(summarizeCaptainSession(input(), NOW).column, 'idle');
  assert.strictEqual(summarizeCaptainSession(input({ isStreaming: true }), NOW).state, 'working');
  assert.strictEqual(summarizeCaptainSession(input({ isStreaming: true }), NOW).column, 'working');
  const waiting = summarizeCaptainSession(input({ pendingPermissionTool: 'Bash', pr: prResult(pr()) }), NOW);
  assert.strictEqual(waiting.column, 'needs-you');
  assert.strictEqual(waiting.needsYou, 'permission: Bash');
  assert.strictEqual(summarizeCaptainSession(input({ hasPendingQuestion: true }), NOW).needsYou, 'question waiting');
  assert.strictEqual(summarizeCaptainSession(input({ pr: prResult(pr({ checks: 'failing' })) }), NOW).column, 'blocked');
  assert.strictEqual(summarizeCaptainSession(input({ pr: prResult(pr({ reviewDecision: 'APPROVED' })) }), NOW).column, 'ready');
  assert.strictEqual(summarizeCaptainSession(input({ pr: prResult(pr({ state: 'MERGED' })) }), NOW).column, 'done');
  const draft = summarizeCaptainSession(input({ pr: prResult(pr({ isDraft: true })) }), NOW);
  assert.strictEqual(draft.column, 'review');
  assert.strictEqual(draft.pr?.label, 'Draft');
  assert.strictEqual(draft.pr?.number, 42);
});

check('summary: harness, PR notes, timestamps', () => {
  const codex = summarizeCaptainSession(input({ model: 'codex:gpt-6.2-sol' }), NOW);
  assert.strictEqual(codex.harness, 'codex');
  assert.strictEqual(summarizeCaptainSession(input({ model: undefined }), NOW).harness, 'auto');
  const noPr = summarizeCaptainSession(input({ pr: prResult(null) }), NOW);
  assert.strictEqual(noPr.prNote, 'No PR');
  const onMain = summarizeCaptainSession(input({ pr: { available: false, reason: 'no-branch', branch: 'main', pr: null, fetchedAt: NOW } }), NOW);
  assert.strictEqual(onMain.prNote, 'Default branch');
  assert.strictEqual(summarizeCaptainSession(input(), NOW).lastActivityAgo, '5m');
  assert.strictEqual(summarizeCaptainSession(input({ updatedAt: 'garbage' }), NOW).lastActivityAt, undefined);
});

check('active filter: live or touched in 7 days', () => {
  assert.strictEqual(isCaptainSessionActive(input(), NOW), true);
  assert.strictEqual(isCaptainSessionActive(input({ updatedAt: minutesAgo(60 * 24 * 8) }), NOW), false);
  assert.strictEqual(isCaptainSessionActive(input({ updatedAt: minutesAgo(60 * 24 * 8), isStreaming: true }), NOW), true);
  assert.strictEqual(isCaptainSessionActive(input({ updatedAt: minutesAgo(60 * 24 * 8), hasPendingQuestion: true }), NOW), true);
});

check('snapshot puts attention first and stays bounded', () => {
  const rows = [
    summarizeCaptainSession(input({ id: 'idle', name: 'Idle one', updatedAt: minutesAgo(1) }), NOW),
    summarizeCaptainSession(input({ id: 'ci', name: 'CI red', pr: prResult(pr({ checks: 'failing' })) }), NOW),
    summarizeCaptainSession(input({ id: 'ask', name: 'Asking', pendingPermissionTool: 'Edit' }), NOW),
  ];
  assert.deepStrictEqual(sortCaptainSummaries(rows).map((r) => r.id), ['ask', 'ci', 'idle']);
  const text = formatCaptainSnapshot('claudette', rows, NOW);
  assert.ok(text.startsWith('<project_status project="claudette"'));
  assert.ok(text.includes('3 active sessions'));
  assert.ok(text.indexOf('"Asking"') < text.indexOf('"CI red"'));
  assert.ok(text.includes('NEEDS AJ: permission: Edit'));
  assert.ok(text.includes('PR #42 Open, checks failing'));
  assert.ok(text.trimEnd().endsWith('</project_status>'));

  const many = Array.from({ length: CAPTAIN_SNAPSHOT_MAX_ROWS + 5 }, (_, i) => summarizeCaptainSession(input({ id: `s${i}` }), NOW));
  const big = formatCaptainSnapshot('p', many, NOW);
  assert.ok(big.includes('…and 5 more'));
  assert.strictEqual(big.split('\n').filter((l) => l.startsWith('- [')).length, CAPTAIN_SNAPSHOT_MAX_ROWS);
  assert.ok(formatCaptainSnapshot('p', [], NOW).includes('0 active sessions (none)'));
});

check('system prompt: tools vs snapshot variants and boundaries', () => {
  const withTools = buildCaptainSystemPrompt({ projectName: 'claudette', projectPath: '/x', machineName: 'This Mac', hasTools: true });
  assert.ok(withTools.includes('list_sessions') && withTools.includes('send_to_session'));
  assert.ok(withTools.includes('Never do a chat\'s coding work yourself'));
  const noTools = buildCaptainSystemPrompt({ projectName: 'claudette', projectPath: '/x', machineName: 'M', hasTools: false });
  assert.ok(noTools.includes('<project_status>'));
  assert.ok(!noTools.includes('send_to_session'));
});

check('session → project mapping (explicit id, folder, deepest prefix)', () => {
  const t = 0;
  const machines: Machine[] = [{ id: 'local', source: 'local', displayName: 'This Mac', legacyKeys: ['local'], createdAt: t, updatedAt: t }];
  const projects: Project[] = [
    { id: 'p1', machineId: 'local', path: '/Users/aj/dev/app', name: 'app', source: 'user', createdAt: t, updatedAt: t },
    { id: 'p2', machineId: 'local', path: '/Users/aj/dev/app/packages/ui', name: 'ui', source: 'user', createdAt: t, updatedAt: t },
  ];
  const snapshot: WorkspaceSnapshot = { machines, projects, statuses: {} };
  const s = (id: string, repoPath: string, extra: Partial<Session> = {}): Session => ({
    id, name: id, repoPath, worktreePath: repoPath, branch: 'main', status: 'running',
    ports: { web: 0, api: 0, debug: 0 }, createdAt: new Date(t), updatedAt: new Date(t), setupScript: '', isDevMode: true, ...extra,
  });
  const sessions = [
    s('explicit', '/tmp/elsewhere', { projectId: 'p1' }),
    s('root', '/Users/aj/dev/app'),
    s('deep', '/Users/aj/dev/app/packages/ui/src'),
    s('captain', '/Users/aj/dev/app', { projectId: 'p1', role: 'captain' }),
    s('fork', '/whatever', { parentSessionId: 'root' }),
  ];
  const { projectOf } = mapSessionsToProjects(sessions, snapshot);
  assert.strictEqual(projectOf.get('explicit'), 'p1');
  assert.strictEqual(projectOf.get('root'), 'p1');
  assert.strictEqual(projectOf.get('deep'), 'p2');
  assert.strictEqual(projectOf.get('captain'), 'p1');
  assert.strictEqual(projectOf.get('fork'), 'p1', 'fork tabs follow their root');
});

check('message log: upsert, cap, threads, queued → delivered', () => {
  const entry = (id: string, at: number, extra: Partial<AgentBusLogEntry> = {}): AgentBusLogEntry => ({
    id, projectId: 'p1', fromSessionId: 'cap', toSessionId: 't1', fromTitle: 'Captain', toTitle: 'Task',
    text: `msg ${id}`, state: 'queued', createdAt: at, updatedAt: at, ...extra,
  });
  let log: AgentBusLogEntry[] = [];
  log = upsertCaptainLog(log, entry('b', 2));
  log = upsertCaptainLog(log, entry('a', 1));
  assert.deepStrictEqual(log.map((e) => e.id), ['a', 'b'], 'kept in time order');
  log = upsertCaptainLog(log, { ...entry('a', 1), state: 'delivered' });
  assert.strictEqual(log.length, 2, 'upsert by id does not duplicate');
  assert.strictEqual(log[0].state, 'delivered');
  const capped = Array.from({ length: 7 }, (_, i) => entry(`c${i}`, 10 + i)).reduce((acc, e) => upsertCaptainLog(acc, e, 5), [] as AgentBusLogEntry[]);
  assert.deepStrictEqual(capped.map((e) => e.id), ['c2', 'c3', 'c4', 'c5', 'c6'], 'cap keeps newest');

  const threads = captainThreadsBySession([entry('x', 1), entry('y', 2, { toSessionId: 't2' }), entry('z', 3)]);
  assert.deepStrictEqual(threads.get('t1')?.map((e) => e.id), ['x', 'z']);
  assert.deepStrictEqual(threads.get('t2')?.map((e) => e.id), ['y']);
  assert.strictEqual(threads.get('cap')?.length, 3, 'sender sees all its messages');

  const queued = [entry('q1', 1, { text: 'Rebase please' }), entry('q2', 2, { text: 'Other', toSessionId: 't2' }), entry('d', 3, { text: 'Done', state: 'delivered' })];
  const prompt = '**Captain (p):** Rebase please\n\n**Captain (p):** Done';
  assert.deepStrictEqual(queuedEntriesDeliveredBy(queued, 't1', prompt).map((e) => e.id), ['q1']);
  assert.deepStrictEqual(queuedEntriesDeliveredBy(queued, 't1', ''), []);
});

check('crew updates: merge, format, parse, no-update', () => {
  const now = Date.parse('2026-11-23T12:00:00Z');
  const events = [
    { sessionId: 'a', title: 'Fix CI', agent: 'codex/gpt-6-astra', kind: 'permission' as const, detail: 'Bash', at: now - 120_000 },
    { sessionId: 'b', title: 'Write "docs"', agent: 'claude', kind: 'errored' as const, at: now - 60_000, lastReply: 'x'.repeat(500) + 'END' },
    { sessionId: 'a', title: 'Fix CI', agent: 'codex/gpt-6-astra', kind: 'finished' as const, at: now - 30_000, lastReply: 'All green.' },
  ];
  const merged = mergeCrewEvents(events);
  assert.deepStrictEqual(merged.map((e) => `${e.sessionId}:${e.kind}`), ['b:errored', 'a:finished'], 'latest event per chat wins');
  const text = formatCrewUpdate('Proj', events, now);
  assert.ok(text.startsWith('<crew_update project="Proj"'), 'starts with the tag');
  assert.ok(text.includes('chats="2"'));
  assert.ok(text.includes("\"Write 'docs'\""), 'quotes in titles are neutralised');
  assert.ok(text.includes('last reply: All green.'));
  assert.ok(text.includes('END') && !text.includes('x'.repeat(CREW_UPDATE_TAIL_CHARS + 1)), 'tail is clipped');
  assert.ok(text.includes(CAPTAIN_NO_UPDATE));
  const parsed = parseCrewUpdate(text);
  assert.strictEqual(parsed?.chats, 2);
  assert.deepStrictEqual(parsed?.items.map((i) => i.what), ['turn ended with an error', 'finished its turn']);
  assert.strictEqual(parseCrewUpdate('hello <crew_update>'), null, 'only a leading tag counts');
  assert.ok(text.includes('id=a'));
  const permissionOnly = formatCrewUpdate('P', [events[0]], now);
  assert.ok(permissionOnly.includes('waiting for permission to use Bash'));
  assert.ok(isCaptainNoUpdate('No update.') && isCaptainNoUpdate(' no update ') && !isCaptainNoUpdate('No update. But X needs you'));
  const prompt = buildCaptainSystemPrompt({ projectName: 'P', projectPath: '/p', machineName: 'm', hasTools: true });
  assert.ok(prompt.includes('<crew_update>') && prompt.includes('No update.'), 'prompt explains crew updates');
});

console.log(`verify-captain: ${passed} checks passed`);

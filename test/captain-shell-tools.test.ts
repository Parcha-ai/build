/**
 * Captain tools on harnesses without MCP (Antigravity, Codex, Cursor…): the
 * Captain calls them with curl. Checks the call format and the prompt that
 * teaches it.
 *
 *   node -r ts-node/register/transpile-only test/captain-shell-tools.test.ts
 */
import assert from 'node:assert/strict';
import {
  CAPTAIN_SHELL_TOOLS,
  buildCaptainSystemPrompt,
  captainRequestRefusal,
  isCaptainShellTool,
  parseCaptainShellCall,
} from '../src/shared/utils/captain';

let checks = 0;
const ok = (cond: unknown, msg: string) => { assert.ok(cond, msg); checks += 1; };
const same = (actual: unknown, expected: unknown, msg: string) => { assert.deepEqual(actual, expected, msg); checks += 1; };

// ─── which tools ────────────────────────────────────────────────────────────
same([...CAPTAIN_SHELL_TOOLS], ['list_sessions', 'read_session', 'send_to_session', 'get_pr_status', 'start_session', 'read_memory', 'write_memory'],
  'the shell tools are the MCP tools');
ok(isCaptainShellTool('start_session') && !isCaptainShellTool('delete_session') && !isCaptainShellTool('__proto__'), 'only known tools are callable');

// ─── call format: key lines, one blank line, free text ──────────────────────
same(parseCaptainShellCall('list_sessions', ''), {}, 'a bare GET has no arguments');
same(parseCaptainShellCall('list_sessions', 'include_inactive: true\n'), { include_inactive: true }, 'booleans are read');
same(parseCaptainShellCall('read_session', 'session_id: abc-123\nlimit: 20\n'), { session_id: 'abc-123', limit: 20 }, 'short arguments are key lines');
same(parseCaptainShellCall('send_to_session', 'session_id: abc\n\nRebase on main, then push.\n'), { session_id: 'abc', message: 'Rebase on main, then push.' },
  'text after the blank line is the message');

const brief = 'Goal: add "multiply".\n\n## Where\nsrc/math.ts\n\ntitle: this line is part of the brief, not an argument\n  $HOME `backticks` \'quotes\' stay as written';
same(parseCaptainShellCall('start_session', `title: Add multiply helper\nmodel: claude-haiku-5-5\nrun_mode: worktree\nbase_branch: build/abc\n\n${brief}\n`),
  { title: 'Add multiply helper', model: 'claude-haiku-5-5', run_mode: 'worktree', base_branch: 'build/abc', prompt: brief },
  'a long brief with blank lines, quotes and key-like lines passes through unchanged');

const memory = 'title: Mission plan\n\n- wave 1: api\n- wave 2: ui';
same(parseCaptainShellCall('write_memory', `\n${memory}\n`), { content: memory }, 'memory is all text: a "key:" first line is content, not an argument');
same(parseCaptainShellCall('write_memory', memory), { content: memory }, 'the leading blank line is optional');
same(parseCaptainShellCall('send_to_session', 'session_id: abc\nJust do it.'), { session_id: 'abc', message: 'Just do it.' }, 'a missing blank line still splits at the first non-argument line');
same(parseCaptainShellCall('send_to_session', 'session_id: abc\r\n\r\nWindows line ends.\r\n'), { session_id: 'abc', message: 'Windows line ends.' }, 'CRLF bodies work');
same(parseCaptainShellCall('get_pr_status', 'limit: 5\nsession_id: abc'), {}, 'a key the tool does not take is not an argument (and stops the header)');

// JSON and query strings also work, for agents that reach for them.
same(parseCaptainShellCall('start_session', '{"title":"T","prompt":"P\\nQ","run_mode":"local"}'), { title: 'T', prompt: 'P\nQ', run_mode: 'local' }, 'a JSON body is accepted');
same(parseCaptainShellCall('read_session', '', { session_id: 'abc', limit: '7', evil: 'x' }), { session_id: 'abc', limit: 7 }, 'query parameters work for short arguments; unknown ones are dropped');
same(parseCaptainShellCall('write_memory', '{not json'), { content: '{not json' }, 'text that only looks like JSON is kept as text');
same(parseCaptainShellCall('write_memory', '{"plan":"x","wave":2}'), { content: '{"plan":"x","wave":2}' }, 'a memory that is JSON is saved as written, not read as arguments');
same(parseCaptainShellCall('send_to_session', 'session_id: abc\n\n{"status":"ok"}'), { session_id: 'abc', message: '{"status":"ok"}' }, 'a JSON message after the key lines is the message');
same(parseCaptainShellCall('write_memory', '{"content":"the plan"}'), { content: 'the plan' }, 'a JSON object that names the tool\'s own argument is still an argument object');

// ─── who may call the endpoint ──────────────────────────────────────────────
// Command-line clients (curl, an MCP client in an agent CLI) send Host and no Origin.
ok(captainRequestRefusal({ host: '127.0.0.1:5123' }, 5123) === null, 'a local command-line client is allowed');
ok(captainRequestRefusal({ host: 'localhost:5123' }, 5123) === null && captainRequestRefusal({ host: 'LocalHost:5123' }, 5123) === null, 'localhost is the same address');
// A web page: every cross-origin request and every POST carries Origin, also with mode "no-cors".
ok(captainRequestRefusal({ host: '127.0.0.1:5123', origin: 'https://example.com' }, 5123) !== null, 'a web page on another site is refused');
ok(captainRequestRefusal({ host: '127.0.0.1:5123', origin: 'null' }, 5123) !== null, 'a sandboxed page (Origin: null) is refused');
ok(captainRequestRefusal({ host: '127.0.0.1:5123', origin: 'http://127.0.0.1:5123' }, 5123) !== null && captainRequestRefusal({ host: '127.0.0.1:5123', origin: 'http://localhost:3000' }, 5123) !== null, 'a page served from this machine is refused too');
// DNS rebinding: the browser thinks it talks to a public name that resolves to 127.0.0.1.
ok(captainRequestRefusal({ host: 'rebind.example.com:5123' }, 5123) !== null, 'a rebound public name is refused');
ok(captainRequestRefusal({ host: '127.0.0.1:9999' }, 5123) !== null && captainRequestRefusal({ host: '127.0.0.1' }, 5123) !== null, 'another port, or no port, is refused');
ok(captainRequestRefusal({}, 5123) !== null && captainRequestRefusal({ host: ['127.0.0.1:5123', 'evil.example'] }, 5123) === null, 'a missing Host is refused; the first Host value decides');
ok(captainRequestRefusal({ host: '127.0.0.1:-1' }, -1) !== null && captainRequestRefusal({ host: '127.0.0.1:0' }, 0) !== null, 'an endpoint that is gone has no valid port');

// ─── the prompt that teaches it ─────────────────────────────────────────────
const base = { projectName: 'Claudette', projectPath: '/repo', machineName: 'This Mac', hasTools: false };
const url = 'http://127.0.0.1:5123/t/0123456789abcdef';
for (const scope of ['project', 'crew'] as const) {
  const prompt = buildCaptainSystemPrompt({ ...base, scope, shellToolsUrl: url, label: 'Ship onboarding' });
  ok(prompt.includes('## Your tools (shell commands)'), `${scope}: has the shell tools section`);
  ok(CAPTAIN_SHELL_TOOLS.every((tool) => prompt.includes(`${url}/${tool}`) || (tool === 'read_memory' && prompt.includes('read_memory'))), `${scope}: every tool has its address`);
  ok(prompt.includes(`curl -s ${url}/start_session --data-binary @- <<'BUILD_EOF'`), `${scope}: start_session is a heredoc call`);
  ok(!prompt.includes('mcp__build-captain__'), `${scope}: no MCP tool names on a harness without MCP`);
  ok(!prompt.includes('You do not have tools on this harness'), `${scope}: does not claim to have no tools`);
  ok(prompt.includes('not your harness\'s own subagents'), `${scope}: tells the Captain to start chats through Build`);
  // Every example the prompt shows must parse to the arguments the tool needs.
  const example = /start_session --data-binary @- <<'BUILD_EOF'\n([\s\S]*?)\nBUILD_EOF/.exec(prompt);
  const parsed = example ? parseCaptainShellCall('start_session', example[1]) : {};
  ok(typeof parsed.title === 'string' && typeof parsed.prompt === 'string' && parsed.run_mode === 'worktree', `${scope}: the start_session example is a valid call`);
  const send = /send_to_session --data-binary @- <<'BUILD_EOF'\n([\s\S]*?)\nBUILD_EOF/.exec(prompt);
  const sent = send ? parseCaptainShellCall('send_to_session', send[1]) : {};
  ok(typeof sent.session_id === 'string' && typeof sent.message === 'string', `${scope}: the send_to_session example is a valid call`);
  const mem = /write_memory --data-binary @- <<'BUILD_EOF'\n([\s\S]*?)\nBUILD_EOF/.exec(prompt);
  ok(mem && typeof parseCaptainShellCall('write_memory', mem[1]).content === 'string', `${scope}: the write_memory example is a valid call`);
}
// Without an endpoint the old snapshot-only wording stays, and with MCP tools the shell section is not used.
ok(buildCaptainSystemPrompt(base).includes('You do not have tools on this harness'), 'no endpoint: snapshot-only prompt');
const mcp = buildCaptainSystemPrompt({ ...base, hasTools: true, shellToolsUrl: url });
ok(mcp.includes('mcp__build-captain__list_sessions') && !mcp.includes('shell commands'), 'MCP tools win when the harness has them');

console.log(`captain shell tools: ${checks} checks passed`);

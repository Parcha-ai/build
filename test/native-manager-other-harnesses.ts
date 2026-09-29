import assert from 'assert';
import Module from 'module';

const values = new Map<string, unknown>();
const creates: any[] = [];
const resumes: any[] = [];
const spawns: any[] = [];
const remoteSpawns: any[] = [];
let closes = 0;
const agent = {
  agentId: 'native-conversation',
  close: () => { closes++; },
  send: async () => ({ id: 'native-run', status: 'finished', wait: async () => ({ result: 'Verified' }) }),
};
const child = { stdin: { end: (_value: string) => undefined } };
const originalLoad = (Module as any)._load;
(Module as any)._load = function (id: string, parent: unknown, isMain: boolean) {
  if (id === 'electron-store') return class {
    get(key: string, fallback?: unknown) { return key === 'settings' ? { cursorApiKey: 'test-only' } : values.get(key) ?? fallback; }
    set(key: string, value: unknown) { values.set(key, value); }
    delete(key: string) { values.delete(key); }
  };
  if (id === '@cursor/sdk') return { Agent: {
    create: async (options: unknown) => { creates.push(options); return agent; },
    resume: async (id: string, options: unknown) => { resumes.push({ id, options }); return agent; },
  } };
  if (id === './mcp.service') return { mcpService: {
    syncLocalHarnessConfigs: async () => ({ errors: {} }),
    getHarnessMcpServersConfig: () => ({}),
    getOpenCodeConfigPath: () => '/managed/build-mcp.json',
  } };
  if (id === './ssh.service') return { sshService: {
    createDetachedCommandProcess: (_id: string, _config: unknown, options: unknown) => { remoteSpawns.push(options); return child; },
  } };
  if (id === 'child_process') return { ...originalLoad.call(this, id, parent, isMain), spawn: (...args: unknown[]) => { spawns.push(args); return child; } };
  return originalLoad.call(this, id, parent, isMain);
};
const { getCursorService, cursorManagerAgents } = require('../src/main/services/cursor.service');
const { getOpenCodeService, openCodeManagerConfig } = require('../src/main/services/opencode.service');
(Module as any)._load = originalLoad;

async function main() {
  const policy = { harness: 'cursor', model: 'test', workflow: 'manager-workers', env: {}, promptPreamble: 'Manager instructions' };
  const cursor = getCursorService();
  for await (const _event of cursor.streamMessage('session', 'Do work', '/workspace', 'cursor:test', policy)) { /* drain */ }
  assert.deepEqual(Object.keys(creates[0].agents), ['build-worker', 'build-reviewer']);
  assert.equal(cursorManagerAgents()['build-worker'].model, 'inherit');
  for await (const _event of cursor.streamMessage('session', 'Normal turn', '/workspace', 'cursor:test', { ...policy, workflow: 'single' })) { /* drain */ }
  assert.equal(closes, 1);
  assert.equal(resumes[0].id, 'native-conversation', 'workflow toggling preserves native conversation');
  assert.deepEqual(resumes[0].options.agents, {}, 'opt-out removes inline worker definitions');
  for await (const _event of cursor.streamMessage('session', 'Delegate again', '/workspace', 'cursor:test', policy)) { /* drain */ }
  assert.equal(resumes[1].options.agents['build-worker'].model, 'inherit');

  const config = JSON.parse(openCodeManagerConfig(JSON.stringify({ mcp: { existing: {} }, agent: { custom: { mode: 'subagent' } } })));
  assert(config.mcp.existing);
  assert(config.agent.custom);
  assert.equal(config.agent['build-worker'].mode, 'subagent');
  assert.equal(config.agent['build-reviewer'].permission.edit, 'deny');
  assert.throws(() => openCodeManagerConfig('[]'), /JSON object/);
  const openCode = getOpenCodeService();
  openCode.buildLocalSpawn({ command: 'opencode', prefixArgs: [], label: 'test' }, 'Task', '/workspace', 'provider/model', new AbortController(), 'plan', policy);
  const local = spawns[0];
  assert(local[1].includes('--agent'));
  assert(!local[1].includes('--dangerously-skip-permissions'));
  assert.equal(JSON.parse(local[2].env.OPENCODE_PERMISSION).edit, 'deny', 'manager mode must preserve plan permissions');
  assert.equal(JSON.parse(local[2].env.OPENCODE_CONFIG_CONTENT).agent['build-manager'].mode, 'primary');
  openCode.buildSshSpawn('remote', 'Task', '/workspace', 'provider/model', { host: 'test' }, 'plan', policy);
  const remote = remoteSpawns[0];
  assert(remote.args[1].includes('--agent build-manager'));
  assert(!remote.args[1].includes('--dangerously-skip-permissions'));
  assert.equal(JSON.parse(remote.env.OPENCODE_PERMISSION).edit, 'deny');
  assert.equal(JSON.parse(remote.env.OPENCODE_CONFIG_CONTENT).agent['build-worker'].mode, 'subagent');
  openCode.buildLocalSpawn({ command: 'opencode', prefixArgs: [], label: 'test' }, 'Task', '/workspace', 'provider/model', new AbortController(), 'plan', { ...policy, workflow: 'single' });
  assert(!spawns[1][1].includes('--agent'), 'ordinary workflow does not select manager agent');
  console.log('Cursor native create/resume workflow and OpenCode local/SSH process configuration verified; no harness process launched.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

import assert from 'assert';
import Module from 'module';
const values = new Map<string, any>();
class FakeStore {
  get(key: string) { return values.get(key); }
  set(key: string, value: any) { values.set(key, value); }
  delete(key: string) { values.delete(key); }
}
const original = (Module as any)._load;
(Module as any)._load = function(id: string, parent: unknown, isMain: boolean) {
  if (id === 'electron-store') return FakeStore;
  if (id === '../cached-store') return { CachedStore: FakeStore };
  if (id === 'electron') return { app: { getPath: () => '/tmp' } };
  if (id === './ssh.service') return { sshService: {} };
  if (id === './mcp.service') return { mcpService: {} };
  return original.call(this, id, parent, isMain);
};
const { codexService } = require('../src/main/services/codex.service');
(Module as any)._load = original;
values.set('sessions.imported', { remoteHarness: 'codex', remoteNativeSessionId: 'native-thread' });
values.set('harnessState.imported.codexThreadId', 'native-thread');
assert.equal(codexService.getThreadId('imported'), 'native-thread', 'external thread must survive the Build instruction migration');
assert.equal(values.get('harnessState.imported.codexDeveloperInstructions'), undefined, 'import does not falsely claim instructions seeded');
values.set('sessions.other', { remoteHarness: 'codex', remoteNativeSessionId: 'different' });
values.set('harnessState.other.codexThreadId', 'old-thread');
assert.equal(codexService.getThreadId('other'), undefined, 'unrelated stale Build threads still retire');
console.log('Imported Codex thread resumes without bypassing unrelated thread migration.');

// node -r ts-node/register test/agentrun-machine-renderer.test.ts
import assert from 'node:assert/strict';
import type { AgentRunCapabilitiesSummary, Session } from '../src/shared/types';
import { agentRunChatOptions } from '../src/renderer/utils/agentrun-chat-options';
import { groupSessionsByProject } from '../src/renderer/utils/project-grouping';
import { canSendMessageToSession } from '../src/renderer/utils/session-input';

const capabilities: AgentRunCapabilitiesSummary = {
  backend: 'local', contract: 'agentrun.v2/0', boxes: [{ id: 'docker', available: true }],
  harnesses: [
    { id: 'private', label: 'Private', available: false, steer: false, models: ['unavailable'] },
    { id: 'pi', label: 'Pi', available: true, steer: true, models: ['small'], defaultModel: 'small' },
    {
      id: 'codex', label: 'Codex', available: true, steer: false, resume: 'exact', toolGate: 'every_call',
      defaultModel: 'unavailable', models: ['unavailable', 'default', 'small', 'chatgpt-plus'],
      readyModels: ['default', 'small', 'small', 'chatgpt-plus'],
      payers: [
        { model: 'default', box: 'docker', kind: 'api', account: 'OpenRouter' },
        { model: 'small', box: 'runner', kind: 'plan', account: 'ChatGPT Plus' },
      ],
    },
  ],
};
const choices = agentRunChatOptions(capabilities, 'private', 'unavailable');
assert.deepEqual(choices.harnesses.map((h) => h.id), ['pi', 'codex']);
assert.equal(choices.active.id, 'codex');
assert.deepEqual(choices.models, ['default', 'small', 'chatgpt-plus']);
assert.equal(choices.selected, 'default');
assert.equal(choices.box, 'docker');
assert.equal(choices.payer, 'OpenRouter API account');
assert.deepEqual(choices.controls, ['Queued input', 'Exact recovery', 'Checks each tool call']);
assert.equal(agentRunChatOptions(capabilities, 'codex', 'small').payer, undefined);
assert.equal(agentRunChatOptions(capabilities, 'codex', 'small', 'runner').payer, 'ChatGPT Plus plan');
assert.equal(agentRunChatOptions(capabilities, 'codex', 'chatgpt-plus').payer, undefined);
const pi = agentRunChatOptions(capabilities, 'pi', 'small');
assert.equal(pi.selected, undefined);
assert.equal(pi.payer, undefined);
assert.deepEqual(pi.controls, ['Live steering']);
assert.equal(agentRunChatOptions(undefined).active, undefined);

function chat(id: string, serverId: string, repo?: string): Session {
  return {
    id, status: 'error', updatedAt: new Date(),
    agentrunConfig: { serverId, serverUrl: 'https://example.test', repo, harness: 'codex', agentId: 'agent' },
  } as Session;
}
const old = chat('a', 'one', 'ACME/widget');
const groups = groupSessionsByProject([
  old, chat('b', 'one', 'acme/widget'), chat('c', 'two', 'acme/widget'),
  chat('d', 'one', 'another/widget'), chat('e', 'one'),
]);
assert.equal(groups.length, 4);
assert.equal(groups.every((g) => g.kind === 'agentrun' && !g.folderPath), true);
assert.equal(groups.find((g) => g.machineId === 'agentrun:one' && g.name === 'acme/widget')?.sessions.length, 2);
assert.equal(canSendMessageToSession(old), true);
console.log('agentrun-renderer: ok');

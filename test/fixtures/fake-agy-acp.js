#!/usr/bin/env node
// Minimal stand-in for `agy acp` (ACP over stdio) used by test/antigravity-acp.test.ts.
// Records what the client sent to $FAKE_AGY_LOG and behaves per $FAKE_AGY_SCENARIO.
const fs = require('fs');
const readline = require('readline');
const scenario = process.env.FAKE_AGY_SCENARIO || 'ok';
const log = (m) => fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(m) + '\n');
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const update = (u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S1', update: u } });
let permId = 900;
let promptReqId = null;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  log(m);
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, ...(scenario === 'system-prompt' ? { _meta: { antigravity: { systemPrompt: { append: true } } } } : {}) } } });
  if (m.method === 'session/new') {
    if (scenario === 'auth') return send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } });
    return send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S1', models: { currentModelId: 'gemini-4-neon-high' }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] } } });
  }
  if (m.method === 'session/resume') {
    if (scenario === 'bad-resume') return send({ jsonrpc: '2.0', id: m.id, error: { code: -32002, message: 'Resource not found' } });
    // History replay that the driver must NOT forward.
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD HISTORY' }, messageId: 'old' });
    return send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'session/load') return send({ jsonrpc: '2.0', id: m.id, error: { code: -32002, message: 'Resource not found' } });
  if (m.method === 'session/set_model') {
    if (m.params.modelId === 'nope') return send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unknown model ID: nope' } });
    return send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'session/set_mode') return send({ jsonrpc: '2.0', id: m.id, result: {} });
  if (m.method === 'session/prompt' && scenario === 'steer') {
    if (promptReqId === null) {
      promptReqId = m.id;
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working' }, messageId: 'step-1' });
      process.stdout.write(JSON.stringify({ steerReady: true }) + '\n');
      return;
    }
    // agy ends the superseded prompt, then answers the steer.
    send({ jsonrpc: '2.0', id: promptReqId, result: { stopReason: 'end_turn' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STEERED' }, messageId: 'step-3' });
    return send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { totalTokens: 5 } } });
  }
  if (m.method === 'session/prompt') {
    promptReqId = m.id;
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Considering the files' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Looking.' }, messageId: 'step-1' });
    update({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run_command', args: { CommandLine: 'rm -rf build', toolSummary: 'Clean build' }, status: 'pending', kind: 'execute' });
    if (scenario === 'crash') process.exit(3);
    send({ jsonrpc: '2.0', id: permId, method: 'session/request_permission', params: { sessionId: 'S1', toolCall: { toolCallId: 'c1', kind: 'execute' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Deny', kind: 'reject_once' }] } });
    return;
  }
  if (m.id === permId) {
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', name: 'run_command', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'removed' } }] });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' }, messageId: 'step-3' });
    send({ jsonrpc: '2.0', id: promptReqId, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, cachedReadTokens: 4 } } });
  }
});
process.stdin.on('end', () => process.exit(0));

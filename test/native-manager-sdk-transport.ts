import assert from 'assert';
import { EventEmitter } from 'events';
import { PassThrough, Writable } from 'stream';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { claudeManagerAgents } from '../src/main/services/native-manager-workers';

async function main() {
  const controller = new AbortController();
  let initialization: any;
  let carry = '';
  const process = new EventEmitter() as any;
  process.stdout = new PassThrough();
  process.stderr = new PassThrough();
  process.killed = false;
  process.exitCode = null;
  process.kill = () => { process.killed = true; process.stdout.end(); process.emit('exit', 0); process.emit('close', 0); return true; };
  process.stdin = new Writable({ write(chunk, _encoding, done) {
    carry += chunk.toString();
    const lines = carry.split('\n'); carry = lines.pop() || '';
    for (const line of lines) {
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.type === 'control_request' && message.request?.subtype === 'initialize') {
        initialization = message.request;
        setImmediate(() => controller.abort());
      }
    }
    done();
  } });
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    try {
      for await (const _message of query({ prompt: 'synthetic protocol test', options: {
        agents: claudeManagerAgents(), abortController: controller, settingSources: [],
        spawnClaudeCodeProcess: () => process,
      } })) { /* no model is ever called */ }
    } catch { /* cancellation after capturing initialization is expected */ }
    assert.deepEqual(initialization?.agents, claudeManagerAgents(), 'Worker definitions must travel over stdin initialization used by local and SSH transports');
    console.log('Claude SDK serializes native worker definitions through the shared stdio protocol.');
  } finally { clearTimeout(timer); process.kill(); }
}
main().catch(error => { console.error(error); global.process.exitCode = 1; });

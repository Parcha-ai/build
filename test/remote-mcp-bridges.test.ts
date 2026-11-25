import assert from 'node:assert/strict';
import { filterRemoteClaudeArguments } from '../src/main/services/ssh.service';

const config = JSON.stringify({ mcpServers: {
  'build-captain': { type: 'http', url: 'http://127.0.0.1:52232/mcp' },
  'claudette-design': { type: 'http', url: 'http://127.0.0.1:41000/mcp' },
  'build-browser': { type: 'stdio', command: '/Applications/Build.app/node_modules/x' },
  'evil-captain': { type: 'http', url: 'http://10.0.0.5:52232/mcp' },
} });
const out = filterRemoteClaudeArguments(['--mcp-config', config, '--print']);
const kept = JSON.parse(out[out.indexOf('--mcp-config') + 1]).mcpServers;
assert.deepEqual(Object.keys(kept).sort(), ['build-captain', 'claudette-design'], 'Captain + Design loopback bridges reach the remote CLI');
const bad = filterRemoteClaudeArguments(['--mcp-config', JSON.stringify({ mcpServers: { 'build-captain': { type: 'http', url: 'http://example.com/mcp' } } }), '--print']);
assert.ok(!bad.includes('--mcp-config') && bad.includes('--print'), 'non-loopback captain URL is dropped with its flag');
console.log('remote mcp bridges: 2 checks pass');

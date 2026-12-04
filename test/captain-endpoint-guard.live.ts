/**
 * Live check: the Claude Code MCP client that Build ships passes the Captain
 * endpoint guard (captainRequestRefusal). The guard refuses any request with an
 * `Origin` header or a non-loopback `Host`, so this proves that the real
 * client sends neither problem. It starts a throwaway MCP endpoint on
 * 127.0.0.1, points the bundled `claude` binary at it, and looks at the headers
 * of the requests the client makes while it connects. The client is stopped as
 * soon as it has connected, before any model call.
 *
 *   node -r ts-node/register/transpile-only test/captain-endpoint-guard.live.ts
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CAPTAIN_MCP_SERVER_NAME, captainRequestRefusal } from '../src/shared/utils/captain';

const binary = path.join(path.dirname(require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`)), 'claude');
assert.ok(fs.existsSync(binary), `bundled Claude Code binary not found: ${binary}`);

interface Seen { method: string; rpc: string; headerNames: string[]; refusal: string | null }
const seen: Seen[] = [];

const server = http.createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  request.on('end', () => {
    const address = server.address();
    const port = address && typeof address !== 'string' ? address.port : -1;
    let message: { id?: number | string; method?: string; params?: { protocolVersion?: string } } = {};
    try { message = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* not JSON */ }
    seen.push({
      method: request.method || '',
      rpc: message.method || '',
      headerNames: Object.keys(request.headers).sort(),
      refusal: captainRequestRefusal(request.headers, port),
    });
    if (request.method !== 'POST') { response.writeHead(405).end(); return; }
    if (message.id === undefined) { response.writeHead(204).end(); return; }
    const result = message.method === 'initialize'
      ? { protocolVersion: message.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: CAPTAIN_MCP_SERVER_NAME, version: '1.0.0' } }
      : message.method === 'tools/list' ? { tools: [] } : {};
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
});

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  const config = JSON.stringify({ mcpServers: { [CAPTAIN_MCP_SERVER_NAME]: { type: 'http', url: `http://127.0.0.1:${address.port}/mcp` } } });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'captain-guard-live-'));
  // --strict-mcp-config: only this server, so the run does not touch the user's own MCP servers.
  const child = spawn(binary, ['-p', 'Reply with the single word ok.', '--mcp-config', config, '--strict-mcp-config', '--max-turns', '1'], { cwd, stdio: 'ignore' });

  let done = false;
  const finish = (reason: string) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    clearInterval(poll);
    child.kill('SIGKILL');
    server.close();
    fs.rmSync(cwd, { recursive: true, force: true });
    for (const entry of seen) {
      console.log(`${entry.method} ${entry.rpc || '(no rpc method)'} → ${entry.refusal ? `REFUSED: ${entry.refusal}` : 'allowed'} | headers: ${entry.headerNames.join(', ')}`);
    }
    assert.ok(seen.some((entry) => entry.rpc === 'initialize'), `the client never sent initialize (${reason})`);
    assert.ok(seen.every((entry) => !entry.headerNames.includes('origin')), 'the client sent an Origin header');
    assert.ok(seen.every((entry) => entry.refusal === null), 'the guard would refuse the real client');
    console.log(`captain endpoint guard (live): ${seen.length} request(s) from the bundled Claude Code client, all allowed`);
  };
  // Stop once the client has connected (initialize, then at least one more request), or after 45s.
  const poll = setInterval(() => { if (seen.length >= 2 && seen.some((entry) => entry.rpc === 'initialize')) finish('connected'); }, 200);
  const timer = setTimeout(() => finish('timeout'), 45_000);
  child.on('exit', () => { if (seen.length) setTimeout(() => finish('client exited'), 300); });
});

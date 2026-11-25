/** Sources of the Build HQ Codex plugin (bridge + skill), written by build-hq.service. */
// ─── plugin sources ──────────────────────────────────────────────────────────

export const LAUNCHER_SOURCE = `#!/bin/sh
# Build HQ MCP launcher: find a Node runtime, then run the stdio bridge.
DIR="$(cd "$(dirname "$0")" && pwd)"
PATH="\${PATH:-/usr/bin:/bin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export PATH
for candidate in "\${CODEX_MCP_NODE_PATH:-}" "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then
    exec "$candidate" "$DIR/bridge.cjs"
  fi
done
echo "Build HQ: no Node runtime found" >&2
exit 127
`;

export const BRIDGE_SOURCE = `// Build HQ MCP bridge: stdio JSON-RPC <-> Build's local HQ endpoint.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const readline = require('readline');

function config() {
  try { return JSON.parse(fs.readFileSync(process.env.BUILD_HQ_CONFIG || path.join(os.homedir(), '.build', 'hq.json'), 'utf8')); } catch { return null; }
}
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function post(cfg, body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port: cfg.port, path: '/mcp', method: 'POST', timeout: 330000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, Authorization: 'Bearer ' + cfg.token } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode === 204 || !raw) return resolve(null);
        try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(data);
  });
}
const DOWN = "Build isn't running on AJ's Mac, so Build HQ can't reach the projects. Ask AJ to open Build.";
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const cfg = config();
  try {
    if (!cfg) throw new Error('no config');
    const res = await post(cfg, msg);
    if (res && msg.id !== undefined && msg.id !== null) send(res);
  } catch (e) {
    if (msg.id === undefined || msg.id === null) return;
    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'build-hq', version: 'offline' } } });
    else if (msg.method === 'tools/call') send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: DOWN }], isError: true } });
    else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: DOWN } });
  }
});
`;

export const SKILL_SOURCE = `---
name: build-hq
description: Run AJ's software projects through Build. Use for any question or instruction about his projects, coding agents, PRs, or what needs his attention (AgentRun, Grep, Build and the rest).
---

# Build HQ

AJ runs his engineering work in **Build**, a desktop app on his Mac. Each
project there has a **Captain**: a coordinator agent that owns the project's
chats (coding agents on Claude, Codex and others), starts new ones for new
work, chases stuck work, and reports back. You are the boss above the Captains.

## Tools (MCP server "build-hq")
- \`build_overview\`: every project, its Captain, and what needs AJ. Start here.
- \`build_project_status\`: one project in detail (chats, PRs, the Captain's plan).
- \`build_ask_captain\`: tell a Captain what to do, or ask it something. Use
  \`wait_seconds\` (up to 300) when you need the answer now.
- \`build_captain_reports\`: the Captains' latest reports, optionally \`since\` a time.

## How to work
- Delegate through Captains. Don't try to do project coding yourself; tell the
  Captain the outcome you want and let it run its chats.
- One clear instruction per message, with the goal and what "done" looks like.
- Lead what you tell AJ with what needs him: decisions, approvals, merges.
- Captains never merge, close or delete without AJ. Neither do you: surface
  "ready to merge" to AJ instead.
- If a tool says Build isn't running, tell AJ to open Build on his Mac.
`;

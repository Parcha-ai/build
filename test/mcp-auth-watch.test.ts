/**
 * Build notices when a saved MCP sign-in is deleted or added.
 *
 *   node -r ts-node/register/transpile-only test/mcp-auth-watch.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { MCP_REMOTE_AUTH_DIR_NAME, hasCompletedMcpRemoteAuth, watchMcpRemoteAuth } from '../src/main/utils/mcp-remote-auth';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
void (async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-auth-'));
  const dir = path.join(root, MCP_REMOTE_AUTH_DIR_NAME);
  fs.mkdirSync(dir);
  const url = 'https://mcp.example.com/mcp';
  const id = createHash('md5').update(url).digest('hex');
  const tokens = path.join(dir, `${id}_tokens.json`);
  fs.writeFileSync(path.join(dir, `${id}_client_info.json`), '{"client_id":"c"}');
  fs.writeFileSync(tokens, '{"access_token":"t"}');
  await wait(300);
  const seen: boolean[] = [];
  const stop = watchMcpRemoteAuth(dir, () => { void hasCompletedMcpRemoteAuth(url, root).then((ok) => seen.push(ok)); }, 50);
  await wait(300);
  seen.length = 0;
  fs.writeFileSync(path.join(dir, `${id}_code_verifier.txt`), 'x'); // a login attempt is not a sign-in
  await wait(300);
  assert.deepEqual(seen, [], 'only token files count');
  fs.unlinkSync(tokens);
  await wait(300);
  assert.deepEqual(seen, [false], 'a rejected sign-in is noticed');
  fs.writeFileSync(tokens, '{"access_token":"t2"}');
  await wait(300);
  assert.equal(seen[seen.length - 1], true, 'a new sign-in is noticed');
  stop();
  fs.rmSync(root, { recursive: true });
  console.log('mcp-auth-watch: 3 checks passed');
})().catch((error) => { console.error(error); process.exit(1); });

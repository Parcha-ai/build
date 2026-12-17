/**
 * Files attached by path (zips, large files): copied to the agent from disk,
 * binary files get no garbage preview.
 *
 *   node -r ts-node/register/transpile-only test/attachment-by-path.test.ts
 */
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Module from 'module';

// attachment-file-assets imports ssh.service (Electron-bound); stub it for this local-only test.
const origLoad = (Module as any)._load;
(Module as any)._load = function (request: string, ...rest: unknown[]) {
  if (request.endsWith('/ssh.service') || request === './ssh.service') return { sshService: {} };
  return origLoad.call(this, request, ...rest);
};
// eslint-disable-next-line @typescript-eslint/no-var-requires
const assets = require('../src/main/services/attachment-file-assets');

(async () => {
  let checks = 0;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-by-path-'));
  const work = path.join(tmp, 'repo');
  fs.mkdirSync(work);
  // A 30 MB binary "zip": over the old 25 MB limit.
  const zip = path.join(tmp, 'unwrapped wall.zip');
  const big = Buffer.alloc(30 * 1024 * 1024, 7);
  big.write('PK\u0003\u0004', 0, 'binary');
  big[10] = 0;
  fs.writeFileSync(zip, big);

  assert.equal(assets.hasFileAttachments([{ type: 'file', name: 'x.zip', content: '', metadata: { sourcePath: zip } }]), true); checks++;
  assert.equal(assets.hasFileAttachments([{ type: 'file', name: 'x.zip', content: '' }]), false); checks++;
  assert.equal(assets.looksBinary(Buffer.from('hello\nworld\n')), false); checks++;
  assert.equal(assets.looksBinary(big.subarray(0, 4096)), true); checks++;
  assert.match(assets.contentPreview(big.subarray(0, 4096), big.length), /^\(binary file, 31457280 bytes/); checks++;

  const prepared = await assets.prepareFileAttachmentsForHarness('sess-1', [
    { type: 'file', name: 'unwrapped wall.zip', content: '', metadata: { sourcePath: zip, size: big.length } },
    { type: 'file', name: 'notes.md', content: '# hi', metadata: {} },
  ], work);
  assert.equal(prepared.files.length, 2); checks++;
  const [z, n] = prepared.files;
  assert.equal(z.name, 'unwrapped_wall.zip'); checks++;
  assert.ok(z.path.startsWith(path.join(work, '.build', 'attachments'))); checks++;
  assert.equal(z.sizeBytes, big.length); checks++;
  assert.ok(fs.readFileSync(z.path).equals(big), 'copied bytes identical'); checks++;
  assert.match(z.preview, /binary file/); checks++;
  assert.equal(n.preview, '# hi'); checks++;
  assert.ok(prepared.promptBlock.includes(`Path: ${z.path}`) && prepared.promptBlock.length < 5000, 'prompt holds the path, no binary dump'); checks++;
  assert.ok(fs.existsSync(zip), 'source left in place'); checks++;

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`attachment-by-path: ${checks} checks passed`);
})().catch((error) => { console.error(error); process.exit(1); });

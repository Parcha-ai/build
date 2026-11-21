/**
 * Verifies the pieces of Chrome-extension support that can run without
 * Electron:
 *  1. the generated service-worker shim preloads parse, and the shims install
 *     in the pre/post phases with feature detection (real APIs win);
 *  2. the patched electron-chrome-extensions NativeMessagingHost frames
 *     messages correctly (UTF-8 byte lengths, frames split across stdout
 *     chunks, several frames per chunk) and closes one-shot hosts.
 *
 * Run: npx ts-node scripts/verify-browser-extensions.ts
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import {
  buildSwShimPreloadSource,
  installExtensionShims,
  type ExtensionShimBridge,
} from '../src/main/services/extension-sw-shims';
import { buildHostPreloadSource } from '../src/main/services/extension-host-preload';

/* eslint-disable @typescript-eslint/no-explicit-any */

async function verifyShims(): Promise<void> {
  // Generated preload sources must be valid scripts.
  for (const phase of ['pre', 'post'] as const) {
    new vm.Script(buildSwShimPreloadSource(phase), { filename: `sw-shims.${phase}.preload.js` });
  }
  new vm.Script(buildHostPreloadSource('/tmp/browser-action.js'), { filename: 'host.preload.js' });

  const logs: string[] = [];
  const invokes: string[] = [];
  const bridge: ExtensionShimBridge = {
    invoke: async (method) => {
      invokes.push(method);
      return method === 'idle.queryState' ? 'locked' : 'data:image/jpeg;base64,AA==';
    },
    log: (kind, detail) => logs.push(`${kind}: ${detail}`),
  };

  const realTabsQuery = () => 'real';
  const local = { get: () => 'local' };
  const chromeObj: any = {
    runtime: { id: 'aeblfdkhhhdcdjpifhhbdiojplfjncoa', getManifest: () => ({ name: '1Password', version: '8.12.50.10' }) },
    tabs: { query: realTabsQuery },
    storage: { local },
  };
  const g = globalThis as any;
  const previousChrome = g.chrome;
  g.chrome = chromeObj;
  try {
    installExtensionShims(bridge, 'pre');
    assert.equal(typeof chromeObj.alarms?.create, 'function', 'alarms shim installed in pre phase');
    assert.equal(typeof chromeObj.idle?.queryState, 'function', 'idle shim installed in pre phase');
    assert.equal(typeof chromeObj.declarativeNetRequest?.getDynamicRules, 'function', 'DNR stub installed');
    assert.equal(chromeObj.tabs.query, realTabsQuery, 'real implementations are never replaced');

    // Simulate electron-chrome-extensions: rebuild namespaces, alias managed
    // storage to local, then freeze `chrome`.
    chromeObj.storage = { local, managed: local };
    chromeObj.privacy = { services: { passwordSavingEnabled: { get: () => 'lib' } } };
    chromeObj.permissions = { contains: () => 'lib' };
    chromeObj.tabs = { ...chromeObj.tabs };
    Object.freeze(chromeObj);

    installExtensionShims(bridge, 'post');
    assert.notEqual(chromeObj.storage.managed, local, 'managed storage no longer aliases local');
    assert.deepEqual(await chromeObj.storage.managed.get(null), {}, 'managed storage is empty');
    assert.equal(typeof chromeObj.privacy.services.autofillEnabled?.get, 'function', 'privacy.services.autofillEnabled added');
    assert.equal(chromeObj.privacy.services.passwordSavingEnabled.get(), 'lib', 'library privacy setting kept');
    assert.equal(chromeObj.permissions.contains(), 'lib', 'library permissions.contains kept');
    assert.equal(typeof chromeObj.permissions.addHostAccessRequest, 'function', 'permissions.addHostAccessRequest added');
    assert.equal(typeof chromeObj.storage.session?.set, 'function', 'storage.session shim added');

    // Alarms fire, and callback + promise styles both work.
    const fired: string[] = [];
    chromeObj.alarms.onAlarm.addListener((alarm: { name: string }) => fired.push(alarm.name));
    await chromeObj.alarms.create('soon', { when: Date.now() + 20 });
    await new Promise<void>((resolve) => chromeObj.alarms.create('cb', { when: Date.now() + 30 }, () => resolve()));
    assert.equal((await chromeObj.alarms.getAll()).length, 2);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(fired.sort(), ['cb', 'soon'], 'one-shot alarms fired');
    assert.equal((await chromeObj.alarms.getAll()).length, 0, 'one-shot alarms removed after firing');
    await chromeObj.alarms.create('periodic', { periodInMinutes: 1 });
    assert.equal(await chromeObj.alarms.clear('periodic'), true);
    assert.equal(await chromeObj.alarms.clear('periodic'), false);

    assert.equal(await chromeObj.idle.queryState(60), 'locked', 'idle.queryState goes through the main-process bridge');
    assert.match(await chromeObj.tabs.captureVisibleTab(), /^data:image\/jpeg/, 'captureVisibleTab goes through the bridge');
    assert.deepEqual(invokes, ['idle.queryState', 'tabs.captureVisibleTab']);
    assert.ok(logs.some((line) => line === 'shim-call: alarms.create'), 'shim calls are logged once');
    assert.equal(logs.filter((line) => line === 'shim-call: alarms.create').length, 1, 'shim call log is deduplicated');
  } finally {
    g.chrome = previousChrome;
    delete g.__buildExtensionShimState;
  }
}

// ---------------------------------------------------------------------------

const FAKE_HOST_SOURCE = `#!/usr/bin/env node
// Echo host: replies with three frames per request. Frame 1 is written in
// three separate chunks; frames 2 and 3 share a single write.
let buffer = Buffer.alloc(0);
const frame = (obj) => {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
};
process.stdin.on('data', async (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const len = buffer.readUInt32LE(0);
    if (buffer.length < 4 + len) return;
    const body = buffer.subarray(4, 4 + len).toString('utf8');
    buffer = buffer.subarray(4 + len);
    let parsed;
    try { parsed = JSON.parse(body); } catch { parsed = { badFrame: body.length }; }
    const first = frame({ seq: 1, echo: parsed });
    process.stdout.write(first.subarray(0, 2));
    await new Promise((r) => setTimeout(r, 15));
    process.stdout.write(first.subarray(2, 9));
    await new Promise((r) => setTimeout(r, 15));
    process.stdout.write(first.subarray(9));
    process.stdout.write(Buffer.concat([frame({ seq: 2, big: 'x'.repeat(70000) }), frame({ seq: 3 })]));
  }
});
`;

function loadPatchedNativeMessagingHost(hostPath: string): any {
  const libFile = require.resolve('electron-chrome-extensions');
  const source = fs.readFileSync(libFile, 'utf8');
  const start = source.indexOf('var NativeMessagingHost = class {');
  const end = source.indexOf('// src/browser/api/runtime.ts', start);
  assert.ok(start > 0 && end > start, 'NativeMessagingHost found in electron-chrome-extensions');
  const classSource = source.slice(start, end);
  assert.match(classSource, /\[build patch\]/, 'electron-chrome-extensions is patched (run npm install / patch-package)');
  const factory = new Function(
    'd7', 'readNativeMessagingHostConfig', 'import_node_fs2', 'import_node_child_process',
    `${classSource}\nreturn NativeMessagingHost;`,
  );
  return factory(
    () => undefined,
    async () => ({
      name: 'com.build.test',
      description: 'test',
      path: hostPath,
      type: 'stdio',
      allowed_origins: ['chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/'],
    }),
    { promises: fs.promises },
    { spawn },
  );
}

async function verifyNativeMessaging(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-nm-'));
  const hostPath = path.join(dir, 'echo-host.js');
  fs.writeFileSync(hostPath, FAKE_HOST_SOURCE, { mode: 0o755 });
  const NativeMessagingHost = loadPatchedNativeMessagingHost(hostPath);
  const originalLog = console.log;
  console.log = () => undefined; // keep the [Extensions] spawn/exit lines out of the output
  try {
    // connectNative (keep-alive) port.
    const received: any[] = [];
    const sender = {
      ipc: { on: () => undefined, off: () => undefined },
      send: (channel: string, message: unknown) => {
        if (!channel.endsWith('-disconnect')) received.push(message);
      },
    };
    const port = new NativeMessagingHost('aeblfdkhhhdcdjpifhhbdiojplfjncoa', sender, 'conn-1', 'com.build.test', true);
    await port.ready;
    const multibyte = { text: 'héllo wörld 🔐 — unlock', n: 1 };
    port.send(multibyte);
    const deadline = Date.now() + 3000;
    while (received.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(received.length, 3, 'all frames delivered (split chunks and coalesced frames)');
    assert.deepEqual(received.map((message) => message.seq), [1, 2, 3], 'frames in order');
    assert.deepEqual(received[0].echo, multibyte, 'UTF-8 request length prefix counts bytes');
    assert.equal(received[1].big.length, 70000, 'large frame spanning many stdout chunks');
    port.destroy();

    // sendNativeMessage (one-shot): resolves with the first reply and stops the host.
    const oneShot = new NativeMessagingHost('aeblfdkhhhdcdjpifhhbdiojplfjncoa', sender, 'conn-2', 'com.build.test', false);
    await oneShot.ready;
    const reply = await oneShot.sendAndReceive({ ping: 'ü' });
    assert.deepEqual(reply, { seq: 1, echo: { ping: 'ü' } });
    assert.equal(oneShot.process, undefined, 'one-shot host is closed after its reply');
    assert.equal(await oneShot.sendAndReceive({ again: true }), undefined, 'a closed host never hangs callers');
  } finally {
    console.log = originalLog;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  await verifyShims();
  console.log('ok - service-worker shims');
  await verifyNativeMessaging();
  console.log('ok - native messaging framing');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

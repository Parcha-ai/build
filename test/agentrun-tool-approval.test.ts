import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Module from 'node:module';
import test, { before } from 'node:test';
import { setImmediate as next } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import type { BrowserWindow } from 'electron';

class ElementStub extends EventEmitter {
  textContent = '';
  disabled = false;
  hidden = true;
  src = '';
  addEventListener = this.on;
  onclick: (e: { isTrusted: boolean; detail: number }) => void = () => assert.fail('No click listener');
  async decode() { assert(this.src); }
}

class WindowStub extends EventEmitter {
  static last: WindowStub;
  nodes = new Map<string, ElementStub>();
  url = '';
  visible = true;
  focused = true;
  destroyed = false;
  constructor(readonly options?: Electron.BrowserWindowConstructorOptions) {
    super();
    if (options) {
      this.visible = options.show !== false;
      WindowStub.last = this;
    }
  }
  isVisible() { return this.visible; }
  isFocused() { return this.focused; }
  isDestroyed() { return this.destroyed; }
  show() { this.visible = true; }
  getParentWindow() { return this.options?.parent; }
  destroy() { this.destroyed = true; this.emit('closed'); }
  async loadURL(url: string) { this.url = url; }
  node = (selector: string) => {
    const node = this.nodes.get(selector) ?? new ElementStub();
    this.nodes.set(selector, node);
    return node;
  };
  webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: () => undefined,
    executeJavaScriptInIsolatedWorld: (world: number, scripts: Electron.WebSource[]) => {
      assert(world > 999);
      return runInNewContext(scripts[0].code, {
        document: { hasFocus: () => this.focused, querySelector: this.node, addEventListener: this.on.bind(this) },
        setInterval: () => undefined,
      });
    },
  });
}

let askToolApproval: typeof import('../src/main/services/agentrun/tool-approval').askToolApproval;
before(async () => {
  const electron = require.resolve('electron');
  const original = require.cache[electron];
  require.cache[electron] = Object.assign(new Module(electron), { loaded: true, exports: { BrowserWindow: WindowStub } });
  try {
    ({ askToolApproval } = await import('../src/main/services/agentrun/tool-approval'));
  } finally {
    if (original) require.cache[electron] = original;
    else delete require.cache[electron];
  }
});

function ask(options: { wait?: () => Promise<boolean>; result?: unknown; timeout?: number; focused?: boolean; tool?: 'preview_snapshot' | 'captain_status' } = {}) {
  const parent = new WindowStub();
  parent.focused = options.focused ?? true;
  const controller = new AbortController();
  const answer = askToolApproval(parent as unknown as BrowserWindow, {
    tool: options.tool ?? 'preview_snapshot', server: 'Example', chat: '<script>synthetic</script>',
    deadline: Date.now() + (options.timeout ?? 60_000), result: (options.result ?? {
      status: 'ok', snapshot: { width: 1, height: 1, image: { mime_type: 'image/jpeg', data: 'eA==' }, outline: [] },
    }) as import('../src/main/services/agentrun/tool-readers').ToolData,
  }, controller.signal, options.wait ?? (async () => parent.isFocused()));
  return { answer, parent, controller, child: WindowStub.last };
}

test('only a trusted click in the bound modal can send a result', async () => {
  const { answer, child, parent } = ask();
  await next();
  assert.equal(child.node('h1').textContent, 'Send preview snapshot?');
  assert.equal(child.options?.parent, parent);
  assert.equal(child.options?.modal, true);
  assert.equal(child.options?.webPreferences?.sandbox, true);
  assert.equal(child.options?.webPreferences?.nodeIntegration, false);
  assert(!child.url.includes('synthetic'));
  assert.equal(child.node('#chat').textContent, '<script>synthetic</script>');
  assert.equal(child.node('#server').textContent, 'Example');
  assert.match(child.node('time').textContent, /^\d+s left$/);
  const click = child.node('#allow').onclick;
  click({ isTrusted: false, detail: 1 });
  click({ isTrusted: true, detail: 0 });
  await next();
  assert.equal(child.destroyed, false);
  click({ isTrusted: true, detail: 1 });
  assert.equal(await answer, true);
  assert(child.destroyed);
  assert.equal(parent.listenerCount('closed'), 0);
});

test('a focus change during capture keeps the result hidden until the bound chat is focused again', async () => {
  let resume!: (ready: boolean) => void;
  const { answer, parent, child } = ask({
    focused: false, wait: () => new Promise(resolve => { resume = resolve; }),
  });
  await next();
  assert(!child.isVisible());
  assert.equal(child.nodes.size, 0);
  parent.focused = true;
  resume(true);
  await next();
  assert(child.isVisible());
  child.node('#deny').emit('click');
  assert.equal(await answer, false);
});

test('denial, abort, window closure, another active window and timeout all refuse', async () => {
  assert.equal(await ask({ focused: false }).answer, undefined);
  assert.equal(await ask({ timeout: -1 }).answer, undefined);
  for (const reason of ['deny', 'abort', 'parent', 'child', 'switched', 'timeout']) {
    const { answer, parent, child, controller } = ask({ timeout: reason === 'timeout' ? 30 : undefined });
    await next();
    if (reason === 'deny') child.node('#deny').emit('click');
    if (reason === 'abort') controller.abort();
    if (reason === 'parent') parent.destroy();
    if (reason === 'child') child.destroy();
    if (reason === 'switched') {
      child.node('#allow').onclick({ isTrusted: true, detail: 1 });
      child.focused = false;
    }
    assert.equal(await answer, reason === 'timeout' ? undefined : false, reason);
    assert(child.destroyed);
  }
});

test('the review shows exactly the captured bytes and outline or task list, never in the URL', async () => {
  const image = { mime_type: 'image/png', data: 'c3ludGhldGlj' };
  const outline = { width: 450, height: 600, outline: [{ role: 'heading', text: 'Synthetic heading' }] };
  const snapshot = { ...outline, image };
  const review = ask({ result: { status: 'ok', snapshot } });
  await next();
  assert.equal(review.child.node('img').src, 'data:image/png;base64,' + image.data);
  assert.equal(review.child.node('img').hidden, false);
  assert.deepEqual(JSON.parse(review.child.node('pre').textContent), outline);
  assert(!review.child.url.includes(image.data));
  review.child.node('#deny').emit('click');
  assert.equal(await review.answer, false);
  const captain = { state: 'running', active: 1, waiting: 0, tasks: [{ title: 'Example', state: 'running' }] };
  const status = ask({ tool: 'captain_status', result: { status: 'ok', captain } });
  await next();
  assert.deepEqual(JSON.parse(status.child.node('pre').textContent), captain);
  assert.equal(status.child.node('img').hidden, true);
  status.child.node('#allow').onclick({ isTrusted: true, detail: 1 });
  assert.equal(await status.answer, true);
  assert.equal(await ask({ tool: 'captain_status', result: { status: 'ok', snapshot } }).answer, undefined);
});

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Module from 'node:module';
import { before, test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { plainLabel } from '../src/main/services/agentrun/preview-capture';
import { previewPartition, SHARED_BROWSER_PARTITION } from '../src/shared/utils/browser-partition';
import type { Session } from '../src/shared/types';

const chat = {
  id: 'chat', name: 'Sample', projectId: 'project', machineId: 'agentrun:machine',
  agentrunConfig: { harness: 'pi', agentId: 'agent', serverId: 'machine', serverUrl: 'origin',
    repo: 'demo/project', runId: 'root', clientTools: ['preview_snapshot', 'captain_status'] },
} as Session;
const project = { id: 'project', machineId: chat.machineId, repo: 'demo/project', hidden: false };
const machine = { id: project.machineId, kind: 'agentrun', serverId: 'machine', serverUrl: 'origin' };
const host = { isDestroyed: () => false } as Electron.WebContents;
const partition = {};
let rows: Session[] = [];
let guest: ReturnType<typeof makeGuest>;
let prepare: typeof import('../src/main/services/agentrun/tool-readers').prepareTool;
const controller = new AbortController();

before(async () => {
  const loader = Module as typeof Module & { _load: (name: string, parent: NodeModule, main: boolean) => unknown };
  const original = loader._load;
  loader._load = function (name, parent, main) {
    if (parent?.filename.endsWith('/tool-readers.ts')) {
      if (name === 'electron') return { session: { fromPartition: (name: string) => name === previewPartition(chat) ? partition : null } };
      if (name.endsWith('/browser.service')) return { browserService: {
        getWebContentsId: (id: string) => id === 'chat' && guest?.id,
        getRegisteredWebview: (id: string, wc: number) => id === 'chat' && wc === guest.id ? guest : null,
      } };
      if (name.endsWith('/workspace-registry.service')) return { workspaceRegistry: {
        getMachine: () => machine, getProject: () => project,
      } };
      if (name.endsWith('/cached-store')) return { CachedStore: class { get() { return rows; } } };
      if (name.endsWith('/store-names')) return { getSessionStoreName: () => 'test' };
    }
    return original.call(this, name, parent, main);
  };
  try { prepare = (await import('../src/main/services/agentrun/tool-readers')).prepareTool; }
  finally { loader._load = original; }
});

function makeGuest() {
  const viewport = { innerWidth: 1440, innerHeight: 900, scrollX: 0, scrollY: 0 };
  const fields = new Map<string, string>();
  const style = {
    getPropertyValue: (key: string) => fields.get(key) || '',
    getPropertyPriority: (key: string) => fields.has(key) ? 'important' : '',
    setProperty: (key: string, value: string) => fields.set(key, value),
    removeProperty: (key: string) => fields.delete(key),
  };
  const element = (tagName: string, childNodes: unknown[] = []) => ({
    nodeType: 1, tagName, localName: tagName.toLowerCase(), childNodes, style, isConnected: true,
    matches: (selector: string) => selector.split(',').includes(tagName.toLowerCase()),
    get value(): never { throw Error('Must never inspect input values'); },
  });
  const text = (nodeValue: string) => ({ nodeType: 3, nodeValue });
  const body = element('BODY');
  const add = (tagName: string, content: string) => body.childNodes.push(element(tagName, [text(content)]));
  add('H1', 'Overview');
  add('INPUT', 'Private input');
  body.childNodes.push(element('BUTTON', [element('SVG'), text('Save '), element('SPAN', [text('changes')])]));
  add('LABEL', 'Search');
  add('P', 'secret=hidden');
  add('SPAN', 'https://example.invalid');
  add('CUSTOM-CARD', 'src/view.ts: $19');
  const document = { body, visibilityState: 'visible', querySelectorAll: () => body.childNodes,
    createRange: () => ({ selectNodeContents() { /* visible row */ },
      getClientRects: () => [{ left: 10, top: 10, right: 100, bottom: 50, width: 90, height: 40 }] }) };
  const records: unknown[] = [];
  const browser = { window: viewport, ...viewport, document, TextEncoder, setTimeout, clearTimeout,
    MutationObserver: class { observe() { /* driven by capture hook */ } disconnect() { records.length = 0; } takeRecords() { return records.splice(0); } },
    getComputedStyle: (node: {tagName: string}) => ({ display: 'block', visibility: 'visible',
      opacity: node.tagName === 'INPUT' ? fields.get('opacity') : '1' }),
    requestAnimationFrame: (fn: () => void) => fn(),
  };
  return Object.assign(new EventEmitter(), {
    id: 1, hostWebContents: host, session: partition, destroyed: false, navigated: false, reads: 0,
    masked() { return fields.get('opacity') === '0'; }, changed: false, add,
    onCapture: undefined as (() => void) | undefined,
    ticker() {
      records.push({ type: 'attributes', target: body, attributeName: 'style' },
        { type: 'childList', addedNodes: [text('now')], removedNodes: [text('then')] });
    },
    transient(tag: string) {
      const node = element(tag);
      records.push({ type: 'childList', addedNodes: [node], removedNodes: [] },
        { type: 'childList', addedNodes: [], removedNodes: [node] });
    },
    privateToggle() { records.push({ type: 'attributes', target: body, attributeName: 'data-private' }); },
    isDestroyed() { return this.destroyed; }, isLoadingMainFrame: () => false,
    getURL() { return 'https://' + (this.navigated ? 'new' : 'old') + '.invalid'; },
    async executeJavaScriptInIsolatedWorld(id: number, scripts: Electron.WebSource[]) {
      assert(id > 999);
      return runInNewContext(scripts[0].code, browser);
    },
    async capturePage() {
      assert(this.masked());
      this.reads++;
      if (this.changed) viewport.scrollY++;
      this.onCapture?.();
      return {
        isEmpty: () => false, getSize: () => ({ width: 2000, height: 1250 }), getScaleFactors: () => [1, 2],
        resize({ width, height }: Electron.Size) {
          assert(width <= 1000 && height <= 1000);
          return { toJPEG: () => width > 512 ? Buffer.alloc(524289) : Buffer.from('picture') };
        },
      };
    },
  });
}

function preview() {
  return prepare(chat, 'preview_snapshot', host, controller.signal, () => undefined);
}

test('preview requires the bound, isolated guest and its owning window', async () => {
  guest = makeGuest();
  assert.equal(previewPartition({ id: 'plain' }), SHARED_BROWSER_PARTITION);
  assert.notEqual(previewPartition(chat), SHARED_BROWSER_PARTITION);
  assert.notEqual(previewPartition(chat), previewPartition({ ...chat, id: 'other' }));
  assert.equal(prepare(chat, 'preview_snapshot', { ...host } as Electron.WebContents, controller.signal, () => undefined), undefined);
  guest.session = {};
  assert.equal(preview(), undefined);
  assert.equal(guest.reads, 0);
});

test('navigation during approval stays invalid after going back, replacing tab or closing window never reads', async () => {
  for (const invalidate of [() => guest.emit('did-start-navigation', { isMainFrame: true }),
    () => { guest.navigated = true; }, () => { guest.id++; }, () => { guest.destroyed = true; }]) {
    guest = makeGuest();
    const reader = preview();
    assert(reader);
    assert(reader.valid());
    invalidate();
    assert(!reader.valid());
    assert.deepEqual(await reader.read(), { status: 'unavailable' });
    assert.equal(guest.reads, 0);
    reader.cleanup();
    assert.equal(guest.listenerCount('did-start-navigation'), 0);
  }
});

test('isolated script read masks controls, preserves nested visible text, bounds a single viewport picture and restores styles', async () => {
  guest = makeGuest();
  const reader = preview();
  assert(reader);
  assert.equal(guest.reads, 0);
  const data = await reader.read();
  assert(data.status === 'ok' && 'snapshot' in data);
  assert.equal(data.snapshot.image.data, Buffer.from('picture').toString('base64'));
  assert.equal(data.snapshot.width, 1440);
  assert.deepEqual(JSON.parse(JSON.stringify(data.snapshot.outline)), [
    { role: 'heading', text: 'Overview' }, { role: 'button', text: 'Save changes' }, { role: 'input', text: 'Search' },
    { role: 'text', text: '[hidden]' }, { role: 'text', text: 'https://example.invalid' }, { role: 'text', text: 'src/view.ts: $19' },
  ]);
  assert.equal(guest.masked(), false);
  assert.equal(guest.reads, 1);
  reader.cleanup();
});

test('outline respects both UTF-8 and item caps, and changed page discards captured pixels', async () => {
  for (const title of ['OK', '界'.repeat(199)]) {
    guest = makeGuest();
    for (let i = 0; i < 240; i++) guest.add('P', title);
    const reader = preview();
    assert(reader);
    const result = await reader.read();
    assert(result.status === 'ok' && 'snapshot' in result);
    assert(result.snapshot.outline.length <= 200);
    assert(Buffer.byteLength(JSON.stringify(result.snapshot.outline)) <= 16384);
    reader.cleanup();
  }
  guest = makeGuest();
  guest.changed = true;
  const reader = preview();
  assert(reader);
  assert.deepEqual(await reader.read(), { status: 'unavailable' });
  assert.equal(guest.masked(), false);
  assert.equal(guest.reads, 4, 'persistent scroll stops after the initial try and three retries');
  reader.cleanup();
});

test('public ticks do not retry, but even transient private fields and frames discard their bitmaps', async () => {
  guest = makeGuest();
  guest.onCapture = () => {
    guest.ticker();
    if (guest.reads === 1) guest.transient('INPUT');
    if (guest.reads === 2) guest.transient('IFRAME');
    if (guest.reads === 3) guest.privateToggle();
  };
  const reader = preview();
  assert(reader);
  assert.equal((await reader.read()).status, 'ok');
  assert.equal(guest.reads, 4);
  assert.equal(guest.masked(), false);
  reader.cleanup();
});

test('navigation or deadline during a changed capture cannot start a retry', async () => {
  for (const navigation of [false, true]) {
    guest = makeGuest();
    const deadline = new AbortController();
    const reader = prepare(chat, 'preview_snapshot', host, deadline.signal, () => undefined);
    assert(reader);
    guest.onCapture = () => {
      guest.privateToggle();
      if (navigation) guest.emit('did-start-navigation', { isMainFrame: true });
      else deadline.abort();
    };
    assert.deepEqual(await reader.read(), { status: 'unavailable' });
    assert.equal(guest.reads, 1);
    assert.equal(guest.masked(), false);
    reader.cleanup();
  }
});

test('labels preserve UI text, collapse whitespace, remove hidden controls and mask whole secrets', () => {
  for (const text of ['Charts: compare layouts', 'Fix package.json', 'Run /build', 'https://example.invalid',
    '<button>', 'const total = $23;', '#target', 'javascript:alert(1)', '.my-selector']) assert.equal(plainLabel(text, 120), text);
  for (const text of ['sk-example012345678901234', 'SECRET: abc', 'password=example', 'path?token=example']) assert.equal(plainLabel(text, 120), '[hidden]');
  assert.equal(plainLabel('a\u200db\n\t c', 120), 'ab c');
  assert.equal(plainLabel(' ', 120), undefined);
  assert.equal(plainLabel('界'.repeat(180), 120), '界'.repeat(120));
});

test('status-only Captain is project and machine scoped, never fetches unseen tasks or includes private names', async () => {
  assert(chat.agentrunConfig);
  const member = { ...chat, name: 'Sample task', agentrunConfig: { ...chat.agentrunConfig, clientTools: undefined } };
  rows = [chat, { ...member, id: 'active' }, { ...member, id: 'unsafe', name: 'secret=example' },
    { ...member, id: 'other', projectId: 'another' }, { ...member, id: 'local', agentrunConfig: undefined },
    { ...member, id: 'wrong', agentrunConfig: { ...member.agentrunConfig, serverUrl: 'other' } },
    ...Array.from({ length: 28 }, (_, i) => ({ ...member, id: 'task' + i,
      name: ['Charts: compare layouts', 'Fix package.json', 'Run /build'][i] || 'Sample task' }))];
  const ids: string[] = [];
  const status = (id: string) => { ids.push(id); return id === 'active' ? 'working' : 'input_required'; };
  const captain = (session: Session) => prepare(session, 'captain_status', host, controller.signal, status);
  assert.equal(captain(member), undefined);
  assert.equal(captain({ ...chat, projectId: 'other' }), undefined);
  const reader = captain(chat);
  assert(reader);
  assert.deepEqual(ids, []);
  const data = await reader.read();
  assert(data.status === 'ok' && 'captain' in data);
  assert.equal(data.captain.active, 1);
  assert.equal(data.captain.waiting, 29);
  assert.equal(data.captain.tasks.length, 20);
  assert.deepEqual(data.captain.tasks.slice(0, 5).map(t => t.title),
    ['Sample task', '[hidden]', 'Charts: compare layouts', 'Fix package.json', 'Run /build']);
  assert.equal(ids.length, 30);
  project.hidden = true;
  assert(!reader.valid());
  reader.cleanup();
});

// Run with node test/agentrun-preview.electron.cjs. Set AGENTRUN_IMAGE_VALIDATOR
// to the built client-tool-image.js to check the same JPEG in AgentRun as well.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

if (!process.versions.electron) {
  const profile = mkdtempSync(join(tmpdir(), 'preview-test-'));
  try {
    const env = { ...process.env, PREVIEW_TEST_PROFILE: profile };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawnSync(require('electron'), [
      '--user-data-dir=' + profile, '--disable-background-networking', '--disable-component-update',
      '--disable-sync', '--no-first-run', '--force-device-scale-factor=1', __filename,
    ], { stdio: 'inherit', env, timeout: 25000 });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
} else {
  const { app } = require('electron');
  app.setPath('userData', process.env.PREVIEW_TEST_PROFILE);
  app.setPath('sessionData', process.env.PREVIEW_TEST_PROFILE);
  app.dock?.hide();
  app.whenReady().then(run).then(() => app.exit(0), error => {
    console.error(error.message);
    app.exit(1);
  });
}

async function run() {
  require('ts-node/register/transpile-only');
  const { capturePreview } = require('../src/main/services/agentrun/preview-capture.ts');
  const { BrowserWindow, nativeImage } = require('electron');
  const window = new BrowserWindow({
    width: 800, height: 560, useContentSize: true, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, partition: 'preview-test' },
  });
  const guest = window.webContents;
  guest.session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (request, done) =>
    done({ cancel: !request.url.startsWith('data:') }));
  const page = `<!doctype html><meta charset="utf-8">
    <style>
      body { background:white; margin:0; color:black; font:28px Georgia,serif }
      section { position:absolute; left:24px; top:24px; width:340px }
      h1 { font:36px Georgia,serif; margin:0 0 24px }
      button { font:inherit; background:white; padding:4px }
      pre { font:22px monospace }
      aside { position:absolute; left:416px; top:24px; width:340px }
      aside > * { display:block; box-sizing:border-box; width:320px; height:48px;
        margin:0 0 12px; font:24px sans-serif; color:black; background:white }
      sample-card { display:block }
    </style>
    <section>
      <h1>Quarterly report</h1>
      <button><svg width="26" height="26" aria-hidden="true"><rect width="26" height="26" fill="purple"/></svg> Save chart</button>
      <pre><code>const count = 7;</code></pre>
      <canvas width="160" height="75"></canvas>
      <img alt="" width="80" height="75">
      <p>Invoice total</p>
      <label for="first">Customer</label>
    </section>
    <aside>
      <input id="first" value="Cobalt">
      <input type="password" value="Teal">
      <textarea>Cobalt</textarea>
      <select><option>Cobalt</option></select>
      <div contenteditable>Cobalt</div>
      <div data-private>Cobalt</div>
      <div data-sensitive>Cobalt</div>
      <sample-card></sample-card>
      <iframe sandbox srcdoc="<p>Slate</p>"></iframe>
    </aside>
    <script>
      customElements.define('sample-card', class extends HTMLElement {
        constructor() {
          super();
          this.attachShadow({mode:'open'}).innerHTML = '<input value="Cobalt" style="font:24px sans-serif">';
        }
      });
      const context = document.querySelector('canvas').getContext('2d');
      context.fillStyle = 'navy';
      context.fillRect(0, 0, 160, 75);
      document.querySelector('img').src = context.canvas.toDataURL();
    </script>`;
  await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
  const paint = () => guest.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
  await paint();
  assert(!window.isVisible(), 'test window must stay hidden');
  assert(await guest.executeJavaScript('document.querySelector("iframe").contentDocument === null'),
    'sandboxed frame must have a separate opaque origin');
  const before = await guest.capturePage();
  const snapshot = await capturePreview(guest, () => true);
  assert(snapshot, 'custom element page must be capturable');
  const { width, height, outline, image } = snapshot;
  assert.equal(image.mime_type, 'image/jpeg');
  const bytes = Buffer.from(image.data, 'base64');
  assert(bytes.length > 0 && bytes.length <= 524288);
  const masked = nativeImage.createFromBuffer(bytes);
  assert(!masked.isEmpty(), 'JPEG must decode');
  assert(outline.some(row => row.role === 'button' && row.text === 'Save chart'), 'icon button needs its label');
  assert(outline.some(row => row.role === 'input' && row.text === 'Customer'), 'visible field label should remain');
  assert(!/Cobalt|Teal|Slate/.test(JSON.stringify(outline)), 'private field or frame in outline');
  await paint();
  const restored = await guest.capturePage();

  // The left column is public, the right column contains only protected fields.
  // Compare actual Chromium pixels at the same scale and JPEG quality. This
  // detects font substitutions as well as missing graphics, code and icons.
  const size = masked.getSize();
  const area = (frame, x, y, w, h) => frame.crop({
    x: Math.round(x * size.width / width), y: Math.round(y * size.height / height),
    width: Math.round(w * size.width / width), height: Math.round(h * size.height / height),
  }).toBitmap();
  const normalized = frame => nativeImage.createFromBuffer(frame.resize(size).toJPEG(80));
  const original = normalized(before);
  const after = normalized(restored);
  const publicPixels = frame => area(frame, 0, 0, 384, 480);
  assert(publicPixels(original).equals(publicPixels(masked)), 'public text, fonts and graphics must be preserved');
  for (const [index, name] of ['input', 'password', 'textarea', 'select', 'contenteditable', 'private', 'sensitive',
    'shadow input', 'cross-origin iframe'].entries()) {
    const field = frame => area(frame, 410, 20 + index * 60, 336, 58);
    assert(field(original).some(channel => channel < 100), name + ' test must contain visible ink before capture');
    assert(field(masked).every(channel => channel >= 245), name + ' must be blank in JPEG');
    assert(field(after).some(channel => channel < 100), name + ' must be visible again after capture');
  }
  console.log('PASS hidden Electron viewport, outline, protected pixels, visual fidelity and cleanup');
  if (process.env.AGENTRUN_IMAGE_VALIDATOR) {
    const { clientToolImageOf } = await import(pathToFileURL(process.env.AGENTRUN_IMAGE_VALIDATOR).href);
    assert(clientToolImageOf(image), 'AgentRun must accept the actual viewport JPEG');
    console.log('PASS clientToolImageOf accepted the viewport JPEG (' + bytes.length + ' bytes)');
  }
  await guest.executeJavaScript(`
    const ticker = document.createElement('div');
    document.body.append(ticker);
    ticker.style.cssText = 'position:fixed;top:490px;left:24px';
    window.ticks = 0;
    function tick() {
      ticker.textContent = 'Tick ' + ++window.ticks;
      ticker.style.transform = 'translateX(' + (window.ticks % 24) + 'px)';
      window.frame = requestAnimationFrame(tick);
    }
    tick();
  `);
  const moving = await capturePreview(guest, () => true);
  assert(moving, 'public text and style updates every frame must not invalidate the mask');
  assert(await guest.executeJavaScript('window.ticks >= 3'), 'ticker advanced across capture');
  const controls = frame => area(frame, 410, 20, 336, 532);
  assert(controls(nativeImage.createFromBuffer(Buffer.from(moving.image.data, 'base64'))).every(c => c >= 245),
    'private fields on the moving page must remain blank');

  // Insert a real field after the pre-capture verification. Ensure the first
  // bitmap actually contains its text, then check only the masked retry escapes.
  let attempts = 0;
  const field = frame => area(frame, 420, 26, 300, 42);
  const injectingGuest = {
    isDestroyed: () => guest.isDestroyed(),
    executeJavaScriptInIsolatedWorld: (...args) => guest.executeJavaScriptInIsolatedWorld(...args),
    async capturePage() {
      if (++attempts === 1) {
        await guest.executeJavaScript(`
          const late = document.createElement('input');
          late.id = 'late';
          late.value = 'Emerald';
          late.style.cssText = 'position:fixed;z-index:10;top:26px;left:420px;width:300px;height:42px;' +
            'appearance:none;border:0;background:white;color:black;font:28px sans-serif';
          document.body.append(late);
        `);
        await paint();
      }
      const raw = await guest.capturePage();
      if (attempts === 1) assert(field(normalized(raw)).some(c => c < 100), 'first bitmap must contain the new field text');
      return raw;
    },
  };
  const retried = await capturePreview(injectingGuest, () => true);
  assert(retried, 'capture must recover after the new input is masked');
  assert.equal(attempts, 2);
  assert(!JSON.stringify(retried.outline).includes('Emerald'));
  assert(field(nativeImage.createFromBuffer(Buffer.from(retried.image.data, 'base64'))).every(c => c >= 245),
    'injected field text must not escape in returned JPEG');
  assert(await guest.executeJavaScript('cancelAnimationFrame(window.frame); document.querySelector("#late").style.opacity === ""'));
  if (process.env.AGENTRUN_IMAGE_VALIDATOR) {
    const { clientToolImageOf } = await import(pathToFileURL(process.env.AGENTRUN_IMAGE_VALIDATOR).href);
    assert(clientToolImageOf(moving.image) && clientToolImageOf(retried.image));
  }
  console.log('PASS moving page and discarded unmasked frame, injected field blank on retry');
  await guest.executeJavaScript('document.querySelector("[data-private]").style.display = "contents"');
  assert.equal(await capturePreview(guest, () => true), undefined, 'a mask without a box cannot hide children');
  assert(await guest.executeJavaScript('document.querySelector("#first").style.opacity === ""'), 'restore even on failure');
  console.log('PASS unavailable when a private subtree cannot be masked');
  window.destroy();
}

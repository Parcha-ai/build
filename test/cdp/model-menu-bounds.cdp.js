// Opens the composer model menu and checks both columns sit fully inside the window,
// at normal size and zoomed in (needs the dev main inspector on 9229). Usage: node test/cdp/model-menu-bounds.cdp.js <cdpPort> <out-prefix>
const CDP = require('chrome-remote-interface');
const fs = require('fs');
(async () => {
  const port = Number(process.argv[2] || 9339);
  const target = (await CDP.List({ port })).find((t) => t.type === 'page' && t.url.includes('main_window'));
  const client = await CDP({ port, target });
  const { Runtime, Page, Input } = client;
  const ev = async (e) => (await Runtime.evaluate({ expression: e, returnByValue: true, awaitPromise: true })).result.value;
  await Page.reload(); await new Promise((r) => setTimeout(r, 7000));
  // Real app zoom via the main process inspector (kill -USR1 <dev electron pid> opens it on 9229).
  const setAppZoom = async (level) => {
    const main = await CDP({ port: 9229 });
    await main.Runtime.evaluate({ expression: `require('electron').BrowserWindow.getAllWindows().forEach(w => w.webContents.setZoomLevel(${level}))`, includeCommandLineAPI: true });
    await main.close();
    await new Promise((r) => setTimeout(r, 600));
  };
  for (const zoom of [1, 1.5]) {
    await client.Emulation.setPageScaleFactor({ pageScaleFactor: 1 });
    await setAppZoom(zoom === 1 ? 0 : 2);
    const btn = await ev(`(() => { const b = [...document.querySelectorAll('button')].find(b => b.parentElement && b.parentElement.className.includes('relative min-w-0') && b.querySelector('svg')); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2, text: b.textContent }; })()`);
    if (!btn) { console.log('model button not found'); break; }
    await ev(`(() => { const b = [...document.querySelectorAll('button')].find(b => b.parentElement && b.parentElement.className.includes('relative min-w-0')); b.click(); })()`);
    await new Promise((r) => setTimeout(r, 500));
    const cols = await ev(`[...document.querySelectorAll('body > div.fixed .build-composer-menu')].map(e => { const r = e.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) }; })`);
    const vw = await ev('[window.innerWidth, window.innerHeight]');
    const inside = cols.length === 2 && cols.every((c) => c.left >= 0 && c.right <= vw[0] && c.top >= 0 && c.bottom <= vw[1]);
    console.log(`zoom ${zoom}: button "${btn.text.trim()}", viewport ${vw}, columns ${JSON.stringify(cols)} → ${inside ? 'INSIDE' : 'CLIPPED'}`);
    const { data } = await Page.captureScreenshot({ format: 'png' });
    fs.writeFileSync(`${process.argv[3]}-${zoom}.png`, Buffer.from(data, 'base64'));
    await ev(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
    await new Promise((r) => setTimeout(r, 300));
    console.log('closed on outside click:', await ev(`document.querySelectorAll('body > div.fixed .build-composer-menu').length === 0`));
  }
  await setAppZoom(0);
  await client.close();
})().catch((e) => { console.error(e); process.exit(1); });

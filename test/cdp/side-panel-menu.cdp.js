// Side panel header: toolbar leaves the chat header while the side panel is open, the "+" menu
// lists every panel, opens Plan, and "Close side panel" restores the toolbar.
// Usage: node test/cdp/side-panel-menu.cdp.js <out-prefix>   (dev CDP on 9361, a chat named 'Agent setup')
const CDP = require('chrome-remote-interface');
const fs = require('fs');
(async () => {
  const target = (await CDP.List({ port: 9361 })).find((t) => t.type === 'page' && t.url.includes('main_window'));
  const c = await CDP({ port: 9361, target });
  const ev = async (e) => (await c.Runtime.evaluate({ expression: e, returnByValue: true, awaitPromise: true })).result.value;
  await c.Emulation.setDeviceMetricsOverride({ width: 1500, height: 900, deviceScaleFactor: 1, mobile: false });
  await c.Page.reload(); await new Promise(r => setTimeout(r, 9000)); await ev(`document.querySelector('button[title="Toggle Browser"]')?.click()`); await new Promise(r => setTimeout(r, 1500));
  await ev(`(() => { const el = [...document.querySelectorAll('*')].find(e => e.children.length === 0 && e.textContent.trim() === 'Agent setup'); el && el.click(); })()`);
  await new Promise(r => setTimeout(r, 2500));
  const state = () => ev(`({ header: !!document.querySelector('[data-testid=side-panel-header]'), toolbarInChat: !!document.querySelector('button[title="Toggle Browser"]'), tabs: [...document.querySelectorAll('[data-testid=side-panel-header] *')].filter(e=>e.children.length===0 && /Browser \\d/.test(e.textContent)).length })`);
  console.log('start', JSON.stringify(await state()));
  await c.Page.captureScreenshot({ format: 'png' }).then(({data}) => fs.writeFileSync(process.argv[2]+'-1.png', Buffer.from(data,'base64')));
  await ev(`document.querySelector('button[aria-label="New tab or panel"]').click()`);
  await new Promise(r => setTimeout(r, 500));
  console.log('menu items', JSON.stringify(await ev(`[...document.querySelectorAll('[data-testid=side-panel-add-menu] button')].map(b => b.textContent.trim())`)));
  await c.Page.captureScreenshot({ format: 'png' }).then(({data}) => fs.writeFileSync(process.argv[2]+'-2.png', Buffer.from(data,'base64')));
  // Open Plan from the menu, then close all from the header.
  await ev(`[...document.querySelectorAll('[data-testid=side-panel-add-menu] button')].find(b => b.textContent.trim() === 'Plan').click()`);
  await new Promise(r => setTimeout(r, 800));
  console.log('after Plan', JSON.stringify(await ev(`[...document.querySelectorAll('*')].some(e => e.children.length===0 && /^Plan$/i.test(e.textContent.trim()))`)));
  await ev(`document.querySelector('button[aria-label="Close side panel"]').click()`);
  await new Promise(r => setTimeout(r, 800));
  console.log('after close', JSON.stringify(await state()));
  await c.Page.captureScreenshot({ format: 'png' }).then(({data}) => fs.writeFileSync(process.argv[2]+'-3.png', Buffer.from(data,'base64')));
  await c.Emulation.clearDeviceMetricsOverride();
  await c.close();
})();

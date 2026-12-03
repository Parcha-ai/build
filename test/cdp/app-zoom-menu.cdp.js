// Drives the View menu's zoom items in the dev main process (inspector on 9229, opened with
// `kill -USR1 <pid>`) and checks the main window's zoom and stored level.
// Usage: node test/cdp/app-zoom-menu.cdp.js
const CDP = require('chrome-remote-interface');
(async () => {
  const client = await CDP({ port: 9229 });
  const ev = async (expr) => {
    const r = await client.Runtime.evaluate({ expression: expr, awaitPromise: true, returnByValue: true, includeCommandLineAPI: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  const probe = `(async () => {
    const { Menu, BrowserWindow } = process.mainModule ? process.mainModule.require('electron') : require('electron');
    const view = Menu.getApplicationMenu().items.find((i) => i.label === 'View').submenu.items;
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getType() === 'window');
    const items = view.filter((i) => /Zoom|Actual/.test(i.label)).map((i) => i.label + ' ' + i.accelerator + (i.visible ? '' : ' (hidden)'));
    const press = async (accel) => { view.find((i) => i.accelerator === accel).click(); await new Promise((r) => setTimeout(r, 150)); return win.webContents.getZoomLevel(); };
    return { items, start: win.webContents.getZoomLevel(), in1: await press('CommandOrControl+='), in2: await press('CommandOrControl+Plus'), out: await press('CommandOrControl+-'), reset: await press('CommandOrControl+0'), in3: await press('CommandOrControl+=') };
  })()`;
  console.log(JSON.stringify(await ev(probe), null, 1));
  await client.close();
})().catch((e) => { console.error(e.message); process.exit(1); });

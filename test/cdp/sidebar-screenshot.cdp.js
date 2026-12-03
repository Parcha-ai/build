// Reloads the dev main window, reports its zoom factor and a sidebar row's font size, saves a screenshot.
// Usage: node test/cdp/sidebar-screenshot.cdp.js <cdpPort> <out.png>
const CDP = require('chrome-remote-interface');
const fs = require('fs');
(async () => {
  const port = Number(process.argv[2] || 9339);
  const target = (await CDP.List({ port })).find((t) => t.type === 'page' && t.url.includes('main_window'));
  const client = await CDP({ port, target });
  const { Runtime, Page } = client;
  await Page.enable();
  await Page.reload();
  await Page.loadEventFired();
  await new Promise((r) => setTimeout(r, 6000));
  const ev = async (e) => (await Runtime.evaluate({ expression: e, returnByValue: true })).result.value;
  console.log('devicePixelRatio after reload:', await ev('window.devicePixelRatio'));
  console.log('project row font:', await ev(`(() => { const b = document.querySelector('button[title="Refresh projects and chats from Codex"]'); const sec = b && b.closest('.mb-3'); const t = sec && [...sec.querySelectorAll('span,div')].find(e => e.children.length === 0 && e.textContent.trim().length > 3); return t ? t.textContent.trim() + ' ' + getComputedStyle(t).fontSize : null; })()`));
  const { data } = await Page.captureScreenshot({ format: 'png' });
  fs.writeFileSync(process.argv[3], Buffer.from(data, 'base64'));
  await client.close();
})().catch((e) => { console.error(e); process.exit(1); });

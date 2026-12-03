// CDP check for the sidebar "Refresh from Codex" button and app zoom (Cmd+= / Cmd+- / Cmd+0).
// Usage: node test/cdp/sidebar-refresh-zoom.cdp.js <cdpPort>
const CDP = require('chrome-remote-interface');
(async () => {
  const port = Number(process.argv[2] || 9339);
  const target = (await CDP.List({ port })).find((t) => t.type === 'page' && t.url.includes('main_window'));
  const client = await CDP({ port, target });
  const { Runtime, Input, Page } = client;
  const ev = async (expr) => (await Runtime.evaluate({ expression: expr, awaitPromise: true, returnByValue: true })).result.value;
  await Page.bringToFront();
  console.log('button:', await ev(`!!document.querySelector('button[title="Refresh projects and chats from Codex"]')`));
  console.log('sidebar sizes:', await ev(`[...new Set([...document.querySelectorAll('aside *, nav *')].map(e=>getComputedStyle(e).fontSize))].join(',')`));
  const t0 = Date.now();
  console.log('refresh result:', JSON.stringify(await ev(`window.electronAPI.workspace.refreshFromCodex()`)), `${Date.now() - t0}ms`);
  const width = () => ev('window.innerWidth');
  console.log('innerWidth before:', await width());
  for (const [key, code, label] of [['=', 'Equal', 'Cmd+='], ['=', 'Equal', 'Cmd+= again'], ['-', 'Minus', 'Cmd+-'], ['0', 'Digit0', 'Cmd+0']]) {
    await Input.dispatchKeyEvent({ type: 'keyDown', key, code, modifiers: 4, windowsVirtualKeyCode: key === '=' ? 187 : key === '-' ? 189 : 48 });
    await Input.dispatchKeyEvent({ type: 'keyUp', key, code, modifiers: 4 });
    await new Promise((r) => setTimeout(r, 400));
    console.log(label, '→ innerWidth', await width());
  }
  await client.close();
})().catch((e) => { console.error(e); process.exit(1); });

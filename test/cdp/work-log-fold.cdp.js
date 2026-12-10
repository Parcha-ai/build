// Opens a chat whose last assistant turn has remarks + tool calls + a final answer and checks
// that the finished turn shows one collapsed "Worked" row above the answer, then expands it.
// Usage: node test/cdp/work-log-fold.cdp.js <cdpPort> <chat name in sidebar> <out.png>
const { chromium } = require('playwright-core');
(async () => {
  const [port = '9361', sessionId, out = 'work-log.png'] = process.argv.slice(2);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes('main_window'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addStyleTag({ content: '.planning-lock-interactive{display:none!important}' });
  // sessionId here is the chat's name as the sidebar shows it.
  await page.getByText(sessionId, { exact: false }).first().click({ position: { x: 10, y: 8 } });
  await page.waitForTimeout(3000);
  const groups = await page.locator('[data-testid="work-log-group"]').count();
  console.log('work-log groups:', groups);
  await page.screenshot({ path: out });
  if (groups) {
    await page.locator('[data-testid="work-log-group"] button').last().click();
    await page.waitForTimeout(800);
    console.log('expanded steps:', await page.locator('[data-testid="work-log-steps"]').count());
    await page.screenshot({ path: out.replace(/\.png$/, '-expanded.png') });
  }
  process.exit(0); // never browser.close(): it would close the app
})().catch((e) => { console.error(e); process.exit(1); });

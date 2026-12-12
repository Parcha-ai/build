// node test/cdp/peek-session.cdp.js <sessionId> [port]  — read-only peek at a session's stream/queue state.
const { chromium } = require('playwright');
(async () => {
  const [id, port = '9222'] = process.argv.slice(2);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes('app.asar') || p.url().includes('localhost'));
  const out = await page.evaluate(async (id) => {
    const s = window.__GREP_TEST__.useSessionStore.getState();
    const q = await window.electronAPI.claude.getActiveQueryState?.(id).catch(() => null);
    return { streaming: s.isStreaming[id], queue: (s.messageQueue[id] || []).length, tools: (s.currentToolCalls[id] || []).length,
      streamText: (s.currentStreamContent[id] || '').slice(-160), active: q };
  }, id);
  console.log(JSON.stringify(out, null, 1));
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });

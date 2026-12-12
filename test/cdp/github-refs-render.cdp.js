// node test/cdp/github-refs-render.cdp.js [cdpPort]
// Renders an assistant reply with GitHub refs in the dev app and checks they are links.
// Uses a throwaway chat on host "m" in /tmp/refs-probe; deleted after (KEEP=1 keeps it).
const { chromium } = require('playwright');
const { execSync } = require('child_process');
const port = process.argv[2] || '9361';
const DIR = '/tmp/refs-probe';
const SHOTS = process.env.SHOTS || '/private/tmp/claude-501/s/490744095765/scratchpad';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CONTENT = [
  'All 4 PRs in `Parcha-ai/agentrun` stack `#5671` are approved and now in the `main` merge queue:',
  '',
  '- `#5339` (`c3a2aab9e1`): approved (`6309071836`), queue position 1',
  '- `#5668` (`cc35bd943f`): approved, queue position 2',
  '',
  'Then enqueue stack #5671. Raw link: https://github.com/Parcha-ai/agentrun/pull/5670',
].join('\n');

(async () => {
  execSync(`ssh m 'mkdir -p ${DIR}'`);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools'));
  const id = await page.evaluate(async ([dir, content]) => {
    const ws = window.electronAPI.workspace;
    let snap = await ws.snapshot();
    let machine = snap.machines.find((m) => m.id === 'ssh-discovered:m');
    if (!machine) [machine] = await ws.addDiscoveredMachines(['m']);
    snap = await ws.snapshot();
    let project = snap.projects.find((p) => p.machineId === machine.id && p.path === dir);
    if (!project) project = await ws.addProject({ machineId: machine.id, path: dir });
    const session = await ws.createChatInProject({ projectId: project.id, name: 'refs probe' });
    const s = window.__GREP_TEST__.useSessionStore.getState();
    await s.loadSessions?.();
    await s.setActiveSession(session.id);
    s.addMessage(session.id, { id: 'refs-probe-msg', role: 'assistant', content, timestamp: new Date() });
    return session.id;
  }, [DIR, CONTENT]);
  await sleep(1500);
  const links = await page.$$eval('a', (as) => as
    .filter((a) => a.href.includes('github.com/Parcha-ai'))
    .map((a) => ({ text: a.textContent, href: a.href })));
  console.log(JSON.stringify(links, null, 1));
  const msg = page.locator('text=queue position 1').first();
  await msg.scrollIntoViewIfNeeded().catch(() => {});
  await page.screenshot({ path: `${SHOTS}/github-refs.png` });
  const want = ['#5671', '#5339', 'c3a2aab9e1', 'cc35bd943f', 'Parcha-ai/agentrun#5670'];
  const missing = want.filter((t) => !links.some((l) => l.text === t));
  if (!process.env.KEEP) await page.evaluate((id) => window.electronAPI.sessions.delete(id), id).catch(() => {});
  await browser.close();
  if (missing.length) { console.error('missing links:', missing); process.exit(1); }
  console.log('github-refs-render: ok');
})().catch((e) => { console.error(e); process.exit(1); });

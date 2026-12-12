// node test/cdp/thinking-marquee.cdp.js [cdpPort]
// Live thinking row: while reasoning streams, the reasoning replaces the "Thinking"
// label as a shimmering one-line marquee that glides left; clicking expands it.
// Throwaway chat on host "m" in /tmp/marquee-live (Codex by default; MODEL= to override); deleted after.
const { chromium } = require('playwright');
const { execSync } = require('child_process');
const port = process.argv[2] || '9361';
const DIR = '/tmp/marquee-live';
const SHOTS = process.env.SHOTS || '/private/tmp/claude-501/s/490744095765/scratchpad';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  execSync(`ssh m 'mkdir -p ${DIR}'`);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools'));
  const id = await page.evaluate(async ([dir, model]) => {
    const ws = window.electronAPI.workspace;
    let snap = await ws.snapshot();
    let machine = snap.machines.find((m) => m.id === 'ssh-discovered:m');
    if (!machine) [machine] = await ws.addDiscoveredMachines(['m']);
    snap = await ws.snapshot();
    let project = snap.projects.find((p) => p.machineId === machine.id && p.path === dir);
    if (!project) project = await ws.addProject({ machineId: machine.id, path: dir });
    const session = await ws.createChatInProject({ projectId: project.id, name: 'marquee probe' });
    const s = window.__GREP_TEST__.useSessionStore.getState();
    await s.loadSessions?.();
    await s.setActiveSession(session.id);
    s.setThinkingMode(session.id, 'ultrathink');
    s.setSelectedModel(session.id, model);
    s.setPermissionMode(session.id, 'bypassPermissions');
    return session.id;
  }, [DIR, process.env.MODEL || 'codex:gpt-6.2-sol']);
  console.log('session', id);
  // FEED=1 (default): stream synthetic reasoning into the store, exactly the state
  // the stream pipeline produces, so the row is tested without depending on whether
  // a model chooses to emit visible reasoning. FEED=0: send a real prompt instead.
  const feed = process.env.FEED !== '0';
  if (feed) {
    await page.evaluate((id) => {
      const st = window.__GREP_TEST__.useSessionStore;
      const words = ('Checking the mission control view for the signed-in account so the run shows up under the right workspace. ' +
        'The sandbox restart was rejected because the durable agent still holds the lease; I need to confirm the lease owner first. ').split(' ');
      let text = '';
      let i = 0;
      // A real turn always has the user's message above the thinking row.
      st.setState((s) => ({
        isStreaming: { ...s.isStreaming, [id]: true },
        messages: { ...s.messages, [id]: [{ id: 'marquee-user', sessionId: id, role: 'user', content: 'why did the sandbox restart get rejected?', timestamp: new Date() }] },
      }));
      window.__marqueeFeed = setInterval(() => {
        text += (text ? ' ' : '') + words[i++ % words.length];
        if (i % 40 === 0) text += '\n\n**Next step**';
        st.setState((s) => ({ currentThinkingContent: { ...s.currentThinkingContent, [id]: text } }));
      }, 60);
    }, id);
  } else {
    await page.evaluate((id) => window.__GREP_TEST__.useSessionStore.getState().sendMessage(id,
      'Before answering, reason at length about how many integer partitions of 40 use only parts 1, 3, 7 and 11. Reply with just the number.'), id);
  }

  const samples = [];
  let expandedOk = false;
  let maxThinking = 0;
  for (let i = 0; i < 240; i++) {
    await sleep(250);
    const snap = await page.evaluate(() => {
      const box = document.querySelector('[data-testid="thinking-live-line"]');
      if (!box) return null;
      const row = box.closest('button');
      const line = box.firstElementChild;
      return {
        label: [...row.querySelectorAll('span')].some((el) => el.textContent === 'Thinking'),
        spinner: !!row.querySelector('.animate-spin'),
        shimmer: line.classList.contains('text-shimmer'),
        transform: line.style.transform,
        transition: line.style.transition,
        len: line.textContent.length,
      };
    });
    const tlen = await page.evaluate((id) => (window.__GREP_TEST__.useSessionStore.getState().currentThinkingContent[id] || '').length, id);
    maxThinking = Math.max(maxThinking, tlen);
    if (snap) samples.push(snap);
    if (samples.length === 12) await page.screenshot({ path: `${SHOTS}/marquee-live.png` });
    if (samples.length === 16 && !expandedOk) {
      await page.click('[data-testid="thinking-live-line"]');
      await sleep(400);
      expandedOk = await page.evaluate(() => !document.querySelector('[data-testid="thinking-live-line"]') && !!document.querySelector('.prose.text-\\[13px\\]'));
      await page.screenshot({ path: `${SHOTS}/marquee-expanded.png` });
      break;
    }
  }
  const transforms = new Set(samples.map((s) => s.transform));
  console.log(JSON.stringify({ samples: samples.length, first: samples[0], last: samples[samples.length - 1], distinctTransforms: transforms.size, expandedOk, maxThinking }, null, 1));
  const pass = samples.length >= 8
    && samples.every((s) => !s.label && !s.spinner && s.shimmer)
    && samples.some((s) => /translateX\(-\d/.test(s.transform))
    && transforms.size > 2
    && expandedOk;
  if (feed) {
    await page.evaluate((id) => {
      clearInterval(window.__marqueeFeed);
      window.__GREP_TEST__.useSessionStore.setState((s) => ({ isStreaming: { ...s.isStreaming, [id]: false }, currentThinkingContent: { ...s.currentThinkingContent, [id]: '' } }));
    }, id);
  }
  for (let i = 0; i < 120 && await page.evaluate((id) => !!window.__GREP_TEST__.useSessionStore.getState().isStreaming[id], id); i++) await sleep(1000);
  if (!process.env.KEEP) await page.evaluate((id) => window.electronAPI.sessions.delete(id), id);
  console.log(pass ? 'PASS' : 'FAIL');
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });

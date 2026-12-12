// node test/cdp/steer-order.cdp.js [cdpPort]
// Steering a running turn must keep the timeline in order, live and after reload:
// [prompt] → [output streamed before the steer] → [steer] → [output after it].
// Throwaway chat on host "m" in /tmp/steer-order (Codex by default; MODEL= to
// override, e.g. MODEL=antigravity:...); deleted afterwards unless KEEP=1.
const { chromium } = require('playwright');
const { execSync } = require('child_process');
const port = process.argv[2] || '9361';
const DIR = '/tmp/steer-order';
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
    const session = await ws.createChatInProject({ projectId: project.id, name: 'steer order probe' });
    const s = window.__GREP_TEST__.useSessionStore.getState();
    await s.loadSessions?.();
    await s.setActiveSession(session.id);
    s.setSelectedModel(session.id, model);
    s.setPermissionMode(session.id, 'bypassPermissions');
    return session.id;
  }, [DIR, process.env.MODEL || 'codex:gpt-6.2-sol']);
  console.log('session', id);

  const PROMPT = 'Say "STARTING" first. Then run these shell commands one at a time, each as its own tool call, '
    + 'and after each one write a sentence about it: `sleep 6; echo one`, `sleep 6; echo two`, `sleep 6; echo three`, '
    + '`sleep 6; echo four`. Finish with "DONE".';
  const STEER = 'Steer: skip whatever commands are left and just reply with the word PINEAPPLE.';
  await page.evaluate(([id, p]) => { void window.__GREP_TEST__.useSessionStore.getState().sendMessage(id, p); }, [id, PROMPT]);

  const state = () => page.evaluate((id) => {
    const s = window.__GREP_TEST__.useSessionStore.getState();
    return {
      streaming: !!s.isStreaming[id],
      live: (s.currentStreamContent[id] || '').length,
      liveTools: (s.currentToolCalls[id] || []).length,
      events: (s.streamEvents[id] || []).length,
      messages: (s.messages[id] || []).map((m) => ({ id: m.id, role: m.role, content: (m.content || '').slice(0, 80), tools: m.toolCalls?.length || 0 })),
    };
  }, id);

  // Wait for some pre-steer output (a tool call or a couple of stream events).
  for (let i = 0; i < 240; i++) {
    await sleep(500);
    const st = await state();
    if (st.liveTools > 0 || st.events > 1) break;
    if (i === 239) throw new Error('no pre-steer output');
  }
  await page.evaluate(([id, p]) => { void window.__GREP_TEST__.useSessionStore.getState().sendMessage(id, p); }, [id, STEER]);
  console.log('steer sent');

  let afterSteer = null;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    const st = await state();
    if (st.messages.some((m) => m.role === 'user' && m.content.startsWith('Steer:'))) { afterSteer = st; break; }
  }
  console.log('live after steer:', JSON.stringify(afterSteer, null, 1));

  for (let i = 0; i < 360; i++) {
    await sleep(500);
    if (!(await state()).streaming) break;
  }
  await sleep(1500);
  const liveEnd = await state();
  await page.evaluate((id) => window.__GREP_TEST__.useSessionStore.getState().loadMessages(id), id);
  await sleep(1500);
  const reloaded = await state();

  const check = (label, msgs) => {
    const roles = msgs.map((m) => `${m.role}:${m.content.slice(0, 24).replace(/\s+/g, ' ')}${m.tools ? `[${m.tools}t]` : ''}`);
    console.log(label, roles.join(' | '));
    const steerIdx = msgs.findIndex((m) => m.role === 'user' && m.content.startsWith('Steer:'));
    const promptIdx = msgs.findIndex((m) => m.role === 'user' && m.content.startsWith('Say "STARTING"'));
    const preIdx = msgs.findIndex((m, i) => i > promptIdx && m.role === 'assistant');
    const postIdx = msgs.findIndex((m, i) => i > steerIdx && m.role === 'assistant');
    const ok = promptIdx >= 0 && preIdx > promptIdx && steerIdx > preIdx && postIdx > steerIdx;
    const startCount = msgs.filter((m) => m.role === 'assistant' && m.content.includes('STARTING')).length;
    console.log(`${label}: order ${ok ? 'OK' : 'WRONG'}; assistant messages containing STARTING: ${startCount}`);
    return ok && startCount === 1;
  };
  const liveOk = check('live', liveEnd.messages);
  const reloadOk = check('reload', reloaded.messages);

  if (process.env.KEEP !== '1') {
    await page.evaluate((id) => window.electronAPI.sessions.delete(id).catch(() => undefined), id);
  }
  await browser.close();
  console.log(liveOk && reloadOk ? 'steer-order: ok' : 'steer-order: FAILED');
  process.exit(liveOk && reloadOk ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });

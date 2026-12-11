// node test/cdp/antigravity-acp-steer.cdp.js [cdpPort]
// Antigravity over ACP on SSH host "m": a turn streams tool calls live, and a follow-up
// sent mid-turn steers it (no second turn). Uses a throwaway chat in /tmp/acp-live; deletes it.
const { chromium } = require('playwright');
const { execSync } = require('child_process');
const port = process.argv[2] || '9361';
const DIR = '/tmp/acp-live';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  execSync(`ssh m 'mkdir -p ${DIR}'`);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools'));
  const setup = await page.evaluate(async (dir) => {
    const ws = window.electronAPI.workspace;
    let snap = await ws.snapshot();
    let machine = snap.machines.find((m) => m.id === 'ssh-discovered:m');
    if (!machine) [machine] = await ws.addDiscoveredMachines(['m']);
    snap = await ws.snapshot();
    let project = snap.projects.find((p) => p.machineId === machine.id && p.path === dir);
    if (!project) project = await ws.addProject({ machineId: machine.id, path: dir });
    const session = await ws.createChatInProject({ projectId: project.id, name: 'acp steer probe' });
    const s = window.__GREP_TEST__.useSessionStore.getState();
    await s.loadSessions?.();
    await s.setActiveSession(session.id);
    s.setSelectedModel(session.id, 'antigravity:gemini-4-neon-high');
    s.setPermissionMode(session.id, 'bypassPermissions');
    return { sessionId: session.id };
  }, DIR);
  const id = setup.sessionId;
  console.log('session', id);
  const store = (fn, ...a) => page.evaluate(([f, a]) => eval(f)(window.__GREP_TEST__.useSessionStore.getState(), ...a), [fn.toString(), a]);

  await store((s, id) => { s.sendMessage(id, 'Run these one at a time as separate shell commands: sleep 5; then sleep 5; then sleep 5; then echo first-task-done. Then summarise.'); }, id);
  let sawTool = false;
  for (let i = 0; i < 90 && !sawTool; i++) {
    await sleep(1000);
    // A real streamed tool card (not the user's own text), i.e. visible agent activity.
    sawTool = await store((s, id) => (s.currentToolCalls[id] || []).some((t) => JSON.stringify(t.input || {}).includes('sleep')), id);
  }
  console.log('live tool call seen:', sawTool);
  await page.screenshot({ path: '/private/tmp/claude-501/s/676213430301/scratchpad/acp-live.png' });

  // ATTACH=1: the steer carries a file attachment (queued messages with
  // attachments used to fall out of the steer path and sit in the queue).
  const ATTACH = !!process.env.ATTACH;
  const WORD = ATTACH ? 'PELICAN' : 'STEERED';
  if (ATTACH) {
    await store((s, id) => { s.sendMessage(id, 'Change of plan: stop the sleeps. Read the attached file and reply with just the codeword it contains.', [{ type: 'file', name: 'codeword.txt', content: 'The codeword is PELICAN.' }]); }, id);
  } else {
    await store((s, id) => { s.sendMessage(id, 'Change of plan: stop the sleeps, run echo STEERED and reply with just the word STEERED.'); }, id);
  }
  let streaming = true;
  for (let i = 0; i < 150 && streaming; i++) {
    await sleep(1000);
    streaming = await store((s, id) => Boolean(s.isStreaming[id]) || (s.messageQueue[id] || []).length > 0, id);
  }
  await sleep(1500);
  const msgs = await store((s, id) => (s.messages[id] || []).map((m) => ({ role: m.role, text: typeof m.content === 'string' ? m.content.slice(0, 200) : JSON.stringify(m.content).slice(0, 200) })), id);
  await page.screenshot({ path: '/private/tmp/claude-501/s/676213430301/scratchpad/acp-steered.png' });
  console.log(JSON.stringify(msgs, null, 1));
  const users = msgs.filter((m) => m.role === 'user').length;
  const last = msgs.filter((m) => m.role === 'assistant').pop();
  let pass = sawTool && users === 2 && last && new RegExp(WORD).test(last.text);

  // Next turn resumes the same agy conversation over ACP (session/resume).
  await store((s, id) => { s.sendMessage(id, 'What single word did you reply with in your previous answer? Answer with that word only, lowercase.'); }, id);
  await sleep(3000);
  for (let i = 0; i < 150; i++) {
    await sleep(1000);
    if (!(await store((s, id) => Boolean(s.isStreaming[id]), id))) break;
  }
  await sleep(1500);
  const recall = await store((s, id) => { const a = (s.messages[id] || []).filter((m) => m.role === 'assistant').pop(); return a && String(a.content); }, id);
  console.log('resume recall:', recall);
  pass = pass && new RegExp(WORD, 'i').test(recall || '');
  if (!process.env.KEEP) await page.evaluate((id) => window.electronAPI.sessions.delete(id), id);
  console.log(pass ? 'PASS' : 'FAIL');
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });

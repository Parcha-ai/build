// node test/cdp/remote-user-skills.cdp.js [cdpPort]
// The slash menu on an SSH session lists user skills from ~/.claude/skills,
// ~/.agents/skills and ~/.codex/skills on the host (e.g. /autoship on m).
const { chromium } = require('playwright');
const port = process.argv[2] || '9361';
const DIR = process.env.DIR || '/home/ubuntu/.codex/worktrees/62a6/agentrun-console';
const SKILL = process.env.SKILL || 'autoship';
const SHOTS = process.env.SHOTS || '/private/tmp/claude-501/s/490744095765/scratchpad';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools'));
  const id = await page.evaluate(async (dir) => {
    const ws = window.electronAPI.workspace;
    let snap = await ws.snapshot();
    let machine = snap.machines.find((m) => m.id === 'ssh-discovered:m');
    if (!machine) [machine] = await ws.addDiscoveredMachines(['m']);
    snap = await ws.snapshot();
    let project = snap.projects.find((p) => p.machineId === machine.id && p.path === dir);
    if (!project) project = await ws.addProject({ machineId: machine.id, path: dir });
    const session = await ws.createChatInProject({ projectId: project.id, name: 'skills probe' });
    const s = window.__GREP_TEST__.useSessionStore.getState();
    await s.loadSessions?.();
    await s.setActiveSession(session.id);
    return session.id;
  }, DIR);
  const skills = await page.evaluate((id) => window.electronAPI.extensions.scanSkills({ sessionId: id }), id);
  const hit = skills.find((s) => s.name === SKILL);
  const dirs = {};
  for (const s of skills) { const m = s.path.match(/\/\.(claude|agents|codex)\/skills\//); dirs[m ? m[1] : 'project'] = (dirs[m ? m[1] : 'project'] || 0) + 1; }
  const hidden = skills.filter((s) => /\/skills\/\.[^/]+\//.test(s.path)).length;
  console.log(JSON.stringify({ total: skills.length, dirs, hidden, hit: hit && { path: hit.path, scope: hit.scope } }));
  await sleep(1500);
  const ta = page.locator('textarea').first();
  await ta.click();
  await ta.fill('/' + SKILL.slice(0, 5));
  await sleep(1500);
  const menu = await page.evaluate((name) => document.body.innerText.includes('/' + name) || document.body.innerText.includes(name), SKILL);
  await page.screenshot({ path: `${SHOTS}/slash-${SKILL}.png` });
  await ta.fill('');
  if (!process.env.KEEP) await page.evaluate((id) => window.electronAPI.sessions.delete(id), id);
  const pass = !!hit && hidden === 0 && menu;
  console.log({ menu }, pass ? 'PASS' : 'FAIL');
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });

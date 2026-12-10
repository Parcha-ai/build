// node test/cdp/new-chat-worktree-ssh.cdp.js [cdpPort]
// A brand-new SSH project chat (sdkSessionId 'new') must show the New worktree / Branch
// row, list branches, and create its worktree from the chosen branch before the first turn.
// Requires ssh host alias "m" with /home/ubuntu/agentrun-console. Cleans up the worktree.
const { chromium } = require('playwright');
const { execSync } = require('child_process');
const port = process.argv[2] || '9361';
const REPO = '/home/ubuntu/agentrun-console';

(async () => {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools'));
  const api = (fn, ...args) => page.evaluate(([f, a]) => eval(f)(...a), [fn.toString(), args]);

  const setup = await api(async (repo, reuse) => {
    const ws = window.electronAPI.workspace;
    let snap = await ws.snapshot();
    let machine = snap.machines.find((m) => m.id === 'ssh-discovered:m');
    if (!machine) [machine] = await ws.addDiscoveredMachines(['m']);
    snap = await ws.snapshot();
    let project = snap.projects.find((p) => p.machineId === machine.id && p.path === repo);
    if (!project) project = await ws.addProject({ machineId: machine.id, path: repo });
    await ws.updateProject(project.id, { runMode: 'local' });
    const session = reuse ? await window.electronAPI.sessions.get(reuse) : await ws.createChatInProject({ projectId: project.id, name: 'worktree selector probe' });
    return { machineId: machine.id, projectId: project.id, sessionId: session.id, sdk: session.sdkSessionId };
  }, REPO, process.env.SESSION_ID || '');
  console.log('setup', setup);

  await page.evaluate(async (id) => {
    const s = window.__GREP_TEST__.useSessionStore.getState();
    await s.loadSessions?.();
    await s.setActiveSession(id);
  }, setup.sessionId);
  await page.waitForSelector('[data-new-chat-settings]', { timeout: 15000 });
  console.log('settings row visible');

  await page.click('[data-new-chat-settings-more]');
  await page.click('[data-new-chat-worktree-toggle]');
  await page.click('[data-new-chat-branch]');
  await page.waitForSelector('[data-new-chat-branch-menu] [role=menuitemradio]', { timeout: 20000 });
  const branches = await page.$$eval('[data-new-chat-branch-menu] [role=menuitemradio]', (els) => els.map((e) => e.innerText.split('\n')[0]));
  const base = branches.find((b) => !/current/.test(b)) || branches[0];
  await page.click(`[data-new-chat-branch-menu] [role=menuitemradio]:has-text("${base}")`);
  const chip = await page.textContent('[data-new-chat-worktree-chip]');
  console.log('branches', branches.length, 'chip:', chip.trim());
  await page.screenshot({ path: '/private/tmp/claude-501/s/676213430301/scratchpad/worktree-row.png' });

  // What the first send does before the turn (session.store ensureDraftWorktree).
  const ok = await page.evaluate((id) => window.__GREP_TEST__.useSessionStore.getState().ensureDraftWorktree(id), setup.sessionId);
  const after = await api((id) => window.electronAPI.sessions.get(id), setup.sessionId);
  console.log('ensureDraftWorktree', ok, 'isWorktree', after.isWorktree, after.worktreePath, after.branch);

  if (after.isWorktree && after.worktreePath?.includes('/.claudette/worktrees/')) {
    execSync(`ssh m 'git -C ${REPO} worktree remove --force ${after.worktreePath} && git -C ${REPO} branch -D ${after.branch}'`, { stdio: 'inherit' });
    console.log('cleaned up worktree');
  }
  await api((id) => window.electronAPI.sessions.delete(id), setup.sessionId);
  const pass = ok && after.isWorktree && chip.includes(base);
  console.log(pass ? 'PASS' : 'FAIL');
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });

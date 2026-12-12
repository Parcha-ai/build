// node test/cdp/skill-catalog-live.cdp.js [cdpPort]
// Each harness gets a <skill_catalog> of skills from other harnesses' folders.
// Asks a model (no tools) for the SKILL.md path of a Codex-only skill on host m;
// it can only answer from the injected catalog. MODELS=comma list to override.
const { chromium } = require('playwright');
const port = process.argv[2] || '9361';
const DIR = process.env.DIR || '/home/ubuntu/.codex/worktrees/62a6/agentrun-console';
const WANT = process.env.WANT || '/home/ubuntu/.codex/skills/autoship/SKILL.md';
const MODELS = (process.env.MODELS || 'claude-sonnet-5-5,antigravity:gemini-4-neon-high').split(',');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PROMPT = `Do not run any tools or commands. From the skill catalog in your instructions, reply with ONLY the full path to the SKILL.md of the skill named "${process.env.SKILL || 'autoship'}", or NONE if it is not listed.`;

(async () => {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools'));
  let ok = true;
  for (const model of MODELS) {
    const id = await page.evaluate(async ([dir, model]) => {
      const ws = window.electronAPI.workspace;
      let snap = await ws.snapshot();
      let machine = snap.machines.find((m) => m.id === 'ssh-discovered:m');
      if (!machine) [machine] = await ws.addDiscoveredMachines(['m']);
      snap = await ws.snapshot();
      let project = snap.projects.find((p) => p.machineId === machine.id && p.path === dir);
      if (!project) project = await ws.addProject({ machineId: machine.id, path: dir });
      const session = await ws.createChatInProject({ projectId: project.id, name: `catalog probe ${model}` });
      const s = window.__GREP_TEST__.useSessionStore.getState();
      await s.loadSessions?.();
      await s.setActiveSession(session.id);
      s.setSelectedModel(session.id, model);
      s.setPermissionMode(session.id, 'bypassPermissions');
      return session.id;
    }, [DIR, model]);
    await page.evaluate(([id, p]) => window.__GREP_TEST__.useSessionStore.getState().sendMessage(id, p), [id, PROMPT]);
    let reply = '';
    for (let i = 0; i < 180; i++) {
      await sleep(1000);
      const st = await page.evaluate((id) => {
        const s = window.__GREP_TEST__.useSessionStore.getState();
        const last = [...(s.messages[id] || [])].reverse().find((m) => m.role === 'assistant');
        return { streaming: !!s.isStreaming[id], reply: last?.content || '' };
      }, id);
      if (!st.streaming && st.reply) { reply = st.reply; break; }
    }
    const pass = reply.includes(WANT);
    ok = ok && pass;
    console.log(JSON.stringify({ model, pass, reply: reply.slice(0, 300) }));
    if (!process.env.KEEP) await page.evaluate((id) => window.electronAPI.sessions.delete(id), id);
  }
  console.log(ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });

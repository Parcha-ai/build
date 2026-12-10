const { chromium } = require('playwright');
(async () => {
  const b = await chromium.connectOverCDP('http://127.0.0.1:9361');
  const page = b.contexts().flatMap(c => c.pages()).find(p => !p.url().startsWith('devtools'));
  const r = await page.evaluate(async () => {
    const s = window.__GREP_TEST__.useSessionStore.getState();
    const id='61c8eef9-2c72-41d9-bd60-e81065a5dd2b';
    const x = s.sessions.find(q => q.id === id);
    const snap = await window.electronAPI.workspace.snapshot();
    const proj = snap.projects.find(p=>p.id===x.projectId);
    return { x: { sdk: x.sdkSessionId, last: x.lastActivityAt, role: x.role, proj: x.projectId, path: x.worktreePath, repo: x.repoPath }, msgs: s.messages[id]?.length, streaming: s.isStreaming[id], projFound: !!proj, projPath: proj?.path, textarea: !!document.querySelector('textarea') };
  });
  console.log(JSON.stringify(r));
  await page.screenshot({ path: '/private/tmp/claude-501/s/676213430301/scratchpad/dev-now.png' });
  process.exit(0);
})();

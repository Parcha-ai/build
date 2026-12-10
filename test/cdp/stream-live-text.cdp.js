// Sends one prompt in a throwaway SSH chat on m and records, second by second, what the
// renderer receives (text chunks, tool calls, stream end) and what the chat shows on screen.
// Shows whether in-progress text reaches the window live or only at the end, and whether
// the final message is rendered twice.
// Usage: node test/cdp/stream-live-text.cdp.js <cdpPort> <model> [remoteDir] [out.json]
const CDP = require('chrome-remote-interface');
const fs = require('fs');

(async () => {
  const port = Number(process.argv[2] || 9361);
  const model = process.argv[3] || 'codex:gpt-6-sol';
  const remoteDir = process.argv[4] || '/tmp/agy-probe';
  const out = process.argv[5];
  const target = (await CDP.List({ port })).find((t) => t.type === 'page' && t.url.includes('main_window'));
  const client = await CDP({ port, target });
  const { Runtime } = client;
  const ev = async (e) => {
    const r = await Runtime.evaluate({ expression: e, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 500));
    return r.result.value;
  };

  const session = await ev(`window.electronAPI.ssh.createSession({
    name: 'stream probe (throwaway)',
    sshConfig: { host: 'm', port: 22, username: 'ubuntu', privateKeyPath: '/Users/aj/.ssh/id_ed25519_2026', remoteWorkdir: ${JSON.stringify(remoteDir)} },
  }).then(s => ({ id: s.id }))`);
  console.log('session', session.id);

  await ev(`(() => {
    const sid = ${JSON.stringify(session.id)};
    const t0 = Date.now();
    window.__probe = { t0, log: [] };
    const push = (kind, extra) => window.__probe.log.push({ t: Date.now() - t0, kind, ...extra });
    window.electronAPI.claude.onStreamChunk((c) => { if (c.sessionId === sid) push('chunk', { len: c.content.length, head: c.content.slice(0, 60) }); });
    window.electronAPI.claude.onToolCall((c) => { if (c.sessionId === sid) push('tool', { name: c.toolCall && c.toolCall.name }); });
    window.electronAPI.claude.onStreamEnd((c) => { if (c.sessionId === sid) push('end', { len: (c.message && c.message.content || '').length }); });
    return true;
  })()`);

  // Open the chat so the UI renders it, then send through the real composer path.
  const prompt = 'Run `ls -la` with a shell command. Then write one sentence saying what you saw. Then run `uname -a`. Then write three short paragraphs about why the sky is blue. Do not create or edit files.';
  await ev(`window.electronAPI.claude.sendMessage(${JSON.stringify(session.id)}, ${JSON.stringify(prompt)}, [], 'bypassPermissions', 'off', ${JSON.stringify(model)}).then(() => 'sent')`).catch((e) => console.log('send error', e.message));

  const samples = [];
  for (let i = 0; i < 240; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const s = await ev(`(() => {
      const p = window.__probe; const chunks = p.log.filter(l => l.kind === 'chunk');
      return { t: Date.now() - p.t0, chunks: chunks.length, chunkChars: chunks.reduce((a, c) => a + c.len, 0), tools: p.log.filter(l => l.kind === 'tool').length, ended: p.log.some(l => l.kind === 'end') };
    })()`);
    samples.push(s);
    if (i % 5 === 0 || s.ended) console.log(JSON.stringify(s));
    if (s.ended) break;
  }
  await new Promise((r) => setTimeout(r, 1500));
  const log = await ev('window.__probe.log');
  const firstChunk = log.find((l) => l.kind === 'chunk');
  const end = log.find((l) => l.kind === 'end');
  console.log('first chunk at', firstChunk && firstChunk.t, 'ms; end at', end && end.t, 'ms; chunks', log.filter((l) => l.kind === 'chunk').length);
  if (out) fs.writeFileSync(out, JSON.stringify({ session: session.id, model, log, samples }, null, 2));
  await client.close();
})().catch((e) => { console.error(e); process.exit(1); });

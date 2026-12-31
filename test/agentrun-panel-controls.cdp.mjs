/**
 * Controls for AgentRun workspace isolation. Use only with a disposable dev profile.
 * node test/agentrun-panel-controls.cdp.mjs CDP_PORT DEV_INSTANCE_NAME OUTPUT_DIR
 * Local Git and PTY are real. The SSH peer only returns synthetic responses.
 * Screenshots can contain shell prompts. Keep them outside the repository.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { chromium } from 'playwright-core';
import ssh2 from 'ssh2';

async function sshFixture(root) {
  const host = ssh2.utils.generateKeyPairSync('ed25519');
  const user = ssh2.utils.generateKeyPairSync('ed25519');
  const key = ssh2.utils.parseKey(user.public);
  const privateKeyPath = join(root, 'identity');
  writeFileSync(privateKeyPath, user.private, { mode: 0o600 });
  const clients = new Set();
  const seen = new Set();
  const server = new ssh2.Server({ hostKeys: [host.private] }, client => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('authentication', ctx => {
      if (ctx.username !== 'fixture' || ctx.method !== 'publickey'
        || key.type !== ctx.key.algo || !key.getPublicSSH().equals(ctx.key.data)
        || (ctx.signature && key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true)) return ctx.reject();
      ctx.accept();
    });
    client.on('ready', () => client.on('session', accept => {
      const session = accept();
      session.on('pty', allow => allow());
      session.on('window-change', allow => allow?.());
      session.on('shell', allow => {
        const stream = allow();
        stream.on('data', () => {
          seen.add('shell');
          stream.write('\r\nSSH_PANEL_READY\r\nfixture $ ');
        });
      });
      session.on('exec', (allow, reject, { command }) => {
        // Never execute or log commands, including background settings sync.
        let text;
        if (command.startsWith("find '/demo' ") && command.includes('%y|%p')) {
          seen.add('list');
          text = 'f|/demo/ssh-only.txt\n';
        } else if (command === "cat '/demo/ssh-only.txt'") {
          seen.add('read');
          text = 'SSH_FILE_CONTENT\n';
        } else if (command.includes('rev-parse --abbrev-ref HEAD')) {
          seen.add('git');
          text = 'ssh-fixture\n';
        } else return reject();
        const stream = allow();
        stream.write(text);
        stream.exit(0);
        stream.end();
      });
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    seen,
    config: { host: '127.0.0.1', port: server.address().port, username: 'fixture', privateKeyPath,
      authMethod: 'key', remoteWorkdir: '/demo', syncSettings: false },
    close() { for (const client of clients) client.end(); server.close(); },
  };
}

async function check() {
  const [, , port, instance, dir] = process.argv;
  assert.ok(/^\d+$/.test(port) && instance && dir);
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('/main_window/'));
  assert.ok(page);
  page.setDefaultTimeout(15000);
  await page.waitForFunction(() => window.__GREP_TEST__ && window.electronAPI);
  assert.equal(await page.evaluate(() => window.electronAPI.devInstanceName), instance);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addStyleTag({ content: '.planning-lock-interactive{display:none!important}' });
  const initial = await page.evaluate(() => {
    const { useSessionStore, useUIStore } = window.__GREP_TEST__;
    const ui = useUIStore.getState();
    ui.closeSettings();
    if (ui.isCommandCenterActive) ui.toggleCommandCenter();
    if (ui.isAgentViewActive) ui.toggleAgentView();
    return useSessionStore.getState().activeSessionId;
  });
  const panel = page.locator('[data-voice-capture-region="side-panel"]');
  const close = async () => {
    const button = page.getByRole('button', { name: 'Close side panel' });
    if (await button.isVisible()) await button.click();
    await panel.waitFor({ state: 'hidden' });
  };
  const root = mkdtempSync(join(tmpdir(), 'build-panels-'));
  const repo = join(root, 'local-fixture');
  const sessions = [];
  let fixture, project;
  try {
    mkdirSync(dir, { recursive: true });
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', '-b', 'local-fixture'], { cwd: repo });
    writeFileSync(join(repo, 'local-only.txt'), 'LOCAL_FILE_CONTENT\n');
    fixture = await sshFixture(root);
    project = await page.evaluate(path => window.electronAPI.workspace.addProject({ machineId: 'local', path }), repo);
    for (const kind of ['local', 'ssh']) {
      const id = await page.evaluate(async ({ kind, projectId, sshConfig }) => {
        const api = window.electronAPI;
        const session = kind === 'local'
          ? await api.workspace.createChatInProject({ projectId, name: 'Local panel check', runMode: 'local' })
          : await api.ssh.createSession({ name: 'SSH panel check', sshConfig });
        return session.id;
      }, { kind, projectId: project.id, sshConfig: fixture.config });
      sessions.push(id);
      await page.evaluate(async id => {
        // SSH creation returns before authentication. Playwright's poller tests
        // a returned Promise for truthiness, so await the IPC read on every poll.
        const deadline = Date.now() + 15000;
        let session = await window.electronAPI.sessions.get(id);
        while (session?.status === 'creating' && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 100));
          session = await window.electronAPI.sessions.get(id);
        }
        if (session?.status !== 'running') {
          throw new Error('Setup failed: ' + (session?.errorMessage || session?.status || 'missing session'));
        }
        const store = window.__GREP_TEST__.useSessionStore.getState();
        if (!store.sessions.some(s => s.id === id)) store.addSession(session);
        await store.setActiveSession(id);
      }, id);
      await close();
      for (const name of ['Terminal', 'Editor (Files)', 'Git']) {
        console.log('Checking', kind, name);
        await page.getByTitle('Toggle ' + name, { exact: true }).click();
        await panel.waitFor();
        if (name === 'Terminal') {
          const terminal = panel.locator('[data-terminal-pane] .xterm');
          await terminal.waitFor();
          await terminal.locator('textarea').focus();
          await page.keyboard.type('pwd');
          await page.keyboard.press('Enter');
          const marker = kind === 'ssh' ? 'SSH_PANEL_READY' : basename(root);
          await page.waitForFunction(marker => document.querySelector('[data-terminal-pane] .xterm-rows')
            ?.textContent.replace(/\s+/g, '').includes(marker), marker);
        } else if (name === 'Editor (Files)') {
          await panel.getByText('No file open').waitFor();
          await page.keyboard.press('Meta+k');
          const search = page.getByPlaceholder('Search sessions, files, symbols, or commands...');
          await search.fill(kind + '-only.txt');
          await page.getByText(kind + '-only.txt', { exact: true }).first().click();
          await panel.locator('.monaco-editor .view-lines').getByText(kind.toUpperCase() + '_FILE_CONTENT').first().waitFor();
        } else {
          await panel.getByText('Git Explorer').waitFor();
          await panel.getByText(kind + '-fixture', { exact: true }).first().waitFor();
          await panel.getByText('History', { exact: true }).waitFor();
        }
        assert.equal(await panel.getByText(/not available yet|cannot identify the machine/).count(), 0);
        await panel.screenshot({ path: join(dir, kind + '-' + name.split(' ')[0] + '.png'), animations: 'disabled' });
        if (name === 'Terminal') await panel.getByTitle('Close terminal', { exact: true }).click();
        await close();
      }
    }
    assert.deepEqual(fixture.seen, new Set(['shell', 'list', 'read', 'git']));
    console.log('Local and SSH panel controls passed');
  } catch (error) {
    console.log('Observed SSH features:', [...(fixture?.seen ?? [])]);
    await page.screenshot({ path: join(dir, 'control-failure.png') });
    throw error;
  } finally {
    await page.evaluate(async ({ initial, sessions, projectId }) => {
      const store = window.__GREP_TEST__.useSessionStore.getState();
      await store.setActiveSession(initial);
      for (const id of sessions) await store.deleteSession(id);
      if (projectId) await window.electronAPI.workspace.removeProject(projectId);
    }, { initial, sessions, projectId: project?.id }).catch(err => console.warn('Fixture cleanup failed:', err.message));
    fixture?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

check().then(() => process.exit(0), error => { console.error(error); process.exit(1); });

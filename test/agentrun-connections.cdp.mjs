/** Exercise the real renderer + main IPC on an isolated, named dev instance.
 * Usage: node test/agentrun-connections.cdp.mjs CDP_PORT DEV_INSTANCE_NAME SCREENSHOT_DIR
 * Creates only a temporary loopback machine. Never call browser.close().
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

async function check() {
  const [, , port, instance, dir] = process.argv;
  assert.ok(port && instance && dir);
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('/main_window/'));
  assert.ok(page);
  page.setDefaultTimeout(20000);
  await page.waitForFunction(() => window.__GREP_TEST__ && window.electronAPI);
  assert.equal(await page.evaluate(() => window.electronAPI.devInstanceName), instance);
  await page.setViewportSize({width:1440, height:900});
  await page.addStyleTag({content:'.planning-lock-interactive{display:none!important}'});
  mkdirSync(dir, {recursive:true});
  const button = name => page.getByRole('button', {name, exact:true});
  if (await button('Continue to AgentRun Build').isVisible()) await button('Continue to AgentRun Build').click();
  const leftoverDialog = page.getByRole('dialog').filter({hasText:'New chat'});
  if (await leftoverDialog.isVisible()) await leftoverDialog.getByRole('button',{name:'Cancel'}).click();
  const snapshot = () => page.evaluate(() => window.electronAPI.workspace.snapshot());
  const open = async () => {
    await page.evaluate(() => window.__GREP_TEST__.useUIStore.getState().openSettings('connections'));
    await button('Connections').click();
    await button('Add AgentRun connection').waitFor();
  };
  const capture = async (el, name) => {
    await page.mouse.move(0, 0);
    await el.screenshot({
      path:join(dir, name+'.png'), animations:'disabled',
      // Only include the demo SSH machine and our loopback server in review images.
      style:'[data-private-machine] { display: none !important; }',
    });
  };
  const settings = page.getByRole('heading', {name:'Settings',exact:true}).locator('../../..');
  const initial = await snapshot();
  console.log('Initial machine kinds:', initial.machines.map(m => m.kind));
  assert.ok(initial.machines.every(m => m.kind));
  const legacyId = process.env.CHECK_LEGACY_SERVER;
  if (legacyId) {
    assert.equal(initial.machines.filter(m => m.id === 'agentrun:'+legacyId).length, 1);
    assert.equal(initial.machines.find(m => m.id === 'ssh-managed:demo')?.kind, 'ssh');
    const status = await page.evaluate(id => window.electronAPI.workspace.testMachine('agentrun:'+id),legacyId);
    assert.equal(status.state,process.env.EXPECT_LEGACY_STATUS || 'signed-out');
    const restored = await page.evaluate(async id => (await window.electronAPI.sessions.list()).some(s =>
      s.id === 'legacy-chat' && !s.repoPath && s.agentrunConfig?.serverId === id),legacyId);
    assert.ok(restored, 'startup must retain old, pathless AgentRun chats');
    console.log('Legacy migration and pathless chat persistence passed. Server status:',status.state);
  }
  await open();
  if (process.env.OWNER_SIGN_IN) {
    const owner = initial.machines.find(m => m.id === process.env.OWNER_SIGN_IN);
    assert.ok(owner?.serverUrl);
    await page.getByText('AgentRun · '+owner.serverUrl, {exact:true}).locator('../..').getByText('Sign in',{exact:true}).click();
    await page.getByLabel('Owner password').waitFor();
    return;
  }
  if (process.env.INSPECT_ONLY) {
    await capture(settings, 'inspection');
    return;
  }
  for (const machine of initial.machines) {
    if (machine.kind === 'local' || machine.id === 'ssh-managed:demo') continue;
    const address = machine.serverUrl || machine.hostname || machine.alias;
    if (address) await settings.locator('div.font-mono.truncate').filter({hasText:address}).evaluateAll(nodes =>
      nodes.forEach(node => node.closest('div.px-4.py-3')?.setAttribute('data-private-machine','')));
  }
  const token = randomUUID();
  let agentCount = 0;
  let triggers = 0;
  let changedPayer = false;
  let runRequests = 0;
  let remoteText;
  const fixture = createServer((req, res) => {
    res.setHeader('Content-Type','application/json');
    const send = data => res.end(JSON.stringify(data));
    if (req.url === '/v2/capabilities') return send({
      contract:'agentrun.v2/0', backend:'local', features:{steer:true,claude_login:true},
      places:{boxes:[{id:'docker',available:true}]}, harnesses:[
        {id:'codex',label:'Codex',available:true,steer:false,models:['small','large','unready'],
          ready_models:['small','large'], promises:{resume:'exact',tool_gate:'every_call',billing:'proxy'},
          payers:[{model:'large',box:'docker',kind:'api',account:changedPayer ? 'Changed' : 'OpenRouter'}]},
        {id:'pi',label:'Pi',available:true,steer:true,models:['default'],ready_models:['default'],
          payers:[{model:'default',box:'docker',kind:'plan',account:'ChatGPT Plus'}]},
        {id:'other',label:'Unavailable',available:false,models:[]},
      ],
    });
    if (req.url === '/v2/auth/session') return send({password_set:true});
    if (req.headers.authorization !== 'Bearer '+token) { res.statusCode=401; return send({}); }
    if (req.method === 'GET' && req.url.startsWith('/v2/agents')) return send({agents:[]});
    if (req.method === 'POST' && req.url === '/v2/agents') return send({agent_id:'fixture-'+(++agentCount)});
    if (req.method === 'POST' && req.url === '/v2/triggers') return send({id:'binding-'+(++triggers)});
    if (req.method === 'POST' && req.url.includes('/runs')) {
      runRequests++;
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        remoteText = JSON.parse(raw).input?.content;
        send({run_id:'test-run'});
      });
      return;
    }
    if (req.url.startsWith('/v2/runs/test-run/timeline')) return send({
      run_id:'test-run', rows:[{id:'r',kind:'final_answer',seq:1,text:'Remote slash received'}], drop:[],
      reset:true,next_after:1,unchanged:false,has_more:false,final:true,status:'completed',state:'idle',
    });
    res.statusCode = 404;
    send({});
  });
  fixture.listen(0,'127.0.0.1');
  await once(fixture,'listening');
  const url = 'http://127.0.0.1:'+fixture.address().port;
  const row = page.getByText('AgentRun · '+url, {exact:true}).locator('../..');
  const machine = async () => (await snapshot()).machines.find(m => m.serverUrl === url);
  try {
    await button('Add AgentRun connection').click();
    await page.getByLabel('Display name').fill('Build lab');
    await page.getByLabel('Server address').fill(url);
    await capture(settings,'add-machine');
    await button('Add machine').click();
    await row.waitFor();
    const { id } = await machine();
    const wsRefusal = await page.evaluate(async id => {
      const ws = window.electronAPI.workspace;
      return Promise.all([ws.browseMachine(id), ws.setMachinePassphrase(id, 'fixture', false)].map(p =>
        p.then(() => null, err => err.message)));
    }, id);
    assert.ok(wsRefusal.every(e => e?.includes('requires SSH')));
    await row.getByText('Edit',{exact:true}).click();
    await page.getByLabel('Display name').fill('Sandbox');
    await button('Save changes').click();
    await row.getByText('Sandbox',{exact:true}).waitFor();
    assert.equal((await machine()).id,id);
    await row.getByText('Sign in',{exact:true}).click();
    await button('Use an API key').click();
    await page.getByLabel('API key',{exact:true}).fill(token);
    await page.locator('form').getByText('Sign in',{exact:true}).click();
    await row.getByText('Connected',{exact:true}).waitFor();
    await row.getByText('Check status',{exact:true}).click();
    await row.getByText('Check status',{exact:true}).waitFor();
    await capture(settings,'machine-list');
    await row.locator('..').getByText(/Projects on this machine/).click();
    await button('Add repository').click();
    const dialog = page.getByRole('dialog');
    await page.getByPlaceholder('owner/name').fill('../repo');
    assert.ok(await dialog.getByText('Add project',{exact:true}).isDisabled());
    await page.getByPlaceholder('owner/name').fill('Example/Widget');
    await capture(dialog,'add-project');
    await dialog.getByText('Add project',{exact:true}).click();
    await dialog.waitFor({state:'hidden'});
    const project = (await snapshot()).projects.find(p => p.machineId === id);
    assert.equal(project.repo,'example/widget');
    assert.equal(project.path,undefined);
    for (let n=0; n<2; n++) {
      await page.locator('[data-project-open="'+project.id+'"]').hover();
      await page.getByTitle('Start new chat in example/widget').click();
      await button('Start chat').waitFor();
      assert.deepEqual(await dialog.getByLabel('Harness').locator('option').allTextContents(),['Codex','Pi']);
      assert.deepEqual(await dialog.getByRole('combobox',{name:/^Model/}).locator('option').allTextContents(),['small','large']);
      if (!n) {
        await dialog.getByText('Unknown payer').waitFor();
        assert.ok(await button('Start chat').isDisabled());
        await dialog.getByText(/Queued input/).waitFor();
        await dialog.getByText('This server does not say who pays. Its own provider account or plan may be charged.').waitFor();
        await capture(dialog,'unknown-payer');
        await dialog.getByRole('checkbox').check();
        assert.ok(await button('Start chat').isEnabled());
        await dialog.getByLabel('Harness').selectOption('pi');
        await dialog.getByText('ChatGPT Plus plan').waitFor();
        await dialog.getByText(/Live steering/).waitFor();
        assert.ok(await button('Start chat').isEnabled());
        await dialog.getByLabel('Harness').selectOption('codex');
        assert.ok(await button('Start chat').isDisabled());
      }
      await dialog.getByRole('combobox',{name:/^Model/}).selectOption('large');
      await dialog.getByText('OpenRouter API account').waitFor();
      if (!n) await capture(dialog,'new-chat');
      await button('Start chat').click();
      await dialog.waitFor({state:'hidden'});
    }
    assert.equal(await page.evaluate(async id => (await window.electronAPI.sessions.list()).filter(s => s.projectId === id).length, project.id),2);
    assert.equal(await page.getByTitle('Switch branch',{exact:true}).count(),0);
    const refusals = await page.evaluate(async projectId => {
      const ws = window.electronAPI.workspace;
      const session = (await window.electronAPI.sessions.list()).find(s => s.projectId === projectId);
      return Promise.all([ws.listChatBranches(session.id), ws.prepareChatWorktree(session.id), ws.revealProject(projectId)]
        .map(p => p.then(() => null, err => err.message)));
    },project.id);
    assert.ok(refusals.every(e => e?.includes('AgentRun')));
    assert.equal(agentCount,1);
    assert.equal(triggers,1);
    const chats = await page.evaluate(projectId => window.__GREP_TEST__.useSessionStore.getState().sessions
      .filter(s => s.projectId === projectId).map(s => [s.machineId,s.agentrunConfig?.agentId,s.agentrunConfig?.model,s.repoPath]),project.id);
    assert.deepEqual(chats, Array(2).fill([id,'fixture-1','large','']));
    console.log('Two chats reused the same repo-bound agent');
    changedPayer = true;
    const rejected = await page.evaluate(async projectId => {
      const session = (await window.electronAPI.sessions.list()).find(s => s.projectId === projectId);
      return window.electronAPI.claude.sendMessage(session.id,'Test only').then(() => '', err => err.message);
    },project.id);
    assert.match(rejected,/payer changed/i);
    assert.equal(runRequests,0);
    console.log('Changed payer blocked. Plan and API account displayed.');
    for (let n=0;n<2;n++) {
      await page.locator('[data-project-open="'+project.id+'"]').hover();
      await page.getByTitle('Start new chat in example/widget').click();
      await dialog.getByRole('combobox',{name:/^Model/}).selectOption('small');
      if (n) await dialog.getByText('Confirmed for this server, agent and model.').waitFor();
      else {
        assert.ok(await button('Start chat').isDisabled());
        await dialog.getByRole('checkbox').check();
      }
      await button('Start chat').click();
      await dialog.waitFor({state:'hidden'});
    }
    assert.equal(agentCount,2);
    assert.equal(triggers,2);
    const panel = page.locator('[data-voice-capture-region="side-panel"]');
    for (const [title,pattern] of [['Terminal',/terminal is not available/],['Editor (Files)',/files are not available/],['Git',/Git integration is not available/]]) {
      await page.getByTitle('Toggle '+title,{exact:true}).click();
      await panel.getByRole('status').filter({hasText:pattern}).waitFor();
      assert.equal(await panel.locator('.xterm,.monaco-editor').count(),0);
      await button('Close side panel').click();
      await panel.waitFor({state:'hidden'});
      console.log(title, 'shows the remote workspace notice');
    }
    const input = page.getByPlaceholder('Message AgentRun…');
    await input.fill('/btw private test question');
    await input.press('Enter');
    await page.getByRole('alert').filter({hasText:'/btw is not supported'}).waitFor();
    assert.equal(await input.inputValue(),'/btw private test question');
    assert.equal(runRequests,0);
    const rejectedBtw = await page.evaluate(async () => {
      const active = window.__GREP_TEST__.useSessionStore.getState().activeSessionId;
      return window.electronAPI.claude.askBtw(active,'Test').then(() => '', e => e.message);
    });
    assert.match(rejectedBtw,/btw is not supported/);
    await input.fill('/review example');
    await input.press('Enter');
    await page.getByText('Remote slash received',{exact:true}).first().waitFor();
    assert.equal(remoteText,'/review example');
    assert.equal(runRequests,1);
    console.log('Consent reused. /btw refused. /review forwarded literally and reply rendered.');
    await open();
    await row.getByText('Remove',{exact:true}).click();
    await button('Remove machine').click();
    await row.waitFor({state:'hidden'});
    assert.equal(await machine(),undefined);
    assert.ok((await snapshot()).projects.find(p => p.id === project.id).hidden);
    console.log('Connections CDP check passed');
  } catch (error) {
    await page.screenshot({path:join(dir,'failure.png')});
    throw error;
  } finally {
    fixture.close();
    const leftover = await machine();
    if (leftover) await page.evaluate(id => window.electronAPI.workspace.removeMachine(id),leftover.id);
  }
}
check().then(() => process.exit(0), error => { console.error(error); process.exit(1); });

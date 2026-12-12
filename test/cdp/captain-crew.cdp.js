// CDP check for mission Captains: start a Captain in a project, give it a goal,
// and see the agents it starts nested under it in the sidebar.
//
// Usage: node test/cdp/captain-crew.cdp.js <cdpPort> <step> [args]
//   project <folder>            add <folder> as a project (prints its id)
//   start <projectId>           click "Start a Captain" on the project row
//   mission <text>              type <text> into the open Captain's composer and send it
//   tree <projectId>            print the project's sidebar tree (Captains with nested crew, loose chats)
//   fold <captainSessionId>     click the crew chevron of one Captain
//   open <captainSessionId> [projectId]  open a Captain by clicking its crown row (projectId expands a folded project)
//   browser                     in the open Captain view: open the browser panel, then press Board (prints the layout each time)
//   arc                         open the browser's Arc sync menu and print it with the saved sync state (does not sync)
//   shot <out.png>              save a screenshot
const CDP = require('chrome-remote-interface');
const fs = require('fs');

(async () => {
  const port = Number(process.argv[2] || 9333);
  const step = process.argv[3];
  const arg = process.argv[4];
  const target = (await CDP.List({ port })).find((t) => t.type === 'page' && t.url.includes('main_window'));
  if (!target) throw new Error(`No main_window page on CDP port ${port}`);
  const client = await CDP({ port, target });
  const { Runtime, Page, Input, Emulation } = client;
  await Page.enable();
  await Page.bringToFront();
  // DevTools is docked in dev, so the page is narrow: give it a desktop-size viewport.
  await Emulation.setDeviceMetricsOverride({ width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
  const ev = async (expression) => {
    const out = await Runtime.evaluate({ expression, awaitPromise: true, returnByValue: true });
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
    return out.result.value;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (value) => JSON.stringify(value);
  const centre = (selector) => ev(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const click = async (selector) => {
    const at = await centre(selector);
    if (!at) throw new Error(`Not found: ${selector}`);
    await Input.dispatchMouseEvent({ type: 'mouseMoved', x: at.x, y: at.y });
    await Input.dispatchMouseEvent({ type: 'mousePressed', x: at.x, y: at.y, button: 'left', clickCount: 1 });
    await Input.dispatchMouseEvent({ type: 'mouseReleased', x: at.x, y: at.y, button: 'left', clickCount: 1 });
  };

  // The project's rows as the sidebar draws them: Captain nodes with their nested crew, then loose chats.
  const TREE = (projectId) => `(() => {
    const toggle = document.querySelector('[data-project-toggle="${projectId}"]');
    const header = toggle && toggle.closest('[draggable]');
    const root = header && header.parentElement;
    if (!root) return { error: 'project row not found' };
    const title = (row) => (row.querySelector('span.truncate') || row).textContent.trim();
    const captains = [...root.querySelectorAll('[data-captain-node]')].map((node) => {
      const crewBox = node.querySelector('[data-captain-crew]');
      const head = node.firstElementChild;
      const box = crewBox && crewBox.getBoundingClientRect();
      const headText = head.querySelector('span.truncate');
      return {
        captainId: node.getAttribute('data-captain-node'),
        title: headText ? headText.textContent.trim() : head.textContent.trim(),
        crewCount: Number(node.getAttribute('data-crew-count')),
        folded: (node.querySelector('[data-crew-toggle]') || {}).ariaExpanded === 'false',
        crew: crewBox ? [...crewBox.children].map(title) : [],
        indentPx: box && headText ? Math.round(box.left - head.getBoundingClientRect().left) : null,
      };
    });
    const nested = new Set([...root.querySelectorAll('[data-captain-node] *')]);
    const list = root.lastElementChild;
    const loose = [...list.children].filter((el) => !el.hasAttribute('data-captain-node') && !nested.has(el)).map(title);
    return { project: (root.querySelector('[data-project-open] span') || {}).textContent, captains, loose };
  })()`;

  if (step === 'project') {
    const project = await ev(`window.electronAPI.workspace.addProject({ machineId: 'local', path: ${q(arg)} })`);
    console.log('project:', JSON.stringify({ id: project.id, name: project.name, path: project.path }));
  } else if (step === 'start') {
    await ev(`(() => { const t = document.querySelector('[data-project-toggle="${arg}"]'); if (t && t.getAttribute('aria-expanded') === 'false') t.click(); })()`);
    const header = await centre(`[data-project-open="${arg}"]`);
    if (!header) throw new Error('project row not found');
    await Input.dispatchMouseEvent({ type: 'mouseMoved', x: header.x, y: header.y });
    await sleep(300);
    console.log('crown button visible on hover:', await ev(`(() => { const b = document.querySelector('[data-start-captain="${arg}"]'); return !!b && b.getBoundingClientRect().width > 0; })()`));
    await click(`[data-start-captain="${arg}"]`);
    await sleep(2500);
    console.log('view:', JSON.stringify(await ev(`(() => {
      const chip = document.querySelector('[data-mission-captain]');
      const board = document.querySelector('[data-factory-board]');
      return {
        missionCaptain: chip && chip.getAttribute('data-mission-captain'),
        chip: chip && chip.textContent.trim(),
        model: chip && chip.getAttribute('data-captain-model'),
        boardProject: board && board.getAttribute('data-factory-project'),
        boardCaptain: board && board.getAttribute('data-factory-captain'),
        boardText: board && board.textContent.includes('No agents in this crew yet'),
        composer: !!document.querySelector('[data-captain-chat] textarea'),
      };
    })()`)));
    console.log('stored session:', JSON.stringify(await ev(`(async () => { const id = document.querySelector('[data-mission-captain]')?.getAttribute('data-mission-captain'); const s = id && await window.electronAPI.sessions.get(id); return s && { id: s.id, name: s.name, role: s.role, captainScope: s.captainScope, model: s.model, projectId: s.projectId, worktreePath: s.worktreePath, isWorktree: !!s.isWorktree }; })()`)));
    console.log('tree:', JSON.stringify(await ev(TREE(arg)), null, 1));
  } else if (step === 'mission') {
    await click('[data-captain-chat] textarea');
    await sleep(200);
    await Input.insertText({ text: arg });
    await sleep(300);
    await Input.dispatchKeyEvent({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await sleep(1500);
    console.log('sent; composer now:', JSON.stringify(await ev(`document.querySelector('[data-captain-chat] textarea')?.value`)));
  } else if (step === 'tree') {
    console.log(JSON.stringify(await ev(TREE(arg)), null, 1));
    const board = await ev(`(() => { const b = document.querySelector('[data-factory-board]'); return b && { project: b.getAttribute('data-factory-project'), captain: b.getAttribute('data-factory-captain'), cards: [...b.querySelectorAll('[data-factory-column-id]')].map((c) => c.getAttribute('data-factory-column-id') + ':' + c.querySelectorAll('[data-factory-card], [data-session-id]').length).join(' ') }; })()`);
    console.log('board:', JSON.stringify(board));
  } else if (step === 'fold') {
    await click(`[data-crew-toggle="${arg}"]`);
    await sleep(300);
    console.log('expanded:', await ev(`document.querySelector('[data-crew-toggle="${arg}"]')?.getAttribute('aria-expanded')`));
  } else if (step === 'open') {
    // Open a Captain by clicking its crown row in the sidebar tree.
    // Optional 5th argument: the project id, to expand a folded project first.
    const projectId = process.argv[5];
    if (projectId) {
      await ev(`(() => { const t = document.querySelector('[data-project-toggle="${projectId}"]'); if (t && t.getAttribute('aria-expanded') === 'false') t.click(); })()`);
      await sleep(400);
    }
    await ev(`document.querySelector('[data-captain-node="${arg}"]')?.scrollIntoView({ block: 'center' })`);
    await click(`[data-captain-node="${arg}"] > div:first-child span.truncate`);
    await sleep(2000);
    console.log('open:', JSON.stringify(await ev(`(() => { const chip = document.querySelector('[data-mission-captain]'); const board = document.querySelector('[data-factory-board]'); return { missionCaptain: chip && chip.getAttribute('data-mission-captain'), chip: chip && chip.textContent.trim(), boardCaptain: board && board.getAttribute('data-factory-captain') }; })()`)));
  } else if (step === 'browser') {
    // Captain mode keeps the side panels: the browser opens beside the Captain chat and the board steps aside.
    // In-page clicks: real mouse events do not reach a dev window that macOS has hidden behind other windows.
    const press = (selector) => ev(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return false; el.click(); return true; })()`);
    const layout = () => ev(`(() => {
      const width = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2 ? Math.round(r.width) : 0; };
      return { chat: width(document.querySelector('[data-captain-chat]')), board: width(document.querySelector('[data-project-board]')), browser: width(document.querySelector('webview')), boardButton: !!document.querySelector('[data-show-board]') };
    })()`);
    if (await press('[data-show-board]')) await sleep(1200); // start from the board
    console.log('board:', JSON.stringify(await layout()));
    await press('[data-project-view] button[title="Toggle Browser"]');
    await sleep(2500);
    console.log('browser open:', JSON.stringify(await layout()));
    await press('[data-show-board]');
    await sleep(1200);
    console.log('after Board:', JSON.stringify(await layout()));
  } else if (step === 'arc') {
    const press = (selector) => ev(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return false; el.click(); return true; })()`);
    if (!(await press('[aria-label="Sync sign-ins from Arc"]'))) {
      await press('button[title="Toggle Browser"]');
      await sleep(2500);
      await press('[aria-label="Sync sign-ins from Arc"]');
    }
    await sleep(3000);
    console.log(JSON.stringify(await ev(`(async () => {
      const menu = document.querySelector('[data-testid="arc-import-menu"]');
      return {
        menu: menu ? menu.innerText.split('\\n').filter(Boolean).join(' | ') : null,
        button: document.querySelector('[aria-label="Sync sign-ins from Arc"]')?.getAttribute('data-arc-sync'),
        state: await window.electronAPI.browser.arcSyncState(),
      };
    })()`), null, 1));
    await press('[aria-label="Sync sign-ins from Arc"]'); // close the menu
  } else if (step === 'shot') {
    const { data } = await Page.captureScreenshot({ format: 'png' });
    fs.writeFileSync(arg, Buffer.from(data, 'base64'));
    console.log('saved', arg);
  } else {
    throw new Error(`Unknown step: ${step}`);
  }
  await client.close();
})().catch((e) => { console.error(e); process.exit(1); });

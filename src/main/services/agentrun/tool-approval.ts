import { randomUUID } from 'node:crypto';
import { BrowserWindow } from 'electron';
import type { ToolData } from './tool-readers';

interface ApprovalPrompt {
  tool: 'preview_snapshot' | 'captain_status';
  server: string;
  chat: string;
  deadline: number;
  result?: unknown;
}

interface Display {
  heading: string;
  explanation: string;
  button: string;
  server: string;
  chat: string;
  deadline: number;
  picture?: string;
  text?: string;
}

function displayFor(prompt: ApprovalPrompt): Display | undefined {
  const { server, chat, deadline } = prompt;
  const preview = prompt.tool === 'preview_snapshot';
  const label = preview ? 'preview snapshot' : 'Captain status';
  if (prompt.result === undefined) {
    return {
      server, chat, deadline, heading: `Prepare ${label}?`, button: 'Allow read once',
      explanation: (preview
        ? 'Build will capture the visible preview and outline for this chat.'
        : 'Build will read task titles and status for this Captain’s project on this server.')
        + ' You’ll review the data before anything is shared.',
    };
  }
  // Results come from the local readers. Include every text field in the review,
  // and show the exact encoded image instead of capturing the page again.
  const result = prompt.result as ToolData;
  if (result?.status !== 'ok') return;
  const review = { server, chat, deadline, heading: `Send ${label}?`, button: 'Send once' };
  if (!preview && 'captain' in result) {
    return { ...review, explanation: 'Check these tasks before sharing them with the agent.',
      text: JSON.stringify(result.captain, null, 2) };
  }
  if (preview && 'snapshot' in result) {
    const { image, ...outline } = result.snapshot;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(image.mime_type) || !image.data) return;
    return { ...review,
      explanation: 'Review the picture and outline below. Click the picture to zoom. The model provider and chat history may retain this data.',
      picture: `data:${image.mime_type};base64,${image.data}`,
      text: JSON.stringify(outline, null, 2) };
  }
}

// Keep sensitive data out of the window URL, history and page source. No preload,
// IPC endpoint, extensions, navigation or remote resources in this window.
const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Build · AgentRun request</title>
<style>
  :root {color-scheme:light dark; font:14px/1.5 system-ui}
  * {box-sizing:border-box}
  body {margin:0; padding:22px; display:flex; flex-direction:column; gap:14px; height:100vh}
  header,footer {display:flex; align-items:center; gap:10px}
  h1 {font-size:18px; line-height:1.25; margin:0}
  time {margin-left:auto; font-variant-numeric:tabular-nums; white-space:nowrap}
  main {overflow:auto; flex:1; overflow-wrap:anywhere}
  dl {display:grid; grid-template-columns:auto 1fr; gap:4px 12px; margin:0}
  dt {font-weight:600} dd {margin:0; unicode-bidi:isolate; white-space:pre-wrap}
  img {max-width:100%; cursor:zoom-in} img.full {max-width:none; cursor:zoom-out}
  pre {white-space:pre-wrap; background:rgba(128,128,128,.1); padding:12px; font:13px/1.55 ui-monospace,monospace}
  footer {justify-content:flex-end}
  button {font:inherit; padding:7px 14px; border-radius:7px; border:1px solid #8887; cursor:pointer}
  #allow {color:white; background:#185cc5; border-color:transparent; font-weight:600}
  #allow:disabled {opacity:.45; cursor:default}
</style>
<header><h1></h1><time></time></header>
<main>
  <dl><dt>Server</dt><dd id="server"></dd><dt>Chat</dt><dd id="chat" dir="auto"></dd></dl>
  <p></p><img hidden draggable="false" alt="Viewport to share"><pre hidden></pre>
</main>
<footer><button id="deny" autofocus>Deny</button><button id="allow" disabled></button></footer></html>`;

// Runs only in the modal's isolated world. Never parse page or task content as HTML.
async function showPrompt(data: Display): Promise<boolean> {
  function element<T extends HTMLElement = HTMLElement>(selector: string): T {
    const node = document.querySelector<T>(selector);
    if (!node) throw new Error('Missing approval control.');
    return node;
  }
  const allow = element<HTMLButtonElement>('#allow');
  const timer = element('time');
  element('h1').textContent = data.heading;
  element('#server').textContent = data.server;
  element('#chat').textContent = data.chat;
  element('p').textContent = data.explanation;
  allow.textContent = data.button;
  const tick = () => {
    const left = Math.max(0, Math.ceil((data.deadline - Date.now()) / 1000));
    timer.textContent = left + 's left';
    if (!left) allow.disabled = true;
  };
  tick();
  setInterval(tick, 200);
  if (data.text) {
    const details = element('pre');
    details.textContent = data.text;
    details.hidden = false;
  }
  if (data.picture) {
    const image = element<HTMLImageElement>('img');
    image.src = data.picture;
    await image.decode();
    image.hidden = false;
    image.onclick = () => image.classList.toggle('full');
  }
  return new Promise(resolve => {
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') resolve(false);
    });
    element('#deny').addEventListener('click', () => resolve(false));
    allow.disabled = Date.now() >= data.deadline;
    allow.onclick = event => {
      if (event.isTrusted && event.detail > 0 && document.hasFocus() && Date.now() < data.deadline) resolve(true);
    };
  });
}

export async function askToolApproval(parent: BrowserWindow, prompt: ApprovalPrompt, signal: AbortSignal): Promise<boolean> {
  const current = () => !signal.aborted && Date.now() < prompt.deadline && !parent.isDestroyed() && parent.isVisible();
  if (!current() || !parent.isFocused()) return false;
  const data = displayFor(prompt);
  if (!data) return false;
  const owner = parent.webContents;
  const child = new BrowserWindow({
    parent, modal: true, show: false, width: data.text ? 680 : 500, height: data.text ? 680 : 310,
    minimizable: false, fullscreenable: false, autoHideMenuBar: true,
    webPreferences: {
      partition: 'approval-' + randomUUID(), contextIsolation: true, nodeIntegration: false,
      sandbox: true, devTools: false, webviewTag: false, spellcheck: false,
    },
  });
  const contents = child.webContents;
  return new Promise<boolean>(resolve => {
    let settled = false;
    const finish = (accepted: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', deny);
      parent.off('closed', deny);
      parent.off('hide', deny);
      owner.off('did-navigate', deny);
      owner.off('render-process-gone', deny);
      if (!child.isDestroyed()) child.destroy();
      resolve(accepted);
    };
    const deny = () => finish(false);
    const timeout = setTimeout(deny, prompt.deadline - Date.now());
    signal.addEventListener('abort', deny, { once: true });
    parent.once('closed', deny);
    parent.once('hide', deny);
    owner.once('did-navigate', deny);
    owner.once('render-process-gone', deny);
    child.once('closed', deny);
    contents.once('render-process-gone', deny);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => { event.preventDefault(); deny(); });
    void child.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page)).then(async () => {
      if (settled || !current() || !parent.isFocused()) return deny();
      child.show();
      const clicked = await contents.executeJavaScriptInIsolatedWorld(1001, [{
        code: `(${showPrompt.toString()})(${JSON.stringify(data)})`,
      }]);
      finish(clicked === true && current() && !child.isDestroyed() && child.isFocused() && child.getParentWindow() === parent);
    }).catch(deny);
  });
}

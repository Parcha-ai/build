import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { SearchAddon } from '@xterm/addon-search';
import '@xterm/xterm/css/xterm.css';

/**
 * Live xterm instances, kept outside React: a terminal keeps its screen and
 * history while its tab is hidden or another chat is showing.
 */
interface TerminalInstance {
  host: HTMLDivElement;
  terminal: Terminal;
  fit: () => void;
  unsubscribe: () => void;
}

const instances = new Map<string, TerminalInstance>();

export async function startTerminal(sessionId: string, onExit: (id: string, reason: string) => void): Promise<string> {
  const id = await window.electronAPI.terminal.create(sessionId);
  const terminal = new Terminal({
    theme: {
      background: '#0A0A0A',
      foreground: '#EDEDED',
      cursor: '#EDEDED',
      cursorAccent: '#0A0A0A',
      selectionBackground: 'rgba(76,154,255,0.32)',
      black: '#0A0A0A',
      brightBlack: '#666666',
      red: '#F85149',
      brightRed: '#FFA198',
      green: '#3FB950',
      brightGreen: '#7EE2A0',
      yellow: '#F0B429',
      brightYellow: '#F5C95C',
      blue: '#4C9AFF',
      brightBlue: '#8DBBFF',
      magenta: '#a855f7',
      brightMagenta: '#c084fc',
      cyan: '#06b6d4',
      brightCyan: '#22d3ee',
      white: '#CFCFCF',
      brightWhite: '#FFFFFF',
    },
    fontFamily: '"Geist Mono", Menlo, Monaco, monospace',
    fontSize: 13,
    cursorBlink: true,
    cursorStyle: 'block',
    allowTransparency: true,
  });
  const fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.loadAddon(new WebLinksAddon());
  terminal.loadAddon(new SearchAddon());
  const input = terminal.onData((data) => window.electronAPI.terminal.sendInput(id, data));
  let ended = false;
  const stopExit = window.electronAPI.terminal.onExit(id, (reason) => {
    ended = true;
    input.dispose();
    terminal.options.disableStdin = true;
    onExit(id, reason || 'Process exited');
  });
  const stopOutput = window.electronAPI.terminal.onOutput(id, (data) => terminal.write(data));
  const unsubscribe = () => { stopOutput(); stopExit(); };

  const host = document.createElement('div');
  host.className = 'h-full w-full';
  const fit = () => {
    if (!host.offsetWidth || !host.offsetHeight) return; // hidden: keep the last size
    fitAddon.fit();
    if (!ended) window.electronAPI.terminal.resize(id, terminal.cols, terminal.rows);
  };
  instances.set(id, { host, terminal, fit, unsubscribe });
  return id;
}

/** Show a terminal inside `container`. Returns the cleanup that takes it out again. */
export function attachTerminal(id: string, container: HTMLElement): () => void {
  const instance = instances.get(id);
  if (!instance) return () => undefined;
  const { host, terminal, fit } = instance;
  container.appendChild(host);
  if (!terminal.element) terminal.open(host);
  // The side panel slides open. Resizing the shell at every width on the way
  // makes it redraw over its own output, so fit once the size has settled.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fitWhenSettled = () => { clearTimeout(timer); timer = setTimeout(fit, 120); };
  // Never take the cursor from someone typing, e.g. after switching chats.
  const focused = document.activeElement;
  const typing = focused instanceof HTMLElement && (focused.isContentEditable || /^(INPUT|TEXTAREA)$/.test(focused.tagName));
  if (!typing) terminal.focus();
  const observer = new ResizeObserver(fitWhenSettled); // also fires once on observe
  observer.observe(container);
  return () => {
    observer.disconnect();
    clearTimeout(timer);
    host.remove();
  };
}

export function disposeTerminal(id: string): void {
  const instance = instances.get(id);
  if (instance) {
    instance.unsubscribe();
    instance.terminal.dispose();
    instance.host.remove();
    instances.delete(id);
  }
  window.electronAPI.terminal.close(id);
}

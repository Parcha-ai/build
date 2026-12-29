import type { IpcMain, WebContents } from 'electron';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import { TerminalService } from '../services/terminal.service';

const terminalService = new TerminalService();
const FLUSH_INTERVAL_MS = 16;
const MAX_PENDING_CHARS = 1024 * 1024;

interface OutputStream {
  sender: WebContents;
  listen(): void;
  close(): void;
}

export function registerTerminalHandlers(ipcMain: IpcMain): void {
  const streams = new Map<string, OutputStream>();
  const owned = (sender: WebContents, id: string) => streams.get(id)?.sender === sender;

  ipcMain.handle(IPC_CHANNELS.TERMINAL_CREATE, async ({ sender }, sessionId: string) => {
    // A fast command can print and exit before create() returns to xterm. Hold
    // both events until that window has subscribed, then flush output first.
    let listening = false;
    let output = '';
    let exit: { reason?: string } | undefined;
    let timer: NodeJS.Timeout | undefined;

    function close() {
      clearTimeout(timer);
      streams.delete(id);
      sender.removeListener('destroyed', close);
      terminalService.closeTerminal(id);
    }
    function flush() {
      clearTimeout(timer);
      timer = undefined;
      if (sender.isDestroyed()) return close();
      if (output) sender.send(`${IPC_CHANNELS.TERMINAL_OUTPUT}:${id}`, output);
      output = '';
      if (exit) {
        sender.send(`${IPC_CHANNELS.TERMINAL_EXIT}:${id}`, exit.reason);
        close();
      }
    }
    const id = await terminalService.createTerminal(sessionId, {
      data(text) {
        output += text;
        if (!listening && output.length > MAX_PENDING_CHARS) {
          output = '\r\n[Output lost before terminal opened]\r\n' + output.slice(-MAX_PENDING_CHARS);
        }
        if (listening && !timer) timer = setTimeout(flush, FLUSH_INTERVAL_MS);
      },
      exit(reason) {
        exit = { reason };
        if (listening) flush();
      },
    });
    if (sender.isDestroyed()) {
      terminalService.closeTerminal(id);
      throw new Error('Terminal window closed.');
    }
    sender.once('destroyed', close);
    timer = setTimeout(close, 30_000); // Renderer disappeared before subscribing.
    streams.set(id, { sender, close, listen: () => { listening = true; flush(); } });
    return id;
  });

  ipcMain.on(IPC_CHANNELS.TERMINAL_LISTEN, ({ sender }, id: string) => {
    if (owned(sender, id)) streams.get(id)?.listen();
  });
  ipcMain.on(IPC_CHANNELS.TERMINAL_INPUT, ({ sender }, id: string, data: string) => {
    if (owned(sender, id)) terminalService.write(id, data);
  });
  ipcMain.on(IPC_CHANNELS.TERMINAL_RESIZE, ({ sender }, id: string, cols: number, rows: number) => {
    if (owned(sender, id)) terminalService.resize(id, cols, rows);
  });
  ipcMain.on(IPC_CHANNELS.TERMINAL_CLOSE, ({ sender }, id: string) => {
    if (owned(sender, id)) streams.get(id)?.close();
  });
}

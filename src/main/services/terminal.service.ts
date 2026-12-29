import { v4 as uuid } from 'uuid';
import { CachedStore } from '../cached-store';
import { getSessionStoreName } from '../store-names';
import { hostFor, type HostProcess } from './hosts/workspace-host';
import type { Session } from '../../shared/types';

interface Terminal {
  sessionId: string;
  process: HostProcess;
}

interface TerminalEvents {
  data(text: string): void;
  exit(reason?: string): void;
}

export class TerminalService {
  private terminals = new Map<string, Terminal>();
  private store = new CachedStore({ name: getSessionStoreName() });

  async createTerminal(sessionId: string, events?: TerminalEvents): Promise<string> {
    const session = (this.store.get(`sessions.${sessionId}`) ||
      this.store.get(`discoveredSessions.${sessionId}`)) as Session | undefined;
    if (!session || session.id !== sessionId) throw new Error(`Session ${sessionId} not found`);
    const process = await hostFor(session).spawn(uuid());
    this.terminals.set(process.id, { sessionId, process });
    process.onData(data => events?.data(data));
    process.onExit(reason => {
      if (this.terminals.delete(process.id)) events?.exit(reason);
    });
    return process.id;
  }

  write(terminalId: string, data: string): void {
    // Renderer input can race the channel's close event by a frame.
    this.terminals.get(terminalId)?.process.write(data);
  }

  resize(terminalId: string, cols: number, rows: number): void {
    this.terminals.get(terminalId)?.process.resize(cols, rows);
  }

  closeTerminal(terminalId: string): void {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) return;
    this.terminals.delete(terminalId);
    terminal.process.close();
  }

  closeAllTerminalsForSession(sessionId: string): void {
    for (const [terminalId, terminal] of this.terminals) {
      if (terminal.sessionId === sessionId) this.closeTerminal(terminalId);
    }
  }
}

import { v4 as uuid } from 'uuid';
import { CachedStore } from '../cached-store';
import { getSessionStoreName } from '../store-names';
import { hostFor, type HostProcess } from './hosts/workspace-host';
import type { Session } from '../../shared/types';

interface Terminal {
  sessionId: string;
  process: HostProcess;
  outputListeners: Set<(data: string) => void>;
}

export class TerminalService {
  private terminals = new Map<string, Terminal>();
  private store = new CachedStore({ name: getSessionStoreName() });

  async createTerminal(sessionId: string): Promise<string> {
    const session = (this.store.get(`sessions.${sessionId}`) ||
      this.store.get(`discoveredSessions.${sessionId}`)) as Session | undefined;
    if (!session || session.id !== sessionId) throw new Error(`Session ${sessionId} not found`);
    const process = await hostFor(session).spawn(uuid());
    const terminal: Terminal = { sessionId, process, outputListeners: new Set() };
    this.terminals.set(process.id, terminal);
    process.onData(data => terminal.outputListeners.forEach(listener => listener(data)));
    process.onExit(() => this.terminals.delete(process.id));
    return process.id;
  }

  write(terminalId: string, data: string): void {
    // Renderer input can race the channel's close event by a frame.
    this.terminals.get(terminalId)?.process.write(data);
  }

  resize(terminalId: string, cols: number, rows: number): void {
    this.terminals.get(terminalId)?.process.resize(cols, rows);
  }

  onOutput(terminalId: string, callback: (data: string) => void): () => void {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) throw new Error(`Terminal ${terminalId} not found`);
    terminal.outputListeners.add(callback);
    return () => { terminal.outputListeners.delete(callback); };
  }

  closeTerminal(terminalId: string): void {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) return;
    terminal.process.close();
    this.terminals.delete(terminalId);
  }

  closeAllTerminalsForSession(sessionId: string): void {
    for (const [terminalId, terminal] of this.terminals) {
      if (terminal.sessionId === sessionId) this.closeTerminal(terminalId);
    }
  }
}

import * as fs from 'fs';
import * as pty from 'node-pty';
import type { Session, SSHConfig } from '../../../shared/types';
import { sshService } from '../ssh.service';
import type { HostProcess } from './workspace-host';

export function spawnLocalTerminal(session: Session, id: string, containerId?: string): HostProcess {
  const shell = process.platform === 'win32' ? 'powershell.exe' : process.env.SHELL || '/bin/zsh';
  const home = process.env.HOME || '/';
  const cwd = containerId ? home
    : [session.worktreePath, session.repoPath].find(dir => dir && fs.existsSync(dir)) || home;
  const child = pty.spawn(containerId ? 'docker' : shell,
    containerId ? ['exec', '-it', containerId, '/bin/bash'] : [], {
      name: 'xterm-256color', cols: 80, rows: 24, cwd,
      env: containerId ? process.env : { ...process.env, TERM: 'xterm-256color' },
    });
  return {
    id,
    onData: listener => { child.onData(listener); },
    onExit: listener => { child.onExit(() => listener()); },
    write: data => child.write(data),
    resize: (cols, rows) => child.resize(cols, rows),
    close: () => child.kill(),
  };
}

export async function spawnSshTerminal(sessionId: string, terminalId: string, sshConfig: SSHConfig): Promise<HostProcess> {
  // Never close the transport carrying a live agent turn when a terminal exits.
  const sshConnectionId = `${sessionId}:terminal:${terminalId}`;
  const channel = await sshService.createShell(sshConnectionId, sshConfig);
  let disposed = false;
  const disposeConnection = () => {
    if (disposed) return;
    disposed = true;
    sshService.disconnect(sshConnectionId);
  };
  channel.on('close', disposeConnection);
  return {
    id: terminalId,
    onData(listener) {
      const forward = (data: Buffer) => listener(data.toString());
      channel.on('data', forward);
      channel.stderr.on('data', forward);
      channel.on('error', (err: Error) => listener(`\r\n\x1b[31mSSH Error: ${err.message}\x1b[0m\r\n`));
    },
    onExit: listener => { channel.on('close', () => listener()); },
    write: data => { channel.write(data); },
    resize: (cols, rows) => sshService.resizeShell(channel, cols, rows),
    close() {
      try { channel.close(); }
      catch (error) { console.error('[Terminal] Error closing SSH channel:', error); }
      finally { disposeConnection(); }
    },
  };
}

import { type IpcMain } from 'electron';
import { designService } from '../services/design.service';
import { SessionService } from '../services/session.service';
import { sessionBackend } from '../../shared/utils/session-backend';
import { IPC_CHANNELS } from '../../shared/constants/channels';

const sessionService = new SessionService();

// Validate the host before looking up a cached workspace or starting the local daemon.
async function designSession(sessionId: string) {
  const session = await sessionService.getSession(sessionId);
  if (!session || session.id !== sessionId) throw new Error(`Unknown session: ${sessionId}`);
  if (sessionBackend(session) === 'agentrun') throw new Error('Design Mode is unavailable in AgentRun chats.');
  const cwd = session.sshConfig ? session.sshConfig.remoteWorkdir : session.worktreePath || session.repoPath;
  if (!cwd) throw new Error('Session has no working directory');
  const ssh = session.sshConfig ? { config: session.sshConfig, remoteWorkdir: cwd } : undefined;
  return { session, cwd, ssh };
}

export function registerDesignHandlers(ipcMain: IpcMain): void {
  // Daemon + workspace status for a session (used by the design panel on mount)
  ipcMain.handle(IPC_CHANNELS.DESIGN_GET_STATUS, async (_event, sessionId: string) => {
    await designSession(sessionId);
    return {
      installed: designService.isInstalled(),
      daemonUrl: designService.getDaemonUrl(),
      workspace: designService.getWorkspaceForSession(sessionId),
    };
  });

  // Start the daemon and create/attach the session's design workspace.
  // Used when the user opens the design panel manually without starting a run.
  ipcMain.handle(IPC_CHANNELS.DESIGN_ENSURE_WORKSPACE, async (_event, sessionId: string) => {
    const { session, cwd, ssh } = await designSession(sessionId);
    return designService.ensureDesignWorkspace(sessionId, cwd, session.name, ssh);
  });

  // Start DesignMode directly from an app surface such as voice. This is an
  // app action, not a coding-harness prompt, so it behaves the same regardless
  // of whether the active tab uses Claude, Codex, Cursor, Gemini, or OpenCode.
  ipcMain.handle(IPC_CHANNELS.DESIGN_START_RUN, async (event, sessionId: string, brief: string) => {
    const { session, cwd, ssh } = await designSession(sessionId);
    const activation = await designService.activateDesignMode({
      sessionId,
      sessionCwd: cwd,
      sessionName: session.name,
      ssh,
    }, brief);
    event.sender.send(IPC_CHANNELS.DESIGN_OPEN_PANEL, {
      sessionId,
      url: activation.conversationUrl,
      workspaceDir: activation.workspace.workspaceDir,
      takeover: true,
    });
    return {
      projectId: activation.workspace.projectId,
      conversationId: activation.conversationId,
      workspaceDir: activation.workspace.workspaceDir,
      panelUrl: activation.conversationUrl,
    };
  });

  // Manual "sync designs to remote now" (SSH sessions; no-op for local)
  ipcMain.handle(IPC_CHANNELS.DESIGN_PUSH_WORKSPACE, async (_event, sessionId: string) => {
    await designSession(sessionId);
    return { pushed: await designService.pushWorkspaceToRemote(sessionId) };
  });
}

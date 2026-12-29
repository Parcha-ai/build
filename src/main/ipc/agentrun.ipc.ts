import { IpcMain } from 'electron';
import { v4 as uuid } from 'uuid';
import { CachedStore } from '../cached-store';
import { getSessionStoreName } from '../store-names';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import type { AgentRunCreateSessionInput, AgentRunHistoryQuery, AgentRunServer, AgentRunSessionConfig, Session } from '../../shared/types';
import { agentRunServersService } from '../services/agentrun/agentrun-servers.service';
import { AgentRunHistory, type ExistingRun } from '../services/agentrun/agentrun-history';
import { agentRunService } from '../services/agentrun/agentrun.service';
import { getRecordedActivity, noteSessionActivity, setSessionArchived } from '../services/session-activity.service';
import { agentRunChatConfig } from '../../shared/utils/agentrun-chat';
import type { Project } from '../../shared/types/workspace';
import { agentRunMachineId, normalizeGitHubRepo } from '../../shared/utils/agentrun-project';
import { agentRunProjectAgents } from '../services/agentrun/agentrun-project-agent';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sessionStore: any = new CachedStore({ name: getSessionStoreName() });

export function registerAgentRunHandlers(ipcMain: IpcMain): void {
  const history = new AgentRunHistory(agentRunServersService, bindExistingRun);
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_LIST_RUNS, (_event, serverId: string, query?: AgentRunHistoryQuery) => history.list(serverId, query));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_OPEN_RUN, (_event, serverId: string, runId: string) => history.open(serverId, runId));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_LIST_SERVERS, () => agentRunServersService.list());
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_ADD_SERVER, (_event, data: { url: string; label?: string }) => agentRunServersService.add(data.url, data.label));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_REMOVE_SERVER, (_event, serverId: string) => agentRunServersService.remove(serverId));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_REFRESH_SERVER, (_event, serverId: string) => agentRunServersService.refresh(serverId));
  // The password crosses IPC once, goes straight to the server, and is never stored or logged.
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_SIGN_IN, (_event, data: { serverId: string; password: string }) => agentRunServersService.signIn(data.serverId, data.password));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_USE_API_KEY, (_event, data: { serverId: string; apiKey: string }) => agentRunServersService.useApiKey(data.serverId, data.apiKey));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_SIGN_OUT, (_event, serverId: string) => agentRunServersService.signOut(serverId));

  ipcMain.handle(IPC_CHANNELS.AGENTRUN_BILLING_CONFIRMED, (_event, input: AgentRunCreateSessionInput) => agentRunProjectAgents.billingConfirmed(input));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_CREATE_SESSION, (_event, input: AgentRunCreateSessionInput) => createAgentRunSession(input, undefined, _event.sender));
}

export async function createAgentRunSession(input: AgentRunCreateSessionInput, project?: Project, sender?: Electron.WebContents): Promise<Session> {
  const machineId = agentRunMachineId(input.serverId);
  if (project && (machineId !== project.machineId || !normalizeGitHubRepo(project.repo ?? ''))) {
    throw new Error('This project is not a GitHub repository on the selected AgentRun machine.');
  }
  if (input.clientTools?.includes('captain_status') && !project) throw new Error('Captain status requires a project.');
  const agentrunConfig = await agentRunProjectAgents.config({ ...input, repo: project?.repo ?? input.repo });
  const label = agentRunServersService.get(input.serverId)?.label ?? agentrunConfig.serverUrl;
  const session = newChat(agentrunConfig, input.name.trim() || `${input.harness} on ${label}`, project?.name ?? label, project?.id);
  if (agentrunConfig.clientTools) agentRunService.bindNewTools(session, sender);
  sessionStore.set(`sessions.${session.id}`, session);
  sessionStore.set(`sdkSessionMappings.${session.id}`, 'new');
  return session;
}

function newChat(agentrunConfig: AgentRunSessionConfig, name: string, projectName: string, projectId?: string): Session {
  return {
    id: uuid(), name, projectName, projectId,
    machineId: agentRunMachineId(agentrunConfig.serverId),
    repoPath: '',
    worktreePath: '',
    branch: '',
    agentrunConfig,
    status: 'running',
    ports: { web: 0, api: 0, debug: 0 },
    createdAt: new Date(),
    updatedAt: new Date(),
    setupScript: '',
    isDevMode: true,
  };
}

// Keep lookup and insert synchronous. Concurrent opens from different windows
// must observe the same binding, including after a crash between journal and store writes.
function bindExistingRun(server: AgentRunServer, run: ExistingRun): Session {
  const { config, title, lastActivity, createdAt } = run;
  let session: Session | undefined;
  for (const key of ['sessions', 'discoveredSessions']) {
    const saved: Record<string, Session> = sessionStore.get(key, {});
    session = Object.values(saved).find(candidate => {
      const existing = candidate?.agentrunConfig;
      return existing?.serverId === server.id &&
        (existing.runId ?? agentRunService.savedRunId(candidate.id)) === config.runId;
    });
    if (session) break;
  }
  if (session) {
    const existing = agentRunChatConfig(session);
    if (!existing || existing.serverUrl !== server.url || existing.agentId !== config.agentId) {
      throw new Error('The saved chat belongs to a different server or agent.');
    }
    session = { ...session, agentrunConfig: { ...existing, runId: config.runId }, status: 'running' };
  } else {
    session = newChat(config, title, server.label);
    if (createdAt) session.createdAt = new Date(createdAt);
    if (lastActivity) session.updatedAt = new Date(lastActivity);
    sessionStore.set(`sdkSessionMappings.${session.id}`, 'new');
  }
  session.tabHidden = false;
  // Promote discovered rows under their original ID so a discovery cache
  // refresh cannot discard the binding or restore the hidden tab flag.
  sessionStore.set(`sessions.${session.id}`, session);
  const archive = setSessionArchived(session.id, false);
  if (lastActivity) noteSessionActivity(session.id, lastActivity);
  sessionStore.flushToDisk();
  agentRunService.refreshHistory(session.id);
  return { ...session, ...archive, lastActivityAt: getRecordedActivity(session.id) };
}

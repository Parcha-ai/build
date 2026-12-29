import { IpcMain } from 'electron';
import { v4 as uuid } from 'uuid';
import { CachedStore } from '../cached-store';
import { getSessionStoreName } from '../store-names';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import type { AgentRunCreateSessionInput, Session } from '../../shared/types';
import { agentRunServersService } from '../services/agentrun/agentrun-servers.service';
import type { Project } from '../../shared/types/workspace';
import { agentRunMachineId, normalizeGitHubRepo } from '../../shared/utils/agentrun-project';
import { agentRunProjectAgents } from '../services/agentrun/agentrun-project-agent';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sessionStore: any = new CachedStore({ name: getSessionStoreName() });

export function registerAgentRunHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_LIST_SERVERS, () => agentRunServersService.list());
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_ADD_SERVER, (_event, data: { url: string; label?: string }) => agentRunServersService.add(data.url, data.label));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_REMOVE_SERVER, (_event, serverId: string) => agentRunServersService.remove(serverId));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_REFRESH_SERVER, (_event, serverId: string) => agentRunServersService.refresh(serverId));
  // The password crosses IPC once, goes straight to the server, and is never stored or logged.
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_SIGN_IN, (_event, data: { serverId: string; password: string }) => agentRunServersService.signIn(data.serverId, data.password));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_USE_API_KEY, (_event, data: { serverId: string; apiKey: string }) => agentRunServersService.useApiKey(data.serverId, data.apiKey));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_SIGN_OUT, (_event, serverId: string) => agentRunServersService.signOut(serverId));

  ipcMain.handle(IPC_CHANNELS.AGENTRUN_BILLING_CONFIRMED, (_event, input: AgentRunCreateSessionInput) => agentRunProjectAgents.billingConfirmed(input));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_CREATE_SESSION, (_event, input: AgentRunCreateSessionInput) => createAgentRunSession(input));
}

export async function createAgentRunSession(input: AgentRunCreateSessionInput, project?: Project): Promise<Session> {
  const machineId = agentRunMachineId(input.serverId);
  if (project && (machineId !== project.machineId || !normalizeGitHubRepo(project.repo ?? ''))) {
    throw new Error('This project is not a GitHub repository on the selected AgentRun machine.');
  }
  const agentrunConfig = await agentRunProjectAgents.config({ ...input, repo: project?.repo ?? input.repo });
  const label = agentRunServersService.get(input.serverId)?.label ?? agentrunConfig.serverUrl;
  const session: Session = {
    id: uuid(),
    name: input.name.trim() || `${input.harness} on ${label}`,
    machineId,
    projectId: project?.id,
    projectName: project?.name ?? label,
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
  sessionStore.set(`sessions.${session.id}`, session);
  sessionStore.set(`sdkSessionMappings.${session.id}`, 'new');
  return session;
}

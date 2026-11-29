import { IpcMain } from 'electron';
import { v4 as uuid } from 'uuid';
import { CachedStore } from '../cached-store';
import { getSessionStoreName } from '../store-names';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import type { AgentRunCreateSessionInput, AgentRunSessionConfig, Session } from '../../shared/types';
import { agentRunServersService } from '../services/agentrun/agentrun-servers.service';
import { APP_NAME } from '../../shared/constants/brand';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sessionStore: any = new CachedStore({ name: getSessionStoreName() });

const DEFAULT_INSTRUCTIONS = [
  `You are a software engineering agent started from ${APP_NAME}, a desktop IDE.`,
  'Work carefully, explain what you change, and keep answers concise.',
].join(' ');

export function registerAgentRunHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_LIST_SERVERS, () => agentRunServersService.list());
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_ADD_SERVER, (_event, data: { url: string; label?: string }) => agentRunServersService.add(data.url, data.label));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_REMOVE_SERVER, (_event, serverId: string) => agentRunServersService.remove(serverId));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_REFRESH_SERVER, (_event, serverId: string) => agentRunServersService.refresh(serverId));
  // The password crosses IPC once, goes straight to the server, and is never stored or logged.
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_SIGN_IN, (_event, data: { serverId: string; password: string }) => agentRunServersService.signIn(data.serverId, data.password));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_USE_API_KEY, (_event, data: { serverId: string; apiKey: string }) => agentRunServersService.useApiKey(data.serverId, data.apiKey));
  ipcMain.handle(IPC_CHANNELS.AGENTRUN_SIGN_OUT, (_event, serverId: string) => agentRunServersService.signOut(serverId));

  ipcMain.handle(IPC_CHANNELS.AGENTRUN_CREATE_SESSION, async (_event, input: AgentRunCreateSessionInput): Promise<Session> => {
    const server = agentRunServersService.get(input.serverId);
    if (!server) throw new Error(`That AgentRun server is no longer in ${APP_NAME}`);
    if (!agentRunServersService.credential(input.serverId)) throw new Error(`Sign in to ${server.label} first`);
    const client = agentRunServersService.client(input.serverId);
    const name = input.name.trim() || `${input.harness} on ${server.label}`;
    const definition: Record<string, unknown> = {
      name: name.slice(0, 120),
      description: `Created from ${APP_NAME}`,
      instructions: input.instructions?.trim() || DEFAULT_INSTRUCTIONS,
      harness: input.harness,
      ...(input.model ? { model: input.model } : {}),
      ...(input.box === 'runner' ? { place: { mode: 'runner' } } : input.box ? { place: { mode: 'sandbox', box: input.box } } : {}),
    };
    const agent = await client.createAgent(definition, `Created from ${APP_NAME}`);
    const agentId = agent.agent_id || agent.id;
    if (!agentId) throw new Error('AgentRun created the agent but returned no id');

    const sessionId = uuid();
    const agentrunConfig: AgentRunSessionConfig = {
      serverId: server.id,
      serverUrl: server.url,
      agentId,
      harness: input.harness,
      ...(input.model ? { model: input.model } : {}),
      ...(input.repo?.trim() ? { repo: input.repo.trim() } : {}),
    };
    const session: Session = {
      id: sessionId,
      name,
      projectName: server.label,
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
    sessionStore.set(`sessions.${sessionId}`, session);
    sessionStore.set(`sdkSessionMappings.${sessionId}`, 'new');
    console.log(`[AgentRun IPC] Created session ${sessionId} → agent ${agentId} on ${server.url}`);
    return session;
  });
}

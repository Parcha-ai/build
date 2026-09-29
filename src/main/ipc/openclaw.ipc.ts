import { IpcMain } from 'electron';
import { v4 as uuid } from 'uuid';
import { CachedStore } from '../cached-store';
import { getSessionStoreName } from '../store-names';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import type { Session, OpenClawConfig } from '../../shared/types';
import { openclawService } from '../services/openclaw.service';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sessionStore: any = new CachedStore({ name: getSessionStoreName() });

export function registerOpenClawHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(
    IPC_CHANNELS.OPENCLAW_CREATE_SESSION,
    async (
      _event,
      data: {
        name: string;
        openclawConfig: OpenClawConfig;
      }
    ) => {
      console.log('[OpenClaw IPC] Creating OpenClaw session:', data.name);

      try {
        const sessionId = uuid();

        await openclawService.verifyConnection(sessionId, data.openclawConfig);

        const session: Session = {
          id: sessionId,
          name: data.name || 'OpenClaw',
          projectName: data.name || 'OpenClaw',
          repoPath: '',
          worktreePath: '',
          branch: '',
          openclawConfig: data.openclawConfig,
          managedAgentRole: data.openclawConfig.provider === 'hermes' ? 'manager' : undefined,
          managedAgentLabel: data.openclawConfig.provider === 'hermes' ? 'Q' : undefined,
          remoteAgentProvider: data.openclawConfig.provider,
          status: 'running',
          ports: { web: 0, api: 0, debug: 0 },
          createdAt: new Date(),
          updatedAt: new Date(),
          setupScript: '',
          isDevMode: true,
        };

        // Persist to electron-store
        sessionStore.set(`sessions.${sessionId}`, session);
        // Mark as new so getMessages() won't search for old transcripts
        sessionStore.set(`sdkSessionMappings.${sessionId}`, 'new');

        console.log('[OpenClaw IPC] Session created:', sessionId);
        return session;
      } catch (error) {
        console.error('[OpenClaw IPC] Failed to create session:', error);
        throw error;
      }
    }
  );
}

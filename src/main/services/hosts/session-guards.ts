import type { Session } from '../../../shared/types';
import { sessionBackend } from '../../../shared/utils/session-backend';

export function requireForkSession(
  session: Session | null, id: string, action: 'Fork' | 'Rewind' | 'Fast Stack'
): asserts session is Session {
  if (!session || session.id !== id) throw new Error(`Session ${id} not found`);
  if (sessionBackend(session) === 'agentrun') {
    throw new Error(`${action} is not available for AgentRun chats.`);
  }
}

// Session metadata can change through generic IPC. Host assignment belongs to
// session creation, and only the AgentRun service owns the live run state.
const hostFields = [
  'agentrunConfig', 'machineId', 'backend', 'projectId', 'containerId', 'sshConfig', 'openclawConfig',
  'worktreePath', 'repoPath', 'nativeProjectPath', 'parentRepoPath', 'remoteProfileId',
  'remoteNativeSessionId', 'remoteHarness', 'remoteAgentProvider',
];

export function hasAgentRunMarker(session: Partial<Session>): boolean {
  return session.agentrunConfig !== undefined || session.machineId?.startsWith('agentrun:')
    || ('backend' in session && session.backend === 'agentrun');
}

export function checkSessionUpdate(session: Session, id: string, updates: Partial<Session>): void {
  if (session.id !== id) throw new Error('Chat not found.');
  if (!hasAgentRunMarker(session) && !hasAgentRunMarker(updates)) return;
  if ('setupScript' in updates) throw new Error('Setup scripts are not available for AgentRun chats.');
  // Presence matters. An explicit undefined would erase the stored marker.
  if (hostFields.some(field => field in updates)) {
    throw new Error('A session update cannot change the host of an AgentRun chat.');
  }
}

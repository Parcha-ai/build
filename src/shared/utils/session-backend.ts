import type { Session } from '../types';

export type SessionBackend = 'local' | 'docker' | 'ssh' | 'agentrun';
export type WorkspaceFeature = 'terminal' | 'files' | 'git';

const UNKNOWN = 'Build cannot identify the machine for this chat. Workspace access is disabled.';
const present = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

// Persisted sessions predate machine IDs. Never infer a local host just because
// a remote config is missing, malformed or accompanied by a local-looking path.
export function sessionBackend(session: Session): SessionBackend {
  if (!session || !present(session.id) || session.openclawConfig !== undefined) throw new Error(UNKNOWN);
  const { agentrunConfig, sshConfig, containerId, machineId } = session;
  const markers = [agentrunConfig, sshConfig, containerId].filter(value => value !== undefined);
  if (markers.length > 1) throw new Error(UNKNOWN);

  let kind: SessionBackend;
  if (agentrunConfig !== undefined) {
    if (!agentrunConfig || !present(agentrunConfig.serverId)) throw new Error(UNKNOWN);
    kind = 'agentrun';
  } else if (sshConfig !== undefined) {
    if (!sshConfig || !present(sshConfig.host)) throw new Error(UNKNOWN);
    if (machineId && sshConfig.machineId && machineId !== sshConfig.machineId) throw new Error(UNKNOWN);
    if (machineId?.startsWith('agentrun:')) throw new Error(UNKNOWN);
    kind = 'ssh';
  } else {
    if ((machineId !== undefined && machineId !== 'local') || session.remoteProfileId ||
        session.remoteNativeSessionId || session.remoteHarness || session.remoteAgentProvider) throw new Error(UNKNOWN);
    if (containerId !== undefined && !present(containerId)) throw new Error(UNKNOWN);
    if (!present(session.worktreePath) && !present(session.repoPath)) throw new Error(UNKNOWN);
    kind = containerId ? 'docker' : 'local';
  }
  // Also reject stale or newer records with an explicit, incompatible backend.
  if ('backend' in session && session.backend !== kind) throw new Error(UNKNOWN);
  if (machineId === 'local' && (kind === 'ssh' || kind === 'agentrun')) throw new Error(UNKNOWN);
  return kind;
}

// Git panel actions. SSH can report its current branch only. The local
// panel retains its existing commit-all semantics and network operations.
export function gitCapabilities(session: Session) {
  const none = { history: false, branches: false, changes: false, sync: false, ownerSync: false, stage: false, createBranch: false };
  try {
    const kind = sessionBackend(session);
    if (kind === 'ssh' || (kind === 'agentrun' && !session.agentrunConfig?.runId)) return none;
    const sandbox = kind === 'agentrun';
    return { history: true, branches: true, changes: true, sync: !sandbox, ownerSync: sandbox, stage: sandbox, createBranch: sandbox };
  } catch {
    return none;
  }
}

export function workspaceUnavailableMessage(session: Session, feature: WorkspaceFeature): string | undefined {
  try {
    if (sessionBackend(session) !== 'agentrun') return undefined;
  } catch {
    return UNKNOWN;
  }
  return agentRunUnavailableMessage(session, feature);
}

export function agentRunUnavailableMessage(session: Session, feature: WorkspaceFeature): string {
  let server = 'an AgentRun server';
  try {
    // Do not reflect credentials, query strings or paths in errors.
    server = new URL(session.agentrunConfig?.serverUrl || '').host || server;
  } catch { /* Old or incomplete record. */ }
  const subject = { terminal: 'terminal is', files: 'files are', git: 'Git integration is' }[feature];
  return `This chat runs on ${server}. Its ${subject} not available yet.`;
}

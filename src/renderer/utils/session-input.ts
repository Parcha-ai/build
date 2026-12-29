import type { Session } from '../../shared/types';

export function agentRunPlaceholder(running: boolean, canSteer?: boolean): string {
  if (running && canSteer === false) return 'Queue a message for the next turn…';
  if (running && canSteer) return 'Steer the current turn…';
  return 'Message AgentRun…';
}

export function canSendMessageToSession(session: Session): boolean {
  if (session.status === 'running' || session.status === 'stopped') return true;
  if (session.status === 'error') {
    return Boolean(session.worktreePath || session.repoPath || session.sshConfig || session.openclawConfig);
  }

  return false;
}

import type { Session } from '../../shared/types';
import { agentRunChatConfig } from '../../shared/utils/agentrun-chat';

/** An invalid remote record must never open the native composer. */
export function agentRunInput(session: Session | undefined) {
  try {
    return { config: agentRunChatConfig(session), error: undefined };
  } catch (error) {
    return { config: undefined, error: error instanceof Error ? error.message : 'This AgentRun chat is unavailable.' };
  }
}

/** Clear a submitted draft only after main validates and journals it. */
export async function admitAgentRunDraft(submit: () => Promise<void>, onAccepted: () => void): Promise<boolean> {
  try {
    await submit();
  } catch {
    return false; // The session store displays the rejection.
  }
  onAccepted();
  return true;
}

export function agentRunPlaceholder(running: boolean, canSteer?: boolean): string {
  if (running && canSteer === false) return 'Queue a message for the next turn…';
  if (running && canSteer) return 'Steer the current turn…';
  return 'Message AgentRun…';
}

export function showComposerAction(id: string, nativeComposer: boolean): boolean {
  return nativeComposer || id === 'continue';
}

/** GStack IPC has no session parameter. Recheck the live composer before every call. */
export function composerGStack(sessionId: string, currentSession: () => Session | undefined) {
  const allowed = () => {
    const session = currentSession();
    if (!session || session.id !== sessionId) return false;
    const { config, error } = agentRunInput(session);
    return !config && !error;
  };
  return {
    isInstalled: async () => allowed() && window.electronAPI.gstack.isInstalled(),
    getModes: async () => allowed() ? window.electronAPI.gstack.getModes() : [],
    install: async () => allowed() ? window.electronAPI.gstack.install() : { success: false },
  };
}

export function canSendMessageToSession(session: Session): boolean {
  if (session.status === 'running' || session.status === 'stopped') return true;
  if (session.status === 'error') {
    return Boolean(session.worktreePath || session.repoPath || session.sshConfig || session.agentrunConfig || session.openclawConfig);
  }

  return false;
}

import type { AgentRunSessionConfig, Session } from '../types';
import { sessionBackend } from './session-backend';

/** Validate AgentRun records without changing routing for legacy native chats such as OpenClaw. */
export function agentRunChatConfig(session: Session | undefined | null): AgentRunSessionConfig | undefined {
  if (!session) return;
  if (session.agentrunConfig === undefined && !session.machineId?.startsWith('agentrun:')
      && !('backend' in session && session.backend === 'agentrun')) return;
  if (sessionBackend(session) === 'agentrun') return session.agentrunConfig;
  throw new Error('Build cannot identify the AgentRun server for this chat.');
}

/** These commands control a local Claude process. Other slash text goes to the run unchanged. */
export function checkAgentRunCommand(text: string): void {
  if (/^\s*\/btw(?:\s|$)/i.test(text)) throw new Error('/btw is not supported in AgentRun chats.');
  if (/^\s*\/(?:rc|remote-control)(?:\s|$)/i.test(text)) throw new Error('Phone control is not supported in AgentRun chats.');
}

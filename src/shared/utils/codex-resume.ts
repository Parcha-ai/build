import { APP_NAME } from '../constants/brand';
/**
 * What to do when Codex refuses to resume a chat's thread.
 *
 * "already has an active writer" means another Codex client (the ChatGPT /
 * Codex app on that machine, or a turn still finishing) holds the thread. That
 * is temporary; starting a fresh thread instead forks the chat, so wait and
 * retry, then fail loudly. A chat imported from Codex is never moved to a new
 * thread: that thread is the one AJ tracks in ChatGPT.
 */
export const CODEX_BUSY_RETRY_MS = 15_000;
export const CODEX_BUSY_MAX_RETRIES = 8; // ~2 minutes

export type CodexResumeFailureAction = 'retry' | 'fail' | 'start-fresh';

export function isCodexThreadBusy(message: string): boolean {
  return /active writer|already (?:running|in use)|is busy|locked/i.test(message);
}

export function isCodexThreadMissing(message: string): boolean {
  return /not found|no such|does not exist|unknown thread|no rollout|missing rollout/i.test(message);
}

export function codexResumeFailureAction(message: string, attempt: number, importedThread: boolean): CodexResumeFailureAction {
  if (isCodexThreadBusy(message)) return attempt < CODEX_BUSY_MAX_RETRIES ? 'retry' : 'fail';
  // A chat imported from Codex must stay on its own thread, whatever the error.
  if (importedThread) return 'fail';
  // Build's own threads keep the old fallback for anything but a busy thread.
  return 'start-fresh';
}

export function codexBusyThreadMessage(message: string): string {
  return isCodexThreadBusy(message)
    ? `This chat is busy in another Codex client (likely open and running in ChatGPT/Codex on that machine), so ${APP_NAME} could not write to it. `
      + `${APP_NAME} will not fork it into a new chat. Send again once its turn there has finished.`
    : `Codex could not resume this chat's thread: ${message}. ${APP_NAME} will not fork it into a new chat.`;
}

/** A chat imported from Codex that an older Build forked into a new thread. */
export interface CodexForkRepair {
  forkThreadId: string;
  /** The fork now carries the chat's name in ChatGPT/Codex. */
  renamed: boolean;
  /** The chat's own thread has been sent what happened in the fork. */
  caughtUp: boolean;
}

/** Name for a leftover fork so it reads as an offshoot of the chat, not a new one. */
export function codexForkName(chatName: string | undefined): string {
  const name = (chatName || '').trim() || 'Untitled chat';
  return `${name} (old Build fork)`;
}

/**
 * True when an app-server notification announces a thread other than the chat's
 * own (a delegated agent's). `thread/started` names its thread in
 * `params.thread.id`, not `params.threadId`, so the usual root filter misses it.
 */
export function isOtherThreadStart(
  method: string | undefined,
  params: Record<string, unknown> | undefined,
  activeThreadId: string | undefined,
): boolean {
  if (method !== 'thread/started') return false;
  const thread = params?.thread as Record<string, unknown> | undefined;
  return typeof thread?.id === 'string' && thread.id !== activeThreadId;
}

/**
 * A chat imported from Codex is back on its own thread after writing elsewhere.
 * Only a thread where one of the chat's turns actually ran holds work the Codex
 * thread missed; any other recorded id (a delegated agent's) needs no catch-up.
 */
export function strayThreadNeedsCatchUp(strayThreadId: string | undefined, lastTurnThreadId: string | undefined): boolean {
  return Boolean(strayThreadId) && strayThreadId === lastTurnThreadId;
}

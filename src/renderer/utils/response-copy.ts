import type { ChatMessage } from '../../shared/types';
import { getRenderedBlockText } from '../../shared/utils/message-rendering';

/** The text a reader sees for one assistant message (same rule MessageBubble renders). */
export function assistantMessageText(message: Pick<ChatMessage, 'content' | 'contentBlocks'>): string {
  const blockText = getRenderedBlockText(message.contentBlocks);
  return (blockText.trim() ? blockText : (message.content || '')).trim();
}

/**
 * One agent response = every assistant message between two user messages.
 * Returns, for the last assistant message with text in each response, the
 * whole response's text, so the copy button sits at the end of the response
 * and copies all of it (not just the final fragment after tool calls).
 * While the agent is still answering (`inProgress`), the trailing response
 * is unfinished, so it gets no button yet.
 */
export function getResponseCopyTargets(
  messages: ReadonlyArray<Pick<ChatMessage, 'id' | 'role' | 'content' | 'contentBlocks'>>,
  options: { inProgress?: boolean } = {},
): Map<string, string> {
  const targets = new Map<string, string>();
  let parts: string[] = [];
  let lastId: string | null = null;
  const flush = () => {
    if (lastId && parts.length) targets.set(lastId, parts.join('\n\n'));
    parts = [];
    lastId = null;
  };
  for (const message of messages) {
    if (message.role === 'user') {
      flush();
      continue;
    }
    if (message.role !== 'assistant') continue;
    const text = assistantMessageText(message);
    if (!text) continue;
    parts.push(text);
    lastId = message.id;
  }
  if (!options.inProgress) flush();
  return targets;
}

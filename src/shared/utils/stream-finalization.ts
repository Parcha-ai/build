import type { ChatMessage, ContentBlock, ToolCall } from '../types';
import { stripTransientStatusLines, withFallbackHarness } from './message-recovery';

interface BuildCompletedStreamMessageOptions {
  message?: ChatMessage;
  content: string;
  toolCalls?: ToolCall[];
  contentBlocks?: ContentBlock[];
  model?: string | null;
  resolvedModel?: string | null;
  fallbackId?: string;
  timestamp?: Date;
}

function hasObjectKeys(value: Record<string, unknown> | undefined): boolean {
  return !!value && Object.keys(value).length > 0;
}

function mergeToolCall(existing: ToolCall, incoming: ToolCall): ToolCall {
  return {
    ...existing,
    ...incoming,
    input: hasObjectKeys(incoming.input) ? incoming.input : existing.input,
    result: incoming.result ?? existing.result,
    error: incoming.error ?? existing.error,
    startedAt: incoming.startedAt ?? existing.startedAt,
    completedAt: incoming.completedAt ?? existing.completedAt,
    agentId: incoming.agentId ?? existing.agentId,
  };
}

function mergeToolCalls(accumulated: ToolCall[] = [], fromMessage: ToolCall[] = []): ToolCall[] | undefined {
  const merged: ToolCall[] = [];
  const indexById = new Map<string, number>();

  for (const toolCall of [...accumulated, ...fromMessage]) {
    const existingIndex = indexById.get(toolCall.id);
    if (existingIndex === undefined) {
      indexById.set(toolCall.id, merged.length);
      merged.push(toolCall);
      continue;
    }

    merged[existingIndex] = mergeToolCall(merged[existingIndex], toolCall);
  }

  return merged.length > 0 ? merged : undefined;
}

function contentBlockKey(block: ContentBlock): string {
  if (block.type === 'tool_use') {
    return `tool:${block.toolCallId || ''}:${block.agentId || ''}`;
  }

  // The renderer's live copy keeps a trailing newline the harness streamed
  // ("…fix it.\n") while main's finalized copy is trimmed. Keying on the raw
  // text kept both, so the answer rendered twice in one message.
  return `text:${(block.text || '').trim()}:${block.agentId || ''}`;
}

function mergeContentBlocks(accumulated: ContentBlock[] = [], fromMessage: ContentBlock[] = []): ContentBlock[] | undefined {
  const merged: ContentBlock[] = [];
  const seen = new Set<string>();

  for (const block of [...accumulated, ...fromMessage]) {
    const key = contentBlockKey(block);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(block);
  }

  return merged.length > 0 ? merged : undefined;
}

function selectCompletedContent(messageContent = '', streamedContent = ''): string {
  const selected = (() => {
    if (!messageContent) return streamedContent;
    if (!streamedContent) return messageContent;
    if (messageContent === streamedContent) return messageContent;
    if (messageContent.includes(streamedContent)) return messageContent;
    if (streamedContent.includes(messageContent)) return streamedContent;
    return streamedContent.length > messageContent.length ? streamedContent : messageContent;
  })();

  return stripTransientStatusLines(selected);
}

function hasToolActivity(toolCalls?: ToolCall[], contentBlocks?: ContentBlock[]): boolean {
  return !!toolCalls?.length || !!contentBlocks?.some((block) => block.type === 'tool_use');
}

function stripTransientStatusBlocks(contentBlocks?: ContentBlock[]): ContentBlock[] | undefined {
  const stripped = (contentBlocks || [])
    .map((block) => block.type === 'text'
      ? { ...block, text: stripTransientStatusLines(block.text) }
      : block
    )
    .filter((block) => block.type !== 'text' || Boolean(block.text?.trim()));

  return stripped.length > 0 ? stripped : undefined;
}

export function buildCompletedStreamMessage({
  message,
  content,
  toolCalls = [],
  contentBlocks = [],
  model,
  resolvedModel,
  fallbackId,
  timestamp,
}: BuildCompletedStreamMessageOptions): ChatMessage {
  const finalToolCalls = mergeToolCalls(toolCalls, message?.toolCalls);
  const finalContentBlocks = stripTransientStatusBlocks(mergeContentBlocks(contentBlocks, message?.contentBlocks));
  const selectedContent = selectCompletedContent(message?.content, content);
  const finalContent = selectedContent.trim() || !hasToolActivity(finalToolCalls, finalContentBlocks)
    ? selectedContent
    : 'The agent stopped after tool activity without returning a final text response. The last tool result is shown above.';
  const contentBlocksWithFallback = finalContent === selectedContent
    ? finalContentBlocks
    : mergeContentBlocks(finalContentBlocks, [{ type: 'text', text: finalContent }]);
  const finalMessage = message ? {
    ...message,
    content: finalContent,
    toolCalls: finalToolCalls,
    contentBlocks: contentBlocksWithFallback,
  } : {
    id: fallbackId || Date.now().toString(),
    role: 'assistant' as const,
    content: finalContent,
    timestamp: timestamp || new Date(),
    toolCalls: finalToolCalls,
    contentBlocks: contentBlocksWithFallback,
  };

  return withFallbackHarness(finalMessage, model, resolvedModel);
}

/**
 * Output that was already finalized as its own assistant message because the
 * user steered the running turn. Harnesses (Codex, Antigravity) still report
 * the whole turn in `message_complete`, so this is what to subtract from it.
 */
export interface StreamSegmentCut {
  /** Streamed text of every segment cut so far, concatenated in order. */
  content: string;
  /** Ids of tool calls that belong to an earlier segment. */
  toolCallIds: string[];
  /** Trimmed text blocks that belong to an earlier segment. */
  textBlocks: string[];
}

export function emptyStreamSegmentCut(): StreamSegmentCut {
  return { content: '', toolCallIds: [], textBlocks: [] };
}

export function appendStreamSegmentCut(cut: StreamSegmentCut, segment: {
  content: string;
  toolCalls?: ToolCall[];
  contentBlocks?: ContentBlock[];
}): StreamSegmentCut {
  const textBlocks = (segment.contentBlocks || [])
    .filter((block) => block.type === 'text' && block.text?.trim())
    .map((block) => (block.text || '').trim());
  return {
    content: cut.content + segment.content,
    toolCallIds: [...cut.toolCallIds, ...(segment.toolCalls || []).map((toolCall) => toolCall.id)],
    textBlocks: [...cut.textBlocks, ...textBlocks],
  };
}

function removeSegmentedContent(content: string, cutContent: string): string {
  if (!content || !cutContent) return content;
  if (content.startsWith(cutContent)) return content.slice(cutContent.length);
  const trimmedCut = cutContent.trim();
  if (!trimmedCut) return content;
  const trimmedContent = content.trimStart();
  if (trimmedContent.startsWith(trimmedCut)) return trimmedContent.slice(trimmedCut.length);
  const index = content.indexOf(trimmedCut);
  if (index >= 0) return content.slice(0, index) + content.slice(index + trimmedCut.length);
  return content;
}

/**
 * Remove output that already went out as an earlier steer segment from the
 * harness's end-of-turn message, so the final assistant message only holds what
 * was produced after the last steer.
 */
export function stripSegmentedOutput(message: ChatMessage | undefined, cut: StreamSegmentCut): ChatMessage | undefined {
  if (!message) return message;
  if (!cut.content && cut.toolCallIds.length === 0 && cut.textBlocks.length === 0) return message;
  const cutToolIds = new Set(cut.toolCallIds);
  const cutText = new Set(cut.textBlocks);
  const toolCalls = message.toolCalls?.filter((toolCall) => !cutToolIds.has(toolCall.id));
  const contentBlocks = message.contentBlocks?.filter((block) => block.type === 'tool_use'
    ? !cutToolIds.has(block.toolCallId || '')
    : !cutText.has((block.text || '').trim()));
  return {
    ...message,
    content: removeSegmentedContent(message.content || '', cut.content),
    toolCalls: toolCalls?.length ? toolCalls : undefined,
    contentBlocks: contentBlocks?.length ? contentBlocks : undefined,
  };
}

/**
 * The output streamed before a steer, as its own assistant message. Unlike a
 * completed turn it may legitimately be tools-only, so no fallback text.
 */
export function buildStreamSegmentMessage({
  id,
  content,
  toolCalls = [],
  contentBlocks = [],
  model,
  resolvedModel,
  timestamp,
}: {
  id: string;
  content: string;
  toolCalls?: ToolCall[];
  contentBlocks?: ContentBlock[];
  model?: string | null;
  resolvedModel?: string | null;
  timestamp?: Date;
}): ChatMessage {
  return withFallbackHarness({
    id,
    role: 'assistant',
    content: stripTransientStatusLines(content),
    timestamp: timestamp || new Date(),
    toolCalls: mergeToolCalls(toolCalls),
    contentBlocks: stripTransientStatusBlocks(mergeContentBlocks(contentBlocks)),
  }, model, resolvedModel);
}

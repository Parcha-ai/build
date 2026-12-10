import type { ChatMessage, ContentBlock, ToolCall } from '../types';
import { isTranscriptVisibleToolCall } from './tool-call-transformer';

export interface MessageRenderArtifacts {
  toolCalls: ToolCall[];
  renderedToolCallIds: Set<string>;
  unrenderedToolCalls: ToolCall[];
  unrenderedMessageContent: string;
  isToolOnlyMessage: boolean;
  toolOnlySummary: string;
}

export function getRenderedBlockText(blocks?: ContentBlock[]): string {
  return (blocks || [])
    .filter((block) => block.type === 'text' && block.text)
    .map((block) => block.text || '')
    .join('');
}

export function getUnrenderedMessageContent(content: string | undefined, blocks?: ContentBlock[]): string {
  const rawContent = content || '';
  if (!rawContent.trim()) return '';

  const renderedBlockText = getRenderedBlockText(blocks);
  if (!renderedBlockText.trim()) return rawContent;
  if (renderedBlockText === rawContent || renderedBlockText.includes(rawContent)) return '';
  // Blocks are joined with nothing between them, while a harness's saved content may separate
  // the same pieces with blank lines (Codex's history does): the same text, already shown.
  const squash = (text: string) => text.replace(/\s+/g, '');
  if (squash(renderedBlockText).includes(squash(rawContent))) return '';

  if (rawContent.includes(renderedBlockText)) {
    return rawContent.replace(renderedBlockText, '').trim();
  }

  return rawContent;
}

export function buildMissingToolCall(toolCallId: string, agentId?: string): ToolCall {
  return {
    id: toolCallId,
    name: 'Tool',
    input: {
      toolCallId,
      note: 'Tool call metadata was not available in the transcript.',
    },
    status: 'completed',
    agentId,
  };
}

export function getMessageRenderArtifacts(message: ChatMessage, streamingToolCalls?: ToolCall[]): MessageRenderArtifacts {
  const allToolCalls = streamingToolCalls || (Array.isArray(message.toolCalls) ? message.toolCalls : []);
  const toolCalls = allToolCalls.filter(isTranscriptVisibleToolCall);
  const visibleToolCallIds = new Set(toolCalls.map((toolCall) => toolCall.id));
  const allToolCallIds = new Set(allToolCalls.map((toolCall) => toolCall.id));
  const renderedToolCallIds = new Set(
    (message.contentBlocks || [])
      .filter((block) => block.type === 'tool_use' && block.toolCallId)
      .filter((block) => visibleToolCallIds.has(block.toolCallId as string) || !allToolCallIds.has(block.toolCallId as string))
      .map((block) => block.toolCallId as string),
  );
  const unrenderedToolCalls = message.contentBlocks && message.contentBlocks.length > 0
    ? toolCalls.filter((toolCall) => !renderedToolCallIds.has(toolCall.id))
    : [];
  const unrenderedMessageContent = getUnrenderedMessageContent(message.content, message.contentBlocks);
  const renderedText = getRenderedBlockText(message.contentBlocks);
  const renderedToolCallCount = Math.max(toolCalls.length, renderedToolCallIds.size);
  const isToolOnlyMessage = !message.content?.trim() && !renderedText.trim() && renderedToolCallCount > 0;
  const toolOnlySummary = isToolOnlyMessage
    ? `Completed ${renderedToolCallCount} tool call${renderedToolCallCount === 1 ? '' : 's'} without a final text response.`
    : '';

  return {
    toolCalls,
    renderedToolCallIds,
    unrenderedToolCalls,
    unrenderedMessageContent,
    isToolOnlyMessage,
    toolOnlySummary,
  };
}

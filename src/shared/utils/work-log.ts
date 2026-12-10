import type { ContentBlock, ToolCall } from '../types';

/**
 * Where a finished assistant message's final answer starts, as Codex's app shows a turn:
 * the progress remarks and tool calls before it fold into one collapsed "Worked for …" row,
 * and only the text after the last tool call stays visible. Returns -1 when there is
 * nothing to fold: no tool calls, no remarks before the last one, or no answer after it.
 */
export function finalAnswerStart(blocks: ContentBlock[] | undefined): number {
  if (!blocks?.length) return -1;
  let lastTool = -1;
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i].type === 'tool_use') { lastTool = i; break; }
  }
  if (lastTool < 0) return -1;
  const hasText = (block: ContentBlock) => block.type === 'text' && Boolean(block.text?.trim());
  const answerAfter = blocks.slice(lastTool + 1).some(hasText);
  const remarksBefore = blocks.slice(0, lastTool).some(hasText);
  return answerAfter && remarksBefore ? lastTool + 1 : -1;
}

/** "4m 12s" from the first tool call's start to the last one's end, or undefined when unknown. */
export function workDuration(toolCalls: ToolCall[]): string | undefined {
  const times = (value: Date | string | number | undefined) => {
    if (value === undefined || value === null) return undefined;
    const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
    return Number.isFinite(ms) ? ms : undefined;
  };
  const starts = toolCalls.map((call) => times(call.startedAt)).filter((ms): ms is number => ms !== undefined);
  const ends = toolCalls.map((call) => times(call.completedAt) ?? times(call.startedAt)).filter((ms): ms is number => ms !== undefined);
  if (!starts.length || !ends.length) return undefined;
  const seconds = Math.round((Math.max(...ends) - Math.min(...starts)) / 1000);
  if (seconds < 1) return undefined;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

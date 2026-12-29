import type { ChatMessage, ToolCall } from '../../../shared/types';
import type { AgentRunTimelinePage, AgentRunTimelineRow } from './agentrun-client';

export interface Timeline {
  runId: string;
  rows: AgentRunTimelineRow[];
  cursor: number;
  status: string;
  state: string;
  final: boolean;
}

/** A cursor indexes changes, including rewrites of rows with much older seqs. */
export function applyPage(previous: Timeline | undefined, page: AgentRunTimelinePage): Timeline {
  if (previous && previous.runId !== page.run_id) throw new Error('AgentRun returned a different run.');
  if (previous && !page.reset && page.next_after < previous.cursor) return previous;
  const rows = new Map((page.reset ? [] : previous?.rows ?? []).map(row => [row.id, row]));
  for (const row of page.rows) rows.set(row.id, row);
  for (const id of page.drop) rows.delete(id);
  return {
    runId: page.run_id,
    rows: [...rows.values()].sort((a, b) => a.seq - b.seq),
    cursor: page.next_after,
    status: page.status,
    state: page.state,
    final: page.final && !page.has_more,
  };
}

function parseInput(row: AgentRunTimelineRow): Record<string, unknown> {
  if (row.tool_input) return row.tool_input;
  const preview = row.tool_input_preview;
  if (!preview) return {};
  try {
    const parsed = JSON.parse(preview);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* A truncated preview is still useful. */ }
  return { input: preview };
}

function rowDate(row: AgentRunTimelineRow): Date {
  return new Date(row.timestamp ?? row.created_at ?? 0);
}

/** Reproject whole rows. Redactions, drops and corrected tool results must replace earlier content. */
export function timelineMessages(timeline?: Timeline): ChatMessage[] {
  if (!timeline) return [];
  const messages: ChatMessage[] = [];
  const results = new Map<string, AgentRunTimelineRow>();
  const uses = new Set<string>();
  for (const row of timeline.rows) {
    if (!row.tool_use_id) continue;
    if (row.kind === 'tool_result') results.set(row.tool_use_id, row);
    if (row.kind === 'tool_use') uses.add(row.tool_use_id);
  }
  for (const row of timeline.rows) {
    const message: ChatMessage = {
      id: `agentrun:${timeline.runId}:${row.id}`,
      role: row.kind === 'user_message' ? 'user' : 'assistant',
      content: row.text ?? row.summary ?? '',
      timestamp: rowDate(row),
      harness: 'custom',
      interrupted: row.interrupted,
    };
    switch (row.kind) {
      case 'tool_result':
      case 'tool_use': {
        const id = row.tool_use_id || row.id;
        if (row.kind === 'tool_result' && uses.has(id)) continue;
        const result = row.kind === 'tool_result' ? row : results.get(id);
        const failed = result?.tool_status === 'failed' || result?.interrupted;
        const output = result?.tool_result_text ?? result?.tool_result_preview ?? result?.summary;
        const call: ToolCall = {
          id, name: row.tool_name || result?.tool_name || 'tool',
          input: parseInput(row), agentId: row.parent_tool_use_id,
          status: !result ? 'running' : failed ? 'error' : 'completed',
          result: output, error: failed ? output || 'Tool failed' : undefined,
          startedAt: rowDate(row), completedAt: result && rowDate(result),
        };
        message.content = '';
        message.toolCalls = [call];
        message.contentBlocks = [{ type: 'tool_use', toolCallId: id, agentId: call.agentId }];
        message.interrupted = result?.interrupted;
        break;
      }
      case 'error':
      case 'waiting':
        message.role = 'system';
        break;
      case 'thinking':
        message.metadata = { thinking: message.content };
        message.content = `Thinking\n\n${message.content}`;
        break;
      case 'user_message':
      case 'text_block':
      case 'final_answer':
        break;
      default:
        // Keep status, usage and control rows in the checkpoint, outside chat bubbles.
        continue;
    }
    messages.push(message);
  }
  return messages;
}

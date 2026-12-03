/**
 * Turns AgentRun timeline pages into Build's chat stream events.
 *
 * AgentRun sends whole rows, not token deltas. Text and thinking stream as one
 * "live" row per conversation (`<conv>:live:text_block`) that is re-sent whole as
 * it grows and dropped once the committed row (`text_block`, or `final_answer`
 * for a turn's last text) lands. Build wants deltas, so this keeps what it has
 * already emitted and only ever emits the new suffix.
 */
import type { ToolCall } from '../../../shared/types';
import type { AgentRunTimelinePage, AgentRunTimelineRow } from './agentrun-client';

export type AgentRunStreamEvent =
  | { type: 'text_delta'; content: string; agentId?: string }
  | { type: 'thinking_delta'; content: string }
  | { type: 'tool_use'; toolCall: ToolCall; agentId?: string }
  | { type: 'tool_result'; toolCall: ToolCall; agentId?: string };

type StreamKind = 'text' | 'thinking';

const LIVE_SUFFIX = /:live:(text_block|thinking)$/;

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

function parseInput(row: AgentRunTimelineRow): Record<string, unknown> {
  if (row.tool_input && typeof row.tool_input === 'object') return row.tool_input;
  const preview = row.tool_input_preview;
  if (!preview) return {};
  try {
    const parsed = JSON.parse(preview);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : { input: preview };
  } catch {
    return { input: preview };
  }
}

export class AgentRunTimelineMapper {
  /** Text already emitted for the stream now in progress, per kind. */
  private streaming: Record<StreamKind, string> = { text: '', thinking: '' };
  /** Committed rows already turned into events (rows can be re-sent when they change). */
  private committed = new Set<string>();
  private tools = new Map<string, ToolCall>();
  private finishedTools = new Set<string>();
  private lastEmitted: 'text' | 'tool' | null = null;
  /** Highest `seq` of a user message seen: the start of the turn in progress. */
  lastUserMessageSeq = -1;
  /** Spend so far, from usage rows and pages. */
  costUsd: number | undefined;
  /** Final answer of the turn, when the run settled one. */
  finalText = '';

  /** Mark rows that were on screen before this turn began, so they are never replayed. */
  primeSeen(rows: AgentRunTimelineRow[]): void {
    for (const row of rows) {
      if (!LIVE_SUFFIX.test(row.id)) this.committed.add(row.id);
      if (row.kind === 'user_message') this.lastUserMessageSeq = Math.max(this.lastUserMessageSeq, row.seq);
      if (row.kind === 'tool_result' && row.tool_use_id) this.finishedTools.add(row.tool_use_id);
    }
  }

  private emitStream(kind: StreamKind, full: string, out: AgentRunStreamEvent[], committed: boolean): void {
    const already = this.streaming[kind];
    let suffix: string;
    if (full.startsWith(already)) suffix = full.slice(already.length);
    else if (committed) suffix = full.slice(commonPrefixLength(already, full)); // redaction rewrote the live text
    else return; // a live snapshot that disagrees with what we showed: wait for the committed row
    if (kind === 'text' && !already && suffix && this.lastEmitted === 'text') suffix = `\n\n${suffix}`;
    this.streaming[kind] = committed ? '' : full;
    if (!suffix) return;
    if (kind === 'text') {
      out.push({ type: 'text_delta', content: suffix });
      this.lastEmitted = 'text';
    } else {
      out.push({ type: 'thinking_delta', content: suffix });
    }
  }

  map(page: AgentRunTimelinePage): AgentRunStreamEvent[] {
    const out: AgentRunStreamEvent[] = [];
    if (page.cost?.usd != null) this.costUsd = page.cost.usd;
    const rows = [...page.rows].sort((a, b) => a.seq - b.seq);
    for (const row of rows) {
      const live = LIVE_SUFFIX.exec(row.id);
      if (live) {
        const kind: StreamKind = live[1] === 'thinking' ? 'thinking' : 'text';
        if (row.text) this.emitStream(kind, row.text, out, false);
        continue;
      }
      if (row.kind === 'user_message') {
        this.lastUserMessageSeq = Math.max(this.lastUserMessageSeq, row.seq);
        this.committed.add(row.id);
        continue;
      }
      if (row.kind === 'usage') {
        if (row.usage?.so_far_usd != null) this.costUsd = row.usage.so_far_usd;
        continue;
      }
      if (row.kind === 'tool_use' && row.tool_use_id) {
        if (this.tools.has(row.tool_use_id) || this.finishedTools.has(row.tool_use_id)) continue;
        const toolCall: ToolCall = {
          id: row.tool_use_id,
          name: row.tool_name || 'tool',
          input: parseInput(row),
          status: 'running',
          startedAt: new Date(),
        };
        this.tools.set(row.tool_use_id, toolCall);
        this.streaming.text = '';
        out.push({ type: 'tool_use', toolCall: { ...toolCall }, ...(row.parent_tool_use_id ? { agentId: row.parent_tool_use_id } : {}) });
        this.lastEmitted = 'tool';
        continue;
      }
      if (row.kind === 'tool_result' && row.tool_use_id) {
        if (this.finishedTools.has(row.tool_use_id)) continue;
        this.finishedTools.add(row.tool_use_id);
        const known = this.tools.get(row.tool_use_id);
        const failed = row.tool_status === 'failed';
        const result = row.tool_result_text ?? row.tool_result_preview ?? '';
        const toolCall: ToolCall = {
          id: row.tool_use_id,
          name: known?.name || row.tool_name || 'tool',
          input: known?.input || parseInput(row),
          status: failed ? 'error' : 'completed',
          result,
          ...(failed ? { error: String(result || row.summary || 'Tool failed') } : {}),
          startedAt: known?.startedAt,
          completedAt: new Date(),
        };
        if (!known) out.push({ type: 'tool_use', toolCall: { ...toolCall, status: 'running', result: undefined } });
        out.push({ type: 'tool_result', toolCall, ...(row.parent_tool_use_id ? { agentId: row.parent_tool_use_id } : {}) });
        this.lastEmitted = 'tool';
        continue;
      }
      if (this.committed.has(row.id)) continue;
      if (row.kind === 'text_block' || row.kind === 'final_answer') {
        this.committed.add(row.id);
        if (row.text) this.emitStream('text', row.text, out, true);
        if (row.kind === 'final_answer') this.finalText = row.text || this.finalText;
        continue;
      }
      if (row.kind === 'thinking') {
        this.committed.add(row.id);
        if (row.text) this.emitStream('thinking', row.text, out, true);
        continue;
      }
      if (row.kind === 'error') {
        this.committed.add(row.id);
        const said = row.text || row.summary;
        if (said) {
          out.push({ type: 'text_delta', content: `${this.lastEmitted === 'text' ? '\n\n' : ''}⚠️ ${said}` });
          this.lastEmitted = 'text';
        }
        continue;
      }
      // phase, waiting, decision, subagent_*, learning, tool_approval_requested: status rows Build doesn't render yet.
      this.committed.add(row.id);
    }
    return out;
  }
}

export const AGENTRUN_SETTLED_STATUSES = new Set(['input_required', 'completed', 'failed', 'cancelled', 'paused']);

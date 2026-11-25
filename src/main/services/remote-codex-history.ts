import { createHash } from 'crypto';
import { stripHarnessPreamble } from '../../shared/utils/harness-preamble';
import type { ChatMessage } from '../../shared/types';

/** Read user-facing rollout messages; never surface developer prompts or reasoning. */
export function parseRemoteCodexHistory(content: string): ChatMessage[] {
  const responses: ChatMessage[] = [];
  const events: ChatMessage[] = [];
  const occurrences = new Map<string, number>();
  for (const line of content.split('\n')) {
    try {
      const entry = JSON.parse(line);
      const payload = entry.payload;
      if (!payload) continue;
      let role: 'user' | 'assistant';
      let text: string;
      let target: ChatMessage[];
      if (entry.type === 'response_item' && payload.type === 'message'
        && (payload.role === 'user' || payload.role === 'assistant')) {
        if (payload.role === 'assistant' && ((payload.channel && !['final', 'commentary'].includes(payload.channel))
          || (payload.recipient && payload.recipient !== 'all'))) continue;
        role = payload.role;
        text = Array.isArray(payload.content) ? payload.content
          .filter((part: any) => part.type === 'input_text' || part.type === 'output_text')
          .map((part: any) => typeof part.text === 'string' ? part.text : '').join('\n') : '';
        target = responses;
      } else if (entry.type === 'event_msg' && ['user_message', 'agent_message'].includes(payload.type)) {
        if (payload.channel && !['final', 'commentary'].includes(payload.channel)) continue;
        if (payload.recipient && payload.recipient !== 'all') continue;
        role = payload.type === 'user_message' ? 'user' : 'assistant';
        text = typeof payload.message === 'string' ? payload.message : '';
        target = events;
      } else continue;
      if (role === 'user') text = stripHarnessPreamble(text);
      if (!text.trim()) continue;
      const timestamp = new Date(entry.timestamp || 0);
      if (!Number.isFinite(timestamp.getTime())) continue;
      const digest = createHash('sha256').update(JSON.stringify([entry.type, role, text, entry.timestamp])).digest('hex').slice(0, 24);
      const occurrence = occurrences.get(digest) || 0;
      occurrences.set(digest, occurrence + 1);
      target.push({ id: `codex-${digest}-${occurrence}`, role, content: text, timestamp, harness: 'codex' });
    } catch { /* A truncated tail line or partially written record is harmless. */ }
  }
  // Rollouts commonly contain both event summaries and response items.
  // Pair each event summary with at most one matching response. Preserve
  // event-only turns in mixed/tail records and repeated identical user prompts.
  const responseCounts = new Map<string, number>();
  const key = (message: ChatMessage) => JSON.stringify([message.role, message.content]);
  for (const message of responses) responseCounts.set(key(message), (responseCounts.get(key(message)) || 0) + 1);
  const unmatchedEvents = events.filter(message => {
    const count = responseCounts.get(key(message)) || 0;
    if (!count) return true;
    responseCounts.set(key(message), count - 1);
    return false;
  });
  return [...responses, ...unmatchedEvents].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
}

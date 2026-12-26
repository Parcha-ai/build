import { parseCaptainMessage, parseCrewUpdate } from './captain';
import { stripHarnessPreamble } from './harness-preamble';

/**
 * The words a person typed, without what Build or a Captain wrapped around
 * them: harness preambles, the Captain tag, crew updates, sync blocks.
 * Auto-titles are generated from this, never from the raw prompt.
 */
export function titleSourceText(message: string): string {
  let text = stripHarnessPreamble(message || '');
  // A crew update, kickoff or promotion is written by Build: nothing in it is the chat's task.
  if (parseCrewUpdate(text)) return '';
  const captain = parseCaptainMessage(text.trimStart());
  if (captain) text = captain.body;
  return text
    .replace(/<(crew_update|conversation_sync|project_status|selected-element)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .trim();
}

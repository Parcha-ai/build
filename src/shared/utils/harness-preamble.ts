/**
 * Build prepends execution context to a user turn before handing it to a harness
 * (policy block, PLAN-mode instructions). The harness stores the combined text as the
 * user's message, so anything that reads it back for display must take it off again.
 */
const LEADING_TAG_BLOCKS = ['mission_control_policy', 'environment_context', 'recommended_plugins'];

const MODE_PREAMBLES = [
  'You are in PLAN mode. Do not modify files, apply patches, or run commands that require write access. Inspect the codebase as needed and return a concrete implementation plan only.',
  'The current turn is not in PLAN mode. Any earlier instruction to remain in PLAN mode or return only a plan no longer applies. Follow the current request within the active sandbox and approval policy.',
];

export function stripHarnessPreamble(text: string): string {
  if (!text) return text;
  // `/goal …` keeps its first line ahead of the policy block.
  const goal = text.match(/^(\/goal\b[^\n]*)\n+([\s\S]*)$/i);
  if (goal) return [goal[1], stripHarnessPreamble(goal[2])].filter(Boolean).join('\n\n');
  let out = text;
  let changed = true;
  while (changed) {
    changed = false;
    const trimmed = out.replace(/^\s+/, '');
    for (const tag of LEADING_TAG_BLOCKS) {
      const match = trimmed.match(new RegExp(`^<${tag}>[\\s\\S]*?</${tag}>`, 'i'));
      if (match) { out = trimmed.slice(match[0].length); changed = true; break; }
    }
    if (changed) continue;
    for (const preamble of MODE_PREAMBLES) {
      if (trimmed.startsWith(preamble)) { out = trimmed.slice(preamble.length); changed = true; break; }
      // Titles and previews cut the preamble off mid-sentence: nothing of the user's is left.
      if (trimmed.length >= 40 && preamble.startsWith(trimmed.replace(/(\.\.\.|…)$/, ''))) return '';
    }
    if (!changed) out = trimmed;
  }
  return out;
}

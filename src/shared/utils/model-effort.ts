/** Keep an explicit ultra choice truthful when the user changes harness/model. */
export function normalizeEffortForModel(model: string, effort: string): string {
  if (effort !== 'ultra') return effort;
  if (/^codex:(?:gpt-6-(?:astra|sol)|gpt-5\.6-(?:sol|terra))$/.test(model)) return 'ultra';
  if (/^codex:(?:gpt-6-luna|gpt-5\.6-luna)$/.test(model)) return 'max';
  if (model.startsWith('codex:')) return 'xhigh';
  if (model.includes('opus')) return 'max';
  return 'high';
}

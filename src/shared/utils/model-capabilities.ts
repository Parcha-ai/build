export type ModelEffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

/**
 * Whether a model accepts an effort level. low/medium/high work everywhere;
 * xhigh/max depend on the model (Nov 2026 catalogs):
 * - Claude: xhigh+max on Fable 5.x, Opus 5/5.5, Opus 4.7/4.8, Sonnet 5/5.5, Haiku 5.5;
 *   max only on Opus 4.6 / Sonnet 4.6; neither on Haiku 4.5 / Opus 4.5.
 * - Codex: xhigh+max on GPT-6.x and GPT-5.6 (sent natively); GPT-5.5 xhigh only.
 * - Antigravity (and the retired Gemini CLI ids) bake effort into the model slug
 *   (`gemini-4-neon-high`), so Build's effort control only offers the base levels.
 * - 'ultra' is Codex-only: the GPT-6.x / GPT-5.6 astra, sol and terra tiers.
 * - Auto Build / Parable resolve the real model per turn, so every other level is allowed.
 */
export function supportsEffortLevel(model: string | null | undefined, level: ModelEffortLevel): boolean {
  if (level === 'low' || level === 'medium' || level === 'high') return true;
  if (level === 'ultra') {
    return /^codex:gpt-(?:6(?:\.\d+)?|5\.6)-(?:astra|sol|terra)\b/i.test(model || '');
  }
  if (!model || model === 'auto' || model.startsWith('parable')) return true;
  const id = model.toLowerCase();
  if (id.startsWith('codex:')) {
    if (/gpt-(?:6|5\.6)/.test(id)) return true;
    return level === 'xhigh' && /gpt-5\.5/.test(id);
  }
  if (id.startsWith('gemini:') || id.startsWith('antigravity:')) return false;
  if (/fable-5|opus-5|opus-4-[78]|sonnet-5|haiku-5/.test(id)) return true;
  if (level === 'max' && /opus-4-6|sonnet-4-6/.test(id)) return true;
  // Other harnesses (Cursor, custom proxies): keep the historical Opus-only rule.
  return /opus/.test(id);
}

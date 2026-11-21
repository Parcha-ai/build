import { antigravityModelLabel } from './antigravity';

/**
 * Human-readable labels for model IDs across harnesses.
 *
 *   claude-opus-5-5            -> "Opus 5.5"
 *   claude-haiku-4-5-20251001  -> "Haiku 4.5"
 *   codex:gpt-6.2-sol          -> "GPT-6.2 Sol"
 *   gemini:gemini-4-neon       -> "Gemini 4 Neon"
 *   gemini-3.5-flash-lite      -> "Gemini 3.5 Flash-Lite"
 *   gemini-3.1-pro-preview     -> "Gemini 3.1 Pro (preview)"
 *   antigravity:gemini-4-neon-high -> "Gemini 4 Neon (High)"
 *
 * Unknown IDs fall back to a title-cased version of the ID (harness prefix removed).
 */

const CLAUDE_MODEL_RE = /^(?:claude-)?(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?$/;
const GPT_MODEL_RE = /^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/;
const GEMINI_MODEL_RE = /^gemini-(\d+(?:\.\d+)?)-(.+)$/;
// Antigravity slugs end in the reasoning effort: gemini-4-neon-high.
const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/;
const EFFORT_LABELS: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' };

function titleWord(word: string): string {
  return word.length <= 2 ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1);
}

function stripHarnessPrefix(model: string): string {
  return model.includes(':') ? model.split(':').slice(1).join(':') : model;
}

function formatGeminiVariant(variant: string): string {
  const preview = variant.endsWith('-preview');
  const base = preview ? variant.slice(0, -'-preview'.length) : variant;
  const label = base === 'flash-lite'
    ? 'Flash-Lite'
    : base.split('-').filter(Boolean).map(titleWord).join(' ');
  return preview ? `${label} (preview)` : label;
}

export function formatModelLabel(model?: string | null): string | undefined {
  if (!model) return undefined;
  if (model.startsWith('antigravity:')) {
    const known = antigravityModelLabel(model);
    if (known) return known;
    const slug = model.slice('antigravity:'.length).toLowerCase();
    const effort = slug.match(EFFORT_SUFFIX_RE);
    const base = effort ? slug.slice(0, -effort[0].length) : slug;
    const baseLabel = formatModelLabel(base) || base;
    return effort ? `${baseLabel} (${EFFORT_LABELS[effort[1]]})` : baseLabel;
  }
  const id = stripHarnessPrefix(model).toLowerCase().replace(/-\d{8}$/, '');

  const claude = id.match(CLAUDE_MODEL_RE);
  if (claude) {
    const [, family, major, minor] = claude;
    const version = minor && minor !== '0' ? `${major}.${minor}` : major;
    return `${titleWord(family)} ${version}`;
  }

  const gpt = id.match(GPT_MODEL_RE);
  if (gpt) {
    const [, version, variant] = gpt;
    const suffix = variant ? ` ${variant.split('-').filter(Boolean).map(titleWord).join(' ')}` : '';
    return `GPT-${version}${suffix}`;
  }

  const gemini = id.match(GEMINI_MODEL_RE);
  if (gemini) {
    const [, version, variant] = gemini;
    return `Gemini ${version} ${formatGeminiVariant(variant)}`;
  }

  return stripHarnessPrefix(model)
    .replace(/^claude-/, '')
    .replace(/-codex$/, '')
    .split(/[-_:]+/)
    .filter(Boolean)
    .map((part) => (part.length <= 3 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
}

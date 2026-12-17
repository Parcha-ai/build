/** Latest meaningful line of streaming reasoning, as plain text for a one-line live ticker. */
export function latestThinkingLine(content: string | undefined, maxLength = 140): string {
  if (!content) return '';
  const lines = content.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const plain = lines[i]
      .replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6}|>)\s+/, '')
      .replace(/\*\*|__|`/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!plain || /^[-*_]{3,}$/.test(plain)) continue;
    return plain.length > maxLength ? `${plain.slice(0, maxLength - 1).trimEnd()}…` : plain;
  }
  return '';
}

/**
 * Tail of the reasoning flattened to one line, for a right-anchored "stream of
 * consciousness" ticker: new tokens enter on the right, older text slides off left.
 */
export function thinkingStreamTail(content: string | undefined, maxChars = 240): string {
  if (!content) return '';
  const flat = content
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6}|>)\s+/, '').trim())
    .filter((line) => line && !/^[-*_]{3,}$/.test(line))
    .join(' · ')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= maxChars) return flat;
  const tail = flat.slice(flat.length - maxChars);
  const wordStart = tail.indexOf(' ');
  return (wordStart >= 0 && wordStart < 20 ? tail.slice(wordStart + 1) : tail).trimStart();
}

/**
 * Reasoning flattened to one line for the live marquee. The window's start only
 * moves in `step`-sized jumps, so the text stays prefix-stable while tokens
 * stream in and the marquee can glide; `start` tells the view when it jumped.
 */
export function thinkingMarqueeWindow(
  content: string | undefined,
  keep = 1200,
  step = 400,
): { text: string; start: number } {
  if (!content) return { text: '', start: 0 };
  const flat = content
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6}|>)\s+/, '').trim())
    .filter((line) => line && !/^[-*_]{3,}$/.test(line))
    .join(' · ')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= keep) return { text: flat, start: 0 };
  const start = Math.floor((flat.length - keep) / step) * step + step;
  return { text: flat.slice(start), start };
}

/** Reasoning flattened to one plain line (bullets and markdown stripped), as the marquee shows it. */
export function flattenThinking(content: string | undefined): string {
  if (!content) return '';
  return content
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6}|>)\s+/, '').trim())
    .filter((line) => line && !/^[-*_]{3,}$/.test(line))
    .join(' · ')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Steady reading pace for the live thinking line, in characters per second. */
export const THINKING_REVEAL_CPS = 45;
/** The line never runs further behind the model than this: a big chunk is typed out within it. */
export const THINKING_REVEAL_CATCHUP_MS = 1500;

/**
 * Typewriter pacing for the live thinking line. Reasoning arrives in bursts (a
 * whole sentence at once); this reveals it at a steady pace instead, speeding
 * up only as far as needed to clear the backlog within THINKING_REVEAL_CATCHUP_MS.
 * `revealed` is fractional so slow frames don't lose characters.
 */
export function nextRevealCount(revealed: number, target: number, dtMs: number): number {
  if (revealed >= target) return target;
  const backlog = target - revealed;
  const cps = Math.max(THINKING_REVEAL_CPS, (backlog * 1000) / THINKING_REVEAL_CATCHUP_MS);
  return Math.min(target, revealed + (cps * Math.max(0, dtMs)) / 1000);
}

/**
 * Where the shown window may start once it holds more than `keep` characters:
 * drop to roughly `keep - step` characters, cut at a word boundary.
 */
export function trimRevealStart(text: string, start: number, end: number, keep = 600, step = 200): number {
  if (end - start <= keep) return start;
  const cut = end - (keep - step);
  const space = text.indexOf(' ', cut);
  return space >= 0 && space < end ? space + 1 : cut;
}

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

/**
 * Complete sentences of the reasoning, in order, for the sentence ticker.
 * Lines count as sentences; the trailing fragment still being written is left
 * out until it ends (with . ! ? or a line break).
 */
export function completeThinkingSentences(content: string | undefined): string[] {
  if (!content) return [];
  const endsCleanly = /[.!?…:]["')\]]*\s*$|\n\s*$/.test(content);
  const lines = content
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6}|>)\s+/, '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim());
  const sentences: string[] = [];
  lines.forEach((line, lineIndex) => {
    if (!line || /^[-*_]{3,}$/.test(line)) return;
    const parts = line.split(/(?<=[.!?…]["')\]]*)\s+(?=["'([]?[A-Z0-9])/);
    const isLastLine = lineIndex === lines.length - 1;
    parts.forEach((part, partIndex) => {
      const isTail = isLastLine && partIndex === parts.length - 1;
      if (isTail && !endsCleanly) return; // still being written
      sentences.push(part.trim());
    });
  });
  return sentences.filter(Boolean);
}

/** Typing pace of the sentence ticker, characters per second. */
export const TICKER_CPS = 40;
/** How long a fully typed sentence stays before the next replaces it. */
export const TICKER_HOLD_MS = 1400;
/** When more sentences than this are waiting, skip to the newest one. */
export const TICKER_MAX_BACKLOG = 2;

export interface TickerState {
  /** Index of the sentence on screen, into completeThinkingSentences(). */
  index: number;
  /** Characters typed so far (fractional). */
  typed: number;
  /** Time the finished sentence has been on screen. */
  heldMs: number;
}

/**
 * One frame of the sentence ticker: type the current sentence at TICKER_CPS,
 * hold it TICKER_HOLD_MS, then move to the next. Never speeds up: when the
 * model is far ahead it skips to the newest sentence instead.
 */
export function advanceTicker(state: TickerState, sentences: string[], dtMs: number): TickerState {
  if (sentences.length === 0) return { index: 0, typed: 0, heldMs: 0 };
  if (state.index >= sentences.length) return { index: sentences.length - 1, typed: 0, heldMs: 0 };
  const current = sentences[state.index];
  if (state.typed < current.length) {
    return { index: state.index, typed: Math.min(current.length, state.typed + (TICKER_CPS * Math.max(0, dtMs)) / 1000), heldMs: 0 };
  }
  const heldMs = state.heldMs + Math.max(0, dtMs);
  const waiting = sentences.length - 1 - state.index;
  if (waiting > 0 && heldMs >= TICKER_HOLD_MS) {
    return { index: waiting > TICKER_MAX_BACKLOG ? sentences.length - 1 : state.index + 1, typed: 0, heldMs: 0 };
  }
  return { index: state.index, typed: state.typed, heldMs };
}

/** Sentences starting with these carry on the previous one, so they stay on screen together. */
const CONTINUATION_START = /^(?:then|and|but|so|or|also|next|plus|after that|afterwards|finally|this|that|these|those|it|its|it's|which|because|since|however|otherwise|meanwhile|though|although|still|instead|from there|once|if so|that way|as a result|in that case|now)\b/i;
/** A thought longer than this starts afresh, so it stays glanceable. */
export const THOUGHT_MAX_CHARS = 260;

/**
 * Complete sentences grouped into thoughts for the ticker: a sentence that
 * continues the previous one ("Then …", "Which means …", after a colon) is
 * appended to it instead of replacing it. Only the newest thought ever grows,
 * so earlier indices stay stable while reasoning streams.
 */
export function thinkingThoughts(content: string | undefined): string[] {
  const thoughts: string[] = [];
  for (const sentence of completeThinkingSentences(content)) {
    const last = thoughts[thoughts.length - 1];
    const continues = last !== undefined && (/:$/.test(last) || CONTINUATION_START.test(sentence));
    if (continues && last.length + 1 + sentence.length <= THOUGHT_MAX_CHARS) {
      thoughts[thoughts.length - 1] = `${last} ${sentence}`;
    } else {
      thoughts.push(sentence);
    }
  }
  return thoughts;
}

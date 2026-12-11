import type { HarnessCapabilities } from '../../shared/types/message-queue';

const CAPABILITIES: Record<string, HarnessCapabilities> = {
  claude:   { supportsAsyncInjection: true,  supportsMultiTurn: true,  minTurnGapMs: 500, maxCoalesceWindowMs: 3000 },
  codex:    { supportsAsyncInjection: true,  supportsMultiTurn: true,  minTurnGapMs: 500, maxCoalesceWindowMs: 3000 },
  cursor:   { supportsAsyncInjection: false, supportsMultiTurn: true,  minTurnGapMs: 500, maxCoalesceWindowMs: 3000 },
  // Antigravity runs over ACP: follow-ups mid-turn steer it (a new session/prompt), and
  // each turn resumes its native conversation.
  antigravity: { supportsAsyncInjection: true, supportsMultiTurn: true, minTurnGapMs: 500, maxCoalesceWindowMs: 3000 },
  // Retired Gemini CLI harness (legacy ids route to Antigravity).
  gemini:   { supportsAsyncInjection: false, supportsMultiTurn: false, minTurnGapMs: 500, maxCoalesceWindowMs: 3000 },
  opencode: { supportsAsyncInjection: false, supportsMultiTurn: false, minTurnGapMs: 500, maxCoalesceWindowMs: 3000 },
  custom:   { supportsAsyncInjection: false, supportsMultiTurn: false, minTurnGapMs: 500, maxCoalesceWindowMs: 3000 },
};

const DEFAULT: HarnessCapabilities = {
  supportsAsyncInjection: false,
  supportsMultiTurn: false,
  minTurnGapMs: 500,
  maxCoalesceWindowMs: 3000,
};

export function getHarnessCapabilities(harness?: string): HarnessCapabilities {
  return CAPABILITIES[harness || 'claude'] || DEFAULT;
}

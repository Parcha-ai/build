export interface ModelPricing {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// USD per 1M tokens. This is the single catalog used by analytics and Parable.
export const MODEL_PRICING: Record<string, ModelPricing> = {
  // Anthropic — current generation (Nov 2026). Cache write = 5-minute write (1.25x input).
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.20, cacheWrite: 10 },
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.50 },
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.50 },
  'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.20, cacheWrite: 5 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.20, cacheWrite: 5 },
  'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.50 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.50 },
  // Haiku 5.5 is tiered: $0.10/$0.50 up to 100K prompt tokens, $0.50/$2.50 above.
  // A flat per-token table can only carry one tier; the <=100K rate is the common case.
  'claude-haiku-5-5': { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.20, cacheWrite: 2.50 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.50, cacheWrite: 6.25 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.50, cacheWrite: 6.25 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.50, cacheWrite: 6.25 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.50, cacheWrite: 6.25 },
  'claude-opus-4-5': { input: 5, output: 25, cacheRead: 0.50, cacheWrite: 6.25 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.30, cacheWrite: 3.75 },
  // Legacy/retired Claude rows stay so historical analytics keep their real cost.
  'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.30, cacheWrite: 3.75 },
  'claude-sonnet-4-0': { input: 3, output: 15, cacheRead: 0.30, cacheWrite: 3.75 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.10, cacheWrite: 1.25 },
  'claude-haiku-3-5': { input: 0.80, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  // OpenAI (Codex harness) — current catalog (codex-cli 0.171 models.json).
  'gpt-6.3-astra': { input: 8, output: 40, cacheRead: 0.40, cacheWrite: 8 },
  'gpt-6.2-astra': { input: 8, output: 40, cacheRead: 0.80, cacheWrite: 8 },
  'gpt-6.2-sol': { input: 2, output: 10, cacheRead: 0.20, cacheWrite: 2 },
  'gpt-6.1-terra': { input: 1, output: 5, cacheRead: 0.10, cacheWrite: 1 },
  'gpt-6.1-sol': { input: 2, output: 10, cacheRead: 0.20, cacheWrite: 2 },
  'gpt-6-astra': { input: 8, output: 40, cacheRead: 0.80, cacheWrite: 8 },
  'gpt-6-sol': { input: 2, output: 10, cacheRead: 0.20, cacheWrite: 2 },
  'gpt-6-luna': { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.10 },
  'gpt-5.6-sol': { input: 5, output: 30, cacheRead: 0.50, cacheWrite: 5 },
  'gpt-5.6-terra': { input: 2.50, output: 15, cacheRead: 0.25, cacheWrite: 2.50 },
  'gpt-5.6-luna': { input: 1, output: 6, cacheRead: 0.10, cacheWrite: 1 },
  // Legacy/retired OpenAI rows (historical analytics only).
  'gpt-5.5': { input: 5, output: 30, cacheRead: 0.50, cacheWrite: 5 },
  'gpt-5.4-mini': { input: 0.75, output: 4.50, cacheRead: 0.075, cacheWrite: 0.75 },
  'gpt-5.4': { input: 2.50, output: 15, cacheRead: 0.25, cacheWrite: 2.50 },
  'gpt-5.3-codex': { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  'gpt-5.1-codex': { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  'gpt-5.1': { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  'gpt-5': { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  'gpt-5-mini': { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 },
  'o3': { input: 2, output: 8, cacheRead: 0.50, cacheWrite: 2 },
  'composer-2.5': { input: 3, output: 15, cacheRead: 0.30, cacheWrite: 3 },
  // Google (Gemini harness). Carbon and Argon rise to $4/$20 on 2026-12-01.
  'gemini-4-neon': { input: 3, output: 15, cacheRead: 0.30, cacheWrite: 3 },
  'gemini-4-carbon': { input: 2, output: 10, cacheRead: 0.20, cacheWrite: 2 },
  'gemini-4-argon': { input: 2, output: 10, cacheRead: 0.20, cacheWrite: 2 },
  'gemini-4-hydrogen': { input: 1.50, output: 7.50, cacheRead: 0.15, cacheWrite: 1.50 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 },
  'gemini-3.5-flash-lite': { input: 0.30, output: 2.50, cacheRead: 0.03, cacheWrite: 0.30 },
  // 3.1 Pro preview: <=200K-prompt rate.
  'gemini-3.1-pro-preview': { input: 2, output: 12, cacheRead: 0.20, cacheWrite: 2 },
  // Legacy/shut-down Gemini rows (historical analytics only).
  'gemini-3.5-flash': { input: 1.50, output: 9, cacheRead: 0.15, cacheWrite: 1.50 },
  'gemini-2.5-pro': { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  'gemini-2.5-flash': { input: 0.30, output: 2.50, cacheRead: 0.03, cacheWrite: 0.30 },
  'deepseek-v4-flash': { input: 0.27, output: 1.10, cacheRead: 0.07, cacheWrite: 0.27 },
  'deepseek-v4-pro': { input: 0.27, output: 1.10, cacheRead: 0.07, cacheWrite: 0.27 },
  'deepseek-reasoner': { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 },
  'deepseek-v3.2': { input: 0.27, output: 1.10, cacheRead: 0.07, cacheWrite: 0.27 },
  'deepseek-chat': { input: 0.27, output: 1.10, cacheRead: 0.07, cacheWrite: 0.27 },
  'glm-5.2': { input: 1.40, output: 4.40, cacheRead: 0.26, cacheWrite: 0 },
};

export const DEFAULT_MODEL_PRICING: ModelPricing = {
  input: 3,
  output: 15,
  cacheRead: 0.30,
  cacheWrite: 3.75,
};

const SORTED_MODEL_PRICING_KEYS = Object.keys(MODEL_PRICING).sort((a, b) => b.length - a.length);

/** Returns undefined for a genuinely unknown/custom model so callers can request an override. */
export function getKnownModelPricing(modelId: string): ModelPricing | undefined {
  const normalized = modelId.toLowerCase();
  for (const key of SORTED_MODEL_PRICING_KEYS) {
    if (normalized.includes(key) || normalized.includes(key.replace('claude-', ''))) {
      return MODEL_PRICING[key];
    }
  }
  // Bare family aliases ("opus", "sonnet", ...) resolve to the current generation.
  if (normalized.includes('fable')) return MODEL_PRICING['claude-fable-5-2'];
  if (normalized.includes('opus')) return MODEL_PRICING['claude-opus-5-6'];
  if (normalized.includes('haiku')) return MODEL_PRICING['claude-haiku-5-5'];
  if (normalized.includes('sonnet')) return MODEL_PRICING['claude-sonnet-5-6'];
  if (normalized.includes('composer')) return MODEL_PRICING['composer-2.5'];
  if (normalized.includes('gemini') && normalized.includes('flash-lite')) return MODEL_PRICING['gemini-3.5-flash-lite'];
  if (normalized.includes('gemini') && normalized.includes('flash')) return MODEL_PRICING['gemini-3.8-flash'];
  if (normalized.includes('gemini') && normalized.includes('pro')) return MODEL_PRICING['gemini-3.1-pro-preview'];
  if (normalized.includes('gemini-4')) return MODEL_PRICING['gemini-4-neon'];
  if (normalized.includes('deepseek')) return MODEL_PRICING['deepseek-chat'];
  if (normalized.includes('glm-5.2') || normalized.includes('zai-glm')) return MODEL_PRICING['glm-5.2'];
  return undefined;
}

export function getModelPricing(modelId: string): ModelPricing {
  return getKnownModelPricing(modelId) || DEFAULT_MODEL_PRICING;
}

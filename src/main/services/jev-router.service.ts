/**
 * Jev (TypeSafe's fast decision model, POST https://api.typesafe.ai/v1/systemone)
 * as the Auto Routing classifier. It answers typed `choice` questions with a
 * confidence, which is exactly the shape of "which row of the routing table
 * fits this task". Any error, timeout or low confidence returns null and the
 * router falls back to Cerebras or its keyword heuristics.
 */
import type { AutoRouterConfig, TaskTier } from '../../shared/types';
import { ROUTING_USE_CASES, routingModelFor, isRoutingUseCaseId } from '../../shared/utils/agent-routing';
import type { FlueMetaCustomCategory, FlueMetaRouteDecision } from './flue-meta-router.service';

export const JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const JEV_DEFAULT_MODEL = 'jev-latest';
const JEV_TIMEOUT_MS = 4000;

export interface JevRouteInput {
  message: string;
  recentContext?: string;
  config: Partial<AutoRouterConfig>;
  customCategories: FlueMetaCustomCategory[];
  attachmentTypes?: string[];
  permissionMode?: string;
  model?: string;
}

/** The request: the task as state, and two choice questions. */
export function buildJevRouteRequest(input: JevRouteInput): Record<string, unknown> {
  const useCaseCriteria: Record<string, string> = {};
  for (const useCase of ROUTING_USE_CASES) {
    useCaseCriteria[useCase.id] = `${useCase.label}: ${useCase.description}.`;
  }
  for (const category of input.customCategories) {
    useCaseCriteria[category.id] = `${category.label || category.id}${category.description ? `: ${category.description}` : ''}`
      + (category.keywords.length ? ` (keywords: ${category.keywords.join(', ')})` : '');
  }
  return {
    model: input.model || JEV_DEFAULT_MODEL,
    state: {
      situation: 'A developer sent this request to a coding agent. Pick which kind of agent should handle it.',
      request: input.message.slice(0, 4000),
      ...(input.recentContext ? { recent_conversation: input.recentContext.slice(0, 2000) } : {}),
      ...(input.attachmentTypes?.length ? { attachments: input.attachmentTypes } : {}),
      ...(input.permissionMode ? { permission_mode: input.permissionMode } : {}),
    },
    questions: {
      use_case: {
        type: 'choice',
        instructions: 'Which kind of task is this request? Choose the closest one; choose fallback only when none fits.',
        criteria: useCaseCriteria,
      },
      plan_first: {
        type: 'choice',
        instructions: 'Should the agent agree a short plan with the developer before changing code?',
        criteria: {
          start: 'Yes: the request is large or ambiguous enough that building the wrong thing would waste real work.',
          suggest: 'Maybe: a quick scope check would help, but the agent can reasonably start.',
          none: 'No: the request is clear and small enough to just do.',
        },
      },
    },
  };
}

interface JevAnswer { choice?: unknown; confidence?: unknown; probabilities?: Record<string, unknown> }

function answerOf(json: Record<string, unknown>, key: string): { choice: string; confidence: number } | null {
  const answers = json.answers as Record<string, JevAnswer> | undefined;
  const answer = answers?.[key];
  if (!answer || typeof answer.choice !== 'string') return null;
  const fromProbabilities = answer.probabilities?.[answer.choice];
  const confidence = typeof answer.confidence === 'number'
    ? answer.confidence
    : typeof fromProbabilities === 'number' ? fromProbabilities : 0;
  return { choice: answer.choice, confidence };
}

/**
 * Turn Jev's answers into the router's controller decision. Null when the
 * answer is missing or names no row of the table.
 */
export function parseJevRouteResponse(
  json: unknown,
  config: Partial<AutoRouterConfig>,
  customCategories: FlueMetaCustomCategory[],
): FlueMetaRouteDecision | null {
  if (!json || typeof json !== 'object') return null;
  const useCase = answerOf(json as Record<string, unknown>, 'use_case');
  if (!useCase) return null;
  const category = customCategories.find((candidate) => candidate.id === useCase.choice);
  let tier: TaskTier;
  let leadModel: string;
  if (category) {
    tier = category.tier;
    leadModel = category.model;
  } else if (isRoutingUseCaseId(useCase.choice)) {
    // The router's tiers: 'fallback' is not a tier; it means "the build row's
    // neighbour of last resort", which the router models as a refine-sized turn.
    tier = (useCase.choice === 'fallback' ? 'refine' : useCase.choice) as TaskTier;
    leadModel = routingModelFor(config, useCase.choice);
  } else {
    return null;
  }
  const plan = answerOf(json as Record<string, unknown>, 'plan_first');
  const planAction = plan && ['start', 'suggest', 'none'].includes(plan.choice)
    ? plan.choice as FlueMetaRouteDecision['planningGateAction']
    : 'none';
  return {
    requestedTier: tier,
    leadTier: tier,
    leadModel,
    ...(category ? { matchedCategoryId: category.id } : {}),
    confidence: useCase.confidence,
    reason: `Jev classified the request as ${category ? (category.label || category.id) : useCase.choice}`,
    planningGateAction: planAction,
    planningGateConfidence: plan?.confidence ?? 0,
    planningGateReason: plan ? `Jev: plan first = ${plan.choice}` : 'Jev gave no plan-first answer',
    planningGateChangeKind: 'general',
    stages: [],
  };
}

export async function routeWithJev(apiKey: string, input: JevRouteInput): Promise<FlueMetaRouteDecision | null> {
  if (!apiKey) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JEV_TIMEOUT_MS);
  const started = Date.now();
  try {
    const response = await fetch(JEV_ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(buildJevRouteRequest(input)),
      signal: controller.signal,
    });
    if (!response.ok) {
      console.warn(`[AutoRouter] Jev HTTP ${response.status}; falling back`);
      return null;
    }
    const decision = parseJevRouteResponse(await response.json(), input.config, input.customCategories);
    console.log(`[AutoRouter] Jev ${decision ? `chose ${decision.matchedCategoryId || decision.leadTier} (${(decision.confidence * 100).toFixed(0)}%)` : 'gave no usable answer'} in ${Date.now() - started}ms`);
    return decision;
  } catch (error) {
    console.warn(`[AutoRouter] Jev ${controller.signal.aborted ? `timed out after ${JEV_TIMEOUT_MS}ms` : 'failed'}; falling back:`, controller.signal.aborted ? '' : error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

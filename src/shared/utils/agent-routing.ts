import type { AutoRouterConfig, AutoRouterCategoryConfig, Harness } from '../types';
import { harnessFromModel } from './message-recovery';

/**
 * Agent routing: one table of "use case -> model" (the model id carries the
 * harness, e.g. `codex:gpt-6.2-sol`). It lives in `settings.autoRouterConfig`
 * and is used in two places:
 *   - Auto on a single agent: the router picks a use case each turn, but the
 *     session never changes harness after its first routed turn.
 *   - Captains: each crew agent a Captain starts gets the model for its task type.
 */

export type RoutingUseCaseId = 'plan' | 'build' | 'verify' | 'refine' | 'pr' | 'fallback';

export interface RoutingUseCase {
  id: RoutingUseCaseId;
  label: string;
  description: string;
}

export const ROUTING_USE_CASES: readonly RoutingUseCase[] = [
  { id: 'plan', label: 'Planning', description: 'Specs, architecture, investigating before code changes' },
  { id: 'build', label: 'Implementation', description: 'Writing and changing code, bug fixes' },
  { id: 'verify', label: 'Verification', description: 'Tests, QA, code review, debugging failures' },
  { id: 'refine', label: 'UI & polish', description: 'Frontend tweaks, copy, small refinements' },
  { id: 'pr', label: 'PRs & release', description: 'Commits, pull requests, CI, shipping' },
  { id: 'fallback', label: 'Everything else', description: 'Anything that fits no other row' },
];

export const DEFAULT_ROUTING_MODELS: Readonly<Record<RoutingUseCaseId, string>> = {
  plan: 'claude-sonnet-5-5',
  build: 'codex:gpt-6.2-sol',
  verify: 'codex:gpt-6.2-sol',
  refine: 'cursor:composer-2.5',
  pr: 'claude-fable-5-2',
  fallback: 'claude-sonnet-5-5',
};

type RoutingConfig = Partial<AutoRouterConfig> | undefined | null;

export function isRoutingUseCaseId(value: unknown): value is RoutingUseCaseId {
  return typeof value === 'string' && ROUTING_USE_CASES.some((useCase) => useCase.id === value);
}

/** The model configured for a use case, falling back to the built-in default. */
export function routingModelFor(config: RoutingConfig, useCase: RoutingUseCaseId): string {
  const configured = config?.[`${useCase}Model` as keyof AutoRouterConfig];
  return typeof configured === 'string' && configured.trim() && configured !== 'auto'
    ? configured.trim()
    : DEFAULT_ROUTING_MODELS[useCase];
}

/** The effort configured for a use case, if any. */
export function routingEffortFor(config: RoutingConfig, useCase: RoutingUseCaseId): string | undefined {
  const configured = config?.[`${useCase}Effort` as keyof AutoRouterConfig];
  return typeof configured === 'string' && configured.trim() ? configured.trim() : undefined;
}

function customCategories(config: RoutingConfig): AutoRouterCategoryConfig[] {
  return Array.isArray(config?.categories)
    ? config.categories.filter((category) => category && typeof category.id === 'string' && typeof category.model === 'string' && category.model)
    : [];
}

const norm = (value: string) => value.trim().toLowerCase().replace(/[\s_-]+/g, ' ');

const TASK_TYPE_ALIASES: Record<string, RoutingUseCaseId> = {
  planning: 'plan', spec: 'plan', design: 'plan', research: 'plan', investigate: 'plan', architecture: 'plan',
  implementation: 'build', implement: 'build', code: 'build', coding: 'build', fix: 'build', bugfix: 'build', feature: 'build',
  verification: 'verify', test: 'verify', tests: 'verify', testing: 'verify', qa: 'verify', review: 'verify', debug: 'verify',
  ui: 'refine', frontend: 'refine', polish: 'refine', refinement: 'refine', copy: 'refine',
  release: 'pr', ship: 'pr', deploy: 'pr', ci: 'pr', 'pull request': 'pr',
  other: 'fallback', default: 'fallback',
};

export interface CrewModelChoice {
  model: string;
  harness: Harness;
  /** The table row that was used: a use case id or a custom category id. */
  row: string;
  label: string;
  effort?: string;
}

/**
 * Model for a crew agent. `taskType` may be a use case id or label, a common
 * alias ("ui", "tests", "review"...), or a custom category id/label. Unknown
 * or missing task types use the Implementation row.
 */
export function resolveCrewModel(config: RoutingConfig, taskType?: string | null): CrewModelChoice {
  const wanted = taskType ? norm(taskType) : '';
  if (wanted) {
    const category = customCategories(config).find((candidate) => (
      norm(candidate.id) === wanted || (candidate.label && norm(candidate.label) === wanted)
    ));
    if (category?.model) {
      return {
        model: category.model,
        harness: harnessFromModel(category.model),
        row: category.id,
        label: category.label || category.id,
        ...(category.effort ? { effort: category.effort } : {}),
      };
    }
  }
  const useCase = ROUTING_USE_CASES.find((candidate) => candidate.id === wanted || norm(candidate.label) === wanted)?.id
    ?? TASK_TYPE_ALIASES[wanted]
    ?? 'build';
  const model = routingModelFor(config, useCase);
  const effort = routingEffortFor(config, useCase);
  return {
    model,
    harness: harnessFromModel(model),
    row: useCase,
    label: ROUTING_USE_CASES.find((candidate) => candidate.id === useCase)?.label || useCase,
    ...(effort ? { effort } : {}),
  };
}

/** Routing table as prompt text for a Captain: which task_type to pass for what. */
export function describeRoutingTable(config: RoutingConfig): string {
  const rows = ROUTING_USE_CASES.map((useCase) => (
    `- \`${useCase.id}\` (${useCase.label}: ${useCase.description}) → ${routingModelFor(config, useCase.id)}`
  ));
  for (const category of customCategories(config)) {
    rows.push(`- \`${category.id}\` (${category.label || category.id}${category.description ? `: ${category.description}` : ''}) → ${category.model}`);
  }
  return rows.join('\n');
}

export interface AutoRouteLockInput {
  routedModel: string;
  tier: string;
  /** The harness the session last ran on (undefined on its first turn). */
  lockedHarness?: Harness;
  /** The model the session last ran on (undefined on its first turn). */
  lockedModel?: string;
  config: RoutingConfig;
}

export interface AutoRouteLockResult {
  model: string;
  /** True when the router's pick was replaced to keep the session on its model. */
  pinned: boolean;
}

/**
 * Auto on a single agent picks a model once, on the session's first routed
 * turn, and then keeps it: switching model or harness mid-session loses
 * native context and caused most of Autobuild's problems. A later route keeps
 * the session's last model; if only its harness is known, it gets a model on
 * that harness from the table (this row first, then other rows), never a
 * different harness.
 */
export function lockAutoRoute({ routedModel, tier, lockedHarness, lockedModel, config }: AutoRouteLockInput): AutoRouteLockResult {
  if (lockedModel && lockedModel !== 'auto' && (!lockedHarness || harnessFromModel(lockedModel) === lockedHarness)) {
    return { model: lockedModel, pinned: lockedModel !== routedModel };
  }
  if (!lockedHarness || harnessFromModel(routedModel) === lockedHarness) {
    return { model: routedModel, pinned: false };
  }
  const order: RoutingUseCaseId[] = [
    ...(isRoutingUseCaseId(tier) ? [tier] : []),
    'fallback', 'build', 'plan', 'verify', 'refine', 'pr',
  ];
  for (const useCase of order) {
    const candidate = routingModelFor(config, useCase);
    if (harnessFromModel(candidate) === lockedHarness) return { model: candidate, pinned: true };
  }
  return { model: routedModel, pinned: false };
}

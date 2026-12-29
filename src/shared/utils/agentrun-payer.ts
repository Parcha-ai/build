import type { AgentRunCapabilitiesSummary, AgentRunHarnessInfo } from '../types/agentrun';

export function agentRunDefaultBox(capabilities?: AgentRunCapabilitiesSummary): string {
  const boxes = capabilities?.boxes.filter((box) => box.available) ?? [];
  if (capabilities?.defaultPlace === 'runner') return 'runner';
  return boxes.find((box) => box.id === capabilities?.defaultBox)?.id
    || boxes.find((box) => box.id === 'docker')?.id || boxes[0]?.id || 'runner';
}

/** Never infer billing from model/provider names, readiness, proxy billing or login flags. */
export function agentRunPayer(harness: AgentRunHarnessInfo, model: string | undefined, box: string): string | undefined {
  if (!harness.available || !model || !harness.readyModels?.includes(model) || !box) return undefined;
  const routes = harness.payers?.filter((route) => route.model === model && route.box === box);
  if (routes?.length !== 1) return undefined;
  const route = routes[0];
  if (!route.account?.trim() || /^(unknown|unavailable|none|n\/a)$/i.test(route.account.trim())) return undefined;
  if (route.kind === 'api') return `${route.account} API account`;
  // Self-hosted plan coding is restricted to the two supported ChatGPT harnesses.
  if (route.kind === 'plan' && ['pi', 'codex'].includes(harness.id)) return `${route.account} plan`;
  return undefined;
}

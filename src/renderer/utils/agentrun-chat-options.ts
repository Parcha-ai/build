import type { AgentRunCapabilitiesSummary, AgentRunHarnessInfo } from '../../shared/types/agentrun';
import { agentRunDefaultBox, agentRunPayer } from '../../shared/utils/agentrun-payer';

function harnessControls(harness: AgentRunHarnessInfo): string[] {
  const controls = [harness.steer ? 'Live steering' : 'Queued input'];
  if (harness.resume === 'exact') controls.push('Exact recovery');
  if (harness.resume === 'load') controls.push('Loads saved chat');
  if (harness.toolGate === 'every_call') controls.push('Checks each tool call');
  if (harness.toolGate === 'permission') controls.push('Checks permission requests');
  if (harness.toolGate === 'config') controls.push('Configured tool access');
  return controls;
}

/** Only the selected harness's ready list can confirm a saved or default model. */
export function agentRunChatOptions(capabilities?: AgentRunCapabilitiesSummary, harness?: string, model?: string, requestedBox?: string) {
  const harnesses = capabilities?.harnesses.filter((h) => h.available) ?? [];
  const active = harnesses.find((h) => h.id === harness) ?? harnesses.find((h) => h.id === 'codex') ?? harnesses[0];
  const models = Array.from(new Set(active?.readyModels ?? []));
  const selected = model && models.includes(model) ? model
    : active?.defaultModel && models.includes(active.defaultModel) ? active.defaultModel : models[0];
  const box = requestedBox || agentRunDefaultBox(capabilities);
  const payer = active && selected ? agentRunPayer(active, selected, box) : undefined;
  const controls = active ? harnessControls(active) : [];
  return { harnesses, active, models, selected, box, payer, controls };
}

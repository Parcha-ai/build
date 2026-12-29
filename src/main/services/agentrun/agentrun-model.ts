import type { AgentRunCapabilitiesSummary, AgentRunModelChoice, AgentRunModelOptions, AgentRunSessionConfig } from '../../../shared/types';
import { agentRunPayer } from '../../../shared/utils/agentrun-payer';
import type { AgentRunClient, AgentRunSelector } from './agentrun-client';
import { HistoryReader } from './agentrun-history';

function validModel(id: string): boolean {
  return id.length <= 512 && !/[\s\p{Cc}\p{Cf}]/u.test(id) && /^[^/]+\/.+$/.test(id);
}

/** Read the run's pinned revision, never the agent's current default or a local model catalogue. */
export async function readModelOptions(
  client: AgentRunClient, config: AgentRunSessionConfig, runId: string, caps: AgentRunCapabilitiesSummary, signal: AbortSignal,
): Promise<AgentRunModelOptions | undefined> {
  if (!client.ownerSession || (!caps.ownerModel && !caps.ownerModelDirect)) return;
  const run = await client.getRun(runId, signal);
  signal.throwIfAborted();
  if (run.run_id !== runId || run.agent_id !== config.agentId) throw new Error('AgentRun returned a different chat.');
  const { definition, archived, external } = await new HistoryReader(client, () => signal.throwIfAborted()).definition(run);
  const harness = caps.harnesses.find(h => h.id === config.harness);
  const box = run.place?.mode === 'runner' ? 'runner' : run.place?.mode === 'sandbox' ? run.place.box : undefined;
  const currentModel = definition?.model;
  // A fresh offer can change accounts even when the model ID stays the same.
  const savedPayer = config.model === currentModel && config.box === box ? config.payer : undefined;
  const currentPayer = savedPayer ?? (harness && box ? agentRunPayer(harness, currentModel, box) : undefined);
  const result: AgentRunModelOptions = {
    currentModel, currentPayer, currentEffort: run.effort,
    revision: run.revision ?? '', completed: run.status === 'completed',
    completedTurn: run.status === 'completed' && typeof run.completed_turn === 'string' ? run.completed_turn : undefined,
    directReason: external ? 'Externally managed agents do not allow model changes.' : undefined,
    direct: caps.ownerModelDirect === true && !external, effortOnly: caps.ownerModel === true, models: [],
  };
  if (!harness?.available) result.reason = harness?.reason || 'This harness is unavailable.';
  else if (!['pi', 'codex', 'claude-agent'].includes(config.harness)) {
    result.reason = harness.reason || `${harness.label} does not support changing a running chat’s model or effort.`;
  } else if (archived || run.archived_at) result.reason = 'This chat or agent is archived.';
  else if (run.kind !== 'agentic' || !run.revision || definition?.harness !== config.harness) {
    result.reason = 'The server did not identify a compatible chat revision.';
  } else if (result.completed && !result.completedTurn) result.reason = 'The server did not identify the completed turn.';
  else if (external && !result.effortOnly) result.reason = result.directReason;
  else {
    const plan = run.model_payer?.now === 'host_login' || currentModel?.startsWith('chatgpt/') ||
      currentPayer?.endsWith(' plan') ||
      (config.model === currentModel && config.payer?.endsWith(' plan'));
    for (const id of harness.readyModels ?? []) {
      if (!validModel(id) || (!result.direct && id !== currentModel)) continue;
      const payer = box ? agentRunPayer(harness, id, box) : undefined;
      const conflict = !payer && harness.payers?.some(p => p.model === id && p.box === box);
      const reason = conflict ? 'The server reported conflicting payer information.'
        : plan && payer?.endsWith(' API account')
          ? 'This chat must stay on its plan.' : undefined;
      const efforts = id !== currentModel || result.effortOnly ? harness.modelEffortLevels?.[id] ?? [] : [];
      result.models.push({ id, payer, efforts, reason });
    }
    if (!result.models.length) result.reason = 'This harness has no ready models for this chat.';
    else if (result.models.every(m => m.reason)) result.reason = result.models[0].reason;
    else if (!result.direct && !result.models.some(m => m.efforts.length)) {
      result.reason = 'The server offers no effort levels for this model.';
    }
  }
  return result;
}

/** Only these fields may be added to the message. Never forward arbitrary renderer data. */
export function modelSelector(options: AgentRunModelOptions | undefined, choice: AgentRunModelChoice): AgentRunSelector {
  if (!options) throw new Error('Start a new AgentRun chat to change model or effort.');
  if (options.reason) throw new Error(options.reason);
  if (!options.completed || !options.completedTurn) throw new Error('Wait for this turn to finish before changing model or effort.');
  if (choice.revision !== options.revision || (choice.completedTurn !== undefined && choice.completedTurn !== options.completedTurn)) {
    throw new Error('The chat has moved on. Review and confirm your choice again.');
  }
  const selected = options.models.find(m => m.id === choice.model);
  if (!selected || selected.reason) throw new Error(selected?.reason || 'This model is not ready for this harness.');
  if (choice.effort !== undefined && !selected.efforts.includes(choice.effort)) throw new Error('This effort is unavailable for the selected model.');
  if (choice.payer !== selected.payer || ((!selected.payer || options.currentPayer !== selected.payer) && choice.confirmed !== true)) {
    throw new Error('Review and confirm the payer for this model.');
  }
  const fence = { expect_mode: 'follow_up' as const, follow_up_after: options.completedTurn };
  if (choice.model === options.currentModel) {
    if (!options.effortOnly || !choice.effort || choice.effort === options.currentEffort) throw new Error('Choose a different supported effort.');
    return { ...fence, revision: options.revision, effort: choice.effort };
  }
  if (!options.direct) throw new Error('Start a new AgentRun chat to change model.');
  return { ...fence, model: selected.id, effort: choice.effort };
}

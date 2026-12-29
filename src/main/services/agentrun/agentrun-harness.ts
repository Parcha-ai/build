import type { AgentRunHarnessInfo, AgentRunPayer } from '../../../shared/types/agentrun';

type Data = Record<string, unknown>;
const isData = (v: unknown): v is Data => typeof v === 'object' && v !== null && !Array.isArray(v);
const data = (v: unknown): Data => isData(v) ? v : {};
const records = (v: unknown): Data[] => Array.isArray(v) ? v.filter(isData) : [];
const asText = (v: unknown): string | undefined => typeof v === 'string' && v.trim() ? v.trim() : undefined;
const strings = (v: unknown): string[] => Array.isArray(v)
  ? [...new Set(v.filter((s): s is string => typeof s === 'string' && !!s.trim()))] : [];

export function readHarness(h: Data): AgentRunHarnessInfo {
  const promises = data(h.promises);
  const models = strings(h.models);
  const readyModels = strings(h.ready_models).filter((model) => models.includes(model));
  const payers: AgentRunPayer[] = [];
  // Optional extension to v2. Beta.83 does not declare a payer. Never turn its
  // promises.billing or its list of enabled providers into an account identity.
  for (const { model, box, kind, account } of records(h.payers)) {
    if (typeof model !== 'string' || typeof box !== 'string' || !readyModels.includes(model)
      || (kind !== 'plan' && kind !== 'api') || typeof account !== 'string' || !account.trim()
      || account.length > 120 || /[\p{Cc}\p{Cf}]/u.test(account)) continue;
    payers.push({ model, box, kind, account: account.trim() });
  }
  return {
    id: String(h.id), label: asText(h.label) || String(h.id),
    available: h.available === true, reason: asText(h.reason), steer: h.steer === true,
    defaultModel: asText(h.default_model), models, readyModels, payers,
    resume: asText(promises.resume), toolGate: asText(promises.tool_gate),
    effortLevels: strings(h.effort_levels),
    modelEffortLevels: Object.fromEntries(Object.entries(data(h.model_effort_levels))
      .filter(([model]) => readyModels.includes(model)).map(([model, levels]) => [model, strings(levels)])),
  };
}

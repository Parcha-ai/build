import React, { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { AgentRunModelChoice, AgentRunModelOptions } from '../../../shared/types';
import { AgentRunBilling } from '../projects/AgentRunBilling';
import { btnGhost, btnPrimary, DialogShell, inputClass } from '../projects/workspace-ui';

const lockedTitle = 'Start a new AgentRun chat to change model';

/** Only main owns the original body and key. Never read the current draft here. */
export function RetryEarlierSend({ sessionId }: { sessionId: string }) {
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState('');
  const retry = async () => {
    setRetrying(true);
    setError('');
    try {
      await window.electronAPI.agentrun.retryHeldModelSend(sessionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetrying(false);
    }
  };
  return <>
    <button type="button" className="ml-2 underline" disabled={retrying} onClick={retry}>
      {retrying ? 'Retrying…' : 'Retry earlier send'}
    </button>
    {error && <p role="alert" className="text-amber">{error}</p>}
  </>;
}

export function agentRunSelection(options: AgentRunModelOptions, model: string, effort: string, confirmed: boolean, busy = false) {
  const current = model === options.currentModel;
  const target = options.models.find(row => row.id === model);
  const efforts = !target?.reason && (current ? options.effortOnly : options.direct) ? target?.efforts ?? [] : [];
  const changed = current ? options.effortOnly && !!effort && effort !== options.currentEffort : options.direct;
  const needsConsent = !target?.payer || target.payer !== options.currentPayer;
  const choice: AgentRunModelChoice | undefined = changed && target && !target.reason && !options.reason &&
    (!effort || efforts.includes(effort)) && (!needsConsent || confirmed)
    ? {
      model, effort: effort || undefined, revision: options.revision,
      completedTurn: options.completed && !busy ? options.completedTurn : undefined,
      payer: target.payer, confirmed: needsConsent && confirmed,
    } : undefined;
  return { target, efforts, needsConsent, choice };
}

export function agentRunChoiceBlock(options: AgentRunModelOptions | undefined, choice: AgentRunModelChoice | undefined, busy: boolean) {
  if (!choice) return;
  if (!options || options.reason) return options?.reason || 'Model changes are unavailable. Clear the selection to send.';
  if (busy || !options.completed) return 'Wait until the turn finishes to send, or clear the selection to steer now.';
  const current = agentRunSelection(options, choice.model, choice.effort || '', Boolean(choice.confirmed));
  if (!current.choice || choice.revision !== options.revision || choice.payer !== current.target?.payer ||
      (choice.completedTurn !== undefined && choice.completedTurn !== options.completedTurn)) {
    return 'The run changed. Choose the model and effort again.';
  }
}

export function AgentRunModelButton({ options, label, disabled, onOpen }: {
  options?: AgentRunModelOptions;
  label: string;
  disabled?: boolean;
  onOpen: () => void;
}) {
  if (!options?.direct || options.reason) {
    return <span className="min-w-0 truncate" title={options?.reason || options?.directReason || lockedTitle}>{label}</span>;
  }
  return (
    <button type="button" className="build-composer-text-btn min-w-0 max-w-full overflow-hidden"
      aria-haspopup="dialog" title="Choose the model for the next message" disabled={disabled} onClick={onOpen}>
      <span className="min-w-0 truncate">{label}</span>
      <ChevronDown size={11} strokeWidth={2.4} className="flex-none text-fg-4" />
    </button>
  );
}

export function AgentRunModelNotice({ choice, reason, onClear }: {
  choice?: AgentRunModelChoice;
  reason?: string;
  onClear: () => void;
}) {
  if (!choice && !reason) return null;
  return (
    <div role="status" className="mb-2 break-words text-[12px] text-fg-3">
      {choice && <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1">Next message · {choice.model} · {choice.effort || 'Default effort'}</span>
        <button type="button" className="shrink-0 underline" onClick={onClear}>Clear</button>
      </div>}
      {reason && <p>{reason}</p>}
    </div>
  );
}

export function AgentRunModelPicker({ options, choice, busy, onClose, onChoose }: {
  options: AgentRunModelOptions;
  choice?: AgentRunModelChoice;
  busy: boolean;
  onClose: () => void;
  onChoose: (choice: AgentRunModelChoice) => void;
}) {
  const [model, setModel] = useState((options.direct && choice?.model) || options.currentModel || '');
  const [effort, setEffort] = useState(choice?.model === model ? choice.effort || '' : '');
  const [accepted, setAccepted] = useState('');
  const route = JSON.stringify([options.revision, options.completedTurn, options.currentPayer, model, effort,
    options.models.find(row => row.id === model)?.payer]);
  const checked = accepted === route;
  const { target, efforts, needsConsent, choice: selection } = agentRunSelection(options, model, effort, checked, busy);
  const same = model === options.currentModel;
  const problem = options.reason || target?.reason || (!target ? 'Select a ready model.' : undefined);
  return (
    <DialogShell title={options.direct ? 'Model and effort' : 'Effort'} onClose={onClose}
      subtitle={busy || !options.completed
        ? 'Send your next message after the current turn finishes.'
        : 'This change takes effect when you send your next message.'}
      footer={<>
        <button className={btnGhost} onClick={onClose}>Cancel</button>
        <button className={btnPrimary} disabled={!selection} onClick={() => selection && onChoose(selection)}>
          Use for next message
        </button>
      </>}>
      <div className="space-y-3 text-[12px] text-fg-3">
        {options.direct ? <label className="block">Model
          <select autoFocus className={`${inputClass} mt-1`} value={model} onChange={e => {
            setModel(e.target.value);
            setEffort('');
            setAccepted('');
          }}>
            {!target && <option value={model} disabled>{model || 'Select a model'}</option>}
            {options.models.map(row => <option key={row.id} value={row.id} disabled={!!row.reason}>
              {row.id}{row.reason ? ` · ${row.reason}` : ''}
            </option>)}
          </select>
        </label> : <div className="break-words">{options.currentModel}
          {options.directReason && <p className="mt-1">{options.directReason}</p>}
        </div>}
        {!!efforts.length && <label className="block">Effort
          <select autoFocus={!options.direct} className={`${inputClass} mt-1`} value={effort}
            onChange={e => { setEffort(e.target.value); setAccepted(''); }}>
            <option value="">{same ? `Keep current (${options.currentEffort || 'server default'})` : 'Server default'}</option>
            {efforts.map(level => <option key={level} value={level}>{level}</option>)}
          </select>
        </label>}
        <AgentRunBilling payer={target?.payer} previousPayer={options.currentPayer} checked={checked} problem={problem}
          onConfirm={needsConsent ? value => setAccepted(value ? route : '') : undefined} />
      </div>
    </DialogShell>
  );
}

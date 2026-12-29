import React from 'react';

/** New chats and changes on an existing run require the same explicit consent. */
export function AgentRunBilling({ payer, previousPayer, saved, checked, onConfirm, problem }: {
  payer?: string;
  previousPayer?: string;
  saved?: boolean;
  checked: boolean;
  onConfirm?: (checked: boolean) => void;
  problem?: string;
}) {
  return (
    <div className="space-y-1.5" aria-live="polite">
      <div className="flex items-baseline gap-2">{payer && 'Payer'}
        <strong className="min-w-0 break-words font-medium text-fg">{payer || 'Unknown payer'}</strong>
      </div>
      {problem ? <p role="alert">{problem}</p> : (onConfirm || saved) && <>
        {previousPayer && <p className="break-words">The current payer is {previousPayer}.</p>}
        {!payer && <p>This server does not say who pays. Its own provider account or plan may be charged.</p>}
        {saved ? <p>Confirmed for this server, agent and model.</p> :
          <label className="flex items-center gap-2 text-fg">
            <input type="checkbox" checked={checked} onChange={e => onConfirm?.(e.target.checked)} />
            I accept possible charges for this server, agent and model.
          </label>}
      </>}
    </div>
  );
}

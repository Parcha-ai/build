import React, { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';

/**
 * A finished turn's working steps (progress remarks and tool calls) folded into one row, as
 * Codex's app shows "Worked for …" above the final answer. Expanding shows them in order.
 */
export default function WorkLogGroup({ duration, toolCount, remarkCount, children }: {
  duration?: string;
  toolCount: number;
  remarkCount: number;
  children: React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const parts = [
    toolCount > 0 ? `${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}` : '',
    remarkCount > 0 ? `${remarkCount} ${remarkCount === 1 ? 'update' : 'updates'}` : '',
  ].filter(Boolean);

  return (
    <div data-testid="work-log-group">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
        className="flex items-center gap-1.5 py-1 text-left text-[12.5px] text-fg-3 transition-colors hover:text-fg-2"
      >
        {expanded ? <ChevronDown size={12} strokeWidth={2.4} /> : <ChevronRight size={12} strokeWidth={2.4} />}
        <span className="text-fg-2">{duration ? `Worked for ${duration}` : 'Worked'}</span>
        {parts.length > 0 && <span className="text-fg-4">· {parts.join(' · ')}</span>}
      </button>
      {expanded && (
        <div className="mt-1 space-y-3 border-l border-white/[0.07] pl-3 text-fg-2" data-testid="work-log-steps">
          {children}
        </div>
      )}
    </div>
  );
}

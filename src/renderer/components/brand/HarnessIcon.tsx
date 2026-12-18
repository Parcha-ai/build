import React from 'react';
import { Asterisk, Braces, Cpu, MousePointer2, Orbit, Sparkles, SquareTerminal, type LucideIcon } from 'lucide-react';
import type { Harness } from '../../../shared/types';

const ICONS: Record<Harness, { icon: LucideIcon; label: string }> = {
  claude: { icon: Asterisk, label: 'Claude' },
  codex: { icon: SquareTerminal, label: 'Codex' },
  cursor: { icon: MousePointer2, label: 'Cursor' },
  antigravity: { icon: Orbit, label: 'Antigravity' },
  gemini: { icon: Sparkles, label: 'Gemini' },
  opencode: { icon: Braces, label: 'OpenCode' },
  prime: { icon: Cpu, label: 'Prime' },
  custom: { icon: Cpu, label: 'Custom harness' },
};

/** A small monochrome mark for the harness an agent runs on; the name shows on hover. */
export default function HarnessIcon({ harness, size = 12, className = '' }: { harness: Harness; size?: number; className?: string }) {
  const entry = ICONS[harness] || ICONS.custom;
  const Icon = entry.icon;
  return (
    <span data-harness-icon={harness} title={entry.label} aria-label={entry.label} role="img" className={`inline-flex flex-shrink-0 items-center text-fg-4 ${className}`}>
      <Icon size={size} strokeWidth={2} aria-hidden />
    </span>
  );
}

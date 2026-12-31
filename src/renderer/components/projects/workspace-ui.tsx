import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MachineConnectionState } from '../../../shared/types/workspace';

/** Connection dot: green connected, amber connecting, red error, hollow otherwise. */
export function ConnectionDot({ state, size = 6, className = '' }: { state: MachineConnectionState; size?: number; className?: string }) {
  const cls =
    state === 'connected'
      ? 'bg-diff-add'
      : state === 'connecting'
        ? 'bg-amber status-pulse'
        : state === 'error' || state === 'refused' || state === 'unreachable'
          ? 'bg-diff-del'
          : 'shadow-[inset_0_0_0_1.2px_#666666]';
  return (
    <span
      className={`inline-block flex-shrink-0 rounded-full ${cls} ${className}`}
      style={{ width: size, height: size }}
      aria-label={connectionLabel(state)}
    />
  );
}

export function connectionLabel(state: MachineConnectionState): string {
  switch (state) {
    case 'connected': return 'Connected';
    case 'connecting': return 'Connecting…';
    case 'error': return 'Connection error';
    case 'signed-out': return 'Signed out';
    case 'unreachable': return 'Unreachable';
    case 'refused': return 'Refused (403)';
    case 'disconnected': return 'Disconnected';
    default: return 'Not connected';
  }
}

/**
 * A menu/popover rendered in a portal at fixed coordinates under an anchor, so
 * the sidebar's scroll container never clips it. Closes on outside click / Esc.
 */
export function AnchoredPopover({
  anchor,
  onClose,
  children,
  align = 'right',
  width,
  className = 'build-composer-menu',
  prefer = 'below',
}: {
  anchor: HTMLElement | null;
  onClose: () => void;
  children: React.ReactNode;
  align?: 'left' | 'right';
  width?: number;
  className?: string;
  /** Side to open on when it fits ('above' for menus anchored on the composer). */
  prefer?: 'below' | 'above';
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    const el = ref.current;
    const w = el?.offsetWidth || width || 200;
    const h = el?.offsetHeight || 0;
    let left = align === 'right' ? r.right - w : r.left;
    left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
    let top = r.bottom + 4;
    if (prefer === 'above' && h && r.top - h - 4 >= 8) top = r.top - h - 4;
    else if (h && top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 4);
    setPos({ top, left });
  }, [anchor, align, width, prefer]);

  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return createPortal(
    <>
      <div className="fixed inset-0 z-[60]" onMouseDown={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }} />
      <div
        ref={ref}
        role="menu"
        className={`fixed z-[61] rounded-lg ${className}`}
        style={{ top: pos?.top ?? -9999, left: pos?.left ?? -9999, minWidth: width ?? 200, visibility: pos ? 'visible' : 'hidden' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </>,
    document.body,
  );
}

export function MenuItem({
  icon,
  children,
  onClick,
  danger,
  selected,
  disabled,
  hint,
}: {
  icon?: React.ReactNode;
  children: React.ReactNode;
  onClick: () => void;
  danger?: boolean;
  selected?: boolean;
  disabled?: boolean;
  hint?: React.ReactNode;
}) {
  return (
    <button
      role="menuitem"
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`build-composer-menu-item ${selected ? 'is-selected' : ''} ${danger ? '!text-diff-del-text' : ''}`}
    >
      {icon && <span className="w-[14px] flex-shrink-0 flex items-center justify-center text-fg-4">{icon}</span>}
      <span className="flex-1 min-w-0 truncate text-left">{children}</span>
      {hint && <span className="flex-shrink-0 text-fg-5">{hint}</span>}
    </button>
  );
}

/** Modal shell: rounded-xl Graphite dialog with a dim backdrop. */
export function DialogShell({
  title,
  subtitle,
  onClose,
  children,
  footer,
  width = 520,
}: {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  width?: number;
}) {
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        className="max-w-[calc(100vw-48px)] max-h-[calc(100vh-64px)] flex flex-col rounded-xl bg-ink-2 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1),0_24px_64px_rgba(0,0,0,0.5)] font-sans"
        style={{ width }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="px-5 pt-4 pb-3">
          <h2 className="text-[15px] font-semibold tracking-tight text-fg">{title}</h2>
          {subtitle && <p className="mt-0.5 text-[12px] text-fg-4">{subtitle}</p>}
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto px-5 pb-4">{children}</div>
        {footer && <div className="px-5 py-3 border-t border-line flex items-center justify-end gap-2">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export const btnPrimary =
  'h-8 px-3.5 rounded-lg bg-[#EDEDED] text-[#0F0F0F] text-[13px] font-semibold hover:bg-white disabled:opacity-40 disabled:cursor-not-allowed transition-colors';
export const btnSecondary =
  'h-8 px-3.5 rounded-lg text-[13px] text-fg-2 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.14)] hover:bg-claude-surface-hover hover:text-fg disabled:opacity-40 disabled:cursor-not-allowed transition-colors';
export const btnGhost =
  'h-8 px-3 rounded-lg text-[13px] text-fg-3 hover:text-fg hover:bg-claude-surface-hover disabled:opacity-40 transition-colors';
export const inputClass =
  'w-full h-8 px-2.5 rounded-lg bg-ink-3 text-[13px] text-fg placeholder:text-fg-5 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)] focus:outline-none focus:shadow-[inset_0_0_0_1px_rgb(var(--accent-rgb)/0.6)]';

/** Small confirm dialog. */
export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  danger,
  onConfirm,
  onCancel,
}: {
  title: string;
  body: React.ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <DialogShell
      title={title}
      onClose={onCancel}
      width={420}
      footer={
        <>
          <button className={btnGhost} onClick={onCancel}>Cancel</button>
          <button
            className={danger ? 'h-8 px-3.5 rounded-lg bg-diff-del text-white text-[13px] font-semibold hover:brightness-110' : btnPrimary}
            onClick={onConfirm}
            autoFocus
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      <div className="text-[13px] leading-relaxed text-fg-3">{body}</div>
    </DialogShell>
  );
}

import React, { forwardRef, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';

const MARGIN = 8;
const GAP = 8;

/**
 * Renders a composer menu above its anchor in a body-level layer, so a narrow
 * chat pane (or a zoomed-in window) can't clip it. Right-aligned to the anchor,
 * shifted right when it would run off the left edge, and given
 * `--menu-max-h` (the room above the anchor) so columns can scroll instead of
 * overflowing the window.
 */
const FloatingAboveAnchor = forwardRef<HTMLDivElement, {
  anchor: HTMLElement | null;
  children: React.ReactNode;
  className?: string;
}>(function FloatingAboveAnchor({ anchor, children, className = '' }, ref) {
  const [layout, setLayout] = useState<{ bottom: number; left: number; maxH: number } | null>(null);
  const innerRef = React.useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!anchor) return;
    const place = () => {
      const r = anchor.getBoundingClientRect();
      const w = innerRef.current?.offsetWidth ?? 0;
      const left = Math.max(MARGIN, Math.min(r.right - w, window.innerWidth - w - MARGIN));
      setLayout({ bottom: window.innerHeight - r.top + GAP, left, maxH: Math.max(120, r.top - GAP - MARGIN) });
    };
    place();
    // Width changes when the hovered harness swaps the model column.
    const observer = new ResizeObserver(place);
    if (innerRef.current) observer.observe(innerRef.current);
    window.addEventListener('resize', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [anchor]);

  return createPortal(
    <div
      ref={(el) => {
        innerRef.current = el;
        if (typeof ref === 'function') ref(el);
        else if (ref) ref.current = el;
      }}
      className={`fixed z-[61] ${className}`}
      style={{
        bottom: layout?.bottom ?? 0,
        left: layout?.left ?? -9999,
        visibility: layout ? 'visible' : 'hidden',
        ['--menu-max-h' as string]: `${layout?.maxH ?? 400}px`,
      }}
    >
      {children}
    </div>,
    document.body,
  );
});

export default FloatingAboveAnchor;

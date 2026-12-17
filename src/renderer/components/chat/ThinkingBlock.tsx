import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Brain, Loader2, ChevronRight, ChevronDown, Zap } from 'lucide-react';
import { flattenThinking, nextRevealCount, trimRevealStart } from '../../../shared/utils/thinking-line';
import type { CompactionStatus } from '../../../shared/types';

interface ThinkingBlockProps {
  content: string;
  isStreaming?: boolean;
  isCompacting?: boolean;
  compactionStatus?: (CompactionStatus & { startTime?: number; postTokens?: number }) | null;
  gstackColor?: string; // GStack mode accent color (e.g. '#f59e0b' for CEO)
  gstackLabel?: string; // GStack mode short name (e.g. 'CEO')
}

export default function ThinkingBlock({ content, isStreaming, isCompacting, compactionStatus, gstackColor, gstackLabel }: ThinkingBlockProps) {
  // Collapsed by default: just the status row. Click to read the reasoning.
  const [isExpanded, setIsExpanded] = useState(false);
  const expandedRef = useRef<HTMLDivElement>(null);
  const [elapsedTime, setElapsedTime] = useState('');

  // Update elapsed time for compaction
  useEffect(() => {
    if (!compactionStatus?.startTime) {
      setElapsedTime('');
      return;
    }

    const updateTime = () => {
      const elapsed = Date.now() - (compactionStatus.startTime || 0);
      const seconds = Math.floor(elapsed / 1000);
      const minutes = Math.floor(seconds / 60);
      const remainingSeconds = seconds % 60;

      if (minutes > 0) {
        setElapsedTime(`${minutes}m ${remainingSeconds}s`);
      } else {
        setElapsedTime(`${seconds}s`);
      }
    };

    updateTime();
    const interval = setInterval(updateTime, 1000);
    return () => clearInterval(interval);
  }, [compactionStatus?.startTime]);

  // Auto-scroll expanded view to bottom when new content arrives
  useEffect(() => {
    if (isExpanded && expandedRef.current) {
      expandedRef.current.scrollTop = expandedRef.current.scrollHeight;
    }
  }, [content, isExpanded]);

  // Format compaction status line like Claude Code
  const compactionStatusLine = (() => {
    if (!compactionStatus) return '';

    const parts: string[] = [];

    // Add elapsed time
    if (elapsedTime) {
      parts.push(elapsedTime);
    }

    // Add token reduction if available
    if (compactionStatus.preTokens && compactionStatus.postTokens) {
      const reduction = compactionStatus.preTokens - compactionStatus.postTokens;
      parts.push(`↓ ${reduction.toLocaleString()} tokens`);
    } else if (compactionStatus.preTokens && compactionStatus.isCompacting) {
      // Show pre-token count while compacting
      parts.push(`${compactionStatus.preTokens.toLocaleString()} tokens`);
    }

    return parts.length > 0 ? `(${parts.join(' • ')})` : '';
  })();

  // Graphite: quiet single-line row. Accent (or GStack colour) only while live.
  const hasGStack = !isCompacting && gstackColor;
  const isLive = Boolean(isStreaming || isCompacting);
  const dotStyle = hasGStack ? { backgroundColor: gstackColor } : undefined;
  const labelStyle = hasGStack && !isLive ? { color: gstackColor } : undefined;
  const baseLabel = isCompacting ? 'Compacting' : isStreaming ? 'Thinking' : 'Thought';
  const label = hasGStack ? `[${gstackLabel}] ${baseLabel}` : baseLabel;
  const Icon = isCompacting ? Zap : Brain;
  // While reasoning streams (collapsed), the reasoning itself replaces the label.
  const marqueeText = isStreaming && !isCompacting && !isExpanded ? flattenThinking(content) : '';
  const showMarquee = Boolean(marqueeText);

  return (
    <div className="text-[12.5px]">
      {/* Header row - clickable */}
      <button
        onClick={() => setIsExpanded(!isExpanded)}
        className="flex w-full max-w-full items-center gap-1.5 py-0.5 text-left text-fg-4 transition-colors hover:text-fg-3"
      >
        {/* Expand/collapse chevron */}
        {isExpanded ? (
          <ChevronDown size={11} className="flex-shrink-0" />
        ) : (
          <ChevronRight size={11} className="flex-shrink-0" />
        )}

        {/* Live status dot */}
        {isLive ? (
          <span
            className="status-pulse h-[7px] w-[7px] flex-shrink-0 rounded-full bg-accent"
            style={dotStyle}
          />
        ) : (
          <Icon size={12} className="flex-shrink-0 text-fg-5" />
        )}

        {/* Label, or the live reasoning marquee in its place */}
        {showMarquee ? (
          <ThinkingMarquee text={marqueeText} />
        ) : (
          <span className={isLive ? 'text-shimmer font-medium' : ''} style={labelStyle}>{label}</span>
        )}

        {/* Compaction telemetry */}
        {isCompacting && isExpanded && compactionStatusLine && (
          <span className="font-mono text-[11px] text-fg-5">{compactionStatusLine}</span>
        )}

        {/* Loading spinner for active thinking/compacting */}
        {isLive && !showMarquee && (
          <Loader2 size={11} className="flex-shrink-0 animate-spin text-fg-5" />
        )}

      </button>

      {/* Expanded content - fixed height with scroll, won't push input down */}
      {isExpanded && (content || isCompacting) && (
        <div
          ref={expandedRef}
          className="ml-[5px] mt-1 max-h-64 overflow-y-auto scroll-smooth border-l border-line pl-3"
        >
          {isCompacting ? (
            <p className="text-[13px] leading-relaxed text-fg-4">
              Compacting conversation... {compactionStatusLine} Summarizing conversation context to optimize token usage...
            </p>
          ) : (
            <div className="prose prose-invert prose-sm max-w-none text-[13px] leading-relaxed text-fg-4 prose-p:my-1.5 prose-headings:my-2 prose-headings:text-[13px] prose-headings:text-fg-3 prose-ul:my-1.5 prose-ol:my-1.5 prose-li:my-0.5 prose-pre:my-2 prose-code:text-fg-3 prose-strong:text-fg-3">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** On mount mid-stream, start this far back so the line begins full instead of replaying everything. */
const MARQUEE_MOUNT_LOOKBACK = 120;
/** Glide smoothing: the line closes ~63% of the gap to its target every this many ms. */
const MARQUEE_GLIDE_MS = 45;
/** The glide never trails the newest character by more than this, so it is never clipped. */
const MARQUEE_MAX_LAG_PX = 4;

/**
 * One-line "stream of consciousness" of the live reasoning. Reasoning arrives
 * in bursts; this types it out at a steady reading pace (nextRevealCount) and
 * glides the line left a little every frame, so it flows instead of jumping.
 */
function ThinkingMarquee({ text }: { text: string }) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const lineRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const revealed = useRef(Math.max(0, text.length - MARQUEE_MOUNT_LOOKBACK));
  const [win, setWin] = useState(() => {
    const end = Math.floor(revealed.current);
    return { start: trimRevealStart(text, 0, end), end };
  });
  const winRef = useRef(win);
  winRef.current = win;
  const shownRef = useRef(text.slice(win.start, win.end));
  shownRef.current = text.slice(win.start, win.end);
  const shift = useRef(0); // current translateX, px (positive = moved left)
  const targetShift = useRef(0);
  const lastWidth = useRef(0);
  const lastStart = useRef(win.start);

  // After each render: measure. A trim (start moved, end unchanged) removes text
  // on the left; move the line by the same width so nothing visibly jumps.
  useLayoutEffect(() => {
    const box = boxRef.current;
    const line = lineRef.current;
    if (!box || !line) return;
    const width = line.scrollWidth;
    if (win.start !== lastStart.current) shift.current -= lastWidth.current - width;
    lastStart.current = win.start;
    lastWidth.current = width;
    targetShift.current = Math.max(0, width - box.clientWidth);
    line.style.transform = `translateX(${-shift.current}px)`;
  }, [win]);

  useEffect(() => {
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(100, now - last);
      last = now;
      const full = textRef.current;
      let current = winRef.current;
      if (full.slice(current.start, current.end) !== shownRef.current) {
        // The store trims very long reasoning from the front, shifting every index:
        // find the shown text again and carry on. Otherwise it's a new block: restart from its tail.
        const found = shownRef.current ? full.lastIndexOf(shownRef.current) : -1;
        if (found >= 0) {
          const delta = found - current.start;
          revealed.current += delta;
          current = { start: found, end: current.end + delta };
        } else {
          revealed.current = Math.max(0, full.length - MARQUEE_MOUNT_LOOKBACK);
          const end = Math.floor(revealed.current);
          current = { start: trimRevealStart(full, 0, end), end };
          shift.current = 0;
        }
        winRef.current = current;
        shownRef.current = full.slice(current.start, current.end);
        lastStart.current = current.start;
        setWin(current);
      }
      revealed.current = reduceMotion ? full.length : nextRevealCount(revealed.current, full.length, dt);
      const end = Math.floor(revealed.current);
      const start = Math.min(current.start, end);
      const trimmed = trimRevealStart(full, start, current.end);
      if (trimmed !== start) setWin({ start: trimmed, end: current.end }); // trim alone, so its width is measurable
      else if (end !== winRef.current.end || start !== winRef.current.start) setWin({ start, end });
      // Glide toward the target every frame.
      const line = lineRef.current;
      if (line) {
        const gap = targetShift.current - shift.current;
        shift.current = reduceMotion || Math.abs(gap) < 0.25 ? targetShift.current : shift.current + gap * (1 - Math.exp(-dt / MARQUEE_GLIDE_MS));
        shift.current = Math.max(shift.current, targetShift.current - MARQUEE_MAX_LAG_PX);
        line.style.transform = `translateX(${-shift.current}px)`;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, []);

  // Row width changes (panel resize): re-measure the target.
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const ro = new ResizeObserver(() => {
      const line = lineRef.current;
      if (line) targetShift.current = Math.max(0, line.scrollWidth - box.clientWidth);
    });
    ro.observe(box);
    return () => ro.disconnect();
  }, []);

  return (
    <span
      ref={boxRef}
      data-testid="thinking-live-line"
      className="relative min-w-0 flex-1 overflow-hidden whitespace-nowrap"
      style={{
        maskImage: 'linear-gradient(to right, transparent, black 18%)',
        WebkitMaskImage: 'linear-gradient(to right, transparent, black 18%)',
      }}
    >
      <span ref={lineRef} className="text-shimmer inline-block will-change-transform">{text.slice(win.start, win.end)}</span>
    </span>
  );
}

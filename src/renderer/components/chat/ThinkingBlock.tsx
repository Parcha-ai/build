import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Brain, Loader2, ChevronRight, ChevronDown, Zap } from 'lucide-react';
import { thinkingMarqueeWindow } from '../../../shared/utils/thinking-line';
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
  const marquee = isStreaming && !isCompacting && !isExpanded ? thinkingMarqueeWindow(content) : null;
  const showMarquee = Boolean(marquee?.text);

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
        {showMarquee && marquee ? (
          <ThinkingMarquee text={marquee.text} start={marquee.start} />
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

/**
 * One-line marquee of the streaming reasoning: newest text is pinned to the
 * right edge and the line glides left as tokens arrive; older text fades out.
 */
function ThinkingMarquee({ text, start }: { text: string; start: number }) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const lineRef = useRef<HTMLSpanElement>(null);
  const lastStart = useRef(start);

  const place = (animate: boolean) => {
    const box = boxRef.current;
    const line = lineRef.current;
    if (!box || !line) return;
    const shift = Math.max(0, line.scrollWidth - box.clientWidth);
    line.style.transition = animate ? 'transform 700ms cubic-bezier(0.25, 0.1, 0.25, 1)' : 'none';
    line.style.transform = `translateX(${-shift}px)`;
  };

  // New tokens: glide left. When the window jumps (older text dropped), re-pin instantly.
  useLayoutEffect(() => {
    place(lastStart.current === start);
    lastStart.current = start;
  }, [text, start]);

  // Row width changes (panel resize): re-pin instantly. Ignore the observer's
  // initial callback so it doesn't cancel the glide in flight.
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    let width = box.clientWidth;
    const ro = new ResizeObserver(() => {
      if (box.clientWidth === width) return;
      width = box.clientWidth;
      place(false);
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
        maskImage: 'linear-gradient(to right, transparent, black 15%)',
        WebkitMaskImage: 'linear-gradient(to right, transparent, black 15%)',
      }}
    >
      <span ref={lineRef} className="text-shimmer inline-block will-change-transform">{text}</span>
    </span>
  );
}

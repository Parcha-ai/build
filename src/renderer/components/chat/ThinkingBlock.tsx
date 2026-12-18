import React, { useState, useEffect, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Brain, Loader2, ChevronRight, ChevronDown, Zap } from 'lucide-react';
import { advanceTicker, thinkingThoughts, TICKER_MAX_BACKLOG, type TickerState } from '../../../shared/utils/thinking-line';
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
  const sentences = isStreaming && !isCompacting && !isExpanded ? thinkingThoughts(content) : [];
  const showMarquee = sentences.length > 0;

  return (
    <div className="text-[12.5px]">
      {/* Header row - clickable */}
      <button
        onClick={() => setIsExpanded(!isExpanded)}
        className={`flex w-full max-w-full gap-1.5 py-0.5 text-left text-fg-4 transition-colors hover:text-fg-3 ${showMarquee ? 'items-start' : 'items-center'}`}
      >
        {/* Expand/collapse chevron */}
        {isExpanded ? (
          <ChevronDown size={11} className="flex-shrink-0" />
        ) : (
          <ChevronRight size={11} className={`flex-shrink-0 ${showMarquee ? 'mt-[4px]' : ''}`} />
        )}

        {/* Live status dot */}
        {isLive ? (
          <span
            className={`status-pulse h-[7px] w-[7px] flex-shrink-0 rounded-full bg-accent ${showMarquee ? 'mt-[6px]' : ''}`}
            style={dotStyle}
          />
        ) : (
          <Icon size={12} className="flex-shrink-0 text-fg-5" />
        )}

        {/* Label, or the live reasoning marquee in its place */}
        {showMarquee ? (
          <ThinkingTicker sentences={sentences} />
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
 * The live reasoning, one sentence at a time: each complete sentence is typed
 * out at a steady pace, held briefly, then replaced by the next (advanceTicker).
 * Long sentences wrap. Falls behind gracefully by skipping to the newest.
 */
function ThinkingTicker({ sentences }: { sentences: string[] }) {
  const sentencesRef = useRef(sentences);
  sentencesRef.current = sentences;
  // Start no further back than the ticker would ever lag (so a remount mid-stream doesn't replay it all).
  const state = useRef<TickerState>({ index: Math.max(0, sentences.length - 1 - TICKER_MAX_BACKLOG), typed: 0, heldMs: 0 });
  const [shown, setShown] = useState({ index: state.current.index, chars: 0 });

  useEffect(() => {
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(100, now - last);
      last = now;
      const list = sentencesRef.current;
      let next = advanceTicker(state.current, list, dt);
      if (reduceMotion && list[next.index]) next = { ...next, typed: list[next.index].length };
      state.current = next;
      const chars = Math.floor(next.typed);
      setShown((prev) => (prev.index === next.index && prev.chars === chars ? prev : { index: next.index, chars }));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, []);

  // Grow-only height: once a thought has wrapped to 2–3 lines the tab keeps
  // that height for the rest of the turn instead of bouncing back to one line.
  const boxRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const tallest = useRef(0);
  useEffect(() => {
    const box = boxRef.current;
    const text = textRef.current;
    if (!box || !text) return;
    const grow = () => {
      const height = text.getBoundingClientRect().height;
      if (height > tallest.current) {
        tallest.current = height;
        box.style.minHeight = `${height}px`;
      }
    };
    grow();
    const ro = new ResizeObserver(grow);
    ro.observe(text);
    return () => ro.disconnect();
  }, []);

  const sentence = sentences[shown.index] || '';
  return (
    <span ref={boxRef} data-testid="thinking-live-line" className="block min-w-0 flex-1 whitespace-normal break-words leading-[1.45]">
      <span ref={textRef} className="block">
        <span key={shown.index} className="thinking-sentence-in">
          <span className="text-shimmer">{sentence.slice(0, shown.chars)}</span>
        </span>
      </span>
    </span>
  );
}

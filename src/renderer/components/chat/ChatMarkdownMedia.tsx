import React from 'react';
import { chatMediaSrc, isChatVideoPath } from '../../../shared/utils/chat-media';

interface ChatMarkdownMediaProps {
  src?: string;
  alt?: string;
  sessionId?: string;
}

/** Markdown image in a chat reply: local/remote files load via build-media://, videos play inline. */
export default function ChatMarkdownMedia({ src, alt, sessionId }: ChatMarkdownMediaProps) {
  const [failed, setFailed] = React.useState(false);
  const [zoomed, setZoomed] = React.useState(false);
  const resolved = chatMediaSrc(src, sessionId);
  React.useEffect(() => setFailed(false), [resolved]);

  if (!resolved || failed) {
    return (
      <span className="not-prose inline-flex items-center gap-1 rounded-md bg-[#1E1E1E] px-1.5 py-0.5 text-[12px] text-fg-4" title={src}>
        {alt || src?.split('/').pop() || 'Image'} — unavailable
      </span>
    );
  }

  const frame = 'not-prose my-3 block max-w-full overflow-hidden rounded-xl shadow-[inset_0_0_0_1px_rgba(255,255,255,0.07)]';
  if (isChatVideoPath(src || '')) {
    return (
      <video
        src={resolved}
        controls
        loop
        playsInline
        preload="metadata"
        className={`${frame} max-h-[480px]`}
        aria-label={alt}
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <img
      src={resolved}
      alt={alt}
      title={alt}
      className={`${frame} cursor-zoom-in ${zoomed ? 'max-h-none' : 'max-h-[480px]'}`}
      onClick={() => setZoomed((value) => !value)}
      onError={() => setFailed(true)}
    />
  );
}

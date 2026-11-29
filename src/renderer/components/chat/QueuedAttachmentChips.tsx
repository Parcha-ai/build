import React from 'react';
import { FileCode, Image, Target } from 'lucide-react';

interface QueuedAttachment {
  type?: string;
  name: string;
  content?: string;
  screenshot?: string;
}

function queuedAttachment(value: unknown): QueuedAttachment | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.name !== 'string' || !candidate.name.trim()) return null;
  return {
    type: typeof candidate.type === 'string' ? candidate.type : undefined,
    name: candidate.name,
    content: typeof candidate.content === 'string' ? candidate.content : undefined,
    screenshot: typeof candidate.screenshot === 'string' ? candidate.screenshot : undefined,
  };
}

function attachmentImageSource(attachment: QueuedAttachment): string | null {
  const imageData = attachment.type === 'image'
    ? attachment.content
    : attachment.type === 'dom_element'
      ? attachment.screenshot
      : undefined;
  if (!imageData) return null;
  return imageData.startsWith('data:') ? imageData : `data:image/png;base64,${imageData}`;
}

export function QueuedAttachmentChips({ attachments }: { attachments?: unknown[] }) {
  const visibleAttachments = (attachments || [])
    .map(queuedAttachment)
    .filter((attachment): attachment is QueuedAttachment => Boolean(attachment));
  if (visibleAttachments.length === 0) return null;

  return (
    <div className="mt-2 flex flex-wrap gap-1.5" data-testid="queued-attachment-chips">
      {visibleAttachments.map((attachment, index) => {
        const imageSource = attachmentImageSource(attachment);
        const Icon = attachment.type === 'dom_element'
          ? Target
          : attachment.type === 'image'
            ? Image
            : FileCode;
        return (
          <div
            key={`${attachment.name}-${index}`}
            className="flex max-w-[240px] items-center gap-1.5 overflow-hidden bg-ink-4 pr-2 text-[11px] text-fg-2"
            title={attachment.name}
          >
            {imageSource ? (
              <img
                src={imageSource}
                alt=""
                className="h-8 w-10 shrink-0 border-r border-white/[0.07] bg-black/30 object-cover"
              />
            ) : (
              <span className="flex h-8 w-8 shrink-0 items-center justify-center border-r border-white/[0.07]">
                <Icon size={12} className="text-fg-3" />
              </span>
            )}
            <Icon size={10} className="shrink-0 text-fg-4" />
            <span className="truncate font-mono">{attachment.name}</span>
          </div>
        );
      })}
    </div>
  );
}

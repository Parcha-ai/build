import React from 'react';
import { bareUrlFromInlineCode, chatFilePathFromHref, classifyChatLink } from '../../../shared/utils/chat-links';
import { useEditorStore } from '../../stores/editor.store';
import { openLinkInAppBrowser } from '../../utils/open-link-in-browser';
import { shortGithubLabel } from '../../../shared/utils/github-refs';

interface ChatMarkdownLinkProps {
  href?: string;
  sessionId?: string;
  children: React.ReactNode;
}

export default function ChatMarkdownLink({ href = '', sessionId, children }: ChatMarkdownLinkProps) {
  const [openError, setOpenError] = React.useState<string>();
  const linkText = typeof children === 'string' ? children : String(children);
  const kind = classifyChatLink(href, linkText);
  const isLocal = kind === 'local-editor' || kind === 'local-artifact';
  const title = kind === 'local-editor'
    ? `Open ${href} in editor`
    : kind === 'local-artifact'
      ? `Open ${href}`
      : undefined;

  // A raw GitHub URL as its own text reads better as owner/repo#12.
  const shortLabel = linkText === href ? shortGithubLabel(href) : undefined;

  const activate = async (): Promise<void> => {
    if (isLocal && !sessionId) return;
    if (kind === 'local-editor') {
      await useEditorStore.getState().openFile(chatFilePathFromHref(href), undefined, sessionId);
      return;
    }
    if (kind === 'local-artifact' && sessionId) {
      const result = await window.electronAPI.fs.openPath(href, sessionId);
      if (!result.success) throw new Error(result.error || `Could not open ${href}`);
      return;
    }
    await openLinkInAppBrowser(href, sessionId, { newTab: true });
  };

  return (
    <>
      <a
        href={isLocal ? undefined : href}
        role={isLocal ? 'link' : undefined}
        tabIndex={isLocal ? 0 : undefined}
        onKeyDown={event => { if (isLocal && event.key === 'Enter') event.currentTarget.click(); }}
        target={kind === 'anchor' ? undefined : '_blank'}
        rel={kind === 'anchor' ? undefined : 'noopener noreferrer'}
        onClick={(event) => {
          if (kind === 'anchor') return;
          event.preventDefault();
          event.stopPropagation();
          if (!href) return;
          setOpenError(undefined);
          void activate().catch((error) => {
            if (isLocal) setOpenError((error as Error).message);
            console.error(`[Chat] Failed to open link ${href}:`, error);
          });
        }}
        className={`${isLocal ? 'font-mono text-[0.92em]' : ''} [&_code]:!text-accent-text hover:[&_code]:!text-[#B5D3FF] hover:[&_code]:bg-[#262626] text-accent-text hover:text-[#B5D3FF] underline decoration-[rgba(141,187,255,0.35)] underline-offset-2 hover:decoration-current cursor-pointer`}
        title={title ?? (shortLabel ? href : undefined)}
      >
        {shortLabel ?? children}
      </a>
      {openError && <span role="status" className="ml-1 text-fg-4">{openError}</span>}
    </>
  );
}

export { bareUrlFromInlineCode };

/** Inline code that is just a URL: keep the code look, make it a link. */
export function InlineCodeLink({ url, sessionId }: { url: string; sessionId?: string }) {
  return (
    <ChatMarkdownLink href={url} sessionId={sessionId}>
      <code className="px-1 py-px font-mono text-[0.86em] font-normal bg-[#1E1E1E] text-accent-text before:content-none after:content-none">{url}</code>
    </ChatMarkdownLink>
  );
}

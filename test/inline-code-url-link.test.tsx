// npx tsx test/inline-code-url-link.test.tsx
// Backticked web addresses (`https://…`) in chat render as links, not plain code.
import assert from 'assert';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { bareUrlFromInlineCode } from '../src/shared/utils/chat-links';

// Minimal browser stand-ins so the chat link component's store imports load in Node.
const memory = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => memory.set(k, v), removeItem: (k: string) => memory.delete(k) };
(globalThis as any).window = globalThis;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { InlineCodeLink } = require('../src/renderer/components/chat/ChatMarkdownLink');

assert.equal(bareUrlFromInlineCode('https://the-spy-who-loved-me.m.parcha.dev'), 'https://the-spy-who-loved-me.m.parcha.dev');
assert.equal(bareUrlFromInlineCode(' http://localhost:3000/run/abc '), 'http://localhost:3000/run/abc');
assert.equal(bareUrlFromInlineCode('/run/<id>'), undefined);
assert.equal(bareUrlFromInlineCode('aj/hosted-run-conversation-ux'), undefined);
assert.equal(bareUrlFromInlineCode('curl https://example.com'), undefined);

const html = renderToStaticMarkup(
  <ReactMarkdown components={{
    code({ children }) {
      const url = bareUrlFromInlineCode(String(children));
      return url ? <InlineCodeLink url={url} /> : <code>{children}</code>;
    },
  }}>{'live on `https://the-spy-who-loved-me.m.parcha.dev` (branch `aj/x`)'}</ReactMarkdown>,
);
assert.match(html, /<a href="https:\/\/the-spy-who-loved-me\.m\.parcha\.dev"[^>]*><code[^>]*>https:\/\/the-spy-who-loved-me\.m\.parcha\.dev<\/code><\/a>/);
assert.match(html, /<code>aj\/x<\/code>/);
console.log('inline code URL link test passed');

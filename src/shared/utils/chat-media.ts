// Markdown images in agent replies often point at files on disk — local or,
// for SSH sessions, on the remote host (e.g. Codex's ~/.codex/visualizations).
// The renderer can't load those directly (CSP blocks file:, and remote paths
// don't exist locally), so they're routed through the build-media:// protocol
// that the main process serves (downloading over SSH when needed).

export const CHAT_MEDIA_SCHEME = 'build-media';

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|ogv)$/i;
const MEDIA_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif|mp4|m4v|mov|webm|ogv)$/i;

export function isChatVideoPath(src: string): boolean {
  return VIDEO_EXT.test(src.split(/[?#]/)[0]);
}

export function isChatMediaPath(filePath: string): boolean {
  return MEDIA_EXT.test(filePath);
}

/** Returns the URL the renderer should load for a markdown image source. */
export function chatMediaSrc(src: string | undefined, sessionId?: string): string | undefined {
  if (!src) return src;
  if (/^(https?:|data:|blob:)/i.test(src)) return src;
  // Never accept a model-supplied protocol URL with another chat's ID.
  if (/^build-media:/i.test(src.trim().replace(/[\r\n\t]/g, ''))) return undefined;
  let filePath = src;
  if (/^file:\/\//i.test(filePath)) {
    try {
      filePath = decodeURIComponent(new URL(filePath).pathname);
    } catch {
      return src;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(filePath)) return src;
  if (!isChatMediaPath(filePath.split(/[?#]/)[0])) return src;
  if (!sessionId) return undefined;
  const params = new URLSearchParams({ path: filePath, session: sessionId });
  return `${CHAT_MEDIA_SCHEME}://file/?${params.toString()}`;
}

export function parseChatMediaUrl(url: string): { filePath: string; sessionId?: string } | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== `${CHAT_MEDIA_SCHEME}:`) return null;
    const filePath = parsed.searchParams.get('path');
    if (!filePath) return null;
    return { filePath, sessionId: parsed.searchParams.get('session') || undefined };
  } catch {
    return null;
  }
}

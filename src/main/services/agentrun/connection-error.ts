import { AgentRunApiError, AgentRunProtocolError } from './agentrun-client';

export const wrongServer = 'This address did not return an AgentRun response. Check the server address and port.';

/** Translate only connection requests. Chat and retry logic still need the original API errors. */
export function connectionMessage(error: unknown, action: 'check' | 'password' | 'key' = 'check'): string {
  if (error instanceof AgentRunProtocolError) return wrongServer;
  if (!(error instanceof AgentRunApiError)) {
    // Keep local errors (e.g. a removed machine or keychain failure) distinct from fetch failures.
    if (error instanceof Error && !(error instanceof TypeError)
      && error.name !== 'TimeoutError' && error.name !== 'AbortError') return error.message;
    return 'Could not reach the AgentRun server. Check your network, the server address and whether the server is running.';
  }
  if (error.status === 403) {
    return error.hasAgentRunError ? error.message
      : 'A proxy or firewall in front of the server refused this Mac (403). Your password is not the problem. Check your VPN or the proxy’s allow list.';
  }
  if (error.status === 401) {
    if (action === 'password') return 'The server did not accept that password (401). Check the owner password and try again.';
    if (action === 'key') return 'The server did not accept that API key (401). Check the key and try again.';
    return 'The server requires sign-in (401). Sign in to this AgentRun server and try again.';
  }
  if (error.status >= 500) return `The server could not handle the request (${error.status}). Try again later or contact the server administrator.`;
  if (error.status === 429) {
    const seconds = Math.ceil((error.retryAfterMs ?? 60_000) / 1000);
    return `Too many requests. Try again in ${seconds} seconds.`;
  }
  if (error.status === 404 || error.status < 400) return wrongServer;
  return error.hasAgentRunError ? error.message : `The server rejected the request (${error.status}). Check the server address.`;
}

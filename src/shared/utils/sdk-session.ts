/**
 * SSH chats are stored with sdkSessionId 'new' (see session.service) until their
 * first turn creates a real SDK session. That sentinel is not a started conversation.
 */
export function hasStartedSdkSession(sdkSessionId: string | null | undefined): boolean {
  return Boolean(sdkSessionId) && sdkSessionId !== 'new';
}

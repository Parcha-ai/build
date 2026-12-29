import { workspaceUnavailableMessage, type WorkspaceFeature } from '../../shared/utils/session-backend';
import { useSessionStore } from '../stores/session.store';
import { useUIStore } from '../stores/ui.store';

// Agent view and Command Center can display a different chat from the sidebar.
// Never open the sidebar's local workspace in place of an unsupported chat.
export function useWorkspaceTargetId() {
  const selectedId = useUIStore(state => state.isCommandCenterActive
    ? state.commandCenterFocusedSessionId
    : state.isAgentViewActive ? state.agentViewSelectedSessionId : undefined);
  const activeId = useSessionStore(state => state.activeSessionId);
  return selectedId === undefined ? activeId : selectedId;
}

export function useWorkspaceNotice(feature: WorkspaceFeature) {
  const targetId = useWorkspaceTargetId();
  const activeId = useSessionStore(state => state.activeSessionId);
  const sessions = useSessionStore(state => state.sessions);
  const target = sessions.find(session => session.id === targetId);
  if (!target) return 'Select a chat to use its workspace.';
  const notice = workspaceUnavailableMessage(target, feature);
  if (notice || target.id === activeId) return notice;
  // The docked panels belong to the sidebar selection. Never mount a
  // different chat's terminal or editor under the focused transcript.
  return 'Open this chat from the sidebar to use its workspace.';
}

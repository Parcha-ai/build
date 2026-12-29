import { sessionBackend, workspaceUnavailableMessage, type WorkspaceFeature } from '../../shared/utils/session-backend';
import { useSessionStore } from '../stores/session.store';
import { useUIStore } from '../stores/ui.store';
import { useSandboxNotice } from '../components/SandboxStatus';

// Agent view and Command Center can display a different chat from the sidebar.
// Never open the sidebar's local workspace in place of an unsupported chat.
export function useWorkspaceTargetId() {
  const selectedId = useUIStore(state => state.isCommandCenterActive
    ? state.commandCenterFocusedSessionId
    : state.isAgentViewActive ? state.agentViewSelectedSessionId : undefined);
  const activeId = useSessionStore(state => state.activeSessionId);
  return selectedId === undefined ? activeId : selectedId;
}

export function useWorkspaceNotice(feature: WorkspaceFeature | 'extensions', open = true) {
  const targetId = useWorkspaceTargetId();
  const activeId = useSessionStore(state => state.activeSessionId);
  const target = useSessionStore(state => state.sessions.find(session => session.id === targetId));
  let sandbox = false;
  try {
    sandbox = !!target && sessionBackend(target) === 'agentrun';
  } catch { /* The shared guard reports malformed records below. */ }
  const supported = sandbox && (feature === 'terminal' || feature === 'files' || feature === 'git');
  const status = useSandboxNotice(open && supported && targetId === activeId && targetId ? targetId : undefined);
  if (!target) return 'Select a chat to use its workspace.';
  if (target.id !== activeId) return 'Open this chat from the sidebar to use its workspace.';
  if (supported) return status;
  if (sandbox && feature === 'extensions') return 'Extensions are unavailable in AgentRun sandboxes.';
  return workspaceUnavailableMessage(target, feature === 'extensions' ? 'files' : feature);
}

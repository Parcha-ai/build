import { randomUUID } from 'node:crypto';
import { session as electronSession } from 'electron';
import type { Session } from '../../../shared/types';
import type { AgentRunClientTool } from '../../../shared/types/agentrun';
import { agentRunChatConfig } from '../../../shared/utils/agentrun-chat';
import { agentRunMachineId, normalizeGitHubRepo } from '../../../shared/utils/agentrun-project';
import { previewPartition } from '../../../shared/utils/browser-partition';
import { CachedStore } from '../../cached-store';
import { getSessionStoreName } from '../../store-names';
import { browserService } from '../browser.service';
import { workspaceRegistry } from '../workspace-registry.service';
import { capturePreview, plainLabel } from './preview-capture';

type TaskState = 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'stopped' | 'cancelled';
type Task = { title: string; state: TaskState };
export type ToolData =
  | { status: 'ok'; snapshot: NonNullable<Awaited<ReturnType<typeof capturePreview>>> }
  | { status: 'ok'; captain: { state: 'idle' | 'running' | 'waiting' | 'stopped'; active: number; waiting: number; tasks: Task[] } };
const unavailable = { status: 'unavailable' } as const;

// A project owner can grant status-only Captain access when creating this
// chat. This never promotes the chat to a native Captain or grants its tools.
export function eligibleCaptain(chat: Session): boolean {
  const config = chat.agentrunConfig;
  if (!chat.projectId || !config?.clientTools?.includes('captain_status') || !config.repo ||
      chat.machineId !== agentRunMachineId(config.serverId) || chat.parentSessionId) return false;
  const project = workspaceRegistry.getProject(chat.projectId);
  const machine = workspaceRegistry.getMachine(chat.machineId);
  return project?.id === chat.projectId && !project.hidden && project.machineId === chat.machineId &&
    normalizeGitHubRepo(project.repo ?? '') === config.repo && machine?.kind === 'agentrun' &&
    machine.serverId === config.serverId && machine.serverUrl === config.serverUrl;
}

const taskStates = new Map<string, TaskState>([
  ['working', 'running'], ['queued', 'queued'], ['input_required', 'waiting'], ['paused', 'waiting'],
  ['completed', 'completed'], ['cancelled', 'cancelled'], ['failed', 'failed'], ['stopped', 'stopped'],
]);

function captainStatus(chat: Session, status: (id: string) => string | undefined): ToolData {
  const store = new CachedStore({ name: getSessionStoreName() });
  const sessions = store.get('sessions', {}) as Record<string, Session>;
  const captain = chat.agentrunConfig;
  if (!captain) throw new Error('Invalid Captain scope.');
  const tasks: Task[] = [];
  let active = 0;
  let waiting = 0;
  for (const other of Object.values(sessions)) {
    if (!other || other.id === chat.id || other.projectId !== chat.projectId || other.machineId !== chat.machineId ||
        other.parentSessionId || other.tabHidden || other.archivedAt || other.role === 'captain') continue;
    let config;
    try { config = agentRunChatConfig(other); } catch { continue; }
    if (!config?.runId || config.serverId !== captain.serverId || config.serverUrl !== captain.serverUrl ||
        config.repo !== captain.repo || config.clientTools?.includes('captain_status')) continue;
    // Use known timeline state only. Never fetch, resume, read transcripts or
    // guess that a chat is working just because its tab is open.
    const state = taskStates.get(status(other.id) || '');
    if (!state) continue;
    if (state === 'running' || state === 'queued') active++;
    if (state === 'waiting') waiting++;
    const title = plainLabel(other.name, 120);
    if (title && tasks.length < 20) tasks.push({ title, state });
  }
  return { status: 'ok', captain: { state: waiting ? 'waiting' : active ? 'running' : 'idle',
    active: Math.min(active, 100000), waiting: Math.min(waiting, 100000), tasks } };
}

// The identity is intentionally lost with the document or the Electron process.
const documents = new WeakMap<Electron.WebContents, string>();
function documentId(guest: Electron.WebContents) {
  let id = documents.get(guest);
  if (!id) {
    id = randomUUID();
    documents.set(guest, id);
    guest.once('did-start-navigation', () => documents.delete(guest));
  }
  return id;
}

function originOf(guest: Electron.WebContents) {
  try {
    const url = new URL(guest.getURL());
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin;
  } catch { /* Unknown or opaque origins cannot be pinned. */ }
}

export function prepareTool(chat: Session, tool: AgentRunClientTool, host: Electron.WebContents,
  signal: AbortSignal, taskStatus: (id: string) => string | undefined) {
  let closed = false;
  const live = () => !closed && !signal.aborted && !host.isDestroyed();
  if (!live() || !agentRunChatConfig(chat)?.clientTools?.includes(tool)) return;
  if (tool === 'captain_status') {
    const valid = () => live() && eligibleCaptain(chat);
    if (!valid()) return;
    return { valid, cleanup: () => { closed = true; }, read: async () => valid() ? captainStatus(chat, taskStatus) : unavailable };
  }
  if (tool !== 'preview_snapshot') return;
  const id = browserService.getWebContentsId(chat.id);
  const guest = id && browserService.getRegisteredWebview(chat.id, id);
  if (!guest || guest.hostWebContents !== host || guest.session !== electronSession.fromPartition(previewPartition(chat))) return;
  const origin = originOf(guest);
  if (!origin || guest.isLoadingMainFrame()) return;
  // Latch invalidation. A page that navigates away and back must not regain a
  // previous approval. Never discover a replacement guest or another tab.
  const navigate = ({ isMainFrame }: Electron.WebContentsDidStartNavigationEventParams) => {
    if (isMainFrame) closed = true;
  };
  guest.on('did-start-navigation', navigate);
  const valid = () => live() && !guest.isDestroyed() && guest.hostWebContents === host &&
    browserService.getWebContentsId(chat.id) === id && browserService.getRegisteredWebview(chat.id, id) === guest &&
    !guest.isLoadingMainFrame() && originOf(guest) === origin;
  return {
    get scope() { return documentId(guest); }, valid,
    cleanup() { closed = true; guest.removeListener('did-start-navigation', navigate); },
    async read(): Promise<ToolData | typeof unavailable> {
      if (!valid()) return unavailable;
      try {
        const snapshot = await capturePreview(guest, valid);
        if (snapshot && valid()) return { status: 'ok', snapshot };
      } catch { /* Never include page or callback data in errors. */ }
      return unavailable;
    },
  };
}

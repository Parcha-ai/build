/**
 * Agent bus: the one seam through which an agent chat sends a message to
 * another chat (today: a project Captain nudging a session).
 *
 * Callers (e.g. the build-captain MCP tools) only ever call `agentBus.send()`.
 * Delivery is a pluggable transport so a cross-machine backend (for example
 * Agent Relay) can replace the local one later without touching the callers.
 *
 * Local transport: ask the renderer to send the text through the normal chat
 * send path (session.store.sendMessage). That path is harness-agnostic
 * (Claude, Codex, Antigravity, Cursor, SSH or local): an idle chat starts a
 * turn, a busy chat queues it behind the running turn, and the message shows
 * up in the receiving chat. The renderer acks with the outcome. With no live
 * window it falls back to the main-process message queue.
 *
 * Every message is logged per project (capped, persisted) and pushed to the
 * renderer so the Project view can show the log and per-card threads.
 */
import { BrowserWindow } from 'electron';
import { randomUUID } from 'crypto';
import { CachedStore } from '../cached-store';
import { getAgentBusStoreName } from '../store-names';
import {
  WORKSPACE_CHANNELS,
  type AgentBusLogEntry,
  type AgentBusMessageState,
} from '../../shared/types/workspace';
import { queuedEntriesDeliveredBy, upsertCaptainLog } from '../../shared/utils/captain';
import { messageQueueService } from './message-queue.service';

export type AgentBusDeliveryRoute = 'renderer' | 'queue' | 'remote';

/** Payload of WORKSPACE_CHANNELS.CAPTAIN_DELIVER (main → renderer). */
export interface AgentBusDelivery {
  id: string;
  fromSessionId: string;
  toSessionId: string;
  /** Full text to send (already tagged for the receiving chat). */
  text: string;
}

export interface AgentBusTransport {
  readonly name: string;
  /** Resolve with the state known at hand-off; later updates come via ack()/noteTurnStarted(). */
  deliver(message: AgentBusDelivery): Promise<{ route: AgentBusDeliveryRoute; state: AgentBusMessageState }>;
}

export interface AgentBusSendMeta {
  projectId: string;
  fromTitle: string;
  toTitle: string;
  /** Body without the tag (shown in the log). */
  body: string;
}

type Listener = (entry: AgentBusLogEntry) => void;

const ACK_TIMEOUT_MS = 15_000;

function broadcast(entry: AgentBusLogEntry): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(WORKSPACE_CHANNELS.CAPTAIN_MESSAGES_CHANGED, entry);
    }
  }
}

export const localAgentBusTransport: AgentBusTransport = {
  name: 'local',
  async deliver(message) {
    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && !w.webContents.isDestroyed());
    if (win) {
      win.webContents.send(WORKSPACE_CHANNELS.CAPTAIN_DELIVER, message);
      // The renderer acks with delivered/queued/failed.
      return { route: 'renderer', state: 'queued' };
    }
    messageQueueService.enqueue(message.toSessionId, message.text, undefined, { id: message.id });
    return { route: 'queue', state: 'queued' };
  },
};

class AgentBus {
  private transport: AgentBusTransport = localAgentBusTransport;
  private listeners = new Set<Listener>();
  private storeInstance: CachedStore | null = null;
  /** message id → projectId, for acks. */
  private projectOfMessage = new Map<string, string>();
  private ackWaiters = new Map<string, (state: AgentBusMessageState) => void>();

  private store(): CachedStore {
    if (!this.storeInstance) this.storeInstance = new CachedStore({ name: getAgentBusStoreName() });
    return this.storeInstance;
  }

  setTransport(transport: AgentBusTransport): void {
    this.transport = transport;
  }

  get transportName(): string {
    return this.transport.name;
  }

  list(projectId: string): AgentBusLogEntry[] {
    const log = this.store().get(`log.${projectId}`, []) as AgentBusLogEntry[] | undefined;
    return Array.isArray(log) ? log : [];
  }

  private save(entry: AgentBusLogEntry): AgentBusLogEntry {
    const log = upsertCaptainLog(this.list(entry.projectId), entry);
    this.store().set(`log.${entry.projectId}`, log);
    const saved = log.find((e) => e.id === entry.id) || entry;
    broadcast(saved);
    for (const listener of this.listeners) {
      try { listener(saved); } catch (error) { console.warn('[AgentBus] listener failed:', error); }
    }
    return saved;
  }

  private update(projectId: string, id: string, patch: Partial<AgentBusLogEntry>): AgentBusLogEntry | undefined {
    const existing = this.list(projectId).find((e) => e.id === id);
    if (!existing) return undefined;
    return this.save({ ...existing, ...patch, updatedAt: Date.now() });
  }

  /**
   * Send `text` from one chat to another. Resolves once the receiving side
   * has said whether it started a turn ('delivered') or queued it ('queued'),
   * or after a short timeout (state stays 'queued').
   */
  async send(fromSessionId: string, toSessionId: string, text: string, meta: AgentBusSendMeta): Promise<AgentBusLogEntry> {
    if (!toSessionId) throw new Error('toSessionId is required');
    if (!text.trim()) throw new Error('text is required');
    const now = Date.now();
    const entry: AgentBusLogEntry = {
      id: randomUUID(),
      projectId: meta.projectId,
      fromSessionId,
      toSessionId,
      fromTitle: meta.fromTitle,
      toTitle: meta.toTitle,
      text: meta.body,
      state: 'queued',
      createdAt: now,
      updatedAt: now,
    };
    this.projectOfMessage.set(entry.id, entry.projectId);
    this.save(entry);
    const acked = new Promise<AgentBusMessageState>((resolve) => {
      this.ackWaiters.set(entry.id, resolve);
      setTimeout(() => {
        if (this.ackWaiters.delete(entry.id)) resolve('queued');
      }, ACK_TIMEOUT_MS);
    });
    try {
      const handoff = await this.transport.deliver({ id: entry.id, fromSessionId, toSessionId, text });
      console.log(`[AgentBus] ${fromSessionId.substring(0, 8)} → ${toSessionId.substring(0, 8)} via ${this.transport.name}/${handoff.route} (${text.length} chars)`);
      if (handoff.route !== 'renderer') {
        this.ackWaiters.delete(entry.id);
        return this.update(entry.projectId, entry.id, { state: handoff.state }) || entry;
      }
    } catch (error) {
      this.ackWaiters.delete(entry.id);
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[AgentBus] delivery failed:', message);
      return this.update(entry.projectId, entry.id, { state: 'failed', error: message }) || entry;
    }
    await acked;
    return this.list(entry.projectId).find((e) => e.id === entry.id) || entry;
  }

  /** Renderer → main: outcome of a CAPTAIN_DELIVER. */
  ack(id: string, state: AgentBusMessageState, error?: string): void {
    const projectId = this.projectOfMessage.get(id);
    if (!projectId) return;
    console.log(`[AgentBus] ack ${id.substring(0, 8)}: ${state}${error ? ` (${error})` : ''}`);
    this.update(projectId, id, { state, ...(error ? { error } : {}) });
    const waiter = this.ackWaiters.get(id);
    if (waiter) {
      this.ackWaiters.delete(id);
      waiter(state);
    }
  }

  /** A turn started for `sessionId`: queued bus messages included in its prompt are now delivered. */
  noteTurnStarted(sessionId: string, prompt: string): void {
    for (const [id, projectId] of this.projectOfMessage) {
      const log = this.list(projectId);
      for (const entry of queuedEntriesDeliveredBy(log.filter((e) => e.id === id), sessionId, prompt)) {
        console.log(`[AgentBus] queued message ${entry.id.substring(0, 8)} delivered to ${sessionId.substring(0, 8)}`);
        this.update(projectId, entry.id, { state: 'delivered' });
      }
    }
  }

  onMessage(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export const agentBus = new AgentBus();

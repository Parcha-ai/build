import { app, BrowserWindow, powerMonitor, type IpcMain, type WebContents } from 'electron';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentRunSessionConfig, AgentRunSnapshot, Session } from '../../../shared/types';
import { IPC_CHANNELS } from '../../../shared/constants/channels';
import { agentRunChatConfig, checkAgentRunCommand } from '../../../shared/utils/agentrun-chat';
import { secureKeysService } from '../secure-keys.service';
import { CachedStore } from '../../cached-store';
import { getSessionStoreName } from '../../store-names';
import { agentRunServersService } from './agentrun-servers.service';
import { agentRunProjectAgents } from './agentrun-project-agent';
import { RunSession, type ChatInput } from './run-session';
import { bindTools, revokeTools, type ToolHost } from './client-tools';
import { askToolApproval } from './tool-approval';
import { createToolFocusWaiter } from './tool-window';
import { RunStorage } from './run-storage';
import { noteSessionActivity } from '../session-activity.service';
import { timelineMessages } from './agentrun-timeline';

const sessions = new CachedStore({ name: getSessionStoreName() });

function storageFor(id: string): RunStorage {
  return new RunStorage(path.join(app.getPath('userData'), 'agentrun-chats'), id);
}

/** A renderer subscribes to snapshots. Windows and recovery requests share one main-process owner. */
class AgentRunService {
  private chats = new Map<string, RunSession>();
  private windows = new Map<WebContents, Set<string>>();
  private selected = new Map<WebContents, string>();
  private boundWindows = new Map<string, WebContents>();
  private suspended = false;
  private historyOpens = new Set<string>();

  register(ipc: IpcMain): void {
    agentRunServersService.beforeDisconnect = id => this.disconnect(id);
    ipc.handle(IPC_CHANNELS.AGENTRUN_WATCH_CHATS, ({ sender }, ids: string[], active?: string) => {
      if (active && ids.includes(active)) this.selected.set(sender, active);
      else this.selected.delete(sender);
      if (!this.windows.has(sender)) {
        sender.once('destroyed', () => {
          this.selected.delete(sender);
          this.windows.delete(sender);
          for (const [id, owner] of this.boundWindows) if (owner === sender) this.boundWindows.delete(id);
          this.prune();
        });
      }
      this.windows.set(sender, new Set(ids));
      this.prune();
      if (!this.suspended) for (const id of ids) this.watch(id);
    });
    ipc.handle(IPC_CHANNELS.AGENTRUN_RETRY_HELD_MODEL_SEND, (_event, id: string) => {
      const config = this.config(id);
      if (!config?.runId || this.suspended || !this.watchedIds().has(id)) throw new Error('Reopen this AgentRun chat to retry.');
      this.owner(id, config).retryHeldModelSend();
    });
    ipc.handle(IPC_CHANNELS.AGENTRUN_STOP, (_event, id: string) => this.chats.get(id)?.stop());
    const suspend = () => {
      this.suspended = true;
      for (const chat of this.chats.values()) chat.close();
      this.chats.clear();
    };
    powerMonitor.on('suspend', suspend);
    powerMonitor.on('resume', () => {
      this.suspended = false;
      for (const id of this.watchedIds()) this.watch(id);
    });
    app.on('will-quit', suspend);
  }

  bindNewTools(session: Session, sender?: WebContents) {
    const config = session.agentrunConfig;
    if (!config || !sender || sender.isDestroyed() || BrowserWindow.fromWebContents(sender)?.webContents !== sender) {
      throw new Error('Open New Chat in a Build window to grant tools.');
    }
    storageFor(session.id).saveTools(bindTools(session.id, session.projectId, config, agentRunServersService.client(config.serverId)));
    this.boundWindows.set(session.id, sender);
  }

  private session(id: string) {
    return (sessions.get(`sessions.${id}`) ?? sessions.get(`discoveredSessions.${id}`)) as Session | undefined;
  }

  taskStatus(id: string) { return this.chats.get(id)?.taskStatus; }

  private toolHost(id: string, run: string, config: AgentRunSessionConfig, currentCredential: () => boolean): ToolHost {
    const project = this.session(id)?.projectId;
    const scope = () => {
      const chat = this.session(id);
      const live = chat?.agentrunConfig;
      return !!live && chat?.id === id && chat.projectId === project && currentCredential()
        && live.runId === run && live.serverId === config.serverId && live.serverUrl === config.serverUrl
        && live.agentId === config.agentId && live.harness === config.harness
        && JSON.stringify(live.clientTools) === JSON.stringify(config.clientTools);
    };
    let parent: BrowserWindow | undefined;
    let waitForFocus: (() => Promise<boolean>) | undefined;
    const bound = () => !!parent && !parent.isDestroyed() && this.boundWindows.get(id) === parent.webContents
      && !!this.windows.get(parent.webContents)?.has(id) && scope();
    const active = () => bound() && !!parent?.isVisible() && this.selected.get(parent.webContents) === id;
    return {
      current: scope,
      prepare: async (tool, signal, deadline) => {
        // Prefer the creating window. After restart recover only from windows
        // already watching this chat, favouring a focused or selected one.
        let owner = this.boundWindows.get(id);
        if (!owner) {
          const watchers = [...this.windows.keys()].filter(w => !w.isDestroyed() && this.windows.get(w)?.has(id));
          const focused = BrowserWindow.getFocusedWindow()?.webContents;
          owner = watchers.find(w => w === focused && this.selected.get(w) === id)
            ?? watchers.find(w => this.selected.get(w) === id) ?? watchers.find(w => w === focused) ?? watchers[0];
          if (!owner) return;
          this.boundWindows.set(id, owner);
        }
        parent = BrowserWindow.fromWebContents(owner) ?? undefined;
        const chat = this.session(id);
        if (!parent || !chat || !bound()) return;
        // Saved results are retries, never new requests for attention.
        waitForFocus = deadline ? createToolFocusWaiter(parent, id, chat.name, tool, deadline, signal, bound, active) : undefined;
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { prepareTool } = require('./tool-readers') as typeof import('./tool-readers');
        // React may still be mounting the selected tab. Only wait for
        // registration before pinning a reader, never retarget a capture.
        while (!signal.aborted && (!deadline || Date.now() < deadline)) {
          if (waitForFocus && !await waitForFocus()) return;
          if (!active() || !parent.isFocused() || signal.aborted) return;
          const reader = prepareTool(chat, tool, parent.webContents, signal, task => this.taskStatus(task));
          if (reader) return {
            get scope() { return 'scope' in reader ? reader.scope : undefined; },
            valid: () => active() && reader.valid(),
            read: () => parent?.isFocused() && active() ? reader.read() : Promise.resolve({ status: 'unavailable' as const }),
            cleanup: () => reader.cleanup(),
          };
          if (tool !== 'preview_snapshot' || !deadline) return;
          await sleep(100, undefined, { signal }).catch(() => undefined);
        }
      },
      approve: async (tool, deadline, signal, result) => {
        const chat = this.session(id);
        if (!chat || !parent || !active() || !waitForFocus) return;
        return askToolApproval(parent, { tool, deadline, result, server: config.serverUrl, chat: chat.name }, signal, waitForFocus);
      },
    };
  }

  private async disconnect(server: string) {
    // Include closed chats. Invalidate locally before the first network await.
    const client = agentRunServersService.client(server);
    const ids = new Set<string>();
    for (const collection of ['sessions', 'discoveredSessions']) {
      const saved = sessions.get(collection, {}) as Record<string, Session>;
      for (const row of Object.values(saved)) if (row?.agentrunConfig?.serverId === server) ids.add(row.id);
    }
    await Promise.allSettled([...ids].map(async id => {
      this.chats.get(id)?.close();
      this.chats.delete(id);
      this.boundWindows.delete(id);
      if (this.config(id)?.clientTools) await revokeTools(client, storageFor(id));
    }));
  }

  private watchedIds(): Set<string> {
    return new Set([...this.windows.values()].flatMap(ids => [...ids]));
  }

  private prune(): void {
    const watched = this.watchedIds();
    for (const [id, chat] of this.chats) {
      if (!watched.has(id)) {
        chat.close();
        this.chats.delete(id);
      }
    }
  }

  private broadcast(snapshot: AgentRunSnapshot): void {
    for (const [window, ids] of this.windows) {
      if (ids.has(snapshot.sessionId) && !window.isDestroyed()) window.send(IPC_CHANNELS.AGENTRUN_SNAPSHOT, snapshot);
    }
  }

  running(id: string): boolean { return this.chats.get(id)?.running ?? false; }

  interaction(id: string) {
    const chat = this.chats.get(id);
    return { permissionTool: chat?.permission?.toolName, question: !!chat?.waitingForReply };
  }

  config(id: string): AgentRunSessionConfig | undefined {
    const session = (sessions.get(`sessions.${id}`) ?? sessions.get(`discoveredSessions.${id}`)) as Session | undefined;
    return agentRunChatConfig(session);
  }

  refuseNativeAction(id: string, action: string): void {
    if (this.config(id)) throw new Error(`${action} is not supported in AgentRun chats.`);
  }

  private owner(id: string, config: AgentRunSessionConfig): RunSession {
    const credential = agentRunServersService.credential(config.serverId);
    if (!credential) {
      throw new Error('Sign in under Settings → Connections to resume this chat.');
    }
    const active = this.chats.get(id);
    if (active?.credentialCurrent) return active;
    // A new sign-in must replace the client bound to the previous cookie.
    active?.close();
    this.chats.delete(id);
    const client = agentRunServersService.client(config.serverId);
    const currentCredential = () => agentRunServersService.credential(config.serverId) === credential;
    const chat = new RunSession(id, config, client, storageFor(id), {
      currentCredential,
      project: () => this.session(id)?.projectId,
      toolHost: run => this.toolHost(id, run, config, currentCredential),
      beforeCreate: async () => { await agentRunProjectAgents.confirmRoute(config); },
      signedOut: () => {
        if (agentRunServersService.credential(config.serverId) === credential) agentRunServersService.markSignedOut(config.serverId);
        this.chats.delete(id);
      },
      snapshot: snapshot => {
        const current = this.config(id);
        if (!current) return;
        const model = snapshot.modelOptions?.currentModel ?? current.model;
        if (snapshot.runId && (current.runId !== snapshot.runId || current.effort !== snapshot.effort || current.model !== model)) {
          const collection = sessions.has(`sessions.${id}`) ? 'sessions' : 'discoveredSessions';
          sessions.set(`${collection}.${id}.agentrunConfig`, {
            ...current, runId: snapshot.runId, effort: snapshot.effort, model, cursor: undefined,
            payer: current.model === model ? current.payer : snapshot.modelOptions?.currentPayer,
          });
          if (!current.runId) sessions.flushToDisk();
        }
        const last = snapshot.messages[snapshot.messages.length - 1];
        if (last) noteSessionActivity(id, last.timestamp);
        this.broadcast(snapshot);
      },
    });
    this.chats.set(id, chat);
    return chat;
  }

  savedRunId(id: string): string | undefined {
    return storageFor(id).readJournal()?.runId;
  }

  refreshHistory(id: string): void {
    // If the tab is already subscribed the renderer won't change its watch list.
    this.historyOpens.add(id);
    if (!this.suspended && this.watchedIds().has(id)) this.watch(id);
  }

  private watch(id: string): void {
    let config: AgentRunSessionConfig | undefined;
    try {
      config = this.config(id);
      if (!config) return;
      this.owner(id, config).open(this.historyOpens.delete(id));
    } catch (error) {
      const snapshot: AgentRunSnapshot = {
        sessionId: id, messages: [], running: false, runId: config?.runId, effort: config?.effort,
        error: error instanceof Error ? error.message : String(error),
      };
      try { snapshot.messages = this.messages(id); } catch { /* Report the original storage error. */ }
      this.broadcast(snapshot);
    }
  }

  send(id: string, config: AgentRunSessionConfig, input: ChatInput): void | Promise<void> {
    // Validate before persisting text or resolving credentials, including direct IPC callers.
    checkAgentRunCommand(input.text);
    if (this.historyOpens.has(id)) throw new Error('Wait for AgentRun history to load before replying.');
    if (secureKeysService.getSessionKeys(id).length || /\[SECURE_KEY:/i.test(input.text) || secureKeysService.detectKeys(input.text).length) {
      throw new Error('AgentRun chats do not support secure variables or keys. Remove them before sending.');
    }
    if (this.suspended) throw new Error('AgentRun is disconnected while Build sleeps.');
    // Persist a newly created session before the first remote write, even if the cache timer has not fired.
    if (!config.runId) sessions.flushToDisk();
    const accepted = this.owner(id, config).send(input);
    if (accepted) return accepted.then(() => noteSessionActivity(id));
    noteSessionActivity(id);
  }

  messages(id: string, limit?: number) {
    const messages = this.chats.get(id)?.messages ?? timelineMessages(storageFor(id).readTimeline());
    return limit && limit > 0 ? messages.slice(-limit) : messages;
  }

  answer(requestId: string, approved: boolean): Promise<void> | undefined {
    for (const chat of this.chats.values()) {
      if (chat.permission?.requestId === requestId) return chat.answer(requestId, approved);
    }
  }

  async remove(id: string): Promise<void> {
    this.boundWindows.delete(id);
    this.historyOpens.delete(id);
    this.chats.get(id)?.close();
    this.chats.delete(id);
    const storage = storageFor(id);
    const record = storage.readTools();
    const server = record?.binding.server;
    const revoke = server && agentRunServersService.get(server) ? revokeTools(agentRunServersService.client(server), storage) : undefined;
    storage.remove();
    await revoke;
  }
}

export const agentRunService = new AgentRunService();

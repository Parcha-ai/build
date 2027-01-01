import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentRunSessionConfig, AgentRunSnapshot, Attachment, PermissionRequest } from '../../../shared/types';
import { AgentRunApiError, AgentRunClient, AgentRunProtocolError, type AgentRunTimelinePage } from './agentrun-client';
import { applyPage, timelineMessages, type Timeline } from './agentrun-timeline';
import { RunStorage, type RunJournal, type PendingSend } from './run-storage';

interface RunEvents {
  /** Recheck before replaying an unacknowledged first send, including across restarts. */
  beforeCreate?: () => Promise<void>;
  snapshot: (value: AgentRunSnapshot) => void;
  signedOut: () => void;
}

export interface ChatInput {
  text: string;
  key?: string;
  attachments?: Attachment[];
  effort?: string;
  model?: string;
  permissionMode?: string;
}

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
function needsSignIn(error: unknown): boolean {
  return error instanceof AgentRunApiError && (error.status === 401 || (error.status === 403 && /sign[ -]?in/i.test(error.message)));
}

function retryable(error: unknown): boolean {
  if (error instanceof AgentRunApiError) {
    return error.retryable ?? (error.status === 429 || error.status === 408 || error.code === 'idempotency_in_progress'
      || (error.status >= 500 && error.status !== 501));
  }
  return error instanceof AgentRunProtocolError || error instanceof TypeError
    || (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name));
}

const ended = 'This AgentRun run has ended. Start a new chat from here.';
const noMessageFiles = 'This AgentRun server does not accept files after run start. Start a new chat to attach files.';
const modes = {
  steer: 'AgentRun accepted the steer for the next tool round.',
  answer: 'AgentRun accepted your answer.',
  follow_up: 'Follow-up queued for next turn on this run.',
};

async function fileBytes(file: Attachment, signal: AbortSignal) {
  if (typeof file.metadata?.sourcePath === 'string' && file.metadata.sourcePath) {
    return readFile(file.metadata.sourcePath, { signal });
  }
  const encoded = file.type === 'image' || file.metadata?.encoding === 'base64';
  return encoded ? Buffer.from(file.content.replace(/^data:[^;]+;base64,/, ''), 'base64') : Buffer.from(file.content);
}

/** Owns the one follower and the durable HTTP sends for a chat. Neither depends on a turn lock. */
export class RunSession {
  private journal: RunJournal;
  private timeline?: Timeline;
  private connection?: AbortController;
  private follower?: AbortController;
  private sending = false;
  private ready = false;
  private sse = false;
  private canSteer?: boolean;
  private messageFiles?: boolean;
  private ttlSeconds = 86400;
  private notice?: string;
  private error?: string;
  private approval?: PermissionRequest;
  private starting = false;
  private loadingHistory = false;
  private stopWhenCreated = false;

  constructor(
    private readonly sessionId: string,
    private readonly config: AgentRunSessionConfig,
    private readonly client: AgentRunClient,
    private readonly storage: RunStorage,
    private readonly events: RunEvents,
  ) {
    this.journal = storage.readJournal() ?? {
      agentId: config.agentId, serverId: config.serverId, runId: config.runId,
      effort: config.effort, pending: [], accepted: [],
    };
    if (config.serverId !== this.journal.serverId || config.agentId !== this.journal.agentId
      || (config.runId && config.runId !== this.journal.runId)) {
      throw new Error('The saved AgentRun chat does not match this server, agent or run.');
    }
    // Pre-migration cursors have no matching rows. Replay from zero in that case.
    const saved = storage.readTimeline();
    if (saved && saved.runId === this.journal.runId) this.timeline = saved;
  }

  get messages() { return timelineMessages(this.timeline); }
  get permission() { return this.approval; }
  get waitingForReply() { return this.timeline?.state === 'waiting' && !this.approval; }
  get running(): boolean {
    const page = this.timeline;
    return (!this.journal.holdPending && !!this.journal.pending.length) || this.starting || !!this.approval ||
      !!(page && !page.final && page.status !== 'paused' && page.status !== 'input_required'
        && !(page.status === 'working' && page.state === 'idle'));
  }

  publish(): void {
    const { runId, pending, effort, failure } = this.journal;
    this.events.snapshot({
      sessionId: this.sessionId, runId, effort: effort ?? pending[0]?.effort,
      messages: this.messages, permission: this.approval,
      notice: this.notice ?? (this.loadingHistory ? 'Loading AgentRun history…' : undefined),
      error: this.error ?? failure?.error, failedText: failure?.failedText,
      running: this.running, canSteer: this.canSteer, messageFiles: this.messageFiles,
    });
  }

  private update(patch: Partial<RunJournal>): void {
    const next = { ...this.journal, ...patch };
    this.storage.saveJournal(next);
    this.journal = next;
  }

  open(historyOnly = false): void {
    if (historyOnly) this.loadingHistory = true;
    if (this.connection) {
      this.publish();
      if (historyOnly && this.ready) this.follow();
      return;
    }
    // A picker selection is a read, even for a closed chat with an interrupted send.
    if (historyOnly && this.journal.pending.length && !this.journal.holdPending) this.update({ holdPending: true });
    if (this.journal.holdPending) this.notice = 'An earlier send is pending. Sending another message will retry it first.';
    this.publish();
    if (!this.journal.runId && !this.journal.pending.length) return;
    this.connection = new AbortController();
    const signal = this.connection.signal;
    void this.retry(() => this.client.capabilities(signal), signal).then(capabilities => {
      if (signal.aborted) return;
      this.ready = true;
      this.sse = !!capabilities.timelineSse;
      this.ttlSeconds = capabilities.idempotencyTtlSeconds ?? 86400;
      this.canSteer = capabilities.harnesses.find(h => h.id === this.config.harness)?.steer === true;
      this.messageFiles = capabilities.messageFiles === true;
      this.publish();
      this.follow();
      if (!this.journal.holdPending) this.dispatch(signal);
    }).catch(error => {
      this.report(error, signal);
      if (!signal.aborted) this.close();
    });
  }

  /** Detach on sleep, tab close or quit. No remote mutation belongs here. */
  close(): void {
    this.connection?.abort();
    this.follower?.abort();
    this.connection = undefined;
    this.sending = false;
    this.ready = false;
    this.approval = undefined;
    this.stopWhenCreated = false;
  }

  private report(error: unknown, signal: AbortSignal): void {
    if (signal.aborted) return;
    if (needsSignIn(error)) {
      this.close();
      this.events.signedOut();
      this.error = 'Sign in again in Settings → Connections to reconnect this chat.';
    } else {
      this.error = messageOf(error);
    }
    this.publish();
  }

  /** Retry a transport operation, never a whole turn. Only the caller can mint a key. */
  private async retry<T>(request: () => Promise<T>, signal: AbortSignal, expiresAt?: number): Promise<T> {
    let delay = 250;
    for (;;) {
      signal.throwIfAborted();
      if (expiresAt && Date.now() >= expiresAt) {
        throw new Error('AgentRun can no longer verify this send. Check the timeline. Build did not resend it.');
      }
      try {
        return await request();
      } catch (error) {
        signal.throwIfAborted();
        if (!retryable(error)) throw error;
        this.notice = 'Reconnecting to AgentRun…';
        this.publish();
        const retryAfter = error instanceof AgentRunApiError ? error.retryAfterMs : undefined;
        await sleep(Math.max(delay, retryAfter ?? 0), undefined, { signal });
        delay = Math.min(delay * 2, 15000);
      }
    }
  }

  send(input: ChatInput): void {
    const { pending, accepted, runId } = this.journal;
    const key = input.key || randomUUID();
    if (pending.some(item => item.key === key) || accepted.includes(key)) return;
    if (!/^[\x21-\x7E]{1,220}$/.test(key)) throw new Error('Invalid AgentRun message id.');
    if (this.journal.expired?.includes(key)) throw new Error('This send cannot be verified. Check the AgentRun timeline.');
    // On this server, a plain message can decline a waiting approval.
    if (this.loadingHistory) throw new Error('Wait for AgentRun history to load before replying.');
    if (this.approval) throw new Error('Allow or deny the pending AgentRun request before sending a message.');
    const files = input.attachments ?? [];
    if (!input.text.trim() && !files.length) throw new Error('Enter a message or attach a file.');
    if (input.model && input.model !== this.config.model) throw new Error('Start a new AgentRun chat to change model.');
    if (input.permissionMode && input.permissionMode !== 'default') throw new Error('AgentRun manages approvals on the server.');
    if (input.effort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(input.effort)) {
      throw new Error('AgentRun accepts low, medium, high, xhigh or max effort.');
    }
    if (runId || pending.length) {
      if (files.length && this.messageFiles === false) throw new Error(noMessageFiles);
      if (input.effort && input.effort !== (this.journal.effort ?? pending[0]?.effort)) {
        throw new Error('Start a new AgentRun chat to change effort.');
      }
    }
    if (files.some(file => !['file', 'image'].includes(file.type))) throw new Error('AgentRun only accepts file and image attachments.');
    if (this.timeline?.final && ['failed', 'cancelled'].includes(this.timeline.status)) throw new Error(ended);
    const send = { key, text: input.text.trim() ? input.text : 'Please review the attached files.', attachments: files, effort: input.effort };
    this.update({ pending: [...pending, send], failure: undefined, holdPending: undefined });
    this.error = undefined;
    this.notice = 'Sending to AgentRun…';
    if (!this.connection) this.open();
    else {
      this.publish();
      this.dispatch(this.connection.signal);
    }
  }

  private dispatch(signal: AbortSignal): void {
    if (!this.ready || this.sending || !this.journal.pending.length) return;
    this.sending = true;
    void this.deliver(signal).catch(error => this.report(error, signal)).finally(() => {
      if (!signal.aborted) this.sending = false;
    });
  }

  private checkpointSend(send: PendingSend): void {
    this.update({ pending: [send, ...this.journal.pending.slice(1)] });
  }

  private async upload(send: PendingSend, signal: AbortSignal): Promise<string[]> {
    const files = send.attachments ?? [];
    const fileIds = [...(send.fileIds ?? [])];
    for (let i = fileIds.length; i < files.length; i++) {
      const file = files[i];
      const bytes = await fileBytes(file, signal);
      const mime = typeof file.metadata?.mimeType === 'string' ? file.metadata.mimeType : undefined;
      const id = await this.retry(() => this.client.uploadFile(basename(file.name), bytes, mime, send.key + '-file-' + i, signal), signal);
      signal.throwIfAborted();
      fileIds.push(id);
      this.checkpointSend({ ...send, fileIds: [...fileIds] });
    }
    return fileIds;
  }

  private async create(send: PendingSend, fileIds: string[], signal: AbortSignal): Promise<string> {
    const body = {
      input: { content: send.text }, labels: { source: 'build-desktop' },
      ...(this.config.repo ? { repo: this.config.repo } : {}),
      ...(send.effort ? { effort: send.effort } : {}),
      ...(fileIds.length ? { file_ids: fileIds } : {}),
    };
    const run = await this.retry(async () => {
      await this.events.beforeCreate?.();
      signal.throwIfAborted();
      return this.client.createRun(this.config.agentId, body, send.key, signal);
    }, signal);
    return run.run_id;
  }

  private async deliver(signal: AbortSignal): Promise<void> {
    // Preserve submission order only until the HTTP acknowledgement, never until turn completion.
    while (this.journal.pending.length) {
      const send = this.journal.pending[0];
      const existing = this.journal.runId;
      let runId: string;
      let receipt: string | undefined;
      try {
        // Once attempted, replay exactly the original body even if a runner change has disabled files.
        if (existing && send.attachments?.length && !send.expiresAt && !this.messageFiles) throw new Error(noMessageFiles);
        const fileIds = await this.upload(send, signal);
        signal.throwIfAborted();
        if (existing) {
          const expiresAt = send.expiresAt ?? Date.now() + this.ttlSeconds * 1000;
          if (!send.expiresAt) this.checkpointSend({ ...send, fileIds, expiresAt });
          const reply = await this.retry(() => this.client.sendMessage(existing, send.text, send.key, signal, fileIds), signal, expiresAt);
          signal.throwIfAborted();
          receipt = reply.message_id;
          this.notice = reply.mode === 'steer' && !this.canSteer
            ? 'Message queued for next turn. This harness cannot steer a running turn.'
            : modes[reply.mode];
          runId = existing;
        } else {
          runId = await this.create(send, fileIds, signal);
          signal.throwIfAborted();
          this.notice = undefined;
        }
      } catch (error) {
        signal.throwIfAborted();
        if (needsSignIn(error)) throw error;
        const reason = error instanceof AgentRunApiError && error.code === 'not_continuable'
          ? error.message + ' Start a new chat from here.' : messageOf(error);
        // A rejected create must not turn the next steer into a new run.
        const rejected = existing ? [send] : this.journal.pending;
        if (!existing) this.stopWhenCreated = false;
        this.notice = undefined;
        this.update({
          pending: this.journal.pending.slice(rejected.length),
          ...(this.journal.pending[0].expiresAt && Date.now() >= this.journal.pending[0].expiresAt
            ? { expired: [...(this.journal.expired ?? []), send.key] } : {}),
          failure: { error: reason, failedText: [this.journal.failure?.failedText, ...rejected.map(item => item.text)].filter(Boolean).join('\n\n') },
        });
        this.publish();
        continue;
      }
      this.update({
        runId, effort: existing ? this.journal.effort : send.effort,
        receipts: receipt ? [...(this.journal.receipts ?? []), { id: receipt, text: send.text }] : [],
        accepted: [...this.journal.accepted, send.key], pending: this.journal.pending.slice(1),
      });
      this.starting = true;
      this.publish();
      // An older poll may still be returning the previous turn's final page.
      this.follow();
      if (this.stopWhenCreated) {
        this.stopWhenCreated = false;
        // A failed interrupt must not strand the next already admitted message.
        try {
          await this.stop();
        } catch (error) {
          this.report(error, signal);
          signal.throwIfAborted();
        }
      }
    }
  }

  async stop(): Promise<void> {
    const runId = this.journal.runId;
    if (!runId) {
      this.stopWhenCreated = this.journal.pending.length > 0;
      return;
    }
    const signal = this.connection?.signal;
    await this.client.stop(runId, signal, randomUUID());
    if (!signal?.aborted) this.follow();
  }

  async answer(requestId: string, approved: boolean): Promise<void> {
    const { runId } = this.journal;
    const signal = this.connection?.signal;
    if (!runId || !signal || this.approval?.requestId !== requestId) return;
    this.follower?.abort();
    this.approval = undefined;
    this.starting = true;
    this.error = undefined;
    this.publish();
    try {
      await this.client.answerApproval(runId, requestId.slice(`agentrun:${this.sessionId}:${runId}:`.length), approved ? 'allow' : 'deny', undefined, signal);
    } catch (error) {
      this.report(error, signal);
    }
    if (!signal.aborted) this.follow();
  }

  private follow(): void {
    const { runId } = this.journal;
    if (!runId || !this.connection) return;
    this.follower?.abort();
    this.follower = new AbortController();
    const signal = AbortSignal.any([this.follower.signal, this.connection.signal]);
    void this.receive(runId, signal).catch(error => this.report(error, signal));
  }

  private async receive(runId: string, signal: AbortSignal): Promise<void> {
    let wait = 0; // Recheck pending approvals immediately on open or wake.
    for (;;) {
      if (this.sse) {
        const done = await this.retry(async () => {
          try {
            for await (const page of this.client.timelineSse(runId, this.timeline?.cursor, signal)) {
              if (await this.apply(page, signal)) return true;
            }
          } catch (error) {
            if (!(error instanceof AgentRunApiError && error.status === 501)) throw error;
            this.sse = false;
          }
          return false;
        }, signal);
        if (done) return;
        await sleep(250, undefined, { signal });
      } else {
        const page = await this.retry(() => this.client.timeline(runId, this.timeline?.cursor, wait, signal), signal);
        wait = page.has_more ? 0 : 20000;
        if (await this.apply(page, signal)) return;
        if (!page.has_more) await sleep(page.poll_after_ms ?? 250, undefined, { signal });
      }
    }
  }

  private async apply(page: AgentRunTimelinePage, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    const next = applyPage(this.timeline, page);
    if (next === this.timeline) return false;
    if (!page.unchanged || !this.timeline || page.next_after !== this.timeline.cursor || page.reset
      || next.final !== this.timeline.final || page.status !== this.timeline.status || page.state !== this.timeline.state) {
      await this.storage.saveTimeline(next, signal);
      signal.throwIfAborted();
      this.timeline = next;
    }
    if (page.has_more) return false;
    this.starting = false;
    if (this.notice === 'Reconnecting to AgentRun…' || this.notice?.startsWith('AgentRun paused')) this.notice = undefined;
    if (page.status !== 'input_required' || page.state !== 'waiting') this.approval = undefined;
    const waiting = page.status === 'input_required' && page.state === 'waiting';
    const receipts = this.journal.receipts ?? [];
    if (waiting || (receipts.length && (next.final || page.state === 'idle' || page.status === 'paused'))) {
      const run = await this.retry(() => this.client.getRun(page.run_id, signal), signal);
      signal.throwIfAborted();
      const { pending } = run;
      if (receipts.length) {
        const refused = new Map(run.refused_messages?.map(row => [row.message_id, row.reason]));
        const rejected = receipts.filter(row => refused.has(row.id));
        if (rejected.length || next.final) {
          this.update({
            receipts: next.final ? [] : receipts.filter(row => !refused.has(row.id)),
            ...(rejected.length ? { failure: {
              error: 'AgentRun refused delivery. ' + rejected.map(row => refused.get(row.id)).join(' '),
              failedText: [this.journal.failure?.failedText, ...rejected.map(row => row.text)].filter(Boolean).join('\n\n'),
            } } : {}),
          });
        }
      }
      if (waiting && pending?.kind === 'approval' && pending.id) {
        const requestId = `agentrun:${this.sessionId}:${page.run_id}:${pending.id}`;
        if (this.approval?.requestId !== requestId) {
          let toolInput;
          try { toolInput = JSON.parse(pending.args_preview || '{}'); } catch { toolInput = { args: pending.args_preview }; }
          this.approval = { sessionId: this.sessionId, requestId, toolInput, toolName: pending.tool || 'tool', message: pending.summary };
        }
      } else this.approval = undefined;
    }
    this.loadingHistory = false;
    if (page.status === 'paused') this.notice = 'AgentRun paused at the spend cap. Raise the cap in the AgentRun console.';
    if (next.final && ['failed', 'cancelled'].includes(page.status) && !this.journal.failure) this.error = ended;
    this.publish();
    return next.final;
  }
}

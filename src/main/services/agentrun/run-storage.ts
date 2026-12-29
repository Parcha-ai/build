import type { ToolJournal } from './client-tools';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Attachment } from '../../../shared/types';
import type { AgentRunSelector } from './agentrun-client';
import type { Timeline } from './agentrun-timeline';

export interface PendingSend {
  key: string;
  text: string;
  attachments?: Attachment[];
  fileIds?: string[];
  effort?: string;
  expiresAt?: number;
  /** Frozen before the first write. Never recompute the turn on replay. */
  selector?: AgentRunSelector;
}

export interface RunJournal {
  agentId: string;
  serverId: string;
  runId?: string;
  /** Set atomically with the server's create reply, never by history import. */
  toolInstallation?: string;
  effort?: string;
  pending: PendingSend[];
  /** A history-only open must not replay interrupted sends, including after sleep. */
  holdPending?: boolean;
  accepted: string[];
  /** A 202 can be refused later, e.g. if the runner cannot copy a file. */
  receipts?: { id: string; text: string }[];
  expired?: string[];
  failure?: { error: string; failedText: string };
}

function read<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    // A damaged journal must never silently turn into permission to start another run.
    throw error;
  }
}

/** Per-chat files, independent of the debounced sessions cache. Only one RunSession writes them. */
export class RunStorage {
  private journal: string;
  private timeline: string;

  constructor(directory: string, sessionId: string) {
    if (!/^[\w-]+$/.test(sessionId)) throw new Error('Invalid AgentRun chat id.');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.journal = path.join(directory, sessionId + '.json');
    this.timeline = path.join(directory, sessionId + '.timeline.json');
  }

  readJournal(): RunJournal | undefined { return read(this.journal); }
  readTimeline(): Timeline | undefined { return read(this.timeline); }

  readTools(): ToolJournal | undefined { return read(this.journal + '.tools'); }
  saveTools(value: ToolJournal): void { this.commit(this.journal + '.tools', value); }
  saveJournal(value: RunJournal): void { this.commit(this.journal, value); }

  private commit(file: string, value: RunJournal | ToolJournal): void {
    const temp = file + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flush: true });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  async saveTimeline(value: Timeline, signal: AbortSignal): Promise<void> {
    // Commit rows and cursor in the same rename. A stale connection cannot replace a newer snapshot.
    const temp = this.timeline + '.' + randomUUID();
    try {
      await fs.promises.writeFile(temp, JSON.stringify(value), { mode: 0o600, flush: true, signal });
      signal.throwIfAborted();
      fs.renameSync(temp, this.timeline);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  remove(): void {
    fs.rmSync(this.journal + '.tools', { force: true });
    fs.rmSync(this.journal, { force: true });
    fs.rmSync(this.timeline, { force: true });
  }
}

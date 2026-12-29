import type { AgentRunSessionConfig, SandboxState } from '../../../shared/types/agentrun';
import { AgentRunApiError, AgentRunClient, AgentRunProtocolError } from './agentrun-client';
import { agentRunServersService } from './agentrun-servers.service';

export const WORKSPACE = '/workspace';
export const PROCESSES_ENDED = 'Processes ended when the sandbox stopped';
type Group = 'files' | 'exec' | 'processes';
interface Hello { protocol: string; groups: string[]; os: string }
type Answer<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } };
export interface ComputerExecResult {
  exitCode: number | null;
  signal?: string;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export class ComputerError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ComputerError';
  }
}

const invalid = () => new ComputerError('refused', 'Invalid response from the AgentRun computer route.');
const unsupported = 'This server does not support sandbox computer calls.';
const signIn = 'Sign in to the AgentRun server to use this sandbox.';

export function decodeBytes(data: string): Buffer {
  if (typeof data !== 'string' || data.length % 4 || /[^A-Za-z0-9+/=]/.test(data)) throw invalid();
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) throw invalid();
  return bytes;
}

/** One channel per server and run. Never retry a mutation with an unknown outcome. */
export class ComputerClient {
  private probe?: Promise<Hello>;
  private waking?: Promise<void>;
  private ended = false;
  private readonly waiters = new Set<(error?: Error) => void>();
  generation = 0;
  lastParkGeneration = 0;
  asleep = false;

  constructor(private readonly api: AgentRunClient | (() => AgentRunClient), readonly runId: string) {
    if (!runId || /[/\\?#\0]/.test(runId) || ['.', '..'].includes(runId)) throw new Error('Invalid run ID.');
  }

  private connection() { return typeof this.api === 'function' ? this.api() : this.api; }

  markProcessesEnded(): void {
    this.ended = true;
    this.generation++;
    this.waiters.forEach(finish => finish(new ComputerError('gone', PROCESSES_ENDED)));
  }

  /** A parked terminal waits for the panel or chat to observe a live computer.
   * It cannot initiate traffic, even if left open overnight. */
  async waitUntilReady(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.asleep) return;
    await new Promise<void>((resolve, reject) => {
      const cancel = () => finish(signal.reason);
      const finish = (error?: Error) => {
        signal.removeEventListener('abort', cancel);
        this.waiters.delete(finish);
        if (error) reject(error);
        else resolve();
      };
      this.waiters.add(finish);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  private async unavailable(error: AgentRunApiError, signal?: AbortSignal): Promise<ComputerError> {
    if (error.status === 401 || error.status === 403) return new ComputerError('refused', 'Sandbox access denied. Check your server sign-in and permissions.');
    if (error.status === 404 || error.code === 'computer_not_live') {
      const run = await this.connection().getRun(this.runId, signal).catch(cause => {
        if (cause instanceof AgentRunApiError && cause.status === 404) return undefined;
        throw cause;
      });
      if (!run || ['completed', 'succeeded', 'ended', 'failed', 'cancelled'].includes(run.status)) {
        return new ComputerError('gone', 'This run has ended or is no longer available.');
      }
      if (run.run_id !== this.runId) return invalid();
      if (error.status === 404) return new ComputerError('refused', unsupported);
      if (run.idle_paused === true) return new ComputerError('asleep', 'Sandbox asleep.');
      if (/starting|queued|parking/.test(error.message) || run.state === 'queued') return new ComputerError('starting', 'Sandbox starting.');
      return new ComputerError('refused', 'This run cannot take sandbox calls. Check the run in chat.');
    }
    return new ComputerError(error.retryable || error.status === 503 ? 'transport' : 'refused',
      [405, 501].includes(error.status) ? unsupported : error.message);
  }

  private async send<T>(method: string, params: Record<string, unknown>, signal?: AbortSignal, wakeComputer = false): Promise<T> {
    const api = this.connection();
    const path = '/runs/' + encodeURIComponent(this.runId) + '/computer/call';
    let answer: Answer<T>;
    try {
      answer = await api.request('POST', path, { method, params }, {
        signal, wakeComputer, timeoutMs: wakeComputer ? 190_000 : method === 'hello' ? 15_000 : 65_000,
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof AgentRunApiError) throw await this.unavailable(error, signal);
      if (error instanceof AgentRunProtocolError) throw invalid();
      throw new ComputerError('transport', 'Connection to the sandbox was lost. The call may have completed.');
    }
    if (answer?.ok === false && typeof answer.error?.code === 'string' && typeof answer.error.message === 'string') {
      const { code, message } = answer.error;
      if (code === 'refused' && /no computer yet|first tool call/i.test(message)) {
        throw new ComputerError('asleep', 'The sandbox has not started yet.');
      }
      throw new ComputerError(code, message);
    }
    if (answer?.ok !== true || !answer.value || typeof answer.value !== 'object' || Array.isArray(answer.value)) throw invalid();
    return answer.value;
  }

  async call<T>(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    try {
      return await this.send<T>(method, params, signal);
    } catch (error) {
      if (error instanceof ComputerError && ['gone', 'asleep'].includes(error.code)) {
        if (error.code === 'asleep' && !this.asleep) {
          this.asleep = true;
          this.lastParkGeneration = ++this.generation;
        }
        if (error.code === 'gone') this.markProcessesEnded();
      }
      throw error;
    }
  }

  private hello(): Promise<Hello> {
    this.probe ??= this.call<Hello>('hello', { client: 'Build/1' }).then(value => {
      if (!/^0\.\d+$/.test(value.protocol) || Number(value.protocol.slice(2)) < 2 || value.os !== 'linux'
          || !Array.isArray(value.groups) || !value.groups.every(group => typeof group === 'string')) {
        throw new ComputerError('refused', 'This sandbox requires Linux computer protocol 0.2 or a compatible version.');
      }
      this.asleep = false;
      this.waiters.forEach(finish => finish());
      return value;
    }).finally(() => { this.probe = undefined; });
    return this.probe;
  }

  async ready(group: Group): Promise<void> {
    const hello = await this.hello();
    if (!hello.groups.includes(group)) throw new ComputerError('refused', 'This sandbox does not support ' + group + '.');
  }

  async state(): Promise<SandboxState> {
    if (this.waking) return { kind: 'starting' };
    try {
      await this.hello();
      return this.ended ? { kind: 'ready', processesEnded: true } : { kind: 'ready' };
    } catch (error) {
      const code = error instanceof ComputerError ? error.code : 'refused';
      const kind = code === 'gone' || code === 'asleep' || code === 'starting' ? code : 'refused';
      return { kind, reason: error instanceof Error ? error.message : unsupported, canWake: kind === 'asleep', processesEnded: this.ended };
    }
  }

  wake(): Promise<void> {
    if (!this.waking) {
      // hello alone cannot start a lazy sandbox. A stat is an active, non-mutating call.
      this.waking = this.send<{ type: string }>('files.stat', { path: WORKSPACE }, undefined, true).then(async stat => {
        if (stat.type !== 'dir') throw new ComputerError('refused', 'The sandbox has no workspace directory.');
        // A passive probe may have started before the wake request.
        if (this.probe) await this.probe.catch(() => undefined);
        await this.hello();
      }).catch(error => {
        if (error instanceof ComputerError && error.code === 'asleep') {
          throw new ComputerError('refused', 'This server cannot start the sandbox on request. Use a tool in chat to start it.');
        }
        throw error;
      }).finally(() => { this.waking = undefined; });
    }
    return this.waking;
  }

  async exec(argv: [string, ...string[]], cwd = WORKSPACE): Promise<ComputerExecResult> {
    if (!Array.isArray(argv) || !argv[0] || argv.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new Error('Invalid command arguments.');
    if (cwd !== WORKSPACE && (!cwd.startsWith(WORKSPACE + '/') || cwd.split('/').includes('..'))) throw new Error('Invalid workspace directory.');
    await this.ready('exec');
    if (cwd !== WORKSPACE) {
      let path = WORKSPACE;
      for (const part of cwd.slice(WORKSPACE.length + 1).split('/')) {
        if (!part || part === '.' || /[\\\0]/.test(part)) throw new Error('Invalid workspace directory.');
        path += '/' + part;
        const stat = await this.call<{ type: string }>('files.stat', { path, follow: false });
        if (stat.type !== 'dir') throw new Error('Expected a workspace directory without links.');
      }
    }
    const result = await this.call<ComputerExecResult>('exec.run', { argv, cwd, timeoutMs: 30_000 });
    if ((result.exitCode !== null && !Number.isInteger(result.exitCode))
      || typeof result.truncated !== 'boolean' || typeof result.timedOut !== 'boolean') throw invalid();
    return { ...result, stdout: decodeBytes(result.stdout).toString(), stderr: decodeBytes(result.stderr).toString() };
  }
}

// Resolve the current credential on every call, including reads on long-lived terminals.
const clients = new Map<string, ComputerClient>();
export function computerFor(config: AgentRunSessionConfig): ComputerClient {
  const { serverId, runId } = config;
  if (!runId) throw new ComputerError('starting', 'Send a message to start this run.');
  const key = JSON.stringify([serverId, runId]);
  let client = clients.get(key);
  if (!client) {
    client = new ComputerClient(() => {
      if (!agentRunServersService.credential(serverId)) throw new ComputerError('refused', signIn);
      return agentRunServersService.client(serverId);
    }, runId);
    clients.set(key, client);
  }
  return client;
}

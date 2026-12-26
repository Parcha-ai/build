import { spawn, execFile, ChildProcess } from 'child_process';
import * as readline from 'readline';
import * as vm from 'vm';
import { PassThrough } from 'stream';
import * as os from 'os';
import { terminateProcessTree } from '../utils/process-tree';
import { waitForProcessEnd } from '../utils/process-exit';
import type { ChatMessage, SSHConfig } from '../../shared/types';
import { sshService } from './ssh.service';
import type { SpawnedProcess } from './ssh.service';
import { findUsableLocalExecutable } from '../utils/local-executable';
import { prependPolicyPreamble, type HarnessPolicyTranslation } from './harness-policy.service';
import { CachedStore } from '../cached-store';
import { getSessionStoreName } from '../store-names';
import {
  ANTIGRAVITY_FALLBACK_MODELS,
  AgyStreamTranslator,
  antigravitySlugFromModel,
  isAgyAuthRequiredOutput,
  parseAgyModelsOutput,
  permissionModeToAgyFlags,
  type AgyStreamLine,
  type AntigravityModelEntry,
} from '../../shared/utils/antigravity';
import {
  ACP_DRIVER_SCRIPT,
  ACP_DRIVER_SOURCE,
  AcpStreamTranslator,
  buildAcpDriverInput,
  buildAcpSteerInput,
  buildAgyAcpArgs,
  type AcpDriverConfig,
  type AcpTranslatedEvent,
} from '../../shared/utils/antigravity-acp';

interface AcpDriverIo {
  config: AcpDriverConfig;
  writeToAgy(line: string): void;
  emit(obj: unknown): void;
  log(text: string): void;
  finish(code: number): void;
}
interface AcpDriver {
  start(): void;
  onAgyLine(line: string): void;
  onAgyExit(code: number | null, signal: NodeJS.Signals | null): void;
  steer(text: string): boolean;
  cancel(): void;
}
let acpDriverFactory: ((io: AcpDriverIo) => AcpDriver) | null = null;
/** The same driver the SSH hosts run, evaluated in-process for local turns. */
function createLocalAcpDriver(io: AcpDriverIo): AcpDriver {
  if (!acpDriverFactory) acpDriverFactory = vm.runInThisContext(ACP_DRIVER_SOURCE) as (io: AcpDriverIo) => AcpDriver;
  return acpDriverFactory(io);
}

/**
 * Google Antigravity CLI (`agy`) harness.
 *
 * Each Build turn runs `agy acp` through a small ACP driver (see shared/utils/antigravity-acp.ts).
 * Formerly one headless agy process:
 *   agy --input-format stream-json --output-format stream-json
 *       [--model <slug>] [--conversation <id>] [--mode …|--dangerously-skip-permissions]
 * with the prompt written to stdin as a single `{"event":"user"}` line, then
 * stdin closed (agy finishes the turn and exits). The native conversation id
 * from the stream is persisted per Build session and passed back with
 * `--conversation` next turn, so agy resumes its own thread.
 *
 * Docs: https://antigravity.google/docs/cli/headless
 */

export interface AntigravityStreamEvent {
  type: 'text_delta' | 'thinking_delta' | 'tool_use' | 'tool_result' | 'message_complete' | 'error' | 'system';
  content?: string;
  toolCall?: {
    id: string;
    name: string;
    input: Record<string, unknown>;
    status: string;
    result?: string;
  };
  error?: string;
  /** agy itself ended the turn (its own error result, or exited with a code): nothing to reattach to. */
  terminalFailure?: boolean;
  systemInfo?: { tools: string[]; model: string };
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    model?: string;
  };
  message?: ChatMessage;
}

export interface AntigravityTurnOptions {
  /** Native agy conversation to resume (`--conversation`). */
  conversationId?: string;
  /**
   * Builds the full first-turn prompt (Build handoff context + user message).
   * Called when a stored conversation can no longer be resumed, so the turn
   * restarts fresh instead of failing.
   */
  buildFreshPrompt?: () => Promise<string>;
  /** Added to agy's system prompt (a Captain's role). */
  systemPrompt?: string;
}

export interface AntigravityModelListing {
  installed: boolean;
  authenticated: boolean;
  models: AntigravityModelEntry[];
  /** True when `models` came from the signed-in CLI rather than the fallback table. */
  live: boolean;
  detail?: string;
}

// Keep "authentication" in this text: the renderer only accepts errors that
// arrive within 1s of a send when they look fatal (session.store onStreamError).
const AUTH_HINT = 'Antigravity CLI authentication required on this machine: open Settings → Agents → Antigravity CLI, pick the machine and click Sign in (or run `agy` once in a terminal there), then retry.';
const INSTALL_HINT = 'Antigravity CLI (agy) not found. Install it with: brew install --cask antigravity-cli';
const MODEL_LIST_TTL_MS = 10 * 60 * 1000;

function quoteForRemoteShell(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function remotePathForShell(value: string): string {
  return !value || value === '~' ? '$HOME' : quoteForRemoteShell(value);
}

function getRemotePathPrefix(): string {
  return [
    'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/bin:$PATH"',
  ].join(' && ');
}

function looksLikeRejectedResume(error: string): boolean {
  return /conversation/i.test(error) && /not found|unknown|invalid|no such|does not exist|failed to (?:load|resume)/i.test(error);
}

class AntigravityService {
  private steerCleanups = new Map<string, Array<() => Promise<void>>>();
  private activeProcesses = new Map<string, {
    process: ChildProcess | SpawnedProcess;
    remote: boolean;
    /** Send a mid-turn steer to the ACP driver; false once the turn is over. */
    steer?: (text: string) => boolean;
  }>();
  private binaryPath: string | null = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private sessionStore: any = new CachedStore({ name: getSessionStoreName() });
  private conversationIds = new Map<string, string>();
  private modelListing: { at: number; listing: AntigravityModelListing } | null = null;
  private modelListingPending: Promise<AntigravityModelListing> | null = null;

  findBinary(): string | null {
    if (this.binaryPath) return this.binaryPath;
    const home = os.homedir();
    const found = findUsableLocalExecutable(['agy'], [
      '/opt/homebrew/bin/agy',
      `${home}/.local/bin/agy`,
      '/usr/local/bin/agy',
    ]);
    if (found) this.binaryPath = found;
    return found;
  }

  // -------------------------------------------------------------------------
  // Native conversation ids
  // -------------------------------------------------------------------------

  getConversationId(sessionId: string): string | undefined {
    const cached = this.conversationIds.get(sessionId);
    if (cached) return cached;
    const stored = this.sessionStore.get(`harnessState.${sessionId}.antigravityConversationId`) as string | undefined;
    if (stored) this.conversationIds.set(sessionId, stored);
    return stored;
  }

  private rememberConversationId(sessionId: string, conversationId: string): void {
    if (this.conversationIds.get(sessionId) === conversationId) return;
    this.conversationIds.set(sessionId, conversationId);
    this.sessionStore.set(`harnessState.${sessionId}.antigravityConversationId`, conversationId);
    console.log(`[Antigravity Service] Remembered conversation ${conversationId} for session ${sessionId.substring(0, 8)}`);
  }

  clearConversationId(sessionId: string): void {
    this.conversationIds.delete(sessionId);
    this.sessionStore.delete(`harnessState.${sessionId}.antigravityConversationId`);
  }

  // -------------------------------------------------------------------------
  // Model catalogue / auth status
  // -------------------------------------------------------------------------

  /**
   * `agy models` doubles as the auth probe: before sign-in it prints
   * "Please sign in to view available models". Cached for 10 minutes.
   */
  async listModels(options?: { force?: boolean }): Promise<AntigravityModelListing> {
    if (!options?.force && this.modelListing && Date.now() - this.modelListing.at < MODEL_LIST_TTL_MS) {
      return this.modelListing.listing;
    }
    if (this.modelListingPending) return this.modelListingPending;

    const binary = this.findBinary();
    if (!binary) {
      return { installed: false, authenticated: false, models: ANTIGRAVITY_FALLBACK_MODELS, live: false, detail: INSTALL_HINT };
    }

    this.modelListingPending = new Promise<AntigravityModelListing>((resolve) => {
      execFile(binary, ['models'], { timeout: 20000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        const output = `${stdout || ''}\n${stderr || ''}`;
        const models = parseAgyModelsOutput(stdout || '');
        let listing: AntigravityModelListing;
        if (models.length > 0) {
          listing = { installed: true, authenticated: true, models, live: true };
        } else if (isAgyAuthRequiredOutput(output)) {
          listing = { installed: true, authenticated: false, models: ANTIGRAVITY_FALLBACK_MODELS, live: false, detail: 'CLI installed; sign in with `agy`' };
        } else {
          listing = {
            installed: true,
            authenticated: false,
            models: ANTIGRAVITY_FALLBACK_MODELS,
            live: false,
            detail: (error?.message || output.trim().split('\n').pop() || 'agy models returned no models').slice(0, 200),
          };
        }
        resolve(listing);
      });
    }).then((listing) => {
      this.modelListing = { at: Date.now(), listing };
      this.modelListingPending = null;
      return listing;
    });
    return this.modelListingPending;
  }

  /** Last model listing without spawning (for synchronous callers). */
  getCachedModelListing(): AntigravityModelListing | undefined {
    return this.modelListing?.listing;
  }

  // -------------------------------------------------------------------------
  // Turns
  // -------------------------------------------------------------------------

  /**
   * Run one Build turn on agy. Resumes `options.conversationId` when given;
   * if agy rejects that conversation before producing output, the stored id
   * is dropped and the turn reruns fresh with `options.buildFreshPrompt()`.
   */
  async *streamMessage(
    sessionId: string,
    message: string,
    workDir: string,
    model: string,
    sshConfig?: SSHConfig,
    policy?: HarnessPolicyTranslation,
    options: AntigravityTurnOptions = {},
  ): AsyncGenerator<AntigravityStreamEvent> {
    const first = this.runTurn(sessionId, message, workDir, model, sshConfig, policy, options.conversationId, options.systemPrompt);
    let produced = false;
    let rejectedResume: string | undefined;
    for await (const event of first) {
      if (event.type === 'error' && !produced && options.conversationId && looksLikeRejectedResume(event.error || '')) {
        rejectedResume = event.error;
        break;
      }
      if (event.type === 'text_delta' || event.type === 'tool_use') produced = true;
      yield event;
    }
    if (!rejectedResume) return;

    console.warn(`[Antigravity Service] Conversation ${options.conversationId} could not be resumed (${rejectedResume}); starting fresh`);
    this.clearConversationId(sessionId);
    const freshPrompt = options.buildFreshPrompt ? await options.buildFreshPrompt() : message;
    yield* this.runTurn(sessionId, freshPrompt, workDir, model, sshConfig, policy, undefined, options.systemPrompt);
  }

  private async *runTurn(
    sessionId: string,
    message: string,
    workDir: string,
    model: string,
    sshConfig: SSHConfig | undefined,
    policy: HarnessPolicyTranslation | undefined,
    conversationId: string | undefined,
    systemPrompt?: string,
  ): AsyncGenerator<AntigravityStreamEvent> {
    const modelSlug = antigravitySlugFromModel(model);
    const effectiveMessage = prependPolicyPreamble(message, policy?.promptPreamble);
    const permissions = policy?.antigravity || permissionModeToAgyFlags(undefined);
    const acpArgs = buildAgyAcpArgs(permissions);
    const translator = new AcpStreamTranslator(modelSlug || 'antigravity');

    let localBinary = '';
    if (!sshConfig) {
      const found = this.findBinary();
      if (!found) {
        yield { type: 'error', error: INSTALL_HINT };
        return;
      }
      localBinary = found;
    }

    this.cancel(sessionId);
    const abortController = new AbortController();
    let child: ChildProcess | SpawnedProcess;
    // NDJSON from the ACP driver (remote: the driver's stdout; local: in-process driver).
    let lines: NodeJS.ReadableStream | null = null;
    let stderrOutput = '';
    let authRequired = false;
    let steer: ((text: string) => boolean) | undefined;
    let turnOver = false;
    try {
      if (sshConfig) {
        const remoteDir = workDir || sshConfig.remoteWorkdir || '~';
        const remoteCommand = [
          `cd ${remotePathForShell(remoteDir)}`,
          getRemotePathPrefix(),
          'agy_bin="$(command -v agy)" || { echo "Antigravity CLI (agy) not found on remote. Install it with: curl -fsSL https://antigravity.google/cli/install.sh | bash" >&2; exit 127; }',
          'node_bin="$(command -v node || command -v nodejs)" || { echo "Antigravity on SSH needs node on the remote machine." >&2; exit 127; }',
          `exec "$node_bin" -e ${quoteForRemoteShell(ACP_DRIVER_SCRIPT)} -- "$agy_bin" ${acpArgs.map(quoteForRemoteShell).join(' ')}`,
        ].join(' && ');
        console.log(`[Antigravity Service] SSH ACP turn on ${sshConfig.host}: agy ${acpArgs.join(' ')} model=${modelSlug || 'default'} resume=${conversationId || 'none'} <prompt:${effectiveMessage.length} chars>`);
        child = sshService.createDetachedCommandProcess(sessionId, sshConfig, {
          command: 'bash',
          recoveryCommand: 'agy',
          args: ['-lc', remoteCommand],
          cwd: remoteDir,
          env: { ...(policy?.env || {}) },
          signal: abortController.signal,
          closeStdinOnEnd: true,
          requireDetached: true,
        });
        const remoteChild = child;
        // stdin stays open for steers until the turn ends.
        steer = (text) => {
          if (turnOver || !remoteChild.stdin || remoteChild.stdin.writableEnded) return false;
          try { remoteChild.stdin.write(buildAcpSteerInput(text)); return true; } catch { return false; }
        };
        child.stdin?.write(buildAcpDriverInput({
          prompt: effectiveMessage,
          cwd: remoteDir === '~' ? '' : remoteDir,
          resumeSessionId: conversationId,
          modelSlug,
          permissions,
          systemPrompt,
        }));
        lines = child.stdout;
      } else {
        const env: Record<string, string> = { ...(process.env as Record<string, string>), ...(policy?.env || {}) };
        console.log(`[Antigravity Service] Spawning ACP: ${localBinary} ${acpArgs.join(' ')} model=${modelSlug || 'default'} resume=${conversationId || 'none'} <prompt:${effectiveMessage.length} chars> in ${workDir}`);
        const agy = spawn(localBinary, acpArgs, {
          env,
          cwd: workDir,
          signal: abortController.signal,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        child = agy;
        const out = new PassThrough();
        lines = out;
        let ended = false;
        const endOut = () => { if (!ended) { ended = true; out.end(); } };
        const driver = createLocalAcpDriver({
          config: { prompt: effectiveMessage, cwd: workDir, resumeSessionId: conversationId, modelSlug, permissions, systemPrompt },
          writeToAgy: (line) => { try { agy.stdin?.write(line); } catch { /* agy gone */ } },
          emit: (obj) => { if (!ended) out.write(`${JSON.stringify(obj)}\n`); },
          log: (text) => console.log(`[Antigravity Service] ${String(text).trim()}`),
          finish: () => {
            endOut();
            try { agy.stdin?.end(); } catch { /* ignore */ }
            setTimeout(() => { if (agy.exitCode === null) this.killProcess(agy, false); }, 5000).unref();
          },
        });
        readline.createInterface({ input: agy.stdout! }).on('line', (l) => driver.onAgyLine(l));
        agy.stderr?.on('data', (data: Buffer) => {
          const text = data.toString();
          stderrOutput = (stderrOutput + text).slice(-8000);
          if (!authRequired && isAgyAuthRequiredOutput(text)) {
            authRequired = true;
            console.warn('[Antigravity Service] agy needs Google sign-in; stopping turn');
            this.killProcess(agy, false);
          }
        });
        agy.once('exit', (code, signal) => { driver.onAgyExit(code, signal); endOut(); });
        agy.once('error', () => endOut());
        steer = (text) => !turnOver && driver.steer(text);
        driver.start();
      }
    } catch (err) {
      yield { type: 'error', error: `Failed to start Antigravity CLI: ${err instanceof Error ? err.message : String(err)}` };
      return;
    }

    // A process that never starts (e.g. SSH to the host times out) emits only
    // 'error', never 'exit'; remember it so the turn ends with that reason.
    let processError: Error | null = null;
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ABORT_ERR') console.warn('[Antigravity Service] Process error:', error);
      processError = error;
    });
    this.activeProcesses.set(sessionId, { process: child, remote: Boolean(sshConfig), steer });

    const exitPromise = waitForProcessEnd(child);

    if (!lines) {
      this.activeProcesses.delete(sessionId);
      yield { type: 'error', error: 'Antigravity process has no stdout' };
      return;
    }

    const rl = readline.createInterface({ input: lines });
    let eventCount = 0;
    let lastDiagnostic = '';
    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          lastDiagnostic = line.trim();
          stderrOutput = (stderrOutput + line + '\n').slice(-8000);
          continue;
        }
        eventCount += 1;
        for (const event of translator.translate(parsed)) {
          if (translator.sessionId) this.rememberConversationId(sessionId, translator.sessionId);
          if (event.type === 'error' && (authRequired || isAgyAuthRequiredOutput(event.error))) {
            yield { type: 'error', error: AUTH_HINT, terminalFailure: true };
            return;
          }
          if (event.type === 'error') {
            console.warn(`[Antigravity Service] agy ACP error (${event.stage || 'turn'}): ${event.error}`);
            yield { type: 'error', error: event.error, terminalFailure: true };
            return;
          }
          yield this.toStreamEvent(event);
          if (event.type === 'message_complete') return;
        }
      }
    } finally {
      turnOver = true;
      rl.close();
      if (sshConfig) { try { child.stdin?.end(); } catch { /* ignore */ } }
      if (this.activeProcesses.get(sessionId)?.process === child) this.activeProcesses.delete(sessionId);
      this.runSteerCleanups(sessionId);
      console.log(`[Antigravity Service] Stream ended. Events: ${eventCount}, session: ${translator.sessionId || 'none'}`);
    }

    const exitCode = await exitPromise;
    if (authRequired || isAgyAuthRequiredOutput(stderrOutput)) {
      yield { type: 'error', error: AUTH_HINT, terminalFailure: true };
      return;
    }
    if (!translator.isFinished) {
      const stderrTail = stderrOutput.split('\n').map((l) => l.trim()).filter(Boolean).pop();
      const startError = processError as Error | null;
      yield {
        type: 'error',
        error: stderrTail || lastDiagnostic
          || (startError && eventCount === 0 ? `Antigravity could not start: ${startError.message}` : '')
          || `Antigravity exited before finishing the turn (exit code ${exitCode ?? 'unknown'}).`,
        // A known exit code means agy is gone; unknown (transport drop) may still be running remotely.
        // A process that never started has nothing left to recover.
        terminalFailure: (exitCode !== null && exitCode !== undefined) || Boolean(startError && eventCount === 0),
      };
      return;
    }
    yield this.toStreamEvent({ type: 'message_complete', content: translator.assistantText });
  }

  private toStreamEvent(event: AcpTranslatedEvent): AntigravityStreamEvent {
    if (event.type === 'error') return { type: 'error', error: event.error };
    if (event.type !== 'message_complete') return event;
    return {
      type: 'message_complete',
      message: event.content.trim() ? {
        id: `antigravity-result-${Date.now()}`,
        role: 'assistant',
        content: event.content,
        timestamp: new Date(),
        harness: 'antigravity',
      } : undefined,
      usage: event.usage,
    };
  }

  /**
   * Replay a detached SSH turn's log (reattach after disconnect or restart).
   * Handles both the ACP driver log and the legacy headless stream-json log of
   * turns started by an older Build. A still-running ACP turn stays steerable
   * through the recovered stdin bridge.
   */
  async *replayDetachedAsChat(
    sessionId: string,
    detachedProcess: SpawnedProcess,
    model?: string,
  ): AsyncGenerator<AntigravityStreamEvent> {
    const modelName = antigravitySlugFromModel(model) || 'antigravity';
    const acp = new AcpStreamTranslator(modelName);
    const legacy = new AgyStreamTranslator(modelName);
    let format: 'acp' | 'legacy' | undefined;
    let registeredSteer = false;
    const rl = readline.createInterface({ input: detachedProcess.stdout });
    let eventCount = 0;
    let lastDiagnostic = '';
    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line);
        } catch {
          lastDiagnostic = line.trim();
          continue;
        }
        if (!format) {
          format = typeof parsed.event === 'string' && !('jsonrpc' in parsed) ? 'legacy' : 'acp';
          console.log(`[Antigravity Service] Reattach replay for ${sessionId.substring(0, 8)}: ${format} log`);
        }
        eventCount += 1;
        const events = format === 'legacy'
          ? legacy.translate(parsed as AgyStreamLine).map((event) => (event.type === 'error'
            ? { type: 'error' as const, error: event.error }
            : event))
          : acp.translate(parsed);
        const conversationId = format === 'legacy' ? legacy.conversationId : acp.sessionId;
        if (conversationId) this.rememberConversationId(sessionId, conversationId);
        if (format === 'acp' && !registeredSteer && acp.sessionId && detachedProcess.stdin?.writable && !this.activeProcesses.has(sessionId)) {
          registeredSteer = true;
          this.activeProcesses.set(sessionId, {
            process: detachedProcess,
            remote: true,
            steer: (text) => {
              if (!detachedProcess.stdin?.writable) return false;
              try { detachedProcess.stdin.write(buildAcpSteerInput(text)); return true; } catch { return false; }
            },
          });
        }
        for (const event of events) {
          if (event.type === 'system') continue;
          yield this.toStreamEvent(event as AcpTranslatedEvent);
          if (event.type === 'message_complete' || event.type === 'error') return;
        }
      }
    } finally {
      rl.close();
      if (registeredSteer && this.activeProcesses.get(sessionId)?.process === detachedProcess) this.activeProcesses.delete(sessionId);
      if (registeredSteer) this.runSteerCleanups(sessionId);
    }
    if (eventCount === 0 && lastDiagnostic) {
      yield { type: 'error', error: lastDiagnostic };
      return;
    }
    const finished = format === 'legacy' ? legacy.isFinished : acp.isFinished;
    if (!finished && eventCount > 0) {
      yield { type: 'error', error: lastDiagnostic || 'Antigravity stopped before finishing the turn.', terminalFailure: true };
      return;
    }
    const text = format === 'legacy' ? legacy.assistantText : acp.assistantText;
    yield this.toStreamEvent({ type: 'message_complete', content: text });
  }

  private killProcess(child: ChildProcess | SpawnedProcess, remote: boolean): void {
    try {
      if (remote) child.kill('SIGTERM');
      else terminateProcessTree(child as ChildProcess, 1000, true);
    } catch {
      // best-effort
    }
  }

  /** True while a turn is running whose ACP driver accepts steers. */
  canSteer(sessionId: string): boolean {
    return Boolean(this.activeProcesses.get(sessionId)?.steer);
  }

  /**
   * Steer the running turn: agy ends the prompt in flight at its next step
   * boundary and continues the same conversation with this message.
   */
  /**
   * Steer the live turn. `cleanup` (e.g. temp files for attachments the steer
   * references) runs when that turn ends, since agy reads them mid-turn.
   */
  async steer(sessionId: string, message: string, cleanup?: () => Promise<void>): Promise<boolean> {
    const active = this.activeProcesses.get(sessionId);
    if (!active?.steer || !message.trim()) return false;
    const ok = active.steer(message);
    console.log(`[Antigravity Service] Steer ${ok ? 'sent' : 'refused'} for ${sessionId.substring(0, 8)} (${message.length} chars)`);
    if (ok && cleanup) {
      const list = this.steerCleanups.get(sessionId) ?? [];
      list.push(cleanup);
      this.steerCleanups.set(sessionId, list);
    }
    return ok;
  }

  private runSteerCleanups(sessionId: string): void {
    const list = this.steerCleanups.get(sessionId);
    if (!list) return;
    this.steerCleanups.delete(sessionId);
    for (const fn of list) {
      fn().catch((error) => console.warn(`[Antigravity Service] Steer attachment cleanup failed for ${sessionId.substring(0, 8)}:`, error));
    }
  }

  cancel(sessionId: string): void {
    const active = this.activeProcesses.get(sessionId);
    if (!active) return;
    console.log(`[Antigravity Service] Cancelling run for ${sessionId}`);
    this.killProcess(active.process, active.remote);
    this.activeProcesses.delete(sessionId);
    this.runSteerCleanups(sessionId);
  }

  disposeAll(): void {
    for (const [id, active] of this.activeProcesses) {
      if (!active.remote) this.killProcess(active.process, false);
      this.activeProcesses.delete(id);
    }
  }
}

let antigravityServiceInstance: AntigravityService | null = null;
export function getAntigravityService(): AntigravityService {
  if (!antigravityServiceInstance) antigravityServiceInstance = new AntigravityService();
  return antigravityServiceInstance;
}

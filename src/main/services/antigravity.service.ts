import { spawn, execFile, ChildProcess } from 'child_process';
import * as readline from 'readline';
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
  buildAgyArgs,
  buildAgyStdinMessage,
  isAgyAuthRequiredOutput,
  parseAgyModelsOutput,
  permissionModeToAgyFlags,
  type AgyStreamLine,
  type AntigravityModelEntry,
} from '../../shared/utils/antigravity';

/**
 * Google Antigravity CLI (`agy`) harness.
 *
 * Each Build turn runs one headless agy process:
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
  type: 'text_delta' | 'tool_use' | 'tool_result' | 'message_complete' | 'error' | 'system';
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
  private activeProcesses = new Map<string, {
    process: ChildProcess | SpawnedProcess;
    remote: boolean;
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
    const first = this.runTurn(sessionId, message, workDir, model, sshConfig, policy, options.conversationId);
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
    yield* this.runTurn(sessionId, freshPrompt, workDir, model, sshConfig, policy, undefined);
  }

  private async *runTurn(
    sessionId: string,
    message: string,
    workDir: string,
    model: string,
    sshConfig: SSHConfig | undefined,
    policy: HarnessPolicyTranslation | undefined,
    conversationId: string | undefined,
  ): AsyncGenerator<AntigravityStreamEvent> {
    const modelSlug = antigravitySlugFromModel(model);
    const effectiveMessage = prependPolicyPreamble(message, policy?.promptPreamble);
    const permissions = policy?.antigravity || permissionModeToAgyFlags(undefined);
    const agyArgs = buildAgyArgs({ modelSlug, conversationId, permissions, effort: policy?.effort });
    const translator = new AgyStreamTranslator(modelSlug || 'antigravity');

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
    try {
      if (sshConfig) {
        const remoteDir = workDir || sshConfig.remoteWorkdir || '~';
        const remoteCommand = [
          `cd ${remotePathForShell(remoteDir)}`,
          getRemotePathPrefix(),
          'agy_bin="$(command -v agy)" || { echo "Antigravity CLI (agy) not found on remote. Install it with: curl -fsSL https://antigravity.google/cli/install.sh | bash" >&2; exit 127; }',
          `"$agy_bin" ${agyArgs.map(quoteForRemoteShell).join(' ')}`,
        ].join(' && ');
        console.log(`[Antigravity Service] SSH exec on ${sshConfig.host}: agy ${agyArgs.join(' ')} <stdin:${effectiveMessage.length} chars>`);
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
      } else {
        const env: Record<string, string> = { ...(process.env as Record<string, string>), ...(policy?.env || {}) };
        console.log(`[Antigravity Service] Spawning: ${localBinary} ${agyArgs.join(' ')} <stdin:${effectiveMessage.length} chars> in ${workDir}`);
        child = spawn(localBinary, agyArgs, {
          env,
          cwd: workDir,
          signal: abortController.signal,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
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
    this.activeProcesses.set(sessionId, { process: child, remote: Boolean(sshConfig) });

    const exitPromise = waitForProcessEnd(child);

    // agy blocks for up to 60s on an interactive OAuth prompt when it is not
    // signed in. Detect that on stderr and stop immediately with a clear hint.
    let stderrOutput = '';
    let authRequired = false;
    const localStderr = 'stderr' in child ? child.stderr : null;
    if (localStderr) {
      localStderr.on('data', (data: Buffer) => {
        const text = data.toString();
        stderrOutput = (stderrOutput + text).slice(-8000);
        if (!authRequired && isAgyAuthRequiredOutput(text)) {
          authRequired = true;
          console.warn('[Antigravity Service] agy needs Google sign-in; stopping turn');
          this.killProcess(child, Boolean(sshConfig));
        }
      });
    }

    try {
      child.stdin?.end(buildAgyStdinMessage(effectiveMessage));
    } catch (err) {
      console.warn('[Antigravity Service] Failed to write prompt to stdin:', err);
    }

    if (!child.stdout) {
      this.activeProcesses.delete(sessionId);
      yield { type: 'error', error: 'Antigravity process has no stdout' };
      return;
    }

    const rl = readline.createInterface({ input: child.stdout });
    let eventCount = 0;
    let lastDiagnostic = '';
    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let parsed: AgyStreamLine;
        try {
          parsed = JSON.parse(line) as AgyStreamLine;
        } catch {
          lastDiagnostic = line.trim();
          continue;
        }
        eventCount += 1;
        for (const event of translator.translate(parsed)) {
          if (translator.conversationId) this.rememberConversationId(sessionId, translator.conversationId);
          if (event.type === 'error' && (authRequired || isAgyAuthRequiredOutput(event.error))) {
            yield { type: 'error', error: AUTH_HINT, terminalFailure: true };
            return;
          }
          if (event.type === 'error') {
            console.warn(`[Antigravity Service] agy reported an error: ${event.error}`);
            yield { ...this.toStreamEvent(event), terminalFailure: true };
            return;
          }
          yield this.toStreamEvent(event);
          if (event.type === 'message_complete') return;
        }
      }
    } finally {
      rl.close();
      if (this.activeProcesses.get(sessionId)?.process === child) this.activeProcesses.delete(sessionId);
      console.log(`[Antigravity Service] Stream ended. Events: ${eventCount}, conversation: ${translator.conversationId || 'none'}`);
    }

    const exitCode = await exitPromise;
    if (authRequired) {
      yield { type: 'error', error: AUTH_HINT, terminalFailure: true };
      return;
    }
    if (!translator.isFinished) {
      const stderrTail = stderrOutput.split('\n').map((l) => l.trim()).filter(Boolean).pop();
      if (eventCount === 0 || (exitCode !== null && exitCode !== 0)) {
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
    }
    yield this.toStreamEvent({ type: 'message_complete', content: translator.assistantText });
  }

  private toStreamEvent(event: ReturnType<AgyStreamTranslator['translate']>[number]): AntigravityStreamEvent {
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

  /** Replay an agy stream-json log from a detached SSH turn (reattach after disconnect). */
  async *replayDetachedAsChat(
    sessionId: string,
    detachedProcess: SpawnedProcess,
    model?: string,
  ): AsyncGenerator<AntigravityStreamEvent> {
    const translator = new AgyStreamTranslator(antigravitySlugFromModel(model) || 'antigravity');
    const rl = readline.createInterface({ input: detachedProcess.stdout });
    let eventCount = 0;
    let lastDiagnostic = '';
    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let parsed: AgyStreamLine;
        try {
          parsed = JSON.parse(line) as AgyStreamLine;
        } catch {
          lastDiagnostic = line.trim();
          continue;
        }
        eventCount += 1;
        for (const event of translator.translate(parsed)) {
          if (event.type === 'system') continue;
          if (translator.conversationId) this.rememberConversationId(sessionId, translator.conversationId);
          yield this.toStreamEvent(event);
          if (event.type === 'message_complete' || event.type === 'error') return;
        }
      }
    } finally {
      rl.close();
    }
    if (eventCount === 0 && lastDiagnostic) {
      yield { type: 'error', error: lastDiagnostic };
      return;
    }
    yield this.toStreamEvent({ type: 'message_complete', content: translator.assistantText });
  }

  private killProcess(child: ChildProcess | SpawnedProcess, remote: boolean): void {
    try {
      if (remote) child.kill('SIGTERM');
      else terminateProcessTree(child as ChildProcess, 1000, true);
    } catch {
      // best-effort
    }
  }

  cancel(sessionId: string): void {
    const active = this.activeProcesses.get(sessionId);
    if (!active) return;
    console.log(`[Antigravity Service] Cancelling run for ${sessionId}`);
    this.killProcess(active.process, active.remote);
    this.activeProcesses.delete(sessionId);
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

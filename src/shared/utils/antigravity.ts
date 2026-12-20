/**
 * Pure helpers for Google's Antigravity CLI (`agy`) harness.
 *
 * Antigravity replaced the Gemini CLI harness in Build (Nov 2026). Everything
 * here is side-effect free so scripts/verify-antigravity-harness.ts can cover
 * it without Electron:
 *   - the model catalogue (static fallback + `agy models` parser)
 *   - legacy `gemini:*` model migration
 *   - Build permission mode → agy flags
 *   - `agy --output-format stream-json` NDJSON → Build stream events
 *
 * Wire format reference: https://antigravity.google/docs/cli/headless
 */

export const ANTIGRAVITY_MODEL_PREFIX = 'antigravity:';
export const ANTIGRAVITY_DEFAULT_MODEL = 'antigravity:gemini-4-neon-high';

export interface AntigravityModelEntry {
  /** Build model id, e.g. `antigravity:gemini-4-neon-high`. */
  id: string;
  /** Raw agy slug passed to `--model`, e.g. `gemini-4-neon-high`. */
  slug: string;
  name: string;
  description: string;
}

/**
 * Fallback catalogue, mirroring `agy models` from agy 1.5.32 (Dec 2026).
 * Used until the signed-in CLI returns its live list (it refuses to list
 * models before sign-in). Slugs carry the reasoning effort, so Build never
 * passes `--effort` separately. Claude models that agy also offers are left
 * out: Build runs Claude on its own harness.
 */
const STATIC_MODEL_ROWS: Array<[slug: string, name: string, description: string]> = [
  ['gemini-4-neon-high', 'Gemini 4 Neon (High)', 'Latest Gemini flagship via Antigravity'],
  ['gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)', 'Gemini 4 Neon, deepest reasoning'],
  ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)', 'Gemini 4 Neon, balanced reasoning'],
  ['gemini-4-neon-low', 'Gemini 4 Neon (Low)', 'Gemini 4 Neon, fastest'],
  ['gemini-helium-high', 'Gemini Helium (High)', 'Gemini Helium via Antigravity'],
  ['gemini-helium-xhigh', 'Gemini Helium (XHigh)', 'Gemini Helium, deepest reasoning'],
  ['gemini-helium-medium', 'Gemini Helium (Medium)', 'Gemini Helium, balanced reasoning'],
  ['gemini-helium-low', 'Gemini Helium (Low)', 'Gemini Helium, fastest'],
  ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)', 'Strongest Gemini 4 model via Antigravity'],
  ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)', 'Gemini 4 Carbon, balanced reasoning'],
  ['gemini-4-carbon-low', 'Gemini 4 Carbon (Low)', 'Gemini 4 Carbon, fastest'],
  ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)', 'Gemini 4 for everyday coding'],
  ['gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)', 'Gemini 4 Hydrogen, deepest reasoning'],
  ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)', 'Gemini 4 Hydrogen, balanced reasoning'],
  ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)', 'Gemini 4 Hydrogen, fastest'],
  ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)', 'Antigravity orchestrator agent on Neon'],
  ['gemini-pro-orchestrator', 'Orchestrator (Carbon)', 'Antigravity orchestrator agent on Carbon'],
];

/**
 * Slugs agy no longer offers (gone by 1.5.32) → their nearest current model,
 * so chats and settings saved on them keep running instead of failing.
 */
const RETIRED_SLUGS: Record<string, string> = {
  'gemini-4-argon-high': 'gemini-4-carbon-high',
  'gemini-4-argon-medium': 'gemini-4-carbon-medium',
  'gemini-3.8-flash-high': 'gemini-4-hydrogen-medium',
  'gemini-3.8-flash-medium': 'gemini-4-hydrogen-low',
  'gemini-3.1-pro-high': 'gemini-4-neon-high',
};

const RETIRED_LABELS: Record<string, string> = {
  'gemini-4-argon-high': 'Gemini 4 Argon (High)',
  'gemini-4-argon-medium': 'Gemini 4 Argon (Medium)',
  'gemini-3.8-flash-high': 'Gemini 3.8 Flash (High)',
  'gemini-3.8-flash-medium': 'Gemini 3.8 Flash (Medium)',
  'gemini-3.1-pro-high': 'Gemini 3.1 Pro (High)',
};

/** The slug to actually run: retired slugs map to their replacement. */
export function currentAntigravitySlug(slug: string): string {
  return RETIRED_SLUGS[slug] || slug;
}

function toEntry(slug: string, name: string, description = 'Google model via Antigravity CLI'): AntigravityModelEntry {
  return { id: `${ANTIGRAVITY_MODEL_PREFIX}${slug}`, slug, name, description };
}

export const ANTIGRAVITY_FALLBACK_MODELS: AntigravityModelEntry[] = STATIC_MODEL_ROWS.map(
  ([slug, name, description]) => toEntry(slug, name, description),
);

const STATIC_LABELS = new Map([...STATIC_MODEL_ROWS.map(([slug, name]) => [slug, name] as const), ...Object.entries(RETIRED_LABELS)]);

/**
 * Parse `agy models` stdout ("<slug>   <Label>" per line; agy 1.5.30+
 * separates the columns with a single tab). Lines that are not
 * a slug row ("Fetching available models...", errors, "...") are ignored.
 */
export function parseAgyModelsOutput(stdout: string): AntigravityModelEntry[] {
  const seen = new Set<string>();
  const models: AntigravityModelEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^\s*([a-z0-9][a-z0-9.\-_]*[a-z0-9])(?:\t+|\s{2,})(\S.*?)\s*$/i.exec(rawLine);
    if (!match) continue;
    const [, slug, label] = match;
    if (!/^gemini|^[a-z]+-\d/i.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    const known = ANTIGRAVITY_FALLBACK_MODELS.find((entry) => entry.slug === slug);
    models.push(toEntry(slug, label, known?.description));
  }
  return models;
}

/** True when `agy` output says the CLI still needs a Google sign-in. */
export function isAgyAuthRequiredOutput(text: string): boolean {
  return /authentication required|please sign in|authentication failed or timed out|not signed in/i.test(text);
}

export function isAntigravityModel(model?: string | null): boolean {
  return Boolean(model?.startsWith(ANTIGRAVITY_MODEL_PREFIX));
}

export function antigravitySlugFromModel(model?: string | null): string | undefined {
  if (!model) return undefined;
  const slug = model.startsWith(ANTIGRAVITY_MODEL_PREFIX)
    ? model.slice(ANTIGRAVITY_MODEL_PREFIX.length)
    : model;
  return slug && slug !== 'default' ? currentAntigravitySlug(slug) : undefined;
}

/** Human label for an antigravity slug (static table, then a generic format). */
export function antigravityModelLabel(model: string): string | undefined {
  const slug = antigravitySlugFromModel(model);
  const raw = model.startsWith(ANTIGRAVITY_MODEL_PREFIX) ? model.slice(ANTIGRAVITY_MODEL_PREFIX.length) : model;
  if (!slug) return 'Antigravity';
  return STATIC_LABELS.get(raw) || STATIC_LABELS.get(slug);
}

/**
 * Legacy Gemini CLI harness ids (`gemini:<model>`) → the Antigravity model
 * that replaces them. The Gemini CLI harness is gone; old sessions keep
 * working by continuing on Antigravity with Build's unified handoff context
 * (Gemini CLI never had a resumable native session in Build anyway).
 */
const LEGACY_GEMINI_REPLACEMENTS: Record<string, string> = {
  'gemini-4-neon': 'gemini-4-neon-high',
  'gemini-4-carbon': 'gemini-4-carbon-high',
  'gemini-4-argon': 'gemini-4-carbon-high',
  'gemini-4-hydrogen': 'gemini-4-hydrogen-high',
  'gemini-3.8-flash': 'gemini-4-hydrogen-medium',
  'gemini-3.5-flash': 'gemini-4-hydrogen-medium',
  'gemini-3.5-flash-lite': 'gemini-4-hydrogen-low',
  'gemini-3.1-pro-preview': 'gemini-4-neon-high',
  'gemini-3.1-pro': 'gemini-4-neon-high',
  'gemini-3.5-pro': 'gemini-4-neon-high',
  'gemini-2.5-pro': 'gemini-4-neon-high',
  'gemini-2.5-flash': 'gemini-4-hydrogen-medium',
};

export function isLegacyGeminiCliModel(model?: string | null): boolean {
  return Boolean(model?.startsWith('gemini:'));
}

/** Map `gemini:*` to `antigravity:*`; any other id is returned unchanged. */
export function migrateLegacyGeminiModel<T extends string | null | undefined>(model: T): T {
  if (!model || !model.startsWith('gemini:')) return model;
  const legacy = model.slice('gemini:'.length);
  const slug = LEGACY_GEMINI_REPLACEMENTS[legacy] || ANTIGRAVITY_DEFAULT_MODEL.slice(ANTIGRAVITY_MODEL_PREFIX.length);
  return `${ANTIGRAVITY_MODEL_PREFIX}${slug}` as T;
}

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

export type AgyMode = 'plan' | 'accept-edits' | 'auto';

export interface AgyPermissionFlags {
  mode?: AgyMode;
  skipPermissions?: boolean;
}

/**
 * Headless agy cannot show an approval prompt: tools that need one are
 * soft-denied and the run carries on. So Build's modes map to:
 *   plan / dontAsk     → --mode plan          (read-only planning)
 *   acceptEdits        → --mode accept-edits  (edits run, risky commands denied)
 *   default            → --mode auto          (safe actions run, risky denied)
 *   bypassPermissions  → --dangerously-skip-permissions
 *   (unset)            → --dangerously-skip-permissions, matching the old
 *                        Gemini CLI harness default of `--approval-mode yolo`.
 */
export function permissionModeToAgyFlags(permissionMode?: string): AgyPermissionFlags {
  switch (permissionMode) {
    case 'plan':
    case 'dontAsk':
      return { mode: 'plan' };
    case 'acceptEdits':
      return { mode: 'accept-edits' };
    case 'default':
      return { mode: 'auto' };
    case 'bypassPermissions':
    case undefined:
    case '':
      return { skipPermissions: true };
    default:
      return { mode: 'auto' };
  }
}

export interface AgyArgsOptions {
  modelSlug?: string;
  conversationId?: string;
  permissions: AgyPermissionFlags;
  /** Reasoning effort; agy accepts low|medium|high|xhigh|max. */
  effort?: string;
}

const AGY_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * argv for one Build turn. The prompt is NOT in argv: Build writes a single
 * `{"event":"user",...}` line to stdin and closes it (stream-json input), which
 * avoids argv size limits and remote-shell quoting entirely.
 */
export function buildAgyArgs(options: AgyArgsOptions): string[] {
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (options.modelSlug) args.push('--model', options.modelSlug);
  if (options.conversationId) args.push('--conversation', options.conversationId);
  // agy rejects --effort next to any --model ("--model X conflicts with --effort=Y"):
  // the model slug already fixes the effort. Effort only applies to agy's default model.
  if (!options.modelSlug && options.effort && AGY_EFFORTS.has(options.effort)) args.push('--effort', options.effort);
  if (options.permissions.skipPermissions) args.push('--dangerously-skip-permissions');
  else if (options.permissions.mode) args.push('--mode', options.permissions.mode);
  return args;
}

export function buildAgyStdinMessage(prompt: string): string {
  return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
}

// ---------------------------------------------------------------------------
// stream-json translation
// ---------------------------------------------------------------------------

export interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export interface AgyToolInfo {
  name?: string;
  parameters?: Record<string, unknown>;
  output?: unknown;
  error?: { type?: string; message?: string } | string;
}

export interface AgyStepUpdate {
  conversation_id?: string;
  step_index?: number;
  state?: string;
  step_type?: string;
  tool_name?: string;
  text_delta?: string;
  duration_seconds?: number;
  usage?: AgyUsage;
  tool_info?: AgyToolInfo;
  subagent_info?: Record<string, unknown>;
}

export interface AgyResult {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  duration_seconds?: number;
  num_turns?: number;
  usage?: AgyUsage;
}

export interface AgyStreamLine {
  event?: string;
  conversation_id?: string;
  init?: { cwd?: string; tools?: string[]; permission_mode?: string; model?: string };
  step_update?: AgyStepUpdate;
  result?: AgyResult;
}

export interface AgyToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  status: string;
  result?: string;
}

export type AgyTranslatedEvent =
  | { type: 'system'; systemInfo: { tools: string[]; model: string } }
  | { type: 'text_delta'; content: string }
  | { type: 'tool_use'; toolCall: AgyToolCall }
  | { type: 'tool_result'; toolCall: AgyToolCall }
  | { type: 'error'; error: string }
  | {
    type: 'message_complete';
    content: string;
    usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; cacheReadTokens?: number; model?: string };
  };

/**
 * Map agy tool names onto Build's tool cards where the shape is known, so
 * shell commands render as Bash cards. Unknown tools pass through untouched.
 */
export function mapAgyTool(name: string, parameters: Record<string, unknown>): { name: string; input: Record<string, unknown> } {
  const pick = (...keys: string[]): unknown => {
    for (const key of keys) if (parameters[key] !== undefined) return parameters[key];
    return undefined;
  };
  switch (name) {
    case 'run_command': {
      const command = pick('CommandLine', 'command', 'Command');
      return { name: 'Bash', input: { ...parameters, ...(typeof command === 'string' ? { command } : {}) } };
    }
    case 'write_to_file': {
      const filePath = pick('TargetFile', 'AbsolutePath', 'file_path', 'path');
      const content = pick('CodeContent', 'Content', 'content');
      return {
        name: 'Write',
        input: { ...parameters, ...(typeof filePath === 'string' ? { file_path: filePath } : {}), ...(typeof content === 'string' ? { content } : {}) },
      };
    }
    case 'view_file': {
      const filePath = pick('AbsolutePath', 'TargetFile', 'file_path', 'path');
      return { name: 'Read', input: { ...parameters, ...(typeof filePath === 'string' ? { file_path: filePath } : {}) } };
    }
    default:
      return { name, input: parameters };
  }
}

function stringifyOutput(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function toolErrorMessage(error: AgyToolInfo['error']): string | undefined {
  if (!error) return undefined;
  if (typeof error === 'string') return error;
  return error.message || error.type;
}

/**
 * Stateful translator for one agy process. Feed it parsed NDJSON lines; it
 * returns zero or more Build events. Tracks the native conversation id (for
 * `--conversation` resume), tool steps already announced, and the assistant
 * text so far (for the final message body).
 */
export class AgyStreamTranslator {
  conversationId?: string;
  private text = '';
  private lastTextStep: number | undefined;
  private announcedTools = new Set<number>();
  private completedTools = new Set<number>();
  private finished = false;

  constructor(private readonly model: string) {}

  get assistantText(): string {
    return this.text;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  private toolId(step: AgyStepUpdate): string {
    return `agy-${step.conversation_id || this.conversationId || 'conv'}-${step.step_index ?? 'x'}`;
  }

  translate(line: AgyStreamLine): AgyTranslatedEvent[] {
    const conversationId = line.conversation_id || line.step_update?.conversation_id || line.result?.conversation_id;
    if (conversationId) this.conversationId = conversationId;

    switch (line.event) {
      case 'init':
        return [{
          type: 'system',
          systemInfo: { tools: line.init?.tools || [], model: line.init?.model || this.model || 'antigravity' },
        }];

      case 'step_update':
        return line.step_update ? this.translateStep(line.step_update) : [];

      case 'result':
        return this.translateResult(line.result || {});

      default:
        return [];
    }
  }

  private translateStep(step: AgyStepUpdate): AgyTranslatedEvent[] {
    const events: AgyTranslatedEvent[] = [];
    const stepType = step.step_type;

    if (stepType === 'agent_response' && step.text_delta) {
      let delta = step.text_delta;
      // A new response step after a tool call starts a new paragraph.
      if (this.lastTextStep !== undefined && step.step_index !== this.lastTextStep && this.text && !this.text.endsWith('\n')) {
        delta = `\n\n${delta}`;
      }
      this.lastTextStep = step.step_index;
      this.text += delta;
      events.push({ type: 'text_delta', content: delta });
      return events;
    }

    if (stepType === 'tool' || step.tool_info || step.tool_name) {
      const index = step.step_index ?? -1;
      if (this.completedTools.has(index)) return events;
      const rawName = step.tool_info?.name || step.tool_name || 'tool';
      const mapped = mapAgyTool(rawName, step.tool_info?.parameters || {});
      const id = this.toolId(step);
      if (!this.announcedTools.has(index)) {
        this.announcedTools.add(index);
        events.push({ type: 'tool_use', toolCall: { id, name: mapped.name, input: mapped.input, status: 'running' } });
      }
      if (step.state === 'DONE') {
        this.completedTools.add(index);
        const errorMessage = toolErrorMessage(step.tool_info?.error);
        events.push({
          type: 'tool_result',
          toolCall: {
            id,
            name: mapped.name,
            input: mapped.input,
            status: errorMessage ? 'failed' : 'completed',
            result: errorMessage || stringifyOutput(step.tool_info?.output) || '',
          },
        });
      }
    }
    return events;
  }

  private translateResult(result: AgyResult): AgyTranslatedEvent[] {
    this.finished = true;
    const status = (result.status || '').toUpperCase();
    if (status && status !== 'SUCCESS') {
      if (status === 'CANCELED' || status === 'INTERRUPTED') {
        return [{ type: 'message_complete', content: this.text }];
      }
      return [{ type: 'error', error: result.error || `Antigravity run ended with status ${status}` }];
    }
    // Text deltas are authoritative; fall back to the envelope's response
    // when the run produced no streamed text (e.g. structured output).
    const content = this.text || result.response || '';
    const events: AgyTranslatedEvent[] = [];
    if (!this.text && result.response) {
      this.text = result.response;
      events.push({ type: 'text_delta', content: result.response });
    }
    events.push({
      type: 'message_complete',
      content,
      usage: {
        inputTokens: result.usage?.input_tokens,
        outputTokens: result.usage?.output_tokens,
        totalTokens: result.usage?.total_tokens,
        cacheReadTokens: result.usage?.cache_read_tokens,
        model: this.model,
      },
    });
    return events;
  }
}

/**
 * Pull the Google sign-in URL out of `agy acp --login` / `agy -p` output
 * ("Open this link in a browser to log in with Google:\n\n  https://…").
 */
export function extractAgyLoginUrl(text: string): string | undefined {
  const match = /https:\/\/\S+/.exec(text);
  if (!match) return undefined;
  return match[0].replace(/[)\].,;]+$/, '');
}

/** Normalise what the user pasted back: a bare code, or the full landing-page URL. */
export function normaliseAgyLoginCode(input: string): string {
  return input.replace(/[\r\n]+/g, ' ').trim();
}

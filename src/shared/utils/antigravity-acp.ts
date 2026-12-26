/**
 * Antigravity over ACP (Agent Client Protocol, `agy acp`).
 *
 * Headless `agy --output-format stream-json` only reports a token count for
 * interim model steps, so Build showed nothing while agy worked. `agy acp`
 * streams every step: message chunks, thought chunks and tool calls (with
 * agy's own one-line `toolSummary`).
 *
 * One Build turn = one short-lived ACP driver:
 *   initialize → session/resume|load (or session/new) → session/set_model
 *   → session/prompt → wait for its response → close agy → exit.
 * The driver is plain JS (ACP_DRIVER_SOURCE) so the SAME code runs
 *   - on SSH hosts with the remote node, inside the detached process bridge
 *     (`node -e <script> -- <agy> acp …`): the turn survives Build quitting
 *     and its NDJSON log replays on reattach;
 *   - locally in-process (packaged Electron cannot run as node).
 * It answers agy's permission requests itself from the Build permission mode,
 * so a turn never blocks on a prompt nobody is there to answer.
 *
 * Driver output is NDJSON: agy's `session/update` notifications (only those
 * sent after the prompt, so a resumed session's history replay is dropped)
 * plus `{"_driver": {...}}` control lines. AcpStreamTranslator turns that into
 * Build stream events; it is used for live turns and for reattach replay.
 */

import { mapAgyTool, type AgyPermissionFlags, type AgyToolCall } from './antigravity';

export interface AcpDriverConfig {
  /** Prompt text for this turn. */
  prompt: string;
  cwd: string;
  /** agy session (conversation) to continue. */
  resumeSessionId?: string;
  modelSlug?: string;
  permissions: AgyPermissionFlags;
  /** Added to agy's system prompt for this session (older agy: put before the prompt). */
  systemPrompt?: string;
}

/** argv for `agy acp` (the driver adds nothing else). */
export function buildAgyAcpArgs(permissions: AgyPermissionFlags): string[] {
  const args = ['acp'];
  if (permissions.skipPermissions) args.push('--dangerously-skip-permissions');
  return args;
}

/** First (and only) stdin line for the remote driver. */
export function buildAcpDriverInput(config: AcpDriverConfig): string {
  return `${JSON.stringify(config)}\n`;
}

/** A mid-turn steer, written to the remote driver's stdin. */
export function buildAcpSteerInput(text: string): string {
  return `${JSON.stringify({ steer: text })}\n`;
}

/**
 * The driver, as standalone ES2017 JS. Evaluates to a factory:
 *   createAcpDriver({ config, writeToAgy(line), emit(obj), log(text), finish(code) })
 *   → { start(), onAgyLine(line), onAgyExit(code, signal), steer(text), cancel() }
 * Keep it dependency-free: it runs under whatever node the SSH host has.
 */
export const ACP_DRIVER_SOURCE = String.raw`(function () {
  'use strict';
  function pickOption(options, allow) {
    var list = Array.isArray(options) ? options : [];
    var kinds = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
    for (var k = 0; k < kinds.length; k++) {
      for (var i = 0; i < list.length; i++) if (list[i] && list[i].kind === kinds[k]) return list[i].optionId;
    }
    for (var j = 0; j < list.length; j++) {
      var label = String((list[j] && (list[j].name || list[j].optionId)) || '').toLowerCase();
      if (allow ? /allow|approve|yes|accept/.test(label) : /reject|deny|no|decline|cancel/.test(label)) return list[j].optionId;
    }
    return null;
  }

  function shouldAllow(permissions, params) {
    if (permissions && permissions.skipPermissions) return true;
    var mode = permissions && permissions.mode;
    var kind = params && params.toolCall && params.toolCall.kind;
    if (mode === 'accept-edits') return kind === 'edit';
    // plan / auto: agy only asks for actions it considers risky. Headless agy
    // soft-denied those; keep that behaviour.
    return false;
  }

  return function createAcpDriver(io) {
    var config = io.config;
    var nextId = 1;
    var pending = {};
    var sessionId = null;
    var promptId = null;
    var finished = false;
    var cancelled = false;
    var pendingSteers = [];
    var canAppendSystemPrompt = false;

    function request(method, params, onResult) {
      var id = nextId++;
      pending[id] = onResult;
      io.writeToAgy(JSON.stringify({ jsonrpc: '2.0', id: id, method: method, params: params }) + '\n');
      return id;
    }
    function respond(id, result, error) {
      var msg = { jsonrpc: '2.0', id: id };
      if (error) msg.error = error; else msg.result = result;
      io.writeToAgy(JSON.stringify(msg) + '\n');
    }
    function errorText(err) {
      if (!err) return 'unknown error';
      var data = err.data && (typeof err.data === 'string' ? err.data : (err.data.message || err.data.details));
      return [err.message || ('code ' + err.code), data].filter(Boolean).join(': ');
    }
    function done(code, control) {
      if (finished) return;
      finished = true;
      if (control) io.emit({ _driver: control });
      io.finish(code);
    }
    function fail(stage, message) {
      done(1, { event: 'error', stage: stage, message: message });
    }

    function prompt(text) {
      // Only the newest prompt ends the turn: a steer supersedes the prompt in
      // flight (agy ends it with end_turn and carries on with the new one).
      var id = request('session/prompt', {
        sessionId: sessionId,
        prompt: [{ type: 'text', text: text }],
      }, function (err, result) {
        if (id !== promptId) return;
        if (err) return fail('prompt', errorText(err));
        done(0, { event: 'done', result: result || {} });
      });
      promptId = id;
    }

    function sendPrompt() {
      io.emit({ _driver: { event: 'session', sessionId: sessionId } });
      prompt(config.systemPrompt && !canAppendSystemPrompt
        ? '<system_instructions>\n' + config.systemPrompt + '\n</system_instructions>\n\n' + config.prompt
        : config.prompt);
      while (pendingSteers.length) steerNow(pendingSteers.shift());
    }

    function steerNow(text) {
      io.emit({ _driver: { event: 'steer', text: text } });
      prompt(text);
    }

    function afterSession(newResult) {
      var steps = [];
      var slug = config.modelSlug;
      var models = newResult && newResult.models;
      if (slug && !(models && models.currentModelId === slug)) {
        steps.push(function (next) {
          request('session/set_model', { sessionId: sessionId, modelId: slug }, function (err) {
            if (err) {
              var fallback = (models && models.currentModelId) || 'its default model';
              io.log('[acp-driver] set_model ' + slug + ' failed: ' + errorText(err));
              io.emit({ _driver: { event: 'notice', message: 'Antigravity has no model "' + slug + '" on this machine; using ' + fallback + '.' } });
            }
            next();
          });
        });
      }
      // agy ACP modes: default | accept-edits | plan.
      var wanted = config.permissions && config.permissions.mode;
      var modes = newResult && newResult.modes;
      var available = (modes && modes.availableModes) || [];
      var hasMode = available.some(function (m) { return m && m.id === wanted; });
      if ((wanted === 'plan' || wanted === 'accept-edits') && hasMode && modes.currentModeId !== wanted) {
        steps.push(function (next) {
          request('session/set_mode', { sessionId: sessionId, modeId: wanted }, function (err) {
            if (err) io.log('[acp-driver] set_mode ' + wanted + ' failed: ' + errorText(err));
            next();
          });
        });
      }
      (function run() {
        var step = steps.shift();
        if (step) step(run); else sendPrompt();
      })();
    }

    // agy does not keep an appended system prompt with the conversation, so it
    // goes with every new, resume and load.
    function withSystemPrompt(params) {
      if (config.systemPrompt && canAppendSystemPrompt) {
        params._meta = { antigravity: { systemPrompt: { append: config.systemPrompt } } };
      }
      return params;
    }

    function newSession() {
      request('session/new', withSystemPrompt({ cwd: config.cwd, mcpServers: [] }), function (err, result) {
        if (err) return fail('new', errorText(err));
        sessionId = result && result.sessionId;
        if (!sessionId) return fail('new', 'agy returned no session id');
        afterSession(result);
      });
    }

    function resumeSession(capabilities) {
      var id = config.resumeSessionId;
      var caps = (capabilities && (capabilities.sessionCapabilities || capabilities.session_capabilities)) || {};
      var params = withSystemPrompt({ sessionId: id, cwd: config.cwd, mcpServers: [] });
      function viaLoad() {
        request('session/load', params, function (err, result) {
          if (err) return fail('load', 'Antigravity conversation ' + id + ' failed to load: ' + errorText(err));
          sessionId = id;
          afterSession(result);
        });
      }
      if (caps.resume) {
        request('session/resume', params, function (err, result) {
          if (err) { io.log('[acp-driver] session/resume failed (' + errorText(err) + '); trying session/load'); return viaLoad(); }
          sessionId = id;
          afterSession(result);
        });
        return;
      }
      viaLoad();
    }

    function handleAgyRequest(msg) {
      if (msg.method === 'session/request_permission') {
        var allow = shouldAllow(config.permissions, msg.params);
        var optionId = pickOption(msg.params && msg.params.options, allow);
        io.emit({ _driver: { event: 'permission', allowed: allow, toolCall: msg.params && msg.params.toolCall } });
        respond(msg.id, optionId ? { outcome: { outcome: 'selected', optionId: optionId } } : { outcome: { outcome: 'cancelled' } });
        return;
      }
      respond(msg.id, null, { code: -32601, message: 'Method not supported by Build: ' + msg.method });
    }

    return {
      start: function () {
        request('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'build', version: '1' },
        }, function (err, result) {
          if (err) return fail('initialize', errorText(err));
          var meta = result && result.agentCapabilities && result.agentCapabilities._meta;
          var features = (meta && meta.antigravity && meta.antigravity.systemPrompt) || {};
          canAppendSystemPrompt = features.append === true;
          if (config.resumeSessionId) resumeSession(result && result.agentCapabilities);
          else newSession();
        });
      },
      onAgyLine: function (line) {
        if (finished || !line || !line.trim()) return;
        var msg;
        try { msg = JSON.parse(line); } catch (e) { io.log(line); return; }
        if (msg.method && msg.id !== undefined && msg.id !== null) return handleAgyRequest(msg);
        if (msg.method) {
          // Notifications before the prompt are a resumed session's history replay.
          if (promptId !== null && msg.method === 'session/update') io.emit(msg);
          return;
        }
        var cb = pending[msg.id];
        if (!cb) return;
        delete pending[msg.id];
        cb(msg.error || null, msg.result);
      },
      onAgyExit: function (code, signal) {
        if (finished) return;
        if (cancelled) return done(0, { event: 'done', result: { stopReason: 'cancelled' } });
        fail('exit', 'Antigravity exited before finishing the turn (exit code ' + (code === null || code === undefined ? (signal || 'unknown') : code) + ').');
      },
      steer: function (text) {
        if (finished || cancelled || !text) return false;
        if (promptId === null) pendingSteers.push(text); else steerNow(text);
        return true;
      },
      cancel: function () {
        if (finished) return;
        cancelled = true;
        if (sessionId) io.writeToAgy(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sessionId } }) + '\n');
      },
    };
  };
})()`;

/**
 * Standalone remote script: reads one JSON config line from stdin, spawns
 * `process.argv[1..]` (the agy binary + `acp` args), drives one turn, prints
 * driver NDJSON on stdout and exits when the turn is over.
 */
export const ACP_DRIVER_SCRIPT = `'use strict';
var cp = require('child_process');
var readline = require('readline');
var createAcpDriver = ${ACP_DRIVER_SOURCE};
var input = '';
var started = false;
function out(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function begin(config) {
  started = true;
  // node -e <script> -- <agy> acp …  → argv[1] is agy; node driver.js <agy> … → skip the file.
  var argv = process.argv.slice(1);
  if (require.main && require.main.filename === argv[0]) argv = argv.slice(1);
  var agy = cp.spawn(argv[0], argv.slice(1), { cwd: config.cwd || undefined, stdio: ['pipe', 'pipe', 'pipe'] });
  var exiting = false;
  var driver = createAcpDriver({
    config: config,
    writeToAgy: function (line) { try { agy.stdin.write(line); } catch (e) {} },
    emit: out,
    log: function (text) { process.stderr.write(String(text).replace(/\\n?$/, '\\n')); },
    finish: function (code) {
      if (exiting) return;
      exiting = true;
      try { agy.stdin.end(); } catch (e) {}
      var t = setTimeout(function () { try { agy.kill('SIGTERM'); } catch (e) {} process.exit(code); }, 5000);
      agy.once('exit', function () { clearTimeout(t); process.exit(code); });
      if (agy.exitCode !== null) { clearTimeout(t); process.exit(code); }
    },
  });
  readline.createInterface({ input: agy.stdout }).on('line', function (l) { driver.onAgyLine(l); });
  agy.stderr.on('data', function (d) { process.stderr.write(d); });
  agy.on('error', function (err) { out({ _driver: { event: 'error', stage: 'spawn', message: 'Failed to start Antigravity CLI: ' + err.message } }); process.exit(1); });
  agy.on('exit', function (code, signal) { if (!exiting) driver.onAgyExit(code, signal); });
  var stop = function () {
    driver.cancel();
    setTimeout(function () { try { agy.kill('SIGTERM'); } catch (e) {} }, 3000).unref();
    setTimeout(function () { process.exit(0); }, 4500).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('SIGHUP', function () {});
  activeDriver = driver;
  driver.start();
}
process.stdin.setEncoding('utf8');
var activeDriver = null;
function onInputLine(line) {
  if (!line.trim()) return;
  var msg;
  try { msg = JSON.parse(line); } catch (e) { return; }
  if (!started) return begin(msg);
  if (activeDriver && msg && typeof msg.steer === 'string') activeDriver.steer(msg.steer);
}
process.stdin.on('data', function (chunk) {
  input += chunk;
  var nl;
  while ((nl = input.indexOf('\\n')) >= 0) {
    var line = input.slice(0, nl);
    input = input.slice(nl + 1);
    onInputLine(line);
  }
});
process.stdin.on('end', function () {
  if (started) return;
  try { begin(JSON.parse(input)); } catch (e) { out({ _driver: { event: 'error', stage: 'input', message: 'No driver input' } }); process.exit(1); }
});
`;

// ---------------------------------------------------------------------------
// Translation: driver NDJSON → Build stream events
// ---------------------------------------------------------------------------

export type AcpTranslatedEvent =
  | { type: 'text_delta'; content: string }
  | { type: 'thinking_delta'; content: string }
  | { type: 'tool_use'; toolCall: AgyToolCall }
  | { type: 'tool_result'; toolCall: AgyToolCall }
  | { type: 'error'; error: string; stage?: string }
  | {
    type: 'message_complete';
    content: string;
    usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; cacheReadTokens?: number; model?: string };
  };

interface AcpContentBlock { type?: string; text?: string; content?: AcpContentBlock }

function blockText(block: unknown): string {
  if (!block || typeof block !== 'object') return '';
  const b = block as AcpContentBlock;
  if (typeof b.text === 'string') return b.text;
  if (b.content) return blockText(b.content);
  return '';
}

function toolOutputText(update: Record<string, unknown>): string {
  const content = update.content;
  if (Array.isArray(content)) {
    const text = content.map(blockText).filter(Boolean).join('\n');
    if (text) return text;
  }
  const raw = update.rawOutput ?? update.output;
  if (raw === undefined || raw === null) return '';
  return typeof raw === 'string' ? raw : JSON.stringify(raw);
}

export class AcpStreamTranslator {
  sessionId?: string;
  private text = '';
  private lastMessageId: string | undefined;
  private tools = new Map<string, { name: string; input: Record<string, unknown>; done: boolean }>();
  private finished = false;
  private breakBeforeNextText = false;

  constructor(private readonly model: string) {}

  get assistantText(): string { return this.text; }
  get isFinished(): boolean { return this.finished; }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  translate(line: any): AcpTranslatedEvent[] {
    if (!line || typeof line !== 'object') return [];
    if (line._driver) return this.translateControl(line._driver);
    if (line.method === 'session/update') return this.translateUpdate(line.params?.update || {});
    return [];
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private translateControl(control: any): AcpTranslatedEvent[] {
    switch (control.event) {
      case 'session':
        if (typeof control.sessionId === 'string') this.sessionId = control.sessionId;
        return [];
      case 'notice':
        return control.message ? [{ type: 'thinking_delta', content: `${String(control.message)}\n` }] : [];
      case 'steer':
        // The steered reply is a new paragraph even if agy reuses a step id.
        this.breakBeforeNextText = true;
        return [];
      case 'error':
        this.finished = true;
        return [{ type: 'error', error: String(control.message || 'Antigravity failed'), stage: control.stage }];
      case 'done': {
        this.finished = true;
        const usage = control.result?.usage || {};
        return [{
          type: 'message_complete',
          content: this.text,
          usage: {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            totalTokens: usage.totalTokens,
            cacheReadTokens: usage.cachedReadTokens,
            model: this.model,
          },
        }];
      }
      default:
        return [];
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private translateUpdate(update: any): AcpTranslatedEvent[] {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        let delta = blockText(update.content);
        if (!delta) return [];
        const messageId = typeof update.messageId === 'string' ? update.messageId : undefined;
        // A new agent step (after tools) starts a new paragraph.
        // agy gives each step its own messageId; without ids, a steer marks the boundary.
        const newStep = messageId
          ? Boolean(this.lastMessageId && messageId !== this.lastMessageId)
          : this.breakBeforeNextText;
        if (newStep && this.text && !this.text.endsWith('\n')) {
          this.breakBeforeNextText = false;
          delta = `\n\n${delta}`;
        }
        if (messageId) this.lastMessageId = messageId;
        this.text += delta;
        return [{ type: 'text_delta', content: delta }];
      }
      case 'agent_thought_chunk': {
        const thought = blockText(update.content);
        return thought ? [{ type: 'thinking_delta', content: thought }] : [];
      }
      case 'tool_call':
      case 'tool_call_update':
        return this.translateTool(update);
      default:
        return [];
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private translateTool(update: any): AcpTranslatedEvent[] {
    const id = String(update.toolCallId || '');
    if (!id) return [];
    const events: AcpTranslatedEvent[] = [];
    let tool = this.tools.get(id);
    if (tool?.done) return events;
    const rawArgs = update.args || update.rawInput;
    if (!tool) {
      const rawName = String(update.name || update.title || update.kind || 'tool');
      const mapped = mapAgyTool(rawName, rawArgs && typeof rawArgs === 'object' ? rawArgs : {});
      tool = { name: mapped.name, input: mapped.input, done: false };
      this.tools.set(id, tool);
      events.push({ type: 'tool_use', toolCall: { id, name: tool.name, input: tool.input, status: 'running' } });
    }
    const status = String(update.status || '');
    if (status === 'completed' || status === 'failed') {
      tool.done = true;
      events.push({
        type: 'tool_result',
        toolCall: {
          id,
          name: tool.name,
          input: tool.input,
          status: status === 'failed' ? 'failed' : 'completed',
          result: toolOutputText(update),
        },
      });
    }
    return events;
  }
}

/**
 * OpenClaw Gateway Service
 *
 * Streams chat completions from an OpenClaw gateway endpoint using the
 * OpenAI-compatible /v1/chat/completions API with SSE.  Maintains per-session
 * conversation history in memory and yields events matching the existing chat
 * pipeline StreamEvent format so the renderer needs zero special handling.
 */
import type { ChatMessage, JobRoomEntryType, OpenClawConfig, Session } from '../../shared/types';
import { linearTaskService } from './linear-task.service';
import { jobRoomService } from './job-room.service';
import { CachedStore } from '../cached-store';
import { getSessionStoreName } from '../store-names';
import { sshService } from './ssh.service';
import { APP_NAME } from '../../shared/constants/brand';

type OpenClawMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: OpenClawToolCall[] }
  | { role: 'tool'; content: string; tool_call_id: string };

interface OpenClawToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

const TASK_TOOLS = [
  { type: 'function', function: { name: 'list_tasks', description: `List the shared tasks visible in ${APP_NAME}.`, parameters: { type: 'object', properties: {}, additionalProperties: false } } },
  { type: 'function', function: { name: 'create_task', description: `Create a task in the shared ${APP_NAME} task list.`, parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false } } },
  { type: 'function', function: { name: 'update_task', description: 'Update a shared task. Use list_tasks first to get its id.', parameters: { type: 'object', properties: { task_id: { type: 'string' }, title: { type: 'string' }, status: { type: 'string', enum: ['pending', 'active', 'done'] }, responsibility: { type: 'string', enum: ['mine', 'delegated', 'shared', 'unknown'] }, due_at: { type: ['string', 'null'], description: 'ISO-8601 date/time or null.' }, manually_pinned: { type: 'boolean' } }, required: ['task_id'], additionalProperties: false } } },
  { type: 'function', function: { name: 'archive_task', description: `Archive/remove a task from the shared ${APP_NAME} task list.`, parameters: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'], additionalProperties: false } } },
  { type: 'function', function: { name: 'add_task_step', description: 'Add a step/subtask to a shared task.', parameters: { type: 'object', properties: { task_id: { type: 'string' }, title: { type: 'string' } }, required: ['task_id', 'title'], additionalProperties: false } } },
] as const;

const JOB_ROOM_TOOLS = [
  { type: 'function', function: { name: 'read_job_room', description: `Read the shared coordination room for this managed ${APP_NAME} session, including its objective, findings, questions, decisions, handoffs and artifacts.`, parameters: { type: 'object', properties: {}, additionalProperties: false } } },
  { type: 'function', function: { name: 'post_job_room_entry', description: `Post a durable coordination entry for the other agents working in this ${APP_NAME} session.`, parameters: { type: 'object', properties: { type: { type: 'string', enum: ['finding', 'decision', 'question', 'answer', 'blocker', 'handoff', 'artifact', 'status'] }, body: { type: 'string' }, addressed_to: { type: 'array', items: { type: 'string' } } }, required: ['type', 'body'], additionalProperties: false } } },
] as const;

const sessionStore = new CachedStore({ name: getSessionStoreName() });

function managedRootForSession(sessionId: string): { rootId: string; session?: Session } {
  const session = sessionStore.get(`sessions.${sessionId}`) as Session | undefined;
  return { rootId: session?.parentSessionId || sessionId, session };
}

async function executeTaskTool(name: string, input: Record<string, unknown>, sessionId: string): Promise<unknown> {
  const { rootId, session } = managedRootForSession(sessionId);
  if (name === 'read_job_room') return jobRoomService.get(rootId) || jobRoomService.create(rootId, session?.name || 'Managed work');
  if (name === 'post_job_room_entry') {
    return jobRoomService.post(rootId, {
      authorAgentId: sessionId,
      authorLabel: session?.managedAgentLabel || session?.name || 'Q',
      type: String(input.type || 'status') as JobRoomEntryType,
      body: String(input.body || ''),
      addressedTo: Array.isArray(input.addressed_to) ? input.addressed_to.map(String) : undefined,
    });
  }
  if (!linearTaskService.isConfigured()) throw new Error(`Linear tasks are not connected in ${APP_NAME} settings`);
  if (name === 'list_tasks') return linearTaskService.listTasks();
  if (name === 'create_task') return linearTaskService.createTask(String(input.title || ''), 'Created by OpenClaw');
  if (name === 'update_task') {
    const updates: Record<string, unknown> = {};
    if ('title' in input) updates.title = input.title;
    if ('status' in input) updates.status = input.status;
    if ('responsibility' in input) updates.responsibility = input.responsibility;
    if ('due_at' in input) updates.dueAt = input.due_at;
    if ('manually_pinned' in input) updates.manuallyPinned = input.manually_pinned;
    return linearTaskService.updateTaskById(String(input.task_id), updates, 'Updated by OpenClaw');
  }
  if (name === 'archive_task') {
    await linearTaskService.archiveTaskById(String(input.task_id), 'Archived by OpenClaw');
    return { success: true };
  }
  if (name === 'add_task_step') {
    await linearTaskService.createStep(String(input.task_id), String(input.title || ''));
    return { success: true };
  }
  throw new Error(`Unknown task tool: ${name}`);
}

class OpenClawService {
  /** Conversation history keyed by sessionId */
  private conversations = new Map<string, OpenClawMessage[]>();
  /** Active AbortControllers keyed by sessionId (for cancellation) */
  private activeRequests = new Map<string, AbortController>();

  private async resolveBearerToken(sessionId: string, config: OpenClawConfig): Promise<string> {
    if (config.credentialSource?.type === 'ssh-file') {
      const connectionId = `hermes-credential-${sessionId}`;
      if (!sshService.isConnected(connectionId)) {
        await sshService.connect(connectionId, config.credentialSource.sshConfig);
      }
      const token = (await sshService.readRemoteFile(
        connectionId,
        config.credentialSource.sshConfig,
        config.credentialSource.remotePath,
      )).trim();
      if (!token) throw new Error('Hermes returned an empty API credential');
      return token;
    }
    if (!config.gatewayPassword) throw new Error('Gateway authentication is not configured');
    return config.gatewayPassword;
  }

  async verifyConnection(sessionId: string, config: OpenClawConfig): Promise<void> {
    const baseUrl = config.gatewayUrl.replace(/\/+$/, '');
    const token = await this.resolveBearerToken(sessionId, config);
    const response = await fetch(`${baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Gateway connection failed (${response.status})`);
  }

  /**
   * Stream a chat completion from an OpenClaw gateway.
   *
   * Yields events compatible with the existing StreamEvent pipeline:
   *   system  -> { type:'system', systemInfo }
   *   text_delta -> { type:'text_delta', content }
   *   message_complete -> { type:'message_complete' }
   *   error   -> { type:'error', error }
   */
  async *streamAsChat(
    sessionId: string,
    prompt: string,
    config: OpenClawConfig,
  ): AsyncGenerator<{
    type: string;
    content?: string;
    toolCall?: { id: string; name: string; input: Record<string, unknown>; status: string; result?: string };
    error?: string;
    systemInfo?: { tools: string[]; model: string };
    message?: ChatMessage;
    resolvedModel?: string;
  }> {
    // Emit system info event at the start so the UI shows the model badge
    yield {
      type: 'system',
      systemInfo: { tools: [...JOB_ROOM_TOOLS.map(tool => tool.function.name), ...(linearTaskService.isConfigured() ? TASK_TOOLS.map(tool => tool.function.name) : [])], model: 'openclaw' },
    };

    // Build conversation history
    if (!this.conversations.has(sessionId)) {
      this.conversations.set(sessionId, []);
    }
    const history = this.conversations.get(sessionId)!;
    history.push({ role: 'user', content: prompt });

    // Create abort controller for this request
    const abortController = new AbortController();
    this.activeRequests.set(sessionId, abortController);

    let fullResponse = '';

    try {
      // Normalise URL – strip trailing slash
      const baseUrl = config.gatewayUrl.replace(/\/+$/, '');
      const url = `${baseUrl}/v1/chat/completions`;
      const isHermes = config.provider === 'hermes';
      const bearerToken = await this.resolveBearerToken(sessionId, config);

      for (let toolRound = 0; toolRound < 8; toolRound += 1) {
      const currentTurnStart = isHermes
        ? history.map(message => message.role).lastIndexOf('user')
        : 0;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${bearerToken}`,
          'Content-Type': 'application/json',
          ...(isHermes ? {
            'X-Hermes-Session-Id': config.remoteSessionId || 'build-q',
            'X-Hermes-Session-Key': config.remoteSessionId || 'build-q',
          } : {}),
        },
        body: JSON.stringify({
          model: isHermes ? 'hermes-agent' : 'openclaw',
          // Hermes owns the durable transcript behind X-Hermes-Session-Id.
          // Re-sending Build's local mirror would duplicate every prior turn.
          messages: isHermes ? history.slice(Math.max(0, currentTurnStart)) : history,
          stream: true,
          tools: [...JOB_ROOM_TOOLS, ...(linearTaskService.isConfigured() ? TASK_TOOLS : [])],
          tool_choice: 'auto',
        }),
        signal: abortController.signal,
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        const errorMsg = `OpenClaw gateway returned ${response.status}: ${errorBody || response.statusText}`;
        console.error(`[OpenClaw] ${errorMsg}`);
        yield { type: 'error', error: errorMsg };
        // Remove the failed user message from history
        history.pop();
        return;
      }

      if (!response.body) {
        yield { type: 'error', error: 'OpenClaw gateway returned no response body' };
        history.pop();
        return;
      }

      // Parse SSE stream
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const pendingToolCalls = new Map<number, OpenClawToolCall>();

      const consumeData = (data: string) => {
        if (data === '[DONE]') return;
        const parsed = JSON.parse(data);
        const delta = parsed?.choices?.[0]?.delta;
        if (delta?.content) fullResponse += delta.content;
        for (const fragment of delta?.tool_calls || []) {
          const index = Number(fragment.index || 0);
          const current = pendingToolCalls.get(index) || { id: '', type: 'function' as const, function: { name: '', arguments: '' } };
          if (fragment.id) current.id = fragment.id;
          if (fragment.function?.name) current.function.name += fragment.function.name;
          if (fragment.function?.arguments) current.function.arguments += fragment.function.arguments;
          pendingToolCalls.set(index, current);
        }
        return delta?.content as string | undefined;
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        // Process complete SSE lines
        const lines = buffer.split('\n');
        // Keep the last potentially-incomplete line in the buffer
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();

          // Skip empty lines and comments
          if (!trimmed || trimmed.startsWith(':')) continue;

          // SSE data lines
          if (trimmed.startsWith('data: ')) {
            const data = trimmed.slice(6);

            // Stream terminator
            if (data === '[DONE]') {
              continue;
            }

            try {
              const content = consumeData(data);
              if (content) yield { type: 'text_delta', content };
            } catch {
              // Malformed JSON in SSE – skip this chunk
              console.warn('[OpenClaw] Failed to parse SSE data:', data);
            }
          }
        }
      }

      // Process any remaining buffer
      if (buffer.trim()) {
        const trimmed = buffer.trim();
        if (trimmed.startsWith('data: ')) {
          const data = trimmed.slice(6);
          if (data !== '[DONE]') {
            try {
              const content = consumeData(data);
              if (content) yield { type: 'text_delta', content };
            } catch {
              // Ignore
            }
          }
        }
      }

      if (pendingToolCalls.size > 0) {
        const toolCalls = [...pendingToolCalls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
        history.push({ role: 'assistant', content: null, tool_calls: toolCalls });
        for (const call of toolCalls) {
          let input: Record<string, unknown> = {};
          let result: unknown;
          try {
            input = call.function.arguments ? JSON.parse(call.function.arguments) : {};
            yield { type: 'tool_call', toolCall: { id: call.id, name: call.function.name, input, status: 'running' } };
            result = await executeTaskTool(call.function.name, input, sessionId);
          } catch (error) {
            result = { error: error instanceof Error ? error.message : String(error) };
          }
          const content = JSON.stringify(result);
          history.push({ role: 'tool', tool_call_id: call.id, content });
          yield { type: 'tool_call', toolCall: { id: call.id, name: call.function.name, input, status: 'completed', result: content } };
        }
        continue;
      }

      if (fullResponse) history.push({ role: 'assistant', content: fullResponse });

      yield {
        type: 'message_complete',
        message: fullResponse.trim() ? {
          id: `openclaw-result-${Date.now()}`,
          role: 'assistant',
          content: fullResponse,
          timestamp: new Date(),
          harness: 'custom',
        } : undefined,
        resolvedModel: 'custom:openclaw',
      };
      return;
      }
      yield { type: 'error', error: 'OpenClaw exceeded the maximum task tool rounds' };
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        // User cancelled – still record partial response if any
        if (fullResponse) {
          history.push({ role: 'assistant', content: fullResponse });
        }
        yield {
          type: 'message_complete',
          message: fullResponse.trim() ? {
            id: `openclaw-result-${Date.now()}`,
            role: 'assistant',
            content: fullResponse,
            timestamp: new Date(),
            harness: 'custom',
            interrupted: true,
          } : undefined,
          resolvedModel: 'custom:openclaw',
        };
      } else {
        const errorMsg = err instanceof Error ? err.message : String(err);
        console.error('[OpenClaw] Stream error:', errorMsg);
        yield { type: 'error', error: errorMsg };
        // Remove failed user message
        history.pop();
      }
    } finally {
      this.activeRequests.delete(sessionId);
    }
  }

  /**
   * Cancel an active OpenClaw request for the given session.
   */
  cancel(sessionId: string): void {
    const controller = this.activeRequests.get(sessionId);
    if (controller) {
      controller.abort();
      this.activeRequests.delete(sessionId);
    }
  }

  /**
   * Clear conversation history for a session (used on session deletion).
   */
  clearHistory(sessionId: string): void {
    this.conversations.delete(sessionId);
    this.activeRequests.delete(sessionId);
  }
}

export const openclawService = new OpenClawService();

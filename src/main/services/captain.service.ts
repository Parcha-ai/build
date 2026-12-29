/**
 * Captains (main process).
 *
 * A Captain is a coordinator chat in a Project (Session.role === 'captain'):
 *  - the project's own Captain (Project.captainSessionId), one per project,
 *    follows every chat no other Captain runs;
 *  - a mission Captain (Session.captainScope === 'crew'), started by hand with
 *    startCaptain, runs only the agents it starts. A project can hold several.
 * A chat a Captain starts carries Session.captainSessionId (its crew link).
 *
 * This service:
 *  - creates the project's Captain lazily (ensureCaptain) and mission Captains
 *    on request (startCaptain), in the project folder on the project's machine;
 *  - answers the build-captain tools (list/read/send/start/PR status), always
 *    scoped to the calling Captain's crew (captainCrew);
 *  - exposes those tools as a 127.0.0.1 HTTP MCP endpoint per captain, used
 *    directly by local Claude captains and reverse-tunnelled by claude.service
 *    for captains whose Claude Code runs over SSH (the DesignMode bridge
 *    pattern, design-mcp-http.service.ts). Not createSdkMcpServer: in-process
 *    SDK servers never reach Claude Code's initialize in this build;
 *  - serves the same tools as plain HTTP calls on that endpoint
 *    (/t/<token>/<tool>, see handleShellTool) for Captains on harnesses that
 *    Build cannot hand an MCP server per chat (Antigravity, Codex, Cursor,
 *    OpenCode, Prime): the Captain calls them with curl from its shell;
 *  - builds the plain-text project snapshot injected into those captain turns,
 *    and used alone when no endpoint can be set up.
 *
 * Messages to other chats go through the agent bus (agent-bus.service.ts),
 * never by poking session internals.
 */
import * as http from 'node:http';
import { CachedStore } from '../cached-store';
import { getAgentBusStoreName, getSessionStoreName } from '../store-names';
import type { AutoRouterConfig, BoardPullRequestResult, ChatMessage, Session } from '../../shared/types';
import type { CreateChatInProjectOptions, Project, StartCaptainOptions } from '../../shared/types/workspace';
import {
  CAPTAIN_MAX_RUNNING_CHATS,
  CAPTAIN_MCP_SERVER_NAME,
  CAPTAIN_MEMORY_MAX_CHARS,
  NEW_CAPTAIN_NAME,
  buildCaptainSystemPrompt,
  captainCrew,
  captainLabel,
  captainConversion,
  formatCaptainPromotion,
  captainModelFor,
  captainRequestRefusal,
  captainScopeOf,
  captainTrackedSessions,
  crewOwners,
  isCrewCaptain,
  clampTailLimit,
  findRepeatNudge,
  formatCaptainKickoff,
  formatCaptainMessage,
  formatCaptainSnapshot,
  isCaptainSession,
  isCaptainShellTool,
  parseCaptainMessage,
  parseCaptainShellCall,
  isCaptainSessionActive,
  sortCaptainSummaries,
  summarizeCaptainSession,
  validateCaptainMessage,
  type CaptainScope,
  type CaptainSessionInput,
  type CaptainSessionSummary,
} from '../../shared/utils/captain';
import { isSessionArchived } from '../../shared/utils/session-archive';
import { mapSessionsToProjects } from '../../shared/utils/session-project-map';
import { workspaceRegistry } from './workspace-registry.service';
import { agentBus, localAgentBusTransport } from './agent-bus.service';
import { randomUUID } from 'node:crypto';
import { getAllArchiveRecords, getRecordedActivity } from './session-activity.service';
import { rememberAutoSessionTitle, sanitizeSessionTitle } from './session-title.service';
import Store from 'electron-store';
import { describeRoutingTable, resolveCrewModel } from '../../shared/utils/agent-routing';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- electron-store's typings hide get() here, as in auto-router.service.
let settingsStore: any = null;
/** Default Captain model from Auto Routing settings (settings.defaultCaptainModel). */
export function defaultCaptainModel(): string | undefined {
  try {
    settingsStore ??= new Store({ name: 'claudette-settings' });
    const value = (settingsStore.get('settings', {}) as { defaultCaptainModel?: unknown }).defaultCaptainModel;
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** The Auto Routing table (settings.autoRouterConfig), read fresh so edits apply to the next agent. */
function routingConfig(): Partial<AutoRouterConfig> | undefined {
  try {
    settingsStore ??= new Store({ name: 'claudette-settings' });
    const settings = settingsStore.get('settings', {}) as { autoRouterConfig?: Partial<AutoRouterConfig> };
    return settings.autoRouterConfig;
  } catch (error) {
    console.warn('[Captain] Could not read the Auto Routing settings:', error);
    return undefined;
  }
}

/** What the captain needs from ClaudeService (injected to avoid an import cycle). */
export interface CaptainRuntimeDeps {
  hasActiveQuery(sessionId: string): boolean;
  getPendingInteraction(sessionId: string): { permissionTool?: string; question: boolean };
  getCanonicalMessages(sessionId: string, limit: number): Promise<ChatMessage[]>;
}

export interface CaptainCreateDeps {
  /** workspace.ipc createChatInProject (role: 'captain'); scope 'crew' = a mission Captain. */
  createCaptainChat(projectId: string, model: string, opts?: { scope?: 'crew'; name?: string }): Promise<Session>;
  /** workspace.ipc createChatInProject for a crew chat the Captain starts. */
  createChat(opts: CreateChatInProjectOptions): Promise<Session>;
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

/** A Captain with the project it works in. */
export interface CaptainContext {
  captain: Session;
  project: Project;
  scope: CaptainScope;
}

const NOT_LINKED = 'This captain is not linked to a project.';
const SAFE_BRANCH = /^[A-Za-z0-9._/@+-]+$/;

const PR_LOOKUP_LIMIT = 40;
const MESSAGE_CHARS = 2000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sessionStore = (): any => new CachedStore({ name: getSessionStoreName() });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const captainStore = (): any => new CachedStore({ name: getAgentBusStoreName() });

function text(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}

function errorResult(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}… [truncated ${value.length - max} chars]` : value;
}

interface HttpEndpoint {
  server: http.Server;
  port: number;
  /** Path secret for the shell tools (/t/<token>/<tool>). */
  token: string;
}

class CaptainService {
  private runtime: CaptainRuntimeDeps | null = null;
  private creator: CaptainCreateDeps | null = null;
  private ensuring = new Map<string, Promise<Session>>();
  private httpEndpoints = new Map<string, HttpEndpoint>();

  configureRuntime(deps: CaptainRuntimeDeps): void {
    this.runtime = deps;
  }

  configureCreator(deps: CaptainCreateDeps): void {
    this.creator = deps;
  }

  // ─── session/project lookup ──────────────────────────────────────────────

  private allSessions(): Session[] {
    const stored = (sessionStore().get('sessions') as Record<string, Session | undefined> | undefined) || {};
    return Object.values(stored).filter((s): s is Session => !!s && typeof s.id === 'string');
  }

  getSession(sessionId: string): Session | undefined {
    return sessionStore().get(`sessions.${sessionId}`) as Session | undefined;
  }

  /** A Captain session with its project and scope. */
  contextFor(captainSessionId: string): CaptainContext | undefined {
    const captain = this.getSession(captainSessionId);
    if (!captain || !isCaptainSession(captain) || !captain.projectId) return undefined;
    const project = workspaceRegistry.getProject(captain.projectId);
    return project ? { captain, project, scope: captainScopeOf(captain) } : undefined;
  }

  /** The project a captain session coordinates. */
  projectForCaptain(captainSessionId: string): Project | undefined {
    return this.contextFor(captainSessionId)?.project;
  }

  /** Root sessions + fork tabs that belong to the project (same mapping as the sidebar). */
  private projectSessions(project: Project): Session[] {
    const sessions = this.allSessions();
    const map = mapSessionsToProjects(sessions, workspaceRegistry.snapshot());
    return sessions.filter((s) => map.projectOf.get(s.id) === project.id);
  }

  /** Archive state lives outside the session record (session-activity.service). */
  isArchived(session: Session): boolean {
    const record = getAllArchiveRecords()[session.id];
    if (!record?.archivedAt) return false;
    return isSessionArchived({ ...record, lastActivityAt: getRecordedActivity(session.id) });
  }

  /**
   * The project's sessions without archived mission Captains: a retired
   * mission's chats fall back to the project's Captain instead of going unwatched.
   */
  private liveProjectSessions(project: Project): Session[] {
    return this.projectSessions(project).filter((s) => !(isCrewCaptain(s) && this.isArchived(s)));
  }

  /** The chats a Captain runs (see captainCrew). */
  crewOf(captain: Session, project: Project): Session[] {
    return captainCrew(captain, this.liveProjectSessions(project));
  }

  /** Mission Captains in a project that are still in use. */
  missionCaptains(project: Project): Session[] {
    return this.liveProjectSessions(project).filter((s) => isCrewCaptain(s));
  }

  /**
   * The Captain that hears about a chat: the mission Captain that started it,
   * else the project's own Captain (when it has one).
   */
  captainOfSession(sessionId: string): { captain: Session; project: Project } | undefined {
    const project = this.projectOfSession(sessionId);
    if (!project) return undefined;
    const sessions = this.liveProjectSessions(project);
    const ownerId = crewOwners(sessions).get(sessionId);
    const owner = ownerId ? sessions.find((s) => s.id === ownerId) : undefined;
    if (owner && isCrewCaptain(owner)) return { captain: owner, project };
    if (!project.captainSessionId) return undefined;
    const projectCaptain = this.getSession(project.captainSessionId);
    if (!projectCaptain || !isCaptainSession(projectCaptain)) return undefined;
    return { captain: projectCaptain, project };
  }

  /** The project a chat belongs to (same mapping as the sidebar). */
  projectOfSession(sessionId: string): Project | undefined {
    const sessions = this.allSessions();
    const map = mapSessionsToProjects(sessions, workspaceRegistry.snapshot());
    const projectId = map.projectOf.get(sessionId);
    return projectId ? workspaceRegistry.getProject(projectId) : undefined;
  }

  /** Recent canonical messages of a chat (for Build HQ). */
  async recentMessages(sessionId: string, limit: number): Promise<ChatMessage[]> {
    return this.runtime ? this.runtime.getCanonicalMessages(sessionId, limit) : [];
  }

  /** True while a chat has a turn running. */
  isBusy(sessionId: string): boolean {
    return this.runtime?.hasActiveQuery(sessionId) ?? false;
  }

  /** Text of a chat's latest assistant message (for crew updates). */
  async lastAssistantText(sessionId: string): Promise<string | undefined> {
    if (!this.runtime) return undefined;
    const messages = await this.runtime.getCanonicalMessages(sessionId, 6);
    const last = [...messages].reverse().find((m) => m.role === 'assistant' && (m.content || '').trim());
    return last?.content?.trim() || undefined;
  }

  /**
   * True when the chat's latest user turn is the Captain's own message and the
   * chat has already answered it: nothing new has reached the chat since.
   */
  async lastTurnAnswersCaptain(sessionId: string): Promise<boolean> {
    if (!this.runtime) return false;
    const messages = await this.runtime.getCanonicalMessages(sessionId, 8).catch(() => [] as ChatMessage[]);
    const lastUser = [...messages].reverse().findIndex((m) => m.role === 'user');
    if (lastUser < 0) return false;
    const index = messages.length - 1 - lastUser;
    if (!parseCaptainMessage(messages[index].content)) return false;
    return messages.slice(index + 1).some((m) => m.role === 'assistant' && (m.content || '').trim());
  }

  /**
   * Latest real activity: the session record's updatedAt lags for mirrored and
   * remote chats, so take the newer of it and the recorded transcript activity.
   */
  private activityAt(session: Session): Date | string {
    const recorded = getRecordedActivity(session.id);
    const a = new Date(session.updatedAt).getTime();
    const b = recorded ? new Date(recorded).getTime() : NaN;
    return Number.isFinite(b) && (!Number.isFinite(a) || b > a) ? new Date(b) : session.updatedAt;
  }

  private inputFor(session: Session, pr?: BoardPullRequestResult): CaptainSessionInput {
    const pending = this.runtime?.getPendingInteraction(session.id) ?? { question: false };
    return {
      id: session.id,
      name: session.name,
      model: session.model,
      branch: session.branch,
      updatedAt: this.activityAt(session),
      role: session.role,
      parentSessionId: session.parentSessionId,
      tabHidden: (session as Session & { tabHidden?: boolean }).tabHidden,
      status: session.status,
      isStreaming: this.runtime?.hasActiveQuery(session.id) ?? false,
      pendingPermissionTool: pending.permissionTool ?? null,
      hasPendingQuestion: pending.question,
      ...(pr ? { pr } : {}),
    };
  }

  private async lookupPr(sessionId: string): Promise<BoardPullRequestResult | undefined> {
    try {
      // Lazy: git.ipc registers IPC-side effects at import time.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { lookupBoardPullRequest } = require('../ipc/git.ipc') as typeof import('../ipc/git.ipc');
      return await lookupBoardPullRequest(sessionId);
    } catch (error) {
      console.warn('[Captain] PR lookup failed:', error);
      return undefined;
    }
  }

  /**
   * Summaries of tracked sessions (active only unless includeInactive): one
   * Captain's crew when `captain` is given, else every chat in the project.
   */
  async summarize(project: Project, opts: { includeInactive?: boolean; withPr?: boolean; captain?: Session } = {}): Promise<CaptainSessionSummary[]> {
    const now = Date.now();
    const scoped = opts.captain ? this.crewOf(opts.captain, project) : this.projectSessions(project);
    const tracked = captainTrackedSessions(scoped.map((s) => ({ session: s, ...this.inputFor(s) })))
      .filter((entry) => opts.includeInactive || isCaptainSessionActive(entry, now))
      .sort((a, b) => new Date(b.session.updatedAt).getTime() - new Date(a.session.updatedAt).getTime());
    const prs = new Map<string, BoardPullRequestResult | undefined>();
    if (project.path && opts.withPr !== false) {
      const targets = tracked.slice(0, PR_LOOKUP_LIMIT);
      await Promise.all(targets.map(async (entry) => prs.set(entry.id, await this.lookupPr(entry.id))));
    }
    return sortCaptainSummaries(tracked.map((entry) => summarizeCaptainSession(this.inputFor(entry.session, prs.get(entry.id)), now)));
  }

  /** Plain-text status block for harnesses without the MCP tools. */
  async snapshotFor(captainSessionId: string): Promise<string | null> {
    const ctx = this.contextFor(captainSessionId);
    if (!ctx) return null;
    const rows = await this.summarize(ctx.project, { captain: ctx.captain });
    return formatCaptainSnapshot(ctx.project.name, rows);
  }

  // ─── memory ──────────────────────────────────────────────────────────────

  /** A mission Captain keeps its own plan; the project's Captain keeps the project's. */
  private memoryKey(ctx: CaptainContext): string {
    return ctx.scope === 'crew' ? `captainMemory.${ctx.captain.id}` : `memory.${ctx.project.id}`;
  }

  private memoryFor(ctx: CaptainContext): string {
    const value = captainStore().get(this.memoryKey(ctx));
    return typeof value === 'string' ? value : '';
  }

  /** The project Captain's notes for a project (its MEMORY.md): plan, owners, decisions. */
  getMemory(projectId: string): string {
    const value = captainStore().get(`memory.${projectId}`);
    return typeof value === 'string' ? value : '';
  }

  setMemory(projectId: string, text: string): void {
    captainStore().set(`memory.${projectId}`, text);
    captainStore().set(`memoryUpdatedAt.${projectId}`, Date.now());
  }

  /** `shellToolsUrl`: for a harness without MCP, the base URL of the curl-callable tools. */
  systemPromptFor(session: Session, hasTools: boolean, shellToolsUrl?: string): string | null {
    if (!isCaptainSession(session) || !session.projectId) return null;
    const project = workspaceRegistry.getProject(session.projectId);
    if (!project?.path) return null;
    const machine = workspaceRegistry.getMachine(project.machineId);
    const ctx: CaptainContext = { captain: session, project, scope: captainScopeOf(session) };
    return buildCaptainSystemPrompt({
      projectName: project.name,
      projectPath: project.path,
      machineName: machine?.displayName || project.machineId,
      hasTools,
      memory: this.memoryFor(ctx),
      scope: ctx.scope,
      label: captainLabel(session, project.name),
      ...(shellToolsUrl ? { shellToolsUrl } : {}),
      routing: describeRoutingTable(routingConfig()),
    });
  }

  /** Folder of the Captain's project, where it can run when its own folder is gone. */
  projectPathFor(session: Session): string | undefined {
    if (!isCaptainSession(session) || !session.projectId) return undefined;
    return workspaceRegistry.getProject(session.projectId)?.path;
  }

  /** The model a Captain runs on when its chat has none picked (undefined for non-Captains). */
  modelFor(session: Session): string | undefined {
    if (!isCaptainSession(session) || !session.projectId) return undefined;
    const projectModel = captainModelFor(workspaceRegistry.getProject(session.projectId), defaultCaptainModel());
    // A mission Captain keeps the model it was started with.
    if (isCrewCaptain(session) && session.model && session.model !== 'auto') return session.model;
    return projectModel;
  }

  // ─── creation ────────────────────────────────────────────────────────────

  /** The project's captain session, created on first use. */
  async ensureCaptain(projectId: string): Promise<Session> {
    const project = workspaceRegistry.getProject(projectId);
    if (!project) throw new Error(`Unknown project: ${projectId}`);
    const existingId = project.captainSessionId;
    if (existingId) {
      const existing = this.getSession(existingId);
      if (existing && isCaptainSession(existing) && !isCrewCaptain(existing)) return this.pinCaptainName(existing, project);
    }
    const inFlight = this.ensuring.get(project.id);
    if (inFlight) return inFlight;
    if (!this.creator) throw new Error('Captain creation is not configured');
    const creator = this.creator;
    const run = (async () => {
      const created = await creator.createCaptainChat(project.id, captainModelFor(project, defaultCaptainModel()));
      workspaceRegistry.updateProject(project.id, { captainSessionId: created.id });
      const session = this.pinCaptainName(created, project);
      console.log(`[Captain] Created captain ${session.id.substring(0, 8)} for project "${project.name}" (${project.machineId})`);
      this.kickoff(session.id, project.name);
      return session;
    })();
    this.ensuring.set(project.id, run);
    try {
      return await run;
    } finally {
      this.ensuring.delete(project.id);
    }
  }

  /**
   * Start a mission Captain in a project: a new Captain chat that AJ gives a
   * goal. It starts agents in their own worktrees and runs only those. Unlike
   * the project's Captain there can be several, and it gets no kickoff turn:
   * its first turn is AJ's mission.
   */
  /**
   * Turn an existing chat into a mission Captain: same history and name, the
   * Captain tools and prompt from its next turn, and the agents it starts are
   * nested under it.
   */
  promoteToCaptain(sessionId: string): Session {
    const session = this.getSession(sessionId);
    if (!session) throw new Error('Unknown chat');
    const project = (session.projectId && workspaceRegistry.getProject(session.projectId)) || this.projectOfSession(sessionId);
    if (session.agentrunConfig || project?.repo) throw new Error('AgentRun chats cannot be promoted to Captain.');
    const result = captainConversion(session, project, project ? captainModelFor(project, defaultCaptainModel()) : '');
    if (!result.ok) throw new Error(result.reason);
    const next = { ...session, ...result.patch } as Session;
    delete (next as Partial<Session>).captainSessionId;
    // The chat keeps the name it has: its first Captain turn must not retitle it.
    const name = session.name === 'New chat' ? null : sanitizeSessionTitle(session.name);
    if (name && !next.aiGeneratedName) next.aiGeneratedName = name;
    sessionStore().set(`sessions.${session.id}`, next);
    // Its first turn as Captain: hand the remaining work to a crew.
    this.kickoff(session.id, project?.name || 'project', formatCaptainPromotion(project?.name || 'project'));
    console.log(`[Captain] Promoted chat ${session.id.substring(0, 8)} "${session.name}" to mission captain in "${project?.name}" (${next.model})`);
    return next;
  }

  /** A Captain goes back to being a regular chat; its crew stay as ordinary chats. */
  demoteCaptain(sessionId: string): Session {
    const session = this.getSession(sessionId);
    if (!session) throw new Error('Unknown chat');
    if (!isCaptainSession(session)) return session;
    const next = { ...session } as Session;
    delete (next as Partial<Session>).role;
    delete (next as Partial<Session>).captainScope;
    sessionStore().set(`sessions.${session.id}`, next);
    console.log(`[Captain] Captain ${session.id.substring(0, 8)} "${session.name}" is a regular chat again`);
    return next;
  }

  async startCaptain(projectId: string, opts: StartCaptainOptions = {}): Promise<Session> {
    const project = workspaceRegistry.getProject(projectId);
    if (!project) throw new Error(`Unknown project: ${projectId}`);
    if (!this.creator) throw new Error('Captain creation is not configured');
    const name = typeof opts.name === 'string' ? opts.name.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    const picked = typeof opts.model === 'string' ? opts.model.trim() : '';
    // A Captain never goes through Auto routing: it needs one fixed, strong model.
    const model = picked && picked !== 'auto' ? picked : captainModelFor(project, defaultCaptainModel());
    let session = await this.creator.createCaptainChat(project.id, model, { scope: 'crew', name: name || NEW_CAPTAIN_NAME });
    if (name) {
      // A name given up front is AJ's: keep it over the title made from the first message.
      session = { ...session, name, manualName: name } as Session;
      sessionStore().set(`sessions.${session.id}`, session);
    }
    console.log(`[Captain] Started mission captain ${session.id.substring(0, 8)} "${session.name}" in project "${project.name}" (${project.machineId}, ${model})`);
    return session;
  }

  /** A new Captain's first turn, so it starts working instead of waiting to be asked. */
  private kickoff(captainId: string, projectName: string, text = formatCaptainKickoff(projectName)): void {
    setTimeout(() => {
      localAgentBusTransport
        .deliver({ id: `kickoff-${randomUUID()}`, fromSessionId: captainId, toSessionId: captainId, text })
        .then((handoff) => console.log(`[Captain] Kickoff for ${captainId.substring(0, 8)} via ${handoff.route}`))
        .catch((error) => console.warn('[Captain] Kickoff failed:', error));
    }, 2000);
  }

  /**
   * The Captain is always called "Captain · <project>". A manualName beats
   * every auto-title path (SDK summary, sessionNames overrides).
   */
  private pinCaptainName(session: Session, project: Project): Session {
    const name = `Captain · ${project.name}`;
    const stored = (session as Session & { manualName?: string }).manualName;
    if (stored === name && session.name === name) return session;
    const next = { ...session, name, manualName: name } as Session;
    sessionStore().set(`sessions.${session.id}`, next);
    return next;
  }

  /** After the default Captain model changes: re-sync every project Captain that has no model of its own. */
  syncAllCaptainModels(): void {
    for (const project of workspaceRegistry.snapshot().projects) {
      if (!project.captainModel?.trim()) this.syncCaptainModel(project);
    }
  }

  /** Keep the captain chat's model in step with Project.captainModel (or the default). */
  syncCaptainModel(project: Project): void {
    if (!project.captainSessionId) return;
    const key = `sessions.${project.captainSessionId}`;
    const session = sessionStore().get(key) as Session | undefined;
    if (!session || !isCaptainSession(session)) return;
    const model = captainModelFor(project, defaultCaptainModel());
    if (session.model === model) return;
    sessionStore().set(key, { ...session, model, updatedAt: session.updatedAt });
  }

  // ─── tools ───────────────────────────────────────────────────────────────

  /** How a Captain signs messages and shows in the message log. */
  private signature(ctx: CaptainContext): { label: string; title: string } {
    const label = captainLabel(ctx.captain, ctx.project.name);
    return { label, title: `Captain · ${label}` };
  }

  private scopedTarget(captainSessionId: string, targetId: unknown): (CaptainContext & { target: Session }) | string {
    const ctx = this.contextFor(captainSessionId);
    if (!ctx) return NOT_LINKED;
    if (typeof targetId !== 'string' || !targetId.trim()) return 'session_id is required';
    const target = this.getSession(targetId.trim());
    if (!target) return `No session with id ${targetId}. Call list_sessions for valid ids.`;
    if (isCaptainSession(target)) {
      // The project's Captain may read and message the mission Captains in its project.
      const reachable = ctx.scope === 'project' && isCrewCaptain(target)
        && target.projectId === ctx.project.id && !this.isArchived(target);
      if (reachable) return { ...ctx, target };
      return ctx.scope === 'crew'
        ? 'That is another Captain. You only run the agents in your own crew.'
        : 'That is a captain session, not a task chat.';
    }
    if (this.crewOf(ctx.captain, ctx.project).some((s) => s.id === target.id)) return { ...ctx, target };
    if (ctx.scope === 'crew') return `Session ${targetId} is not in your crew. Call list_sessions for the agents you run.`;
    const owner = this.captainOfSession(target.id);
    if (owner && owner.project.id === ctx.project.id && isCrewCaptain(owner.captain)) {
      return `Session ${targetId} is in the crew of "Captain · ${captainLabel(owner.captain, ctx.project.name)}" (id=${owner.captain.id}). Message that Captain instead of its agents.`;
    }
    return `Session ${targetId} is not in project "${ctx.project.name}".`;
  }

  /** One row per mission Captain, for the project Captain's list_sessions. */
  private missionCaptainRows(project: Project): Array<Record<string, unknown>> {
    const now = Date.now();
    return this.missionCaptains(project).map((captain) => {
      const crew = this.crewOf(captain, project);
      const summary = summarizeCaptainSession(this.inputFor(captain), now);
      return {
        id: captain.id,
        title: `Captain · ${captainLabel(captain, project.name)}`,
        model: summary.model,
        state: summary.state,
        crew: crew.length,
        crewRunning: crew.filter((s) => this.runtime?.hasActiveQuery(s.id)).length,
        lastActivityAgo: summary.lastActivityAgo,
      };
    });
  }

  async toolListSessions(captainSessionId: string, args: { include_inactive?: boolean }): Promise<ToolResult> {
    const ctx = this.contextFor(captainSessionId);
    if (!ctx) return errorResult(NOT_LINKED);
    const { project } = ctx;
    const rows = await this.summarize(project, { includeInactive: !!args.include_inactive, captain: ctx.captain });
    const window = args.include_inactive ? 'all' : 'active (live or updated in the last 7 days)';
    return text({
      project: { id: project.id, name: project.name, path: project.path, machine: project.machineId },
      sessionCount: rows.length,
      scope: ctx.scope === 'crew' ? `your crew, the agents you started: ${window}` : window,
      sessions: rows,
      ...(ctx.scope === 'project' ? { captains: this.missionCaptainRows(project) } : {}),
    });
  }

  async toolReadSession(captainSessionId: string, args: { session_id?: string; limit?: number }): Promise<ToolResult> {
    const scoped = this.scopedTarget(captainSessionId, args.session_id);
    if (typeof scoped === 'string') return errorResult(scoped);
    if (!this.runtime) return errorResult('Transcript access is not available yet.');
    const limit = clampTailLimit(args.limit);
    const messages = await this.runtime.getCanonicalMessages(scoped.target.id, limit);
    const tail = messages.slice(-limit).map((m) => ({
      role: m.role,
      at: m.timestamp ? new Date(m.timestamp).toISOString() : undefined,
      ...(m.harness ? { harness: m.harness } : {}),
      content: truncate(m.content || '', MESSAGE_CHARS),
      ...(m.toolCalls?.length ? { tools: m.toolCalls.slice(-12).map((t) => t.name) } : {}),
      ...(m.interrupted ? { interrupted: true } : {}),
    }));
    const summary = summarizeCaptainSession(this.inputFor(scoped.target));
    return text({ session: summary, messages: tail });
  }

  async toolSendToSession(captainSessionId: string, args: { session_id?: string; message?: string }): Promise<ToolResult> {
    const scoped = this.scopedTarget(captainSessionId, args.session_id);
    if (typeof scoped === 'string') return errorResult(scoped);
    const invalid = validateCaptainMessage(args.message);
    if (invalid) return errorResult(invalid);
    const body = (args.message as string).trim();
    const sent = agentBus.list(scoped.project.id)
      .filter((e) => e.fromSessionId === captainSessionId && e.toSessionId === scoped.target.id && e.state !== 'failed')
      .map((e) => ({ body: e.text, at: e.createdAt }));
    const repeat = findRepeatNudge(sent, body);
    if (repeat) {
      console.log(`[Captain] Refused repeat nudge to ${scoped.target.id.substring(0, 8)} (matches one from ${new Date(repeat.at).toISOString()})`);
      return errorResult(`Not sent: you already sent "${scoped.target.name || 'this chat'}" nearly the same message at ${new Date(repeat.at).toISOString()}. Read its reply with read_session instead of asking again. If it is waiting on AJ, leave it parked and tell AJ once.`);
    }
    const from = this.signature(scoped);
    const entry = await agentBus.send(
      captainSessionId,
      scoped.target.id,
      formatCaptainMessage(from.label, body),
      {
        projectId: scoped.project.id,
        fromTitle: from.title,
        toTitle: scoped.target.name || 'Untitled chat',
        body,
      },
    );
    if (entry.state === 'failed') return errorResult(`Delivery failed: ${entry.error || 'unknown error'}`);
    return text({
      state: entry.state,
      messageId: entry.id,
      to: { id: scoped.target.id, title: scoped.target.name },
      note: entry.state === 'queued'
        ? 'The chat is busy; your message is queued and runs when its current turn ends.'
        : 'Delivered: the chat started a new turn with your message.',
    });
  }

  async toolGetPrStatus(captainSessionId: string, args: { session_id?: string }): Promise<ToolResult> {
    const scoped = this.scopedTarget(captainSessionId, args.session_id);
    if (typeof scoped === 'string') return errorResult(scoped);
    const pr = await this.lookupPr(scoped.target.id);
    const summary = summarizeCaptainSession(this.inputFor(scoped.target, pr));
    return text({ session: { id: summary.id, title: summary.title, branch: summary.branch, column: summary.columnTitle }, pullRequest: pr?.pr ?? null, note: summary.prNote });
  }

  async toolStartSession(
    captainSessionId: string,
    args: { title?: string; prompt?: string; task_type?: string; model?: string; run_mode?: string; base_branch?: string },
  ): Promise<ToolResult> {
    const ctx = this.contextFor(captainSessionId);
    if (!ctx) return errorResult(NOT_LINKED);
    const { project, captain } = ctx;
    if (!this.creator) return errorResult('Starting chats is not available yet.');
    const title = typeof args.title === 'string' ? args.title.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    if (!title) return errorResult('title is required');
    const invalid = validateCaptainMessage(args.prompt);
    if (invalid) return errorResult(invalid.replace('message', 'prompt'));
    const baseBranch = typeof args.base_branch === 'string' && args.base_branch.trim() ? args.base_branch.trim() : undefined;
    if (baseBranch && (!SAFE_BRANCH.test(baseBranch) || baseBranch.startsWith('-'))) return errorResult(`Invalid base_branch: ${baseBranch}`);
    const running = this.crewOf(captain, project).filter((s) => this.runtime?.hasActiveQuery(s.id));
    if (running.length >= CAPTAIN_MAX_RUNNING_CHATS) {
      const where = ctx.scope === 'crew' ? 'in your crew' : `in "${project.name}"`;
      return errorResult(`${running.length} chats are already running ${where} (limit ${CAPTAIN_MAX_RUNNING_CHATS}). Wait for one to finish, or ask AJ to raise the limit.`);
    }
    const runMode = args.run_mode === 'local' ? 'local' : 'worktree';
    // An explicit model wins; otherwise the Auto Routing table picks the agent
    // for the task type (Implementation when none is given), so a crew agent
    // never falls back to the project's last-used model or to Auto.
    const explicitModel = typeof args.model === 'string' && args.model.trim() && args.model.trim() !== 'auto'
      ? args.model.trim()
      : undefined;
    const routed = explicitModel ? null : resolveCrewModel(routingConfig(), typeof args.task_type === 'string' ? args.task_type : undefined);
    const model = explicitModel ?? routed?.model;
    // captainSessionId is the crew link: the chat nests under this Captain and reports to it.
    const base: CreateChatInProjectOptions = { projectId: project.id, name: title, model, captainSessionId: captain.id };
    let session: Session;
    let note = '';
    try {
      session = await this.creator.createChat({ ...base, runMode, ...(runMode === 'worktree' && baseBranch ? { baseBranch } : {}) });
    } catch (error) {
      if (runMode !== 'worktree') return errorResult(`Could not create the chat: ${error instanceof Error ? error.message : String(error)}`);
      // Not a git repo (or the worktree failed): fall back to the project folder.
      session = await this.creator.createChat({ ...base, runMode: 'local' });
      note = ` Worktree failed (${error instanceof Error ? error.message : String(error)}), so it runs in the project folder.`;
    }
    // The Captain names its agents and refers to them by that title, so the title it
    // gave counts as the chat's one automatic title: later auto-titling leaves it alone.
    rememberAutoSessionTitle(session.id, title, 'captain');
    const inWorktree = !!session.isWorktree || (!!session.worktreePath && session.worktreePath !== session.repoPath) || !!session.sshConfig?.worktreeScript;
    console.log(`[Captain] ${captainSessionId.substring(0, 8)} started chat ${session.id.substring(0, 8)} "${title}" in ${project.name} (${inWorktree ? 'worktree' : 'local'}, crew of ${ctx.scope} captain, model ${model}${routed ? ` via routing row ${routed.row}` : ''})`);
    const body = (args.prompt as string).trim();
    const from = this.signature(ctx);
    const entry = await agentBus.send(captainSessionId, session.id, formatCaptainMessage(from.label, body), {
      projectId: project.id,
      fromTitle: from.title,
      toTitle: title,
      body,
    });
    if (entry.state === 'failed') return errorResult(`Chat ${session.id} was created but the prompt was not delivered: ${entry.error || 'unknown error'}`);
    return text({
      session_id: session.id,
      title,
      run_mode: inWorktree ? 'worktree' : 'local',
      ...(session.branch ? { branch: session.branch } : {}),
      model,
      ...(routed ? { task_type: routed.row } : {}),
      state: entry.state,
      note: `Started.${note}`,
    });
  }

  toolReadMemory(captainSessionId: string): ToolResult {
    const ctx = this.contextFor(captainSessionId);
    if (!ctx) return errorResult(NOT_LINKED);
    return text(this.memoryFor(ctx) || '(empty: nothing saved yet)');
  }

  toolWriteMemory(captainSessionId: string, args: { content?: string }): ToolResult {
    const ctx = this.contextFor(captainSessionId);
    if (!ctx) return errorResult(NOT_LINKED);
    if (typeof args.content !== 'string') return errorResult('content is required (the full new memory; send "" to clear)');
    if (args.content.length > CAPTAIN_MEMORY_MAX_CHARS) return errorResult(`Memory is limited to ${CAPTAIN_MEMORY_MAX_CHARS} characters; tighten it.`);
    if (ctx.scope === 'crew') {
      captainStore().set(this.memoryKey(ctx), args.content.trim());
      captainStore().set(`captainMemoryUpdatedAt.${ctx.captain.id}`, Date.now());
    } else {
      this.setMemory(ctx.project.id, args.content.trim());
    }
    return text({ saved: true, chars: args.content.trim().length });
  }

  // ─── HTTP MCP endpoint (captains running over SSH) ───────────────────────

  async ensureHttpEndpoint(captainSessionId: string): Promise<number> {
    const existing = this.httpEndpoints.get(captainSessionId);
    if (existing) return existing.port;
    const server = http.createServer((request, response) => {
      void this.handleHttp(captainSessionId, request, response);
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('Captain MCP server did not receive a TCP port'));
          return;
        }
        resolve(address.port);
      });
    });
    this.httpEndpoints.set(captainSessionId, { server, port, token: randomUUID().replace(/-/g, '') });
    console.log(`[Captain] HTTP MCP endpoint for ${captainSessionId.substring(0, 8)} on 127.0.0.1:${port}`);
    return port;
  }

  /**
   * The Captain's tools as shell-callable HTTP (for harnesses without MCP):
   * `curl <baseUrl>/<tool>`. Same endpoint and scope as the MCP tools.
   */
  async ensureShellTools(captainSessionId: string): Promise<{ port: number; baseUrl: string }> {
    const port = await this.ensureHttpEndpoint(captainSessionId);
    const token = this.httpEndpoints.get(captainSessionId)?.token;
    if (!token) throw new Error('Captain endpoint is not available');
    return { port, baseUrl: `http://127.0.0.1:${port}/t/${token}` };
  }

  stopHttpEndpoint(captainSessionId: string): void {
    const endpoint = this.httpEndpoints.get(captainSessionId);
    if (!endpoint) return;
    endpoint.server.close();
    this.httpEndpoints.delete(captainSessionId);
  }

  private async handleHttp(captainSessionId: string, request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const send = (id: string | number | null, result?: unknown, error?: { code: number; message: string }) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) }));
    };
    // Local command-line clients only: never a web page (see captainRequestRefusal).
    const refusal = captainRequestRefusal(request.headers, this.httpEndpoints.get(captainSessionId)?.port ?? -1);
    if (refusal) {
      request.resume();
      response.writeHead(403, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: refusal }));
      console.warn(`[Captain] Refused a request to the endpoint of ${captainSessionId.substring(0, 8)}: ${refusal}`);
      return;
    }
    if ((request.url || '').startsWith('/t/')) {
      await this.handleShellTool(captainSessionId, request, response);
      return;
    }
    if (request.method !== 'POST' || request.url !== '/mcp') {
      response.writeHead(405, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'POST /mcp is required' }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    let message: { id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      send(null, undefined, { code: -32700, message: 'Parse error' });
      return;
    }
    if (message.id === undefined || message.id === null) {
      response.writeHead(204);
      response.end();
      return;
    }
    switch (message.method) {
      case 'initialize':
        send(message.id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: CAPTAIN_MCP_SERVER_NAME, version: '1.0.0' },
        });
        return;
      case 'ping':
        send(message.id, {});
        return;
      case 'tools/list':
        send(message.id, { tools: httpTools(this.contextFor(captainSessionId)?.scope ?? 'project') });
        return;
      case 'tools/call': {
        const params = message.params || {};
        const args = (params.arguments || {}) as Record<string, unknown>;
        try {
          const result = await this.callTool(captainSessionId, String(params.name), args);
          if (!result) {
            send(message.id, undefined, { code: -32602, message: `Unknown tool: ${String(params.name)}` });
            return;
          }
          send(message.id, result);
        } catch (error) {
          send(message.id, errorResult(error instanceof Error ? error.message : String(error)));
        }
        return;
      }
      default:
        send(message.id, undefined, { code: -32601, message: 'Method not found' });
    }
  }

  /** Run one Captain tool by name (shared by the MCP and the shell routes). Null: no such tool. */
  private async callTool(captainSessionId: string, name: string, args: Record<string, unknown>): Promise<ToolResult | null> {
    switch (name) {
      case 'list_sessions': return this.toolListSessions(captainSessionId, { include_inactive: args.include_inactive === true });
      case 'read_session': return this.toolReadSession(captainSessionId, { session_id: args.session_id as string, limit: args.limit as number });
      case 'send_to_session': return this.toolSendToSession(captainSessionId, { session_id: args.session_id as string, message: args.message as string });
      case 'get_pr_status': return this.toolGetPrStatus(captainSessionId, { session_id: args.session_id as string });
      case 'start_session': return this.toolStartSession(captainSessionId, { title: args.title as string, prompt: args.prompt as string, task_type: args.task_type as string, model: args.model as string, run_mode: args.run_mode as string, base_branch: args.base_branch as string });
      case 'read_memory': return this.toolReadMemory(captainSessionId);
      case 'write_memory': return this.toolWriteMemory(captainSessionId, { content: args.content as string });
      default: return null;
    }
  }

  /**
   * Shell tools: `GET|POST /t/<token>/<tool>`, plain text in and out, for
   * Captains on harnesses without MCP. The token in the path keeps other
   * local processes from driving a Captain; scope is this Captain only.
   */
  private async handleShellTool(captainSessionId: string, request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const reply = (status: number, body: string) => {
      response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end(body.endsWith('\n') ? body : `${body}\n`);
    };
    const url = new URL(request.url || '/', 'http://127.0.0.1');
    const [, , token, tool] = url.pathname.split('/');
    const endpoint = this.httpEndpoints.get(captainSessionId);
    if (!endpoint || !token || token !== endpoint.token) { reply(403, 'ERROR: not allowed. Use the exact address from your instructions.'); return; }
    if (request.method !== 'GET' && request.method !== 'POST') { reply(405, 'ERROR: use GET or POST.'); return; }
    if (!tool || !isCaptainShellTool(tool)) { reply(404, `ERROR: unknown tool "${tool || ''}". Tools: list_sessions, read_session, send_to_session, get_pr_status, start_session, read_memory, write_memory.`); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      // Past the limit, keep reading (and dropping) so the client gets the answer, not a reset.
      if (size <= SHELL_BODY_LIMIT) chunks.push(Buffer.from(chunk));
    }
    if (size > SHELL_BODY_LIMIT) { reply(413, 'ERROR: request is too large.'); return; }
    try {
      const args = parseCaptainShellCall(tool, Buffer.concat(chunks).toString('utf8'), Object.fromEntries(url.searchParams));
      const result = await this.callTool(captainSessionId, tool, args);
      const text = (result?.content || []).map((part) => part.text).join('\n');
      console.log(`[Captain] ${captainSessionId.substring(0, 8)} shell tool ${tool}${result?.isError ? ' → error' : ''}`);
      // Always 200: curl -s shows the body either way, and the body says what went wrong.
      reply(200, result?.isError ? `ERROR: ${text}` : text);
    } catch (error) {
      reply(200, `ERROR: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const SHELL_BODY_LIMIT = 256 * 1024;

const READ_DESCRIPTION = 'Read the last N messages of one chat you run (user and assistant turns, with tool names). Use it before judging or nudging a chat.';
const SEND_DESCRIPTION = 'Send a message into one chat you run as a new user turn, tagged as coming from the Captain so AJ can see it. Queued if the chat is busy. Keep it to one short, specific instruction.';
const PR_DESCRIPTION = 'Get the GitHub pull request for one chat\'s branch: state, draft, checks, review decision, mergeability.';
const READ_MEMORY_DESCRIPTION = 'Read your memory (also shown in your instructions each turn).';

const SESSION_ID_SCHEMA = { type: 'string', description: 'Session id from list_sessions.' };

/** The build-captain tool list, worded for the calling Captain's scope. */
function httpTools(scope: CaptainScope) {
  const mission = scope === 'crew';
  const list = mission
    ? 'List the agents in your crew (the chats you started) with title, harness/model, state (working / needs-you / idle), branch, GitHub PR status and Factory board column, and last activity. Sorted so agents needing attention come first. Call this at the start of every turn.'
    : 'List the chats you run in your project with title, harness/model, state (working / needs-you / idle), branch, GitHub PR status and Factory board column, and last activity; plus, under "captains", the mission Captains in the project with their crew sizes. Sorted so chats needing attention come first. Call this at the start of every turn.';
  const start = mission
    ? 'Start an agent in your crew for one task of your mission, and send it its first prompt. It runs in its own git worktree and branch by default so it cannot collide with the other agents, and it shows nested under you in the sidebar. The prompt must stand on its own: goal, where to look, what is out of scope, how to check the work, and what to produce (a PR, a doc or a decision). Refused when too many of your agents are already running.'
    : 'Start a new chat in your project for work nobody owns yet, and send it its first prompt. Runs in its own git worktree by default so it cannot collide with other chats, and shows nested under you in the sidebar. The prompt must stand on its own: goal, where to look, how to check the work, and what to produce (a PR, a doc or a decision). Refused when too many chats are already running.';
  const writeMemory = mission
    ? `Replace your mission memory with new content (max ${CAPTAIN_MEMORY_MAX_CHARS} chars). Keep it a short living plan: the mission, each task with its agent and state, decisions AJ made, and the next wave. Rewrite it whole; drop what is done.`
    : `Replace your project memory with new content (max ${CAPTAIN_MEMORY_MAX_CHARS} chars). Keep it a short living plan: goals, which chat owns what and its next step, decisions AJ made, and pitfalls. Rewrite it whole; drop what is done.`;
  return [
    {
      name: 'list_sessions',
      description: list,
      inputSchema: { type: 'object', properties: { include_inactive: { type: 'boolean', description: 'Include chats idle for more than 7 days.' } }, additionalProperties: false },
    },
    {
      name: 'read_session',
      description: READ_DESCRIPTION,
      inputSchema: { type: 'object', properties: { session_id: SESSION_ID_SCHEMA, limit: { type: 'integer', description: 'How many recent messages (default 12, max 60).' } }, required: ['session_id'], additionalProperties: false },
    },
    {
      name: 'send_to_session',
      description: SEND_DESCRIPTION,
      inputSchema: { type: 'object', properties: { session_id: SESSION_ID_SCHEMA, message: { type: 'string', description: 'What to tell the chat.' } }, required: ['session_id', 'message'], additionalProperties: false },
    },
    {
      name: 'get_pr_status',
      description: PR_DESCRIPTION,
      inputSchema: { type: 'object', properties: { session_id: SESSION_ID_SCHEMA }, required: ['session_id'], additionalProperties: false },
    },
    {
      name: 'start_session',
      description: start,
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short chat title (shown in the sidebar). Start with the word that sets this agent apart from the others, not a prefix they all share.' },
          prompt: { type: 'string', description: 'The first message: a complete, self-contained brief.' },
          task_type: { type: 'string', description: 'The kind of task: plan, build, verify, refine, pr, fallback, or a custom category from the routing table. Picks the harness and model from AJ\'s Auto Routing settings. Default: build.' },
          model: { type: 'string', description: 'Optional model id (e.g. claude-opus-5-6, codex:gpt-6.2-sol). Overrides task_type; use only when AJ asks for a specific model.' },
          run_mode: { type: 'string', enum: ['worktree', 'local'], description: 'worktree (default): its own branch and checkout. local: the project folder itself.' },
          base_branch: { type: 'string', description: 'worktree only: the branch the new worktree starts from (default: the project folder\'s current branch). Use it to build on another agent\'s branch.' },
        },
        required: ['title', 'prompt'],
        additionalProperties: false,
      },
    },
    {
      name: 'read_memory',
      description: READ_MEMORY_DESCRIPTION,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'write_memory',
      description: writeMemory,
      inputSchema: { type: 'object', properties: { content: { type: 'string', description: 'The full new memory (markdown).' } }, required: ['content'], additionalProperties: false },
    },
  ];
}

export const captainService = new CaptainService();

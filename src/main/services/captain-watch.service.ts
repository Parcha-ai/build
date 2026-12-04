/**
 * Captain crew watch: wakes a Captain when chats in its crew change state,
 * instead of the Captain only acting when AJ messages it.
 *
 * A chat reports to the mission Captain that started it; every other chat in
 * the project reports to the project's own Captain (captainService.captainOfSession).
 *
 * Events (fed from claude.ipc / claude.service):
 *   - a turn ended (finished or errored), any harness, local or SSH;
 *   - a chat is waiting on a permission or on AJ's answer to a question.
 * Events are batched per Captain: flushed 45s after the last event, or 3
 * minutes after the first, as ONE wake-up turn carrying a <crew_update> block.
 * Wake-ups are capped per Captain per hour (crew reports can bounce: the
 * Captain nudges a chat, the chat finishes, the Captain is woken again).
 *
 * Patrol: every 15 minutes Build also sweeps each watching Captain's crew and
 * its PRs and turns state changes into the same events (PR checks failing, changes
 * requested, conflicts, green and ready, merged; a chat gone quiet for 3h with
 * work unfinished). Only transitions fire, never the steady state, so a quiet
 * project costs nothing. The first sweep only records a baseline. A chat whose
 * last turn answered the Captain is never reported as stalled: it is parked on
 * the Captain or AJ, and re-waking the Captain only buys a repeat question.
 *
 * Only the process holding the Captain lease (captain-lease.service) wakes
 * Captains, so a dev build next to the installed app never doubles them.
 *
 * Delivery reuses the agent bus's renderer path (CAPTAIN_DELIVER), so the turn
 * queues behind a running Captain turn like any message; without a window it
 * falls back to the main-process queue.
 */
import { randomUUID } from 'crypto';
import type { Session } from '../../shared/types';
import type { Project } from '../../shared/types/workspace';
import {
  CAPTAIN_PATROL_INTERVAL_MS,
  CREW_UPDATE_DEBOUNCE_MS,
  CREW_UPDATE_MAX_PER_HOUR,
  CREW_UPDATE_MAX_WAIT_MS,
  formatCrewUpdate,
  isCaptainSession,
  isCrewCaptain,
  mergeCrewEvents,
  patrolEvents,
  type CrewEvent,
  type PatrolSignature,
  type CrewEventKind,
} from '../../shared/utils/captain';
import { harnessFromModel } from '../../shared/utils/message-recovery';
import { captainService } from './captain.service';
import { localAgentBusTransport } from './agent-bus.service';
import { workspaceRegistry } from './workspace-registry.service';
import { mayDriveCaptain } from './captain-lease.service';

const HOUR_MS = 60 * 60_000;

interface Batch {
  projectId: string;
  events: CrewEvent[];
  firstAt: number;
  timer: NodeJS.Timeout | null;
}

class CaptainWatchService {
  private batches = new Map<string, Batch>();
  private wakes = new Map<string, number[]>();
  private cappedLogged = new Set<string>();

  private patrolTimer: NodeJS.Timeout | null = null;
  private patrolRunning = false;
  private baselines = new Map<string, Map<string, PatrolSignature>>();

  /** Start the periodic patrol (idempotent). */
  startPatrol(): void {
    if (this.patrolTimer) return;
    // First sweep soon after launch sets baselines; later sweeps report changes.
    setTimeout(() => { void this.patrol(); }, 60_000);
    this.patrolTimer = setInterval(() => { void this.patrol(); }, CAPTAIN_PATROL_INTERVAL_MS);
  }

  /** The Captains to patrol in a project: its own Captain, then its mission Captains. */
  private watchingCaptains(project: Project): Session[] {
    const captains: Session[] = [];
    if (project.captainSessionId) {
      const own = captainService.getSession(project.captainSessionId);
      if (own && isCaptainSession(own) && !isCrewCaptain(own)) captains.push(own);
    }
    return [...captains, ...captainService.missionCaptains(project)];
  }

  /** One sweep over every watching Captain's crew. */
  async patrol(): Promise<void> {
    if (this.patrolRunning) return;
    this.patrolRunning = true;
    try {
      const live = new Set<string>();
      for (const project of workspaceRegistry.snapshot().projects) {
        if (project.hidden || project.captainWatchesCrew === false) continue;
        if (!mayDriveCaptain(project.id)) continue;
        for (const captain of this.watchingCaptains(project)) {
          live.add(captain.id);
          await this.patrolCaptain(project, captain);
        }
      }
      // Forget Captains that are gone, so a returning one starts from a fresh baseline.
      for (const id of [...this.baselines.keys()]) if (!live.has(id)) this.baselines.delete(id);
    } finally {
      this.patrolRunning = false;
    }
  }

  private async patrolCaptain(project: Project, captain: Session): Promise<void> {
    const who = isCrewCaptain(captain) ? `${project.name} / ${captain.name}` : project.name;
    try {
      const rows = await captainService.summarize(project, { captain });
      const previous = this.baselines.get(captain.id);
      const { events, next } = patrolEvents(previous || new Map(), rows);
      this.baselines.set(captain.id, next);
      if (!previous || !events.length) return;
      const kept: typeof events = [];
      for (const event of events) {
        // A quiet chat whose last turn answered the Captain is waiting on the
        // Captain or AJ, not stuck: the Captain already read that answer.
        // Waking it again only produces another "what's blocking?" round trip.
        if (event.kind === 'stalled' && await captainService.lastTurnAnswersCaptain(event.sessionId)) {
          console.log(`[CaptainWatch] Patrol ${who}: ${event.sessionId.substring(0, 8)} quiet after answering the Captain; not waking`);
          continue;
        }
        kept.push(event);
      }
      if (!kept.length) return;
      console.log(`[CaptainWatch] Patrol ${who}: ${kept.map((e) => `${e.sessionId.substring(0, 8)}=${e.kind}`).join(', ')}`);
      for (const event of kept) this.note(event.sessionId, event.kind, event.detail);
    } catch (error) {
      console.warn(`[CaptainWatch] Patrol failed for ${who}:`, error instanceof Error ? error.message : error);
    }
  }

  noteTurnEnded(sessionId: string, opts: { errored: boolean }): void {
    this.note(sessionId, opts.errored ? 'errored' : 'finished');
  }

  notePending(sessionId: string, kind: 'permission' | 'question', detail?: string): void {
    this.note(sessionId, kind, detail);
  }

  private note(sessionId: string, kind: CrewEventKind, detail?: string): void {
    try {
      const session = captainService.getSession(sessionId);
      if (!session || isCaptainSession(session) || captainService.isArchived(session)) return;
      // The mission Captain that started the chat, else the project's own Captain.
      const owner = captainService.captainOfSession(sessionId);
      if (!owner || owner.project.captainWatchesCrew === false) return;
      const { captain, project } = owner;
      if (!mayDriveCaptain(project.id)) return;
      const captainId = captain.id;

      const now = Date.now();
      let batch = this.batches.get(captainId);
      if (!batch) {
        batch = { projectId: project.id, events: [], firstAt: now, timer: null };
        this.batches.set(captainId, batch);
      }
      batch.events.push({ sessionId, title: session.name || 'Untitled chat', agent: agentLabel(session), kind, detail, at: now });
      this.schedule(captainId, batch, now);
    } catch (error) {
      console.warn('[CaptainWatch] failed to record crew event:', error);
    }
  }

  private schedule(captainId: string, batch: Batch, now: number): void {
    if (batch.timer) clearTimeout(batch.timer);
    const delay = Math.max(0, Math.min(CREW_UPDATE_DEBOUNCE_MS, batch.firstAt + CREW_UPDATE_MAX_WAIT_MS - now));
    batch.timer = setTimeout(() => { void this.flush(captainId); }, delay);
  }

  private async flush(captainId: string): Promise<void> {
    const batch = this.batches.get(captainId);
    if (!batch) return;
    batch.timer = null;
    const now = Date.now();
    const recent = (this.wakes.get(captainId) || []).filter((t) => now - t < HOUR_MS);
    this.wakes.set(captainId, recent);
    if (recent.length >= CREW_UPDATE_MAX_PER_HOUR) {
      // Hold the batch until the oldest wake-up leaves the window.
      if (!this.cappedLogged.has(captainId)) {
        console.warn(`[CaptainWatch] Captain ${captainId.substring(0, 8)} hit ${CREW_UPDATE_MAX_PER_HOUR} crew updates/hour; holding ${batch.events.length} event(s)`);
        this.cappedLogged.add(captainId);
      }
      batch.timer = setTimeout(() => { void this.flush(captainId); }, recent[0] + HOUR_MS - now + 1000);
      return;
    }
    this.cappedLogged.delete(captainId);
    this.batches.delete(captainId);

    const project = workspaceRegistry.getProject(batch.projectId);
    if (!project || project.captainWatchesCrew === false) return;
    const ctx = captainService.contextFor(captainId);
    if (!ctx || ctx.project.id !== project.id) return;
    // The project's Captain must still be the linked one; a mission Captain must still be in use.
    if (ctx.scope === 'project' ? project.captainSessionId !== captainId : captainService.isArchived(ctx.captain)) return;
    if (!mayDriveCaptain(project.id)) return;
    // Chats that changed Captain while the batch waited (a mission Captain retired) are not this Captain's news.
    const events = mergeCrewEvents(batch.events).filter((event) => captainService.captainOfSession(event.sessionId)?.captain.id === captainId);
    if (!events.length) return;
    await Promise.all(events.map(async (event) => {
      event.lastReply = await captainService.lastAssistantText(event.sessionId).catch(() => undefined);
      if (event.kind === 'finished' || event.kind === 'errored') {
        event.answersCaptain = await captainService.lastTurnAnswersCaptain(event.sessionId).catch(() => false);
      }
    }));
    const text = formatCrewUpdate(project.name, events, now);
    recent.push(now);
    const id = `crew-${randomUUID()}`;
    try {
      const handoff = await localAgentBusTransport.deliver({ id, fromSessionId: captainId, toSessionId: captainId, text });
      console.log(`[CaptainWatch] Woke ${ctx.scope === 'crew' ? 'mission ' : ''}Captain ${captainId.substring(0, 8)} (${project.name}) with ${events.length} crew event(s) via ${handoff.route}: ${events.map((e) => `${e.title.slice(0, 30)}=${e.kind}`).join(', ')}`);
    } catch (error) {
      console.warn('[CaptainWatch] crew update delivery failed:', error);
    }
  }
}

function agentLabel(session: Session): string {
  const model = session.model || '';
  const harness = harnessFromModel(model) || 'claude';
  return model && model !== harness ? `${harness}/${model.replace(/^(codex|antigravity|cursor):/, '')}` : harness;
}

export const captainWatch = new CaptainWatchService();

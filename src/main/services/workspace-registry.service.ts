/**
 * Workspace registry: Machines → Projects (Codex-style). Chats are Sessions
 * stamped with machineId/projectId; this registry never owns or deletes them.
 *
 * Persistence: CachedStore 'claudette-projects' (metadata only, NO secrets).
 * Identity: a Project is keyed by [machineId, canonical path or GitHub repo].
 *   - local paths: fs.realpath (so /tmp vs /private/tmp, symlinks collapse)
 *   - remote paths: '~' expanded with machine.homeDir (learned on connect)
 *
 * Backfill (idempotent) builds machines/projects from legacy data: saved SSH
 * configs, session sshConfigs, session folders and starred projects. It never
 * resurrects a hidden project or a removed machine (tombstones).
 */
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { v4 as uuid } from 'uuid';
import { hasAgentRunMarker } from './hosts/session-guards';
import type { AgentRunServer } from '../../shared/types/agentrun';
import { agentRunMachineId, normalizeGitHubRepo } from '../../shared/utils/agentrun-project';
import type { SavedSSHConfig, Session, StarredProject } from '../../shared/types';
import type {
  AddProjectInput,
  DiscoveredSshHost,
  Machine,
  MachineConnectionState,
  MachineDraft,
  MachineStatus,
  Project,
  WorkspaceSnapshot,
} from '../../shared/types/workspace';
import { getSessionProjectKey, isTempDir, normalizePath } from '../../shared/utils/project-identity';
import type { ResolvedSshAlias } from './ssh-config.service';
import type { ExternalProject } from './codex-projects.service';

export const LOCAL_MACHINE_ID = 'local';

export interface KVStore {
  get(key: string, defaultValue?: unknown): unknown;
  set(key: string, value: unknown): void;
}

export interface LiveEndpoint {
  host: string;
  username: string;
  machineId?: string;
}

export interface RegistryDeps {
  store?: KVStore;
  /** Local path canonicaliser (default fs.realpath). Rejects when the path is missing. */
  realpath?: (p: string) => Promise<string>;
  broadcast?: (snapshot: WorkspaceSnapshot) => void;
  liveEndpoints?: () => LiveEndpoint[];
  now?: () => number;
  localHomeDir?: string;
}

export interface BackfillInput {
  sessions: Session[];
  savedSshConfigs: SavedSSHConfig[];
  starredProjects: StarredProject[];
  /** ~/.ssh/config aliases resolved with `ssh -G`. */
  aliases: ResolvedSshAlias[];
  /** Projects from other apps (Codex desktop), imported once each. */
  externalProjects?: ExternalProject[];
  /**
   * Manual "Refresh from Codex": also re-apply pins for external projects that
   * were already imported (pins only get added; Build never unpins on its own).
   */
  resyncExternal?: boolean;
}

export interface BackfillResult {
  machinesAdded: string[];
  projectsAdded: string[];
  projectsPinned: string[];
}

export type ProjectPatch = Partial<Pick<Project, 'name' | 'pinned' | 'order' | 'runMode' | 'lastModel' | 'captainSessionId' | 'captainModel' | 'captainWatchesCrew'>>;

export const legacyMachineKey = (username: string, host: string): string => `ssh:${username}@${host}`;

const lc = (s: string | undefined | null): string => (s || '').trim().toLowerCase();

interface Endpoint {
  key: string;
  host: string;
  username: string;
  port?: number;
  identityFile?: string;
  syncSettings?: boolean;
  forwardGitHubCredentials?: boolean;
}

export class WorkspaceRegistry {
  private machines: Record<string, Machine> = {};
  private projects: Record<string, Project> = {};
  /** Lower-cased machine ids + legacy keys the user removed: backfill must not re-add them. */
  private removedMachineKeys: string[] = [];
  /** StarredProject.key values already imported as pins (so unpinning sticks). */
  private importedStarredKeys: string[] = [];
  /** ExternalProject.key values already imported (so removes/unpins stick). */
  private importedExternalKeys: string[] = [];
  /** Project ids merged into another (e.g. '~/x' folded into '/home/u/x'). */
  private mergedProjectIds: Record<string, string> = {};
  private statuses = new Map<string, MachineStatus>();
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();
  private deps: RegistryDeps;

  constructor(deps: RegistryDeps = {}) {
    this.deps = deps;
  }

  /** Swap dependencies (used by the IPC layer once Electron is ready). */
  configure(deps: Partial<RegistryDeps>): void {
    this.deps = { ...this.deps, ...deps };
  }

  // ─── persistence ──────────────────────────────────────────────────────────

  private store(): KVStore {
    if (!this.deps.store) {
      // Lazy so the verify scripts can run without Electron.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { CachedStore } = require('../cached-store');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { getProjectsStoreName } = require('../store-names');
      this.deps.store = new CachedStore({ name: getProjectsStoreName() }) as KVStore;
    }
    return this.deps.store;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private load(): void {
    if (this.loaded) return;
    const store = this.store();
    this.machines = { ...((store.get('machines', {}) as Record<string, Machine>) || {}) };
    this.projects = { ...((store.get('projects', {}) as Record<string, Project>) || {}) };
    this.removedMachineKeys = [...((store.get('removedMachineKeys', []) as string[]) || [])];
    this.importedStarredKeys = [...((store.get('importedStarredKeys', []) as string[]) || [])];
    this.importedExternalKeys = [...((store.get('importedExternalKeys', []) as string[]) || [])];
    this.mergedProjectIds = { ...((store.get('mergedProjectIds', {}) as Record<string, string>) || {}) };
    // Records written before machine kinds existed were local or SSH.
    for (const machine of Object.values(this.machines)) {
      machine.kind ??= machine.id === LOCAL_MACHINE_ID ? 'local' : 'ssh';
    }
    if (!this.machines[LOCAL_MACHINE_ID]) {
      const t = this.now();
      this.machines[LOCAL_MACHINE_ID] = {
        id: LOCAL_MACHINE_ID,
        kind: 'local',
        source: 'local',
        displayName: 'This Mac',
        legacyKeys: ['local'],
        createdAt: t,
        updatedAt: t,
      };
      this.loaded = true;
      this.save();
    }
    this.loaded = true;
  }

  private save(): void {
    const store = this.store();
    store.set('version', 1);
    store.set('machines', this.machines);
    store.set('projects', this.projects);
    store.set('removedMachineKeys', this.removedMachineKeys);
    store.set('importedStarredKeys', this.importedStarredKeys);
    store.set('importedExternalKeys', this.importedExternalKeys);
    store.set('mergedProjectIds', this.mergedProjectIds);
  }

  private changed(): void {
    this.save();
    try {
      this.deps.broadcast?.(this.snapshot());
    } catch (error) {
      console.warn('[Workspace] broadcast failed:', error);
    }
  }

  /** Serialise async mutations so backfills and user actions never interleave. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  // ─── queries ──────────────────────────────────────────────────────────────

  getMachine(id: string): Machine | undefined {
    this.load();
    return this.machines[id];
  }

  getProject(id: string): Project | undefined {
    this.load();
    let resolved = id;
    for (let i = 0; i < 8 && this.mergedProjectIds[resolved]; i += 1) resolved = this.mergedProjectIds[resolved];
    return this.projects[resolved];
  }

  findMachineByLegacyKey(key: string): Machine | undefined {
    this.load();
    const k = lc(key);
    return Object.values(this.machines).find((m) => m.legacyKeys.some((lk) => lc(lk) === k));
  }

  findProject(machineId: string, canonicalPath: string): Project | undefined {
    this.load();
    return Object.values(this.projects).find((p) => p.machineId === machineId && p.path === canonicalPath);
  }

  /** Machine id for a session: stamped id, else 'local', else via legacy 'ssh:user@host'. */
  machineIdForSession(session: Session): string | undefined {
    this.load();
    if (session.agentrunConfig?.serverId) return agentRunMachineId(session.agentrunConfig.serverId);
    if (hasAgentRunMarker(session)) return undefined;
    if (session.machineId && this.machines[session.machineId]) return session.machineId;
    const ssh = session.sshConfig;
    if (!ssh) return LOCAL_MACHINE_ID;
    if (ssh.machineId && this.machines[ssh.machineId]) return ssh.machineId;
    return this.findMachineByLegacyKey(legacyMachineKey(ssh.username, ssh.host))?.id;
  }

  private statusFor(machine: Machine): MachineStatus {
    const checkedAt = this.now();
    if (machine.id === LOCAL_MACHINE_ID) return { machineId: machine.id, state: 'connected', checkedAt };
    if (machine.kind === 'agentrun') {
      return this.statuses.get(machine.id) ?? { machineId: machine.id, state: 'unknown', checkedAt };
    }
    const keys = new Set(machine.legacyKeys.map(lc));
    const live = (this.deps.liveEndpoints?.() || []).some(
      (e) => e.machineId === machine.id || keys.has(lc(legacyMachineKey(e.username, e.host))),
    );
    if (live) return { machineId: machine.id, state: 'connected', checkedAt };
    const probed = this.statuses.get(machine.id);
    if (probed) {
      // A probe said connected but nothing is live any more: we don't know.
      if (probed.state === 'connected') return { ...probed, state: 'unknown' };
      return probed;
    }
    return { machineId: machine.id, state: 'unknown', checkedAt };
  }

  snapshot(): WorkspaceSnapshot {
    this.load();
    const machines = Object.values(this.machines).sort((a, b) => {
      if (a.id === LOCAL_MACHINE_ID) return -1;
      if (b.id === LOCAL_MACHINE_ID) return 1;
      return a.displayName.localeCompare(b.displayName);
    });
    const statuses: Record<string, MachineStatus> = {};
    for (const machine of machines) statuses[machine.id] = this.statusFor(machine);
    return { machines, projects: this.orderedProjects(true), statuses };
  }

  /** Projects ordered: manual order first, then most recently opened. */
  private orderedProjects(includeHidden: boolean): Project[] {
    return Object.values(this.projects)
      .filter((p) => includeHidden || !p.hidden)
      .sort((a, b) => {
        const ao = a.order ?? Number.POSITIVE_INFINITY;
        const bo = b.order ?? Number.POSITIVE_INFINITY;
        if (ao !== bo) return ao - bo;
        return (b.lastOpenedAt ?? b.createdAt) - (a.lastOpenedAt ?? a.createdAt);
      });
  }

  // ─── path canonicalisation ────────────────────────────────────────────────

  /**
   * Canonical folder path for a project on a machine.
   * Local: realpath (missing → normalised path + missing=true).
   * Remote: '~' expanded with machine.homeDir when known; POSIX-normalised.
   */
  async canonicalizePath(machine: Machine, rawPath: string): Promise<{ path: string; missing?: boolean }> {
    if (machine.kind === 'agentrun') throw new Error('AgentRun projects use a GitHub repository, not a folder.');
    let p = normalizePath(rawPath.trim());
    if (!p) throw new Error('Project path is empty');
    if (machine.id === LOCAL_MACHINE_ID) {
      const home = this.deps.localHomeDir || os.homedir();
      if (p === '~') p = home;
      else if (p.startsWith('~/')) p = path.join(home, p.slice(2));
      if (!path.isAbsolute(p)) throw new Error(`Project path must be absolute: ${rawPath}`);
      p = path.resolve(p);
      const realpath = this.deps.realpath || ((q: string) => fsp.realpath(q));
      try {
        return { path: normalizePath(await realpath(p)) };
      } catch {
        return { path: p, missing: true };
      }
    }
    if (machine.homeDir) {
      if (p === '~') p = machine.homeDir;
      else if (p.startsWith('~/')) p = `${machine.homeDir.replace(/\/+$/, '')}/${p.slice(2)}`;
    }
    if (!p.startsWith('/') && !p.startsWith('~')) throw new Error(`Remote project path must be absolute or start with ~: ${rawPath}`);
    if (p.startsWith('/')) p = path.posix.normalize(p);
    return { path: normalizePath(p) };
  }

  // ─── machines ─────────────────────────────────────────────────────────────

  /**
   * Mirror only public metadata from the canonical server store. A stable ID
   * makes this both the one-time import and reconciliation after a crash.
   * Neither credentials nor capability documents enter the workspace store.
   */
  syncAgentRunServers(servers: AgentRunServer[]): void {
    this.load();
    const ids = new Set(servers.map((server) => agentRunMachineId(server.id)));
    for (const machine of Object.values(this.machines)) {
      if (machine.kind === 'agentrun' && !ids.has(machine.id)) this.removeMachine(machine.id);
    }
    let dirty = false;
    let statusChanged = false;
    for (const server of servers) {
      const id = agentRunMachineId(server.id);
      const existing = this.machines[id];
      if (!existing || existing.serverUrl !== server.url || existing.displayName !== server.label) {
        this.machines[id] = {
          id, kind: 'agentrun', source: 'managed', serverId: server.id, serverUrl: server.url,
          displayName: server.label, legacyKeys: [],
          createdAt: existing?.createdAt ?? Date.parse(server.addedAt), updatedAt: this.now(),
        };
        dirty = true;
      }
      const state = server.connectionState ?? (server.lastError ? 'unreachable' : server.signedIn ? 'connected' : 'signed-out');
      const checkedAt = Date.parse(server.checkedAt || server.addedAt);
      const previous = this.statuses.get(id);
      if (previous?.state !== state || previous.checkedAt !== checkedAt || previous.error !== server.lastError) {
        this.statuses.set(id, { machineId: id, state, checkedAt, error: server.lastError });
        statusChanged = true;
      }
    }
    if (dirty) this.changed();
    else if (statusChanged) this.deps.broadcast?.(this.snapshot());
  }

  private isRemoved(...keys: string[]): boolean {
    return keys.some((k) => this.removedMachineKeys.includes(lc(k)));
  }

  private unRemove(...keys: string[]): void {
    const drop = new Set(keys.map(lc));
    this.removedMachineKeys = this.removedMachineKeys.filter((k) => !drop.has(k));
  }

  private legacyKeysFor(username?: string, ...hosts: Array<string | undefined>): string[] {
    if (!username) return [];
    return Array.from(new Set(hosts.filter((h): h is string => !!h).map((h) => legacyMachineKey(username, h))));
  }

  discover(resolved: ResolvedSshAlias[]): DiscoveredSshHost[] {
    this.load();
    return resolved.map((r) => {
      const keys = this.legacyKeysFor(r.username, r.hostname, r.alias);
      const alreadyAdded =
        !!this.machines[`ssh-discovered:${r.alias}`] || keys.some((k) => !!this.findMachineByLegacyKey(k));
      return {
        alias: r.alias,
        hostname: r.hostname,
        username: r.username,
        port: r.port,
        identityFile: r.identityFile,
        identityAgent: r.identityAgent,
        proxyJump: r.proxyJump || (r.proxyCommand ? `ProxyCommand ${r.proxyCommand}` : undefined),
        alreadyAdded,
      };
    });
  }

  /** Add (or return) machines for ~/.ssh/config aliases. Folds matching managed machines in. */
  addDiscovered(resolved: ResolvedSshAlias[]): Machine[] {
    this.load();
    const out: Machine[] = [];
    for (const r of resolved) {
      const id = `ssh-discovered:${r.alias}`;
      const keys = this.legacyKeysFor(r.username, r.hostname, r.alias);
      this.unRemove(id, ...keys);
      let machine = this.machines[id];
      const t = this.now();
      if (!machine) {
        machine = {
          id,
          kind: 'ssh',
          source: 'discovered',
          displayName: r.alias,
          alias: r.alias,
          hostname: r.hostname,
          username: r.username,
          port: r.port,
          identityFile: r.identityFile,
          identityAgent: r.identityAgent,
          legacyKeys: keys,
          createdAt: t,
          updatedAt: t,
        };
        this.machines[id] = machine;
      } else {
        machine.legacyKeys = Array.from(new Set([...machine.legacyKeys, ...keys]));
        machine.updatedAt = t;
      }
      // A managed machine for the same user@host (e.g. from backfill) becomes this one.
      for (const other of Object.values(this.machines)) {
        if (other.id === id || other.kind !== 'ssh' || other.source !== 'managed') continue;
        if (!other.legacyKeys.some((k) => keys.map(lc).includes(lc(k)))) continue;
        this.mergeMachineInto(other, machine);
      }
      out.push(machine);
    }
    this.changed();
    return out;
  }

  private mergeMachineInto(from: Machine, into: Machine): void {
    into.legacyKeys = Array.from(new Set([...into.legacyKeys, ...from.legacyKeys]));
    into.homeDir = into.homeDir || from.homeDir;
    into.lastSettingsSyncAt = Math.max(into.lastSettingsSyncAt || 0, from.lastSettingsSyncAt || 0) || undefined;
    into.syncSettings = into.syncSettings ?? from.syncSettings;
    into.forwardGitHubCredentials = into.forwardGitHubCredentials ?? from.forwardGitHubCredentials;
    into.color = into.color ?? from.color;
    for (const project of Object.values(this.projects)) {
      if (project.machineId !== from.id || !project.path) continue;
      const dup = this.findProject(into.id, project.path);
      if (dup) this.mergeProjects(project, dup);
      else project.machineId = into.id;
    }
    delete this.machines[from.id];
    this.statuses.delete(from.id);
  }

  addMachine(draft: MachineDraft): Machine {
    this.load();
    if (draft.kind === 'agentrun') throw new Error('Use the AgentRun server service to add this machine.');
    const displayName = draft.displayName?.trim();
    const hostname = draft.hostname?.trim() || undefined;
    const alias = draft.alias?.trim() || undefined;
    if (!displayName) throw new Error('Machine name is required');
    if (!hostname && !alias) throw new Error('Hostname or SSH alias is required');
    if (draft.port !== undefined && (!Number.isInteger(draft.port) || draft.port < 1 || draft.port > 65535)) {
      throw new Error(`Invalid SSH port: ${draft.port}`);
    }
    const id = `ssh-managed:${uuid()}`;
    const t = this.now();
    const username = draft.username?.trim() || undefined;
    const keys = this.legacyKeysFor(username, hostname, alias);
    this.unRemove(...keys);
    const machine: Machine = {
      id,
      kind: 'ssh',
      source: 'managed',
      displayName,
      alias,
      hostname,
      username,
      port: draft.port,
      identityFile: draft.identityFile?.trim() || undefined,
      syncSettings: draft.syncSettings,
      forwardGitHubCredentials: draft.forwardGitHubCredentials,
      color: draft.color,
      legacyKeys: keys,
      createdAt: t,
      updatedAt: t,
    };
    this.machines[id] = machine;
    this.changed();
    return machine;
  }

  updateMachine(id: string, patch: Partial<MachineDraft>): Machine {
    this.load();
    const machine = this.machines[id];
    if (!machine) throw new Error(`Unknown machine: ${id}`);
    if (machine.kind === 'agentrun' || patch.kind === 'agentrun') throw new Error('Use the AgentRun server service to edit this machine.');
    if (id === LOCAL_MACHINE_ID) {
      if (patch.displayName?.trim()) machine.displayName = patch.displayName.trim();
      if (patch.color !== undefined) machine.color = patch.color;
    } else {
      if (patch.displayName !== undefined) {
        if (!patch.displayName.trim()) throw new Error('Machine name is required');
        machine.displayName = patch.displayName.trim();
      }
      if (patch.alias !== undefined) machine.alias = patch.alias.trim() || undefined;
      if (patch.hostname !== undefined) machine.hostname = patch.hostname.trim() || undefined;
      if (patch.username !== undefined) machine.username = patch.username.trim() || undefined;
      if (patch.port !== undefined) {
        if (patch.port !== null && (!Number.isInteger(patch.port) || patch.port < 1 || patch.port > 65535)) {
          throw new Error(`Invalid SSH port: ${patch.port}`);
        }
        machine.port = patch.port || undefined;
      }
      if (patch.identityFile !== undefined) machine.identityFile = patch.identityFile.trim() || undefined;
      if (patch.syncSettings !== undefined) machine.syncSettings = patch.syncSettings;
      if (patch.forwardGitHubCredentials !== undefined) machine.forwardGitHubCredentials = patch.forwardGitHubCredentials;
      if (patch.color !== undefined) machine.color = patch.color;
      if (!machine.hostname && !machine.alias) throw new Error('Hostname or SSH alias is required');
      machine.legacyKeys = Array.from(
        new Set([...machine.legacyKeys, ...this.legacyKeysFor(machine.username, machine.hostname, machine.alias)]),
      );
    }
    machine.updatedAt = this.now();
    this.changed();
    return machine;
  }

  /** Remove a machine: its projects are hidden (chats untouched) and backfill won't re-add it. */
  removeMachine(id: string): Machine | undefined {
    this.load();
    if (id === LOCAL_MACHINE_ID) throw new Error('This Mac cannot be removed');
    const machine = this.machines[id];
    if (!machine) return undefined;
    if (machine.kind === 'ssh') {
      this.removedMachineKeys = Array.from(new Set([...this.removedMachineKeys, lc(id), ...machine.legacyKeys.map(lc)]));
    }
    for (const project of Object.values(this.projects)) {
      if (project.machineId === id) {
        project.hidden = true;
        project.updatedAt = this.now();
      }
    }
    delete this.machines[id];
    this.statuses.delete(id);
    this.changed();
    return machine;
  }

  setStatus(machineId: string, state: MachineConnectionState, error?: string): MachineStatus {
    this.load();
    const status: MachineStatus = { machineId, state, checkedAt: this.now(), ...(error ? { error } : {}) };
    this.statuses.set(machineId, status);
    const machine = this.machines[machineId];
    if (machine) {
      if (state === 'connected') {
        machine.lastConnectedAt = status.checkedAt;
        machine.lastError = undefined;
      } else if (state === 'error') {
        machine.lastError = error;
      }
    }
    this.changed();
    return status;
  }

  markSettingsSynced(machineId: string): void {
    this.load();
    const machine = this.machines[machineId];
    if (!machine) return;
    machine.lastSettingsSyncAt = this.now();
    this.save();
  }

  /** Record the remote $HOME and re-canonicalise '~' project paths (merging duplicates). */
  setHomeDir(machineId: string, homeDir: string): Promise<void> {
    return this.exclusive(async () => {
      this.load();
      const machine = this.machines[machineId];
      if (machine?.kind === 'agentrun') throw new Error('AgentRun machines have no SSH home directory.');
      const home = normalizePath(homeDir.trim());
      if (!machine || !home.startsWith('/')) return;
      const changedHome = machine.homeDir !== home;
      machine.homeDir = home;
      let touched = changedHome;
      for (const project of Object.values(this.projects)) {
        if (project.machineId !== machineId || !project.path?.startsWith('~')) continue;
        const { path: canonical } = await this.canonicalizePath(machine, project.path);
        const dup = Object.values(this.projects).find(
          (p) => p.id !== project.id && p.machineId === machineId && p.path === canonical,
        );
        if (dup) this.mergeProjects(project, dup);
        else project.path = canonical;
        touched = true;
      }
      if (touched) this.changed();
    });
  }

  // ─── projects ─────────────────────────────────────────────────────────────

  /** Fold `from` into `into`: hidden wins (never resurrect), pinned wins, oldest createdAt. */
  private mergeProjects(from: Project, into: Project): void {
    into.hidden = !!(into.hidden || from.hidden) || undefined;
    into.pinned = !!(into.pinned || from.pinned) || undefined;
    into.createdAt = Math.min(into.createdAt, from.createdAt);
    into.lastOpenedAt = Math.max(into.lastOpenedAt || 0, from.lastOpenedAt || 0) || undefined;
    into.lastModel = into.lastModel ?? from.lastModel;
    into.runMode = into.runMode ?? from.runMode;
    into.order = into.order ?? from.order;
    if (into.source === 'migrated' && from.source === 'user') into.source = 'user';
    into.updatedAt = this.now();
    delete this.projects[from.id];
    this.mergedProjectIds[from.id] = into.id;
  }

  addProject(input: AddProjectInput): Promise<Project> {
    return this.exclusive(async () => {
      this.load();
      const machine = this.machines[input.machineId];
      if (!machine) throw new Error(`Unknown machine: ${input.machineId}`);
      let location: { repo: string } | { path: string; missing?: boolean };
      if (machine.kind === 'agentrun') {
        const repo = normalizeGitHubRepo(input.repo || '');
        if (!repo || input.path !== undefined) throw new Error('Enter a GitHub repository as owner/name.');
        location = { repo };
      } else {
        if (!input.path || input.repo !== undefined) throw new Error('A project folder is required.');
        location = await this.canonicalizePath(machine, input.path);
      }
      const t = this.now();
      const existing = 'repo' in location
        ? Object.values(this.projects).find((p) => p.machineId === machine.id && p.repo === location.repo)
        : this.findProject(machine.id, location.path);
      if (existing) {
        // Explicit user action: un-hide.
        existing.hidden = undefined;
        existing.missing = 'path' in location ? location.missing : undefined;
        if (input.name?.trim()) existing.name = input.name.trim();
        existing.lastOpenedAt = t;
        existing.updatedAt = t;
        this.changed();
        return existing;
      }
      // Once projects are hand-ordered, a new one goes to the top (Codex does the same).
      const orders = Object.values(this.projects).map((p) => p.order).filter((o): o is number => o !== undefined);
      const project: Project = {
        id: uuid(),
        machineId: machine.id,
        ...location,
        name: input.name?.trim() || ('repo' in location ? location.repo : path.posix.basename(location.path) || location.path),
        ...(orders.length ? { order: Math.min(...orders) - 1 } : {}),
        source: 'user',
        createdAt: t,
        updatedAt: t,
        lastOpenedAt: t,
      };
      this.projects[project.id] = project;
      this.changed();
      return project;
    });
  }

  updateProject(id: string, patch: ProjectPatch): Project {
    this.load();
    const project = this.getProject(id);
    if (!project) throw new Error(`Unknown project: ${id}`);
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw new Error('Project name is required');
      project.name = patch.name.trim();
    }
    if (patch.pinned !== undefined) project.pinned = patch.pinned || undefined;
    if (patch.order !== undefined) project.order = Number.isFinite(patch.order) ? patch.order : undefined;
    if (patch.runMode !== undefined) {
      if (patch.runMode !== 'local' && patch.runMode !== 'worktree') throw new Error(`Invalid run mode: ${patch.runMode}`);
      project.runMode = patch.runMode;
    }
    if (patch.lastModel !== undefined) project.lastModel = patch.lastModel || undefined;
    if (patch.captainSessionId !== undefined) project.captainSessionId = patch.captainSessionId || undefined;
    if (patch.captainModel !== undefined) {
      if (patch.captainModel && typeof patch.captainModel !== 'string') throw new Error('Invalid captain model');
      project.captainModel = patch.captainModel?.trim() || undefined;
    }
    // Stored only when off; on is the default.
    if (patch.captainWatchesCrew !== undefined) project.captainWatchesCrew = patch.captainWatchesCrew === false ? false : undefined;
    project.updatedAt = this.now();
    this.changed();
    return project;
  }

  /** Hide only: folder and chats are untouched, and backfill will not bring it back. */
  removeProject(id: string): void {
    this.load();
    const project = this.getProject(id);
    if (!project) return;
    project.hidden = true;
    project.updatedAt = this.now();
    this.changed();
  }

  /**
   * Move `id` before `beforeId` (null = end) and renumber manual order.
   * `opts.order` is the order the sidebar currently shows (it sorts unordered
   * projects by chat activity, which the registry can't see); `opts.pinned`
   * moves the project between the Pinned and Projects sections.
   */
  moveProject(id: string, beforeId: string | null, opts: { order?: string[]; pinned?: boolean } = {}): void {
    this.load();
    const project = this.getProject(id);
    if (!project) throw new Error(`Unknown project: ${id}`);
    if (opts.pinned !== undefined) project.pinned = opts.pinned || undefined;
    const visible = (opts.order || [])
      .map((pid) => this.getProject(pid))
      .filter((p): p is Project => !!p && !p.hidden);
    const seen = new Set(visible.map((p) => p.id));
    const base = [...visible, ...this.orderedProjects(false).filter((p) => !seen.has(p.id))];
    const list = base.filter((p) => p.id !== project.id);
    const before = beforeId ? this.getProject(beforeId) : undefined;
    const idx = before ? list.findIndex((p) => p.id === before.id) : -1;
    list.splice(idx >= 0 ? idx : list.length, 0, project);
    list.forEach((p, i) => {
      p.order = i;
    });
    project.updatedAt = this.now();
    this.changed();
  }

  touchProject(id: string, patch: { lastModel?: string } = {}): void {
    this.load();
    const project = this.getProject(id);
    if (!project) return;
    const t = this.now();
    project.lastOpenedAt = t;
    if (patch.lastModel) project.lastModel = patch.lastModel;
    project.updatedAt = t;
    this.changed();
  }

  // ─── backfill / migration ─────────────────────────────────────────────────

  backfill(input: BackfillInput): Promise<BackfillResult> {
    return this.exclusive(() => this.runBackfill(input));
  }

  private async runBackfill(input: BackfillInput): Promise<BackfillResult> {
    this.load();
    const result: BackfillResult = { machinesAdded: [], projectsAdded: [], projectsPinned: [] };
    let dirty = false;
    const t = this.now();

    // 1. Machines from saved SSH configs + session sshConfigs.
    const endpoints = new Map<string, Endpoint>();
    const addEndpoint = (e: Omit<Endpoint, 'key'>) => {
      if (!e.host?.trim() || !e.username?.trim()) return;
      const key = legacyMachineKey(e.username.trim(), e.host.trim());
      const prev = endpoints.get(lc(key));
      endpoints.set(lc(key), {
        key,
        host: e.host.trim(),
        username: e.username.trim(),
        port: e.port || prev?.port,
        identityFile: e.identityFile?.trim() || prev?.identityFile,
        syncSettings: e.syncSettings ?? prev?.syncSettings,
        forwardGitHubCredentials: e.forwardGitHubCredentials ?? prev?.forwardGitHubCredentials,
      });
    };
    for (const saved of input.savedSshConfigs) {
      if (!saved) continue;
      const port = Number(saved.port);
      addEndpoint({
        host: saved.host,
        username: saved.username,
        port: Number.isInteger(port) && port > 0 ? port : undefined,
        identityFile: saved.privateKeyPath,
        syncSettings: saved.syncSettings,
        forwardGitHubCredentials: saved.forwardGitHubCredentials,
      });
    }
    for (const session of input.sessions) {
      const ssh = session?.sshConfig;
      if (!ssh || hasAgentRunMarker(session)) continue;
      if (session.machineId && this.machines[session.machineId]) continue;
      addEndpoint({
        host: ssh.host,
        username: ssh.username,
        port: ssh.port,
        identityFile: ssh.privateKeyPath,
        syncSettings: ssh.syncSettings,
        forwardGitHubCredentials: ssh.forwardGitHubCredentials,
      });
    }

    for (const ep of endpoints.values()) {
      if (this.isRemoved(ep.key) || this.findMachineByLegacyKey(ep.key)) continue;
      const candidates = input.aliases.filter(
        (a) => lc(a.username) === lc(ep.username) && (lc(a.hostname) === lc(ep.host) || lc(a.alias) === lc(ep.host)),
      );
      const alias = candidates.find((a) => lc(a.alias) === lc(ep.host)) || candidates[0];
      if (alias) {
        const id = `ssh-discovered:${alias.alias}`;
        if (this.isRemoved(id)) continue;
        const existing = this.machines[id];
        if (existing) {
          existing.legacyKeys = Array.from(new Set([...existing.legacyKeys, ep.key]));
          existing.updatedAt = t;
        } else {
          this.machines[id] = {
            id,
            kind: 'ssh',
            source: 'discovered',
            displayName: alias.alias,
            alias: alias.alias,
            hostname: alias.hostname || ep.host,
            username: alias.username || ep.username,
            port: alias.port || ep.port,
            identityFile: ep.identityFile || alias.identityFile,
            identityAgent: alias.identityAgent,
            syncSettings: ep.syncSettings,
            forwardGitHubCredentials: ep.forwardGitHubCredentials,
            legacyKeys: Array.from(new Set([ep.key, ...this.legacyKeysFor(alias.username, alias.hostname, alias.alias)])),
            createdAt: t,
            updatedAt: t,
          };
          result.machinesAdded.push(id);
        }
      } else {
        const id = `ssh-managed:${uuid()}`;
        this.machines[id] = {
          id,
          kind: 'ssh',
          source: 'managed',
          displayName: ep.host,
          hostname: ep.host,
          username: ep.username,
          port: ep.port,
          identityFile: ep.identityFile,
          syncSettings: ep.syncSettings,
          forwardGitHubCredentials: ep.forwardGitHubCredentials,
          legacyKeys: [ep.key],
          createdAt: t,
          updatedAt: t,
        };
        result.machinesAdded.push(id);
      }
      dirty = true;
    }

    // 2. Infer remote $HOME from absolute session paths (/home/<user>, /Users/<user>, /root).
    for (const machine of Object.values(this.machines)) {
      if (machine.kind !== 'ssh' || machine.homeDir || !machine.username) continue;
      const candidates =
        machine.username === 'root' ? ['/root'] : [`/home/${machine.username}`, `/Users/${machine.username}`];
      for (const session of input.sessions) {
        if (!session?.sshConfig || this.machineIdForSession(session) !== machine.id) continue;
        const p = normalizePath(session.worktreePath || session.repoPath || session.sshConfig.remoteWorkdir);
        const home = candidates.find((c) => p === c || p.startsWith(`${c}/`));
        if (home) {
          machine.homeDir = home;
          dirty = true;
          break;
        }
      }
    }
    // Fold any '~' projects created before homeDir was known.
    for (const project of Object.values(this.projects)) {
      const machine = this.machines[project.machineId];
      if (!machine?.homeDir || !project.path?.startsWith('~')) continue;
      const { path: canonical } = await this.canonicalizePath(machine, project.path);
      const dup = Object.values(this.projects).find(
        (p) => p.id !== project.id && p.machineId === machine.id && p.path === canonical,
      );
      if (dup) this.mergeProjects(project, dup);
      else project.path = canonical;
      dirty = true;
    }

    // 3. Projects from session folders.
    const canonCache = new Map<string, { path: string; missing?: boolean } | null>();
    const canonical = async (machine: Machine, raw: string) => {
      const key = `${machine.id}\u0000${raw}`;
      if (!canonCache.has(key)) {
        try {
          canonCache.set(key, await this.canonicalizePath(machine, raw));
        } catch {
          canonCache.set(key, null);
        }
      }
      return canonCache.get(key) || null;
    };
    const sessionTime = (s: Session) => {
      const v = new Date(s.updatedAt).getTime();
      return Number.isFinite(v) ? v : t;
    };

    for (const session of input.sessions) {
      if (!session || session.openclawConfig) continue;
      if (hasAgentRunMarker(session)) {
        if (!session.agentrunConfig?.serverId) continue;
        const machineId = agentRunMachineId(session.agentrunConfig.serverId);
        const repo = normalizeGitHubRepo(session.agentrunConfig.repo || '');
        if (!repo || !this.machines[machineId]) continue;
        const existing = Object.values(this.projects).find((p) => p.machineId === machineId && p.repo === repo);
        if (!existing) {
          const id = uuid();
          this.projects[id] = {
            id, machineId, repo, name: repo, source: 'migrated',
            createdAt: t, updatedAt: t, lastOpenedAt: sessionTime(session),
          };
          result.projectsAdded.push(id);
          dirty = true;
        } else if (!existing.hidden && (existing.lastOpenedAt || 0) < sessionTime(session)) {
          existing.lastOpenedAt = sessionTime(session);
          dirty = true;
        }
        continue;
      }
      if (session.projectId) {
        const stamped = this.getProject(session.projectId);
        if (stamped) {
          if (!stamped.hidden && (stamped.lastOpenedAt || 0) < sessionTime(session)) {
            stamped.lastOpenedAt = sessionTime(session);
            dirty = true;
          }
          continue;
        }
      }
      const machineId = this.machineIdForSession(session);
      const machine = machineId ? this.machines[machineId] : undefined;
      if (!machine) continue;
      const pk = getSessionProjectKey(session);
      if (!pk.folderPath || isTempDir(pk.folderPath)) continue; // name-only / temp
      const resolved = await canonical(machine, pk.folderPath);
      if (!resolved || isTempDir(resolved.path) || resolved.path === '/') continue;
      // Don't invent projects for local folders that no longer exist.
      if (resolved.missing && machine.id === LOCAL_MACHINE_ID) continue;
      const existing = this.findProject(machine.id, resolved.path);
      if (existing) {
        if (!existing.hidden && (existing.lastOpenedAt || 0) < sessionTime(session)) {
          existing.lastOpenedAt = sessionTime(session);
          dirty = true;
        }
        continue; // never un-hide
      }
      const project: Project = {
        id: uuid(),
        machineId: machine.id,
        path: resolved.path,
        name: pk.projectName && pk.projectName !== '/' ? pk.projectName : path.posix.basename(resolved.path),
        source: 'migrated',
        createdAt: t,
        updatedAt: t,
        lastOpenedAt: sessionTime(session),
      };
      this.projects[project.id] = project;
      result.projectsAdded.push(project.id);
      dirty = true;
    }

    // 4. Starred projects → pinned (once per starred key, so later unpins stick).
    for (const starred of input.starredProjects) {
      if (!starred?.key || this.importedStarredKeys.includes(starred.key) || !starred.folderPath) continue;
      const machine =
        starred.machineId === LOCAL_MACHINE_ID
          ? this.machines[LOCAL_MACHINE_ID]
          : this.findMachineByLegacyKey(starred.machineId);
      if (!machine) continue; // retry on a later backfill once the machine exists
      const resolved = await canonical(machine, starred.folderPath);
      if (!resolved || isTempDir(resolved.path)) {
        this.importedStarredKeys.push(starred.key);
        dirty = true;
        continue;
      }
      let project = this.findProject(machine.id, resolved.path);
      if (!project) {
        if (resolved.missing && machine.id === LOCAL_MACHINE_ID) {
          this.importedStarredKeys.push(starred.key);
          dirty = true;
          continue;
        }
        project = {
          id: uuid(),
          machineId: machine.id,
          path: resolved.path,
          name: starred.projectName || path.posix.basename(resolved.path),
          source: 'migrated',
          createdAt: t,
          updatedAt: t,
        };
        this.projects[project.id] = project;
        result.projectsAdded.push(project.id);
      }
      if (!project.hidden && !project.pinned) {
        project.pinned = true;
        project.updatedAt = t;
        result.projectsPinned.push(project.id);
      }
      this.importedStarredKeys.push(starred.key);
      dirty = true;
    }

    // 5. Projects from other apps (Codex desktop), once per external key.
    for (const ext of input.externalProjects || []) {
      if (!ext?.key) continue;
      if (this.importedExternalKeys.includes(ext.key)) {
        if (!input.resyncExternal || !ext.pinned) continue;
        const machine = this.machineForExternal(ext);
        const resolved = machine ? await canonical(machine, ext.path) : null;
        const existing = machine && resolved ? this.findProject(machine.id, resolved.path) : undefined;
        if (existing && !existing.hidden && !existing.pinned) {
          existing.pinned = true;
          existing.updatedAt = t;
          result.projectsPinned.push(existing.id);
          dirty = true;
        }
        continue;
      }
      const machine = this.machineForExternal(ext);
      if (!machine) continue; // retry once the machine is added
      const resolved = await canonical(machine, ext.path);
      if (!resolved || isTempDir(resolved.path) || resolved.path === '/') {
        this.importedExternalKeys.push(ext.key);
        dirty = true;
        continue;
      }
      let project = this.findProject(machine.id, resolved.path);
      if (!project) {
        if (resolved.missing && machine.id === LOCAL_MACHINE_ID) {
          this.importedExternalKeys.push(ext.key);
          dirty = true;
          continue;
        }
        project = {
          id: uuid(),
          machineId: machine.id,
          path: resolved.path,
          name: ext.name || path.posix.basename(resolved.path),
          source: 'migrated',
          createdAt: t,
          updatedAt: t,
        };
        this.projects[project.id] = project;
        result.projectsAdded.push(project.id);
      }
      if (ext.pinned && !project.hidden && !project.pinned) {
        project.pinned = true;
        project.updatedAt = t;
        result.projectsPinned.push(project.id);
      }
      this.importedExternalKeys.push(ext.key);
      dirty = true;
    }

    if (dirty) this.changed();
    return result;
  }

  /**
   * Build machine for an external project's host. SSH hosts match by alias,
   * user@host legacy key, or hostname; unknown hosts (Codex remote-control)
   * match only when exactly one remote machine's $HOME contains the path.
   */
  machineForExternal(ext: ExternalProject): Machine | undefined {
    const host = ext.host;
    if (host.kind === 'local') return this.machines[LOCAL_MACHINE_ID];
    const remotes = Object.values(this.machines).filter((m) => m.kind === 'ssh' && !this.isRemoved(m.id));
    if (host.kind === 'ssh') {
      const alias = lc(host.alias);
      const h = lc(host.host);
      const u = lc(host.username);
      return (
        (alias && remotes.find((m) => lc(m.alias) === alias)) ||
        (h && u && this.findMachineByLegacyKey(legacyMachineKey(u, h))) ||
        (h && remotes.find((m) => (lc(m.alias) === h || lc(m.hostname) === h) && (!u || lc(m.username) === u))) ||
        undefined
      );
    }
    const owners = remotes.filter((m) => m.homeDir && (ext.path === m.homeDir || ext.path.startsWith(`${m.homeDir}/`)));
    return owners.length === 1 ? owners[0] : undefined;
  }
}

export const workspaceRegistry = new WorkspaceRegistry();

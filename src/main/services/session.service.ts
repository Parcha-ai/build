import { sessionBackend } from '../../shared/utils/session-backend';
import { agentRunMachineId } from '../../shared/utils/agentrun-project';
import { findDesktopProjectMetadata } from './desktop-project-metadata';
import { getAllArchiveRecords, getAllRecordedActivity, noteSessionActivity } from './session-activity.service';
import { resolveLastActivity } from '../../shared/utils/session-archive';
import { migrateRemoteProfiles } from './remote-profiles';
import { sshService } from './ssh.service';
import { remoteEndpoint, remoteMetadataToSession } from './remote-session-discovery';
import { remoteProfileToSSHConfig } from '../../shared/utils/remote-profile';
import type { RemoteProfile } from '../../shared/types';
import { preservedProjectName } from './session-project-name';
import { stripHarnessPreamble } from '../../shared/utils/harness-preamble';
import { EventEmitter } from 'events';
import Store from 'electron-store';
import { CachedStore } from '../cached-store';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { v4 as uuid } from 'uuid';
import { app } from 'electron';
import simpleGit from 'simple-git';
import { DockerService } from './docker.service';
import { GitService } from './git.service';
import { getSessionStoreName } from '../store-names';
import type { Session, SessionStatus } from '../../shared/types';
import Anthropic from '@anthropic-ai/sdk';
import { transcriptService } from './transcript.service';
import { hasExistingSessionTitle, rememberAutoSessionTitle, sanitizeSessionTitle } from './session-title.service';
import { normalizeClaudeSdkSessionId } from '../../shared/utils/claude-session-id';
import { checkSessionUpdate, hasAgentRunMarker, requireForkSession } from './hosts/session-guards';
import { stripPassphrase } from './machine-secrets.service';

interface SessionCreateConfig {
  name: string;
  repoUrl: string;
  branch: string;
  setupScript?: string;
}

// Centralised resolver for the Claude transcripts directory.
// Honours `CLAUDE_PROJECTS_DIR` so demo/test runs can point at a synthetic
// directory without having to override $HOME (which would also break Claude
// CLI / keychain auth).
function getClaudeProjectsDir(): string {
  const override = process.env.CLAUDE_PROJECTS_DIR;
  if (override && override.trim()) return override;
  return path.join(os.homedir(), '.claude', 'projects');
}

const DEFAULT_SETUP_SCRIPT = `#!/bin/bash
# Build Session Setup Script
# This script runs when the Docker container starts

# Install dependencies
if [ -f "package.json" ]; then
  npm install
elif [ -f "requirements.txt" ]; then
  pip install -r requirements.txt
fi

# Custom environment variables
export NODE_ENV=development

# Add your custom setup commands below:
`;

const MAX_PERSISTED_DISCOVERED_SESSIONS = 250;

/** Fired after each discovery pass (consumed by the workspace registry backfill). */
export const sessionDiscoveryEvents = new EventEmitter();

export class SessionService extends EventEmitter {
  /** Sessions pruned at startup this run; read once by the workspace backfill. */
  static prunedSessionsForBackfill: Session[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private store: any;
  private dockerService: DockerService;
  private gitService: GitService;
  private sessionsPath: string;
  private discoveredSessionsCache: Map<string, Session> = new Map();
  private lastDiscoveryTime = 0;
  private remoteDiscoveryPromise: Promise<void> | undefined;
  private remoteDiscoveryAt = 0;
  private projectMetadataPromise: Promise<void> | undefined;
  private projectMetadataAt = 0;
  private readonly DISCOVERY_CACHE_TTL = 10 * 60 * 1000;
  private lastListSessionsLogKey = '';
  private lastListSessionsLogTime = 0;
  private isInitialLoadDone = false;
  private discoveryInProgress = false;
  private invalidNameGenerationApiKey: string | null = null;
  private pendingNameGenerationSessionIds = new Set<string>();

  constructor() {
    super();
    this.store = new CachedStore({ name: getSessionStoreName() }) as any;
    this.dockerService = new DockerService();
    this.gitService = new GitService();
    this.sessionsPath = path.join(app.getPath('userData'), 'sessions');

    this.repairAgentRunMachineIds();
    // Prune stale sessions before loading to prevent bloat crashes
    this.pruneStaleSessionsOnStartup();
    // Load persisted discovered sessions into cache immediately
    this.loadPersistedDiscoveredSessions();
  }

  // Older builds stamped some server chats as local. Repair only that stamp.
  // A mixed host must still fail the normal chat and workspace routing checks.
  private repairAgentRunMachineIds(): void {
    for (const collection of ['sessions', 'discoveredSessions']) {
      const sessions = this.store.get(collection) as Record<string, Session> | undefined;
      for (const [id, session] of Object.entries(sessions ?? {})) {
        const config = session?.agentrunConfig;
        if (!config || session.id !== id || session.machineId !== 'local') continue;
        if (![config.serverId, config.serverUrl, config.harness, config.agentId].every(
          value => typeof value === 'string' && value.trim(),
        )) continue;
        if (session.remoteProfileId || session.remoteNativeSessionId || session.remoteHarness || session.remoteAgentProvider) continue;
        const repaired = { ...session, machineId: agentRunMachineId(config.serverId) };
        try {
          if (sessionBackend(repaired) !== 'agentrun') continue;
        } catch { continue; }
        this.store.set(`${collection}.${id}`, repaired);
      }
    }
  }

  /**
   * Load previously discovered sessions from store into cache
   * This allows instant startup without waiting for full discovery
   */
  private loadPersistedDiscoveredSessions(): void {
    const persisted = this.store.get('discoveredSessions') as Record<string, Session> | undefined;
    if (persisted) {
      const persistedSessions = Object.values(persisted)
        .filter((session): session is Session => Boolean(session?.id))
        .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
      const starred = persistedSessions.filter((session) => session.isStarred);
      const unstarred = persistedSessions.filter((session) => !session.isStarred);
      const retained = [
        ...starred,
        ...unstarred.slice(0, Math.max(0, MAX_PERSISTED_DISCOVERED_SESSIONS - starred.length)),
      ];

      retained.forEach(session => {
        // Fix SSH session names that have full paths - convert to host:folder format
        if (session.sshConfig && session.name.includes(':/')) {
          const parts = session.name.split(':');
          if (parts.length === 2 && parts[1].startsWith('/')) {
            const host = parts[0];
            const folderName = parts[1].split('/').filter(Boolean).pop() || parts[1];
            session.name = `${host}:${folderName}`;
          }
        }
        session.projectName = preservedProjectName(session, true);
        this.discoveredSessionsCache.set(session.id, session);
      });
      if (retained.length < persistedSessions.length) {
        const compacted = Object.fromEntries(retained.map((session) => [session.id, session]));
        this.store.set('discoveredSessions', compacted);
        console.log(
          `[Session] Compacted persisted discovery cache from ${persistedSessions.length} to ${retained.length} sessions`,
        );
      }
      console.log('[Session] Loaded', this.discoveredSessionsCache.size, 'persisted sessions from cache');
    }

    // Migrate stored sessions with worktree paths to have proper fork metadata
    this.migrateWorktreeSessions();
  }

  /**
   * Migrate existing worktree sessions to have proper fork metadata (isWorktree, parentRepoPath)
   * Note: We preserve the existing AI-generated descriptive session names, we do NOT replace them
   */
  private migrateWorktreeSessions(): void {
    const storedSessions = this.store.get('sessions') as Record<string, Session> | undefined;
    if (!storedSessions) return;

    let migrated = 0;

    // Migrate worktrees without fork metadata
    Object.values(storedSessions).forEach(session => {
      if (hasAgentRunMarker(session)) return;
      // Check if this is a worktree that needs migration
      // Look for paths like ~/.claudette/worktrees/ or old .claudette-worktrees/
      const worktreePath = session.worktreePath || '';
      const isClaudetteWorktree = worktreePath.includes('.claudette/worktrees/') ||
                                  worktreePath.includes('.claudette-worktrees/');

      if (isClaudetteWorktree && !session.isWorktree) {
        // Extract parent repo path from the worktree path
        // Path format: ~/.claudette/worktrees/{repo-hash}/{fork-name}
        // Old format: /path/to/repo/.claudette-worktrees/worktree-{session-id}
        let parentRepoPath: string | undefined;

        if (worktreePath.includes('.claudette-worktrees/')) {
          // Old format - parent is the directory containing .claudette-worktrees
          const idx = worktreePath.indexOf('.claudette-worktrees/');
          parentRepoPath = worktreePath.substring(0, idx - 1); // Remove trailing slash
        } else {
          // New central format - use repoPath if available, otherwise try to determine
          parentRepoPath = session.repoPath !== worktreePath ? session.repoPath : undefined;
        }

        // Update the session with fork metadata
        // IMPORTANT: We preserve the existing session.name (AI-generated descriptive name)
        // We do NOT replace it with silly random names
        session.isWorktree = true;
        session.parentRepoPath = parentRepoPath;

        this.store.set(`sessions.${session.id}`, session);
        migrated++;

        console.log(`[Session Migration] Migrated worktree "${session.name}" (parent: ${parentRepoPath || 'unknown'})`);
      }
    });

    if (migrated > 0) {
      console.log(`[Session Migration] Migrated ${migrated} worktree sessions with fork metadata`);
    }
  }

  /**
   * Persist discovered sessions to store for fast startup
   */
  private persistDiscoveredSessions(): void {
    const sessionsObj: Record<string, Session> = {};
    this.discoveredSessionsCache.forEach((session, id) => {
      sessionsObj[id] = session;
    });
    this.store.set('discoveredSessions', sessionsObj);
    this.store.set('lastDiscoveryTimestamp', Date.now());
  }

  private async ensureSessionsDirectory(): Promise<void> {
    await fs.mkdir(this.sessionsPath, { recursive: true });
  }

  private isAnthropicAuthenticationError(error: unknown): boolean {
    const maybeError = error as { status?: number; name?: string; message?: string };
    return maybeError?.status === 401
      || maybeError?.name === 'AuthenticationError'
      || Boolean(maybeError?.message?.includes('invalid x-api-key'));
  }

  private generateSessionNameAsync(sessionId: string, firstUserMessage: string, actualPath: string): void {
    if (this.pendingNameGenerationSessionIds.has(sessionId) || hasExistingSessionTitle(sessionId)) {
      return;
    }
    this.pendingNameGenerationSessionIds.add(sessionId);
    // Run name generation in background without blocking discovery
    (async () => {
      let apiKey: string | undefined;
      try {
        // Get API key from settings store
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const settingsStore = new Store({ name: 'claudette-settings' }) as any;
        apiKey = (settingsStore.get('anthropicApiKey') as string | undefined)?.trim() || undefined;

        if (!apiKey) {
          console.log('[Session] No API key, skipping name generation for:', sessionId);
          return;
        }
        if (this.invalidNameGenerationApiKey === apiKey) {
          return;
        }
        if (hasExistingSessionTitle(sessionId)) {
          return;
        }

        const anthropic = new Anthropic({ apiKey });

        console.log('[Session] Generating name for:', path.basename(actualPath));

        const response = await anthropic.messages.create({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 50,
          messages: [{
            role: 'user',
            content: `Generate a concise 3-5 word descriptive title for this coding session. First message: "${firstUserMessage.slice(0, 200)}"

Only return the title, nothing else.`
          }]
        });

        const title = sanitizeSessionTitle(response.content[0]?.type === 'text' ? response.content[0].text.trim() : '');
        if (title) {
          const storedTitle = rememberAutoSessionTitle(sessionId, title, 'first-user-message');
          if (!storedTitle) return;
          console.log('[Session] Generated name:', path.basename(actualPath), '→', title);

          // Emit event so UI can refresh
          this.emit('sessionNameGenerated', { sessionId, name: storedTitle });
        }
      } catch (error) {
        if (apiKey && this.isAnthropicAuthenticationError(error)) {
          if (this.invalidNameGenerationApiKey !== apiKey) {
            console.warn('[Session] Saved Anthropic API key was rejected; skipping background session name generation until the key changes.');
          }
          this.invalidNameGenerationApiKey = apiKey;
          return;
        }
        console.error('[Session] Error generating name:', error);
      } finally {
        this.pendingNameGenerationSessionIds.delete(sessionId);
      }
    })();
  }

  private updateSessionStatus(session: Session, status: SessionStatus): Session {
    session.status = status;
    session.updatedAt = new Date();
    this.store.set(`sessions.${session.id}`, session);
    this.emit('statusChanged', session);
    return session;
  }

  async createSession(config: SessionCreateConfig): Promise<Session> {
    await this.ensureSessionsDirectory();

    const sessionId = uuid();
    const sessions = this.getSessions();
    const sessionIndex = sessions.length;
    const ports = this.dockerService.allocatePorts(sessionIndex);

    // Clone repo to sessions directory
    const repoName = config.repoUrl.split('/').pop()?.replace('.git', '') || sessionId;
    const repoPath = path.join(this.sessionsPath, sessionId, repoName);

    const session: Session = {
      id: sessionId,
      name: config.name,
      projectName: config.name,
      repoPath,
      worktreePath: repoPath, // Will use cloned repo directly (no separate worktree for GitHub clones)
      branch: config.branch,
      status: 'creating',
      ports,
      createdAt: new Date(),
      updatedAt: new Date(),
      setupScript: config.setupScript || DEFAULT_SETUP_SCRIPT,
    };

    // Save session
    this.store.set(`sessions.${sessionId}`, session);
    this.emit('statusChanged', session);

    try {
      // Clone the repository
      console.log(`[Session] Cloning repository: ${config.repoUrl} to ${repoPath}`);
      await fs.mkdir(path.dirname(repoPath), { recursive: true });
      await this.gitService.clone(config.repoUrl, repoPath);
      console.log(`[Session] Clone completed successfully`);

      // For GitHub clones, use the cloned repo directly (no separate worktree needed)
      // The cloned repo is already on the default branch
      // Update session to use repoPath as worktreePath
      session.worktreePath = repoPath;

      // If a specific branch was requested and it's different from current, check it out
      const git = simpleGit(repoPath);
      const currentBranch = await git.revparse(['--abbrev-ref', 'HEAD']);
      if (config.branch !== currentBranch.trim()) {
        console.log(`[Session] Checking out branch: ${config.branch}`);
        try {
          await git.checkout(config.branch);
        } catch (checkoutError) {
          // Branch might not exist remotely, try creating it
          console.log(`[Session] Branch ${config.branch} not found, creating new branch`);
          await git.checkoutLocalBranch(config.branch);
        }
      }
      console.log(`[Session] Using repo at: ${repoPath}`);

      // Create .grep directory with setup script
      const grepDir = path.join(repoPath, '.grep');
      await fs.mkdir(grepDir, { recursive: true });
      await fs.writeFile(
        path.join(grepDir, 'setup.sh'),
        session.setupScript,
        { mode: 0o755 }
      );

      // Update session in store with correct worktreePath
      this.store.set(`sessions.${session.id}`, session);

      this.updateSessionStatus(session, 'stopped');
      return session;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      console.error(`[Session] Failed to create session: ${errorMessage}`);
      console.error(`[Session] Full error:`, error);

      // Store error message in session
      session.errorMessage = errorMessage;
      session.status = 'error';
      session.updatedAt = new Date();
      this.store.set(`sessions.${session.id}`, session);
      this.emit('statusChanged', session);

      throw error;
    }
  }

  async startSession(sessionId: string): Promise<void> {
    const session = await this.getSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    // Simply activate the session - no Docker needed
    this.updateSessionStatus(session, 'running');
  }

  async stopSession(sessionId: string): Promise<void> {
    const session = await this.getSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    // Simply deactivate the session
    this.updateSessionStatus(session, 'stopped');
  }

  async deleteSession(sessionId: string): Promise<void> {
    const session = await this.getSession(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    // Stop and remove container
    if (session.containerId) {
      await this.dockerService.stopContainer(session.containerId);
      await this.dockerService.removeContainer(session.containerId);
    }

    // Release ports
    this.dockerService.releasePorts(session.ports);

    // Remove session directory
    const sessionDir = path.join(this.sessionsPath, sessionId);
    await fs.rm(sessionDir, { recursive: true, force: true });

    // Remove from store
    this.store.delete(`sessions.${sessionId}`);
  }

  async getSession(sessionId: string): Promise<Session | null> {
    // Check store first (for manually created sessions)
    const storedSession = this.store.get(`sessions.${sessionId}`) as Session | undefined;
    if (storedSession) {
      const projectName = preservedProjectName(storedSession);
      if (projectName && !storedSession.projectName) this.store.set(`sessions.${sessionId}.projectName`, projectName);
      return { ...storedSession, ...(projectName ? { projectName } : {}) };
    }

    // Check discovered sessions cache
    if (this.discoveredSessionsCache.has(sessionId)) {
      const discovered = this.discoveredSessionsCache.get(sessionId)!;
      return { ...discovered, projectName: preservedProjectName(discovered, true) };
    }

    // If cache is stale, refresh discovery and check again
    const now = Date.now();
    if (now - this.lastDiscoveryTime > this.DISCOVERY_CACHE_TTL) {
      await this.listSessions(); // This will refresh the cache
      return this.discoveredSessionsCache.get(sessionId) || null;
    }

    return null;
  }

  async listSessions(): Promise<Session[]> {
    void this.refreshRemoteSessions();
    void this.refreshNativeProjectMetadata();
    // If we have cached sessions, return them immediately
    // and trigger background discovery for updates (non-blocking)
    if (this.discoveredSessionsCache.size > 0) {
      const now = Date.now();
      // Only trigger background discovery if cache is stale, but NEVER block
      if (now - this.lastDiscoveryTime > this.DISCOVERY_CACHE_TTL) {
        this.backgroundDiscoverSessions();
      }
      const stored = this.getSessions();
      const starredStored = stored.filter(s => s.isStarred && s.sshConfig);
      const merged = this.getMergedSessions();
      const starredMerged = merged.filter(s => s.isStarred && s.sshConfig);
      const logKey = `${stored.length}:${starredStored.length}:${this.discoveredSessionsCache.size}:${merged.length}:${starredMerged.length}`;
      if (logKey !== this.lastListSessionsLogKey || now - this.lastListSessionsLogTime > 5 * 60 * 1000) {
        this.lastListSessionsLogKey = logKey;
        this.lastListSessionsLogTime = now;
        console.log(`[Session] listSessions: ${stored.length} stored (${starredStored.length} starred SSH), ${this.discoveredSessionsCache.size} discovered, ${merged.length} merged (${starredMerged.length} starred SSH)`);
      }
      return merged;
    }

    // Only do blocking discovery if cache is completely empty
    await this.discoverAndCacheSessions();
    return this.getMergedSessions();
  }

  /**
   * Prune stale sessions on startup — removes sessions older than 14 days
   * (except starred) to prevent session bloat from crashing the renderer.
   */
  private pruneStaleSessionsOnStartup(): void {
    const sessions = this.store.get('sessions') as Record<string, Session> | undefined;
    if (!sessions) return;
    const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
    let pruned = 0;
    for (const [sid, s] of Object.entries(sessions)) {
      if (!s || typeof s !== 'object') continue;
      // A run cannot be rediscovered from a local transcript.
      if (hasAgentRunMarker(s) || s.isStarred || s.remoteProfileId || s.nativeProjectPinned || s.projectNameManuallySet || s.projectStarredOverride !== undefined) continue;
      const updated = (s as any).updatedAt;
      const ts = updated ? new Date(updated).getTime() : 0;
      if (ts < cutoff) {
        // Remember the project identity before the session disappears so the
        // workspace registry backfill can still create its Project.
        SessionService.prunedSessionsForBackfill.push(s);
        this.store.delete(`sessions.${sid}`);
        pruned++;
      }
    }
    if (pruned > 0) {
      console.log(`[Session] Pruned ${pruned} stale sessions (>14 days, not starred)`);
    }
  }

  /**
   * Discover sessions and update cache
   */
  private async discoverAndCacheSessions(): Promise<void> {
    if (this.discoveryInProgress) return;
    this.discoveryInProgress = true;

    try {
      const claudeSessions = await this.discoverClaudeSessions();

      // Reconcile discovery atomically. Keeping every historical discovery made
      // short-lived test/worktree sessions accumulate forever and eventually
      // forced the renderer to hydrate hundreds of dead sessions at startup.
      const previousCache = this.discoveredSessionsCache;
      const nextCache = new Map<string, Session>();
      claudeSessions.forEach(s => {
        const existing = previousCache.get(s.id);
        if (existing) {
          // Preserve user settings
          s.model = existing.model;
          s.lastBrowserUrl = existing.lastBrowserUrl;
          s.isStarred = existing.isStarred;
          s.starredAt = existing.starredAt;
        }
        nextCache.set(s.id, s);
      });
      this.discoveredSessionsCache = nextCache;
      void this.refreshNativeProjectMetadata(true);

      this.lastDiscoveryTime = Date.now();
      this.persistDiscoveredSessions();
      sessionDiscoveryEvents.emit('discovered');

      // Backfill AI names for any unnamed forks (one-time)
      this.backfillForkNames();
    } finally {
      this.discoveryInProgress = false;
    }
  }

  /**
   * Run discovery in background and emit event when new sessions found
   */
  private backgroundDiscoverSessions(): void {
    (async () => {
      const beforeIds = new Set(this.discoveredSessionsCache.keys());
      await this.discoverAndCacheSessions();
      const afterIds = new Set(this.discoveredSessionsCache.keys());
      const changed = beforeIds.size !== afterIds.size
        || Array.from(beforeIds).some((id) => !afterIds.has(id));

      if (changed) {
        console.log('[Session] Background discovery reconciled', beforeIds.size, '→', afterIds.size, 'sessions');
        this.emit('sessionsUpdated', this.getMergedSessions());
      }
    })();
  }

  public refreshNativeProjectMetadata(force = false): Promise<void> {
    if (this.projectMetadataPromise) return this.projectMetadataPromise;
    if (!force && Date.now() - this.projectMetadataAt < 60000) return Promise.resolve();
    this.projectMetadataAt = Date.now();
    const stored = (this.store.get('sessions') || {}) as Record<string, Session>;
    const candidates = [...Object.values(stored), ...this.discoveredSessionsCache.values()];
    this.projectMetadataPromise = (async () => {
      let changed = false;
      const locations = new Map<string, Promise<{ name?: string; pinned?: boolean; projectPath?: string } | undefined>>();
      await Promise.all(candidates.map(async session => {
        if (hasAgentRunMarker(session)) return;
        const cwd = session.sshConfig?.remoteWorkdir || session.worktreePath || session.repoPath;
        if (!cwd) return;
        const location = session.sshConfig ? { host: session.sshConfig.host, username: session.sshConfig.username, port: session.sshConfig.port, cwd } : { host: 'local', cwd };
        const key = JSON.stringify(location);
        if (!locations.has(key)) locations.set(key, findDesktopProjectMetadata(location));
        const metadata = await locations.get(key);
        if (!metadata) return;
        const current = (this.store.get(`sessions.${session.id}`) || this.discoveredSessionsCache.get(session.id)) as Session | undefined;
        if (!current || current.id !== session.id || hasAgentRunMarker(current)) return;
        if (current.nativeProjectName === metadata.name && current.nativeProjectPinned === metadata.pinned && current.nativeProjectPath === metadata.projectPath) return;
        const next = { ...current, nativeProjectName: metadata.name, nativeProjectPath: metadata.projectPath, nativeProjectPinned: metadata.pinned };
        if (this.store.get(`sessions.${session.id}`)) this.store.set(`sessions.${session.id}`, next);
        else this.discoveredSessionsCache.set(session.id, next);
        changed = true;
      }));
      if (changed) { this.persistDiscoveredSessions(); this.emit('sessionsUpdated', this.getMergedSessions()); }
    })().catch(error => { console.warn('[Project metadata] Refresh failed', error instanceof Error ? error.message : String(error)); }).finally(() => { this.projectMetadataPromise = undefined; });
    return this.projectMetadataPromise;
  }

  public refreshRemoteSessions(force = false): Promise<void> {
    if (this.remoteDiscoveryPromise) return force ? this.remoteDiscoveryPromise.then(() => this.refreshRemoteSessions(true)) : this.remoteDiscoveryPromise;
    if (!force && Date.now() - this.remoteDiscoveryAt < 60000) return Promise.resolve();
    this.remoteDiscoveryAt = Date.now();
    const settings: any = new Store({ name: 'claudette-settings' });
    const readProfiles = (): RemoteProfile[] => {
      const existing = settings.get('remoteProfiles');
      if (Array.isArray(existing)) return existing;
      const migrated = migrateRemoteProfiles(settings.get('sshConfigsByHost'), settings.get('lastSSHConfig'));
      settings.set('remoteProfiles', migrated);
      return migrated;
    };
    const profiles = readProfiles();
    const current = () => (this.store.get('sessions') || {}) as Record<string, Session>;
    // Remove only imported cache records for deleted/changed endpoints; saved Build sessions stay.
    for (const session of Object.values(current())) {
      if (!session.remoteProfileId || !session.remoteNativeSessionId) continue;
      const profile = profiles.find(p => p.id === session.remoteProfileId);
      if (!profile || !session.sshConfig || remoteEndpoint(profile) !== remoteEndpoint(session.sshConfig)) {
        if (session.status === 'running') continue;
        this.store.delete(`sessions.${session.id}`);
        this.store.delete(`sdkSessionMappings.${session.id}`);
        this.store.delete(`harnessState.${session.id}`);
        this.store.delete(`remoteDiscoveryLabels.${session.id}`);
      }
    }
    this.remoteDiscoveryPromise = (async () => {
      for (const profile of profiles) {
        const probe = `discovery-${profile.id}`;
        try {
          const scan = await sshService.scanRemoteSessions(probe, remoteProfileToSSHConfig(profile));
          const freshProfile = readProfiles().find(p => p.id === profile.id);
          if (!freshProfile || remoteEndpoint(freshProfile) !== remoteEndpoint(profile)) continue;
          const imported = await Promise.all(scan.sessions.map(row => remoteMetadataToSession(freshProfile, row, scan.remoteHome)));
          const finalProfile = readProfiles().find(p => p.id === profile.id);
          if (!finalProfile || remoteEndpoint(finalProfile) !== remoteEndpoint(profile)) continue;
          const stored = current();
          const remoteHome = scan.remoteHome;
          const expandRemotePath = (value: string): string => remoteHome && (value === '~' || value.startsWith('~/')) ? path.posix.normalize(`${remoteHome}/${value.slice(2)}`) : value;
          const nativeByPath = new Map(imported.map(item => [item.sshConfig!.remoteWorkdir, item]));
          for (const saved of Object.values(stored)) {
            if (!saved.sshConfig || remoteEndpoint(saved.sshConfig) !== remoteEndpoint(profile)) continue;
            const cwd = expandRemotePath(saved.sshConfig.remoteWorkdir);
            const source = nativeByPath.get(cwd);
            const next = { ...saved, sshConfig: { ...saved.sshConfig, remoteWorkdir: cwd }, worktreePath: expandRemotePath(saved.worktreePath), repoPath: expandRemotePath(saved.repoPath), ...(source ? { nativeProjectName: source.nativeProjectName, nativeProjectPath: source.nativeProjectPath, nativeProjectPinned: source.nativeProjectPinned } : {}) };
            stored[saved.id] = next;
            this.store.set(`sessions.${saved.id}`, next);
          }
          const sdkMappings = this.store.get('sdkSessionMappings') || {};
          const matchedIds = new Set<string>();
          for (const incoming of imported) {
            // A Build-owned chat bound to the same native thread (started in Build, or
            // imported by codex-threads) wins over this discovery mirror. Checking the
            // mirror first left both records alive: one conversation, two chats/cards.
            const owned = Object.values(stored).find(s => s.id !== incoming.id && !s.remoteProfileId && s.sshConfig && remoteEndpoint(s.sshConfig) === remoteEndpoint(incoming.sshConfig!) &&
              (incoming.remoteHarness === 'codex'
                ? this.store.get(`harnessState.${s.id}.codexThreadId`) === incoming.remoteNativeSessionId
                : !s.model?.startsWith('codex:') && (s.sdkSessionId || sdkMappings[s.id]) === incoming.remoteNativeSessionId));
            const mirror = stored[incoming.id];
            if (owned && mirror && mirror.status !== 'running' && !this.isLocallyModifiedDiscoveryMirror(mirror)) {
              this.store.delete(`sessions.${mirror.id}`); this.store.delete(`sdkSessionMappings.${mirror.id}`); this.store.delete(`harnessState.${mirror.id}`); this.store.delete(`remoteDiscoveryLabels.${mirror.id}`);
              delete stored[mirror.id];
            }
            const existing = owned || stored[incoming.id];
            const id = existing?.id || incoming.id;
            matchedIds.add(id);
            if (existing && !existing.remoteProfileId) {
              // The native thread's mtime is real activity (e.g. work done in Codex/Claude on the remote).
              noteSessionActivity(id, incoming.updatedAt);
              this.store.set(`sessions.${id}`, { ...existing, remoteHarness: incoming.remoteHarness, remoteNativeSessionId: incoming.remoteNativeSessionId, nativeProjectName: incoming.nativeProjectName, nativeProjectPath: incoming.nativeProjectPath, nativeProjectPinned: incoming.nativeProjectPinned });
              continue; // Existing Build ownership is authoritative.
            }
            // Record the native thread time as activity: the stored updatedAt is later
            // overwritten by any local edit (status, model, rename) and stops being truthful.
            noteSessionActivity(id, incoming.updatedAt);
            const priorLabels = this.store.get(`remoteDiscoveryLabels.${id}`) as { name?: string; projectName?: string } | undefined;
            const preserveProject = existing?.projectNameManuallySet || (existing?.projectName && priorLabels?.projectName && existing.projectName !== priorLabels.projectName);
            const session = { ...incoming, ...existing, id, name: existing?.manualName || incoming.name, projectName: preserveProject ? existing.projectName : incoming.projectName, remoteImportedProjectName: incoming.projectName, nativeProjectName: incoming.nativeProjectName, nativeProjectPath: incoming.nativeProjectPath, nativeProjectPinned: incoming.nativeProjectPinned, updatedAt: incoming.updatedAt, sshConfig: incoming.sshConfig };
            this.store.set(`remoteDiscoveryLabels.${id}`, { name: incoming.name, projectName: incoming.projectName });
            this.store.set(`sessions.${id}`, session);
            if (!existing) {
              if (incoming.remoteHarness === 'claude') this.store.set(`sdkSessionMappings.${id}`, incoming.remoteNativeSessionId);
              else this.store.set(`harnessState.${id}.codexThreadId`, incoming.remoteNativeSessionId);
              this.store.set(`harnessState.${id}.lastAssistantHarness`, incoming.remoteHarness);
            }
          }
          const discoveredIds = matchedIds;
          for (const old of Object.values(stored)) {
            const locallyModified = this.isLocallyModifiedDiscoveryMirror(old);
            if (scan.complete && old.remoteProfileId === profile.id && old.remoteNativeSessionId && !discoveredIds.has(old.id) && old.status !== 'running' && !locallyModified) {
              this.store.delete(`sessions.${old.id}`); this.store.delete(`sdkSessionMappings.${old.id}`); this.store.delete(`harnessState.${old.id}`); this.store.delete(`remoteDiscoveryLabels.${old.id}`);
            }
          }
          this.emit('sessionsUpdated', this.getMergedSessions());
        } catch (error) {
          // Offline/auth failures must not destroy a previously usable imported list.
          console.warn('[Remote discovery] Scan failed for profile', profile.id, error instanceof Error ? error.message : String(error));
        } finally { sshService.disconnect(probe); }
      }
      this.emit('sessionsUpdated', this.getMergedSessions());
      // File newly discovered remote conversations into workspace projects.
      sessionDiscoveryEvents.emit('discovered');
    })().finally(() => { this.remoteDiscoveryPromise = undefined; });
    return this.remoteDiscoveryPromise;
  }

  /** A discovery mirror the user has touched (renamed, starred, re-filed) is kept. */
  private isLocallyModifiedDiscoveryMirror(session: Session): boolean {
    const labels = this.store.get(`remoteDiscoveryLabels.${session.id}`) as { projectName?: string } | undefined;
    return !!(session.manualName || session.isStarred || session.projectNameManuallySet || session.projectStarredOverride !== undefined || (labels?.projectName && labels.projectName !== session.projectName));
  }

  public refreshSessionList(): void {
    this.emit('sessionsUpdated', this.getMergedSessions());
  }

  /**
   * Get merged sessions from cache and store
   */
  private getMergedSessions(): Session[] {
    const storedSessions = this.getSessions();
    const sdkSessionMappings = (this.store.get('sdkSessionMappings') || {}) as Record<string, string>;
    const sessionMap = new Map<string, Session>();

    storedSessions.forEach(s => sessionMap.set(s.id, this.attachSessionIds(s, sdkSessionMappings)));

    const nativeActivityIds = new Set<string>();
    this.discoveredSessionsCache.forEach((s, id) => {
      const canonicalId = this.resolveBuildSessionIdForDiscoveredSession(id, s, sdkSessionMappings, sessionMap);
      if (s.updatedAt) nativeActivityIds.add(canonicalId);
      const relatedSessionIds = new Set(s.relatedSessionIds || []);
      if (canonicalId !== id) {
        relatedSessionIds.add(id);
      }
      if (s.sdkSessionId) {
        relatedSessionIds.add(s.sdkSessionId);
      }
      const discoveredSession: Session = canonicalId === id
        ? s
        : {
          ...s,
          id: canonicalId,
          sdkSessionId: s.sdkSessionId || id,
          relatedSessionIds: Array.from(relatedSessionIds),
        };
      const existing = sessionMap.get(canonicalId);
      if (existing) {
        const mergedRelatedSessionIds = new Set([
          ...(existing.relatedSessionIds || []),
          ...(discoveredSession.relatedSessionIds || []),
        ]);
        if (canonicalId !== id) {
          mergedRelatedSessionIds.add(id);
        }
        if (discoveredSession.sdkSessionId) {
          mergedRelatedSessionIds.add(discoveredSession.sdkSessionId);
        }
        mergedRelatedSessionIds.delete(canonicalId);
        // Merge: discovered session has latest transient state (branch, updatedAt),
        // stored session has all persistent metadata (names, fork relationships,
        // stars, hidden flags, model). Spread stored OVER discovered so nothing is lost.
        sessionMap.set(canonicalId, this.attachSessionIds({
          ...discoveredSession,
          ...existing,
          // Discovered session has the latest transient fields
          branch: discoveredSession.branch || existing.branch,
          updatedAt: discoveredSession.updatedAt || existing.updatedAt,
          createdAt: existing.createdAt || discoveredSession.createdAt,
          sdkSessionId: existing.sdkSessionId || discoveredSession.sdkSessionId || sdkSessionMappings[canonicalId],
          relatedSessionIds: Array.from(mergedRelatedSessionIds),
        }, sdkSessionMappings));
      } else {
        sessionMap.set(canonicalId, this.attachSessionIds(discoveredSession, sdkSessionMappings));
      }
    });

    const recordedActivity = getAllRecordedActivity();
    const archiveRecords = getAllArchiveRecords();
    const allSessions = Array.from(sessionMap.values()).map((session) => {
      // updatedAt is only a real activity signal when discovery set it from the native
      // transcript/thread mtime (local Claude discovery, remote discovery mirrors).
      // Remote mirrors record their thread time as activity on every sync; their stored
      // updatedAt is only a fallback for mirrors that have never synced since.
      const nativeUpdatedAt = nativeActivityIds.has(session.id) || (session.remoteProfileId && !recordedActivity[session.id])
        ? session.updatedAt
        : undefined;
      const archive = archiveRecords[session.id];
      return {
        ...session,
        lastActivityAt: resolveLastActivity({ recorded: recordedActivity[session.id], native: nativeUpdatedAt }),
        archivedAt: archive?.archivedAt,
        unarchivedAt: archive?.unarchivedAt,
      };
    });
    allSessions.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return allSessions;
  }

  private resolveBuildSessionIdForDiscoveredSession(
    discoveredId: string,
    discoveredSession: Session,
    sdkSessionMappings: Record<string, string>,
    sessionMap: Map<string, Session>
  ): string {
    if (sessionMap.has(discoveredId)) {
      return discoveredId;
    }

    if (discoveredSession.sshConfig || discoveredSession.agentrunConfig) return discoveredId;
    sessionMap = new Map([...sessionMap].filter(([, value]) => !value.sshConfig && !value.agentrunConfig));
    const discoveredIds = new Set<string>();
    const add = (id: unknown): void => {
      if (typeof id === 'string' && id.trim()) {
        discoveredIds.add(id);
      }
    };
    const collectSessionIds = (session: Session, target: Set<string>): void => {
      [session.id, session.sdkSessionId, session.continuedFromSessionId, ...(session.relatedSessionIds || [])]
        .forEach((id) => {
          if (typeof id === 'string' && id.trim()) {
            target.add(id);
          }
        });
    };
    add(discoveredId);
    add(discoveredSession.id);
    add(discoveredSession.sdkSessionId);
    add(discoveredSession.continuedFromSessionId);
    (discoveredSession.relatedSessionIds || []).forEach(add);

    for (const [localSessionId, sdkSessionId] of Object.entries(sdkSessionMappings)) {
      if (sessionMap.has(localSessionId) && (discoveredIds.has(localSessionId) || discoveredIds.has(sdkSessionId))) {
        return localSessionId;
      }
    }

    for (const [localSessionId, storedSession] of sessionMap.entries()) {
      const storedIds = new Set<string>();
      collectSessionIds(storedSession, storedIds);
      if ([...discoveredIds].some((id) => storedIds.has(id))) {
        return localSessionId;
      }
    }

    return discoveredId;
  }

  private attachSessionIds(session: Session, sdkSessionMappings: Record<string, string>): Session {
    const sdkSessionId = session.sdkSessionId || sdkSessionMappings[session.id];
    const relatedSessionIds = new Set(session.relatedSessionIds || []);

    if (sdkSessionId) {
      relatedSessionIds.add(sdkSessionId);
    }

    Object.entries(sdkSessionMappings).forEach(([localSessionId, mappedSdkSessionId]) => {
      if (localSessionId === session.id && mappedSdkSessionId) {
        relatedSessionIds.add(mappedSdkSessionId);
      }
      if (mappedSdkSessionId === session.id && localSessionId) {
        relatedSessionIds.add(localSessionId);
      }
    });

    relatedSessionIds.delete(session.id);

    if (!sdkSessionId && relatedSessionIds.size === 0) {
      return session;
    }

    return {
      ...session,
      ...(sdkSessionId ? { sdkSessionId } : {}),
      ...(relatedSessionIds.size > 0 ? { relatedSessionIds: Array.from(relatedSessionIds) } : {}),
    };
  }

  private getSessions(): Session[] {
    const sessions = this.store.get('sessions') as Record<string, Session> | undefined;
    if (!sessions) return [];
    // Filter out stub objects that only have sdkSessionId (from old code paths)
    // Apply sessionNames overrides (AI-generated display names) — same as discoverClaudeSessions does
    return Object.values(sessions)
      .filter(s => s.name && (s.repoPath || s.agentrunConfig))
      .map(s => {
        // Capture the saved Build label before applying chat-title overlays.
        const projectName = preservedProjectName(s);
        if (projectName && !s.projectName) this.store.set(`sessions.${s.id}.projectName`, projectName);
        s = { ...s, ...(projectName ? { projectName } : {}) };
        const manualName = s.manualName?.replace(/\s+/g, ' ').trim();
        if (manualName) {
          return { ...s, name: manualName };
        }
        // A mirrored native thread keeps its own name (unless renamed by hand,
        // handled above). Clear auto-titles Build generated over it: they came
        // from Captain tags, preambles and branch fragments.
        if (s.remoteNativeSessionId) {
          const hadAutoTitle = Boolean(this.store.get(`sessionTitleAutoSource.${s.id}`) || s.aiGeneratedName || s.autoTitleGeneratedAt);
          if (hadAutoTitle) {
            this.store.delete(`sessionNames.${s.id}`);
            this.store.delete(`sessionTitleAutoSource.${s.id}`);
            this.store.delete(`sessionTitleAutoGeneratedAt.${s.id}`);
            this.store.delete(`sessions.${s.id}.aiGeneratedName`);
            this.store.delete(`sessions.${s.id}.autoTitleGeneratedAt`);
            const nativeName = (this.store.get(`remoteDiscoveryLabels.${s.id}`) as { name?: string } | undefined)?.name;
            const restored = nativeName ? stripHarnessPreamble(nativeName).trim() : '';
            if (restored && restored !== s.name) this.store.set(`sessions.${s.id}.name`, restored);
            const { aiGeneratedName: _drop, autoTitleGeneratedAt: _dropAt, ...rest } = s;
            return { ...rest, ...(restored ? { name: restored } : {}) } as Session;
          }
          return s;
        }
        const customName = sanitizeSessionTitle(this.store.get(`sessionNames.${s.id}`) as string | undefined);
        return customName ? { ...s, name: customName, aiGeneratedName: customName } : s;
      });
  }

  private async discoverClaudeSessions(): Promise<Session[]> {
    const sessions: Session[] = [];
    const claudeProjectsDir = getClaudeProjectsDir();

    console.log('[Session Discovery] Scanning:', claudeProjectsDir);

    try {
      const entries = await fs.readdir(claudeProjectsDir, { withFileTypes: true });
      console.log('[Session Discovery] Found', entries.length, 'entries');

      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;

        const projectDir = path.join(claudeProjectsDir, entry.name);
        console.log('[Session Discovery] Scanning project directory:', entry.name);

        // Find a valid project path from ANY transcript in this directory
        // This handles cases where some transcripts have stale Docker paths
        let validProjectPath: string | null = null;
        try {
          // Find .jsonl files (skip agent files and summary files)
          const files = await fs.readdir(projectDir);
          const jsonlFiles = files.filter(f =>
            f.endsWith('.jsonl') &&
            !f.startsWith('agent-') &&
            f.length > 20  // Skip short summary files
          );

          // First pass: find ANY valid cwd from the transcripts
          for (const jsonlFile of jsonlFiles) {
            try {
              const transcriptPath = path.join(projectDir, jsonlFile);
              const content = await fs.readFile(transcriptPath, 'utf-8');
              const lines = content.split('\n').filter(l => l.trim());

              for (const line of lines.slice(0, 50)) {
                try {
                  const parsed = JSON.parse(line);
                  if (parsed.cwd) {
                    try {
                      await fs.access(parsed.cwd);
                      validProjectPath = parsed.cwd;
                      console.log('[Session Discovery] Found valid path:', validProjectPath);
                      break;
                    } catch {
                      // Path doesn't exist, try next
                    }
                  }
                } catch {
                  // Not valid JSON, skip
                }
              }
              if (validProjectPath) break;
            } catch {
              // Error reading transcript, try next
            }
          }

          // Second pass: create sessions for each transcript using the valid path
          for (const jsonlFile of jsonlFiles) {
            try {
              const transcriptPath = path.join(projectDir, jsonlFile);
              const stats = await fs.stat(transcriptPath);
              const content = await fs.readFile(transcriptPath, 'utf-8');
              const lines = content.split('\n').filter(l => l.trim());

              // Parse lines to find cwd, sessionId, and first user message
              let sessionCwd: string | null = null;
              let transcriptSessionId: string | null = null;
              let firstUserMessage: string | null = null;

              for (const line of lines.slice(0, 50)) {
                try {
                  const parsed = JSON.parse(line);
                  if (parsed.cwd) sessionCwd = parsed.cwd;
                  if (parsed.sessionId) transcriptSessionId = parsed.sessionId;

                  // Extract first user message for name generation
                  if (!firstUserMessage && parsed.type === 'user') {
                    const content = parsed.message?.content || parsed.content;
                    if (typeof content === 'string') {
                      firstUserMessage = content;
                    } else if (Array.isArray(content)) {
                      const textBlock = content.find((b: any) => b.type === 'text');
                      if (textBlock?.text) {
                        firstUserMessage = textBlock.text;
                      }
                    }
                  }

                  if (sessionCwd && transcriptSessionId && firstUserMessage) break;
                } catch {
                  // Not valid JSON, skip
                }
              }

              // Skip empty transcripts (0 bytes or no lines)
              if (stats.size === 0 || lines.length === 0) {
                console.log('[Session Discovery] Skipping empty transcript:', jsonlFile);
                continue;
              }

              // Use the cached valid path if the transcript's cwd doesn't exist
              let actualPath: string;
              try {
                await fs.access(sessionCwd!); // Non-null assertion: sessionCwd checked above
                actualPath = sessionCwd!;
              } catch {
                // Path doesn't exist - use the cached valid path from first pass
                if (validProjectPath) {
                  actualPath = validProjectPath;
                  console.log('[Session Discovery] Using cached path for', jsonlFile, ':', actualPath);
                } else {
                  // No valid path found in any transcript - skip
                  console.log('[Session Discovery] No valid path found for project:', entry.name);
                  continue;
                }
              }

              // At this point actualPath is guaranteed to be a valid string

              // Get git branch
              let branch = 'main';
              try {
                const git = simpleGit(actualPath);
                const status = await git.status();
                branch = status.current || 'main';
              } catch {
                // Not a git repo or can't get branch
              }

              // Use transcript session ID if available, otherwise hash the transcript file name
              const sessionId = transcriptSessionId || jsonlFile.replace('.jsonl', '');

              // Check if there's a custom name set by Claude (via UpdateSessionName tool)
              const customName = sanitizeSessionTitle(this.store.get(`sessionNames.${sessionId}`) as string | undefined);
              const displayName = customName || `${path.basename(actualPath)} - ${new Date(stats.mtime).toLocaleDateString()}`;

              // Queue background name generation for sessions without custom names
              if (!customName && firstUserMessage) {
                // Generate name asynchronously without blocking discovery
                this.generateSessionNameAsync(sessionId, firstUserMessage, actualPath);
              }

              // Create session from transcript (ephemeral - not stored)
              const session: Session = {
                id: sessionId,
                name: displayName,
                projectName: path.basename(actualPath),
                repoPath: actualPath,
                worktreePath: actualPath,
                branch,
                status: 'running',
                ports: { web: 3000, api: 8080, debug: 9229 },
                setupScript: DEFAULT_SETUP_SCRIPT,
                isDevMode: true,
                createdAt: stats.birthtime,
                updatedAt: stats.mtime,  // Use file modification time for sorting
              };

              // Store ONLY the sdkSessionId mapping in a separate object
              // Don't store the full session - discovered sessions are ephemeral
              this.store.set(`sdkSessionMappings.${sessionId}`, sessionId);
              sessions.push(session);
            } catch (fileError) {
              // Error reading this transcript file, skip it
              console.log('[Session Discovery] Error reading transcript:', jsonlFile, fileError);
            }
          }
        } catch (dirError) {
          console.log('[Session Discovery] Error reading project directory:', entry.name, dirError);
        }
      }

      console.log('[Session Discovery] Total discovered:', sessions.length, 'sessions');
    } catch (error) {
      console.error('[Session Discovery] Failed to scan projects directory:', error);
    }

    return sessions;
  }

  /**
   * Rewind a session to a specific message and create a fork
   * This creates a new session with a truncated transcript
   */
  async rewindAndForkSession(sessionId: string, rewindToMessageId: string): Promise<Session> {
    const originalSession = await this.getSession(sessionId);
    requireForkSession(originalSession, sessionId, 'Rewind');

    // Find the transcript file for this session
    const claudeProjectsDir = getClaudeProjectsDir();

    // Search for the transcript file matching this sessionId
    let transcriptPath: string | null = null;
    let projectHash: string | null = null;

    try {
      const entries = await fs.readdir(claudeProjectsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;

        const projectDir = path.join(claudeProjectsDir, entry.name);
        const transcriptFile = `${sessionId}.jsonl`;
        const potentialPath = path.join(projectDir, transcriptFile);

        try {
          await fs.access(potentialPath);
          transcriptPath = potentialPath;
          projectHash = entry.name;
          break;
        } catch {
          // File doesn't exist in this directory, continue searching
        }
      }
    } catch (error) {
      throw new Error(`Failed to search for transcript: ${error}`);
    }

    if (!transcriptPath || !projectHash) {
      throw new Error(`Transcript file not found for session ${sessionId}`);
    }

    // Read the transcript
    const content = await fs.readFile(transcriptPath, 'utf-8');
    const lines = content.split('\n').filter(l => l.trim());

    // Find all lines up to and including the target message
    const truncatedLines: string[] = [];
    let foundTargetMessage = false;
    let lastUserMessageIndex = -1;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      truncatedLines.push(line);

      try {
        const parsed = JSON.parse(line);
        // Check if this line contains the target message UUID
        if (parsed.uuid === rewindToMessageId) {
          foundTargetMessage = true;
          // Include subsequent lines that are part of the same message exchange
          // (e.g., assistant response immediately after)
          break;
        }
        // Track the last user message index for fallback
        if (parsed.type === 'user' && parsed.message?.role === 'user') {
          lastUserMessageIndex = i;
        }
      } catch {
        // Not valid JSON, keep line anyway (could be metadata)
      }
    }

    if (!foundTargetMessage) {
      throw new Error(`Message ${rewindToMessageId} not found in transcript`);
    }

    // Generate new session ID for the fork
    const forkedSessionId = uuid();
    const forkedTranscriptPath = path.join(
      claudeProjectsDir,
      projectHash,
      `${forkedSessionId}.jsonl`
    );

    // Update sessionId in all lines to point to the new session
    const updatedLines = truncatedLines.map(line => {
      try {
        const parsed = JSON.parse(line);
        if (parsed.sessionId === sessionId) {
          parsed.sessionId = forkedSessionId;
        }
        return JSON.stringify(parsed);
      } catch {
        return line;
      }
    });

    // Write the truncated transcript
    await fs.writeFile(forkedTranscriptPath, updatedLines.join('\n') + '\n', 'utf-8');
    const buildTranscriptClone = transcriptService.cloneTranscript(sessionId, forkedSessionId, {
      upToMessageId: rewindToMessageId,
    });
    if (buildTranscriptClone.copied > 0) {
      console.log(
        `[Session] Cloned ${buildTranscriptClone.copied} Build transcript entries for rewind fork ${forkedSessionId}`
      );
    }

    // Generate forked session name
    const originalName = originalSession.name;
    const forkSuffix = ' (forked)';
    const forkedName = originalName.endsWith(forkSuffix)
      ? originalName
      : `${originalName}${forkSuffix}`;

    // Create the forked session object
    const forkedSession: Session = {
      ...originalSession,
      id: forkedSessionId,
      name: forkedName,
      manualName: undefined,
      manuallyRenamedAt: undefined,
      aiGeneratedName: undefined,
      autoTitleGeneratedAt: undefined,
      sdkSessionId: undefined, // Fork gets its own SDK session — sharing causes conflicts on resume
      createdAt: new Date(),
      updatedAt: new Date(),
      // Preserve important metadata
      model: originalSession.model,
      branch: originalSession.branch,
      worktreePath: originalSession.worktreePath,
      repoPath: originalSession.repoPath,
      isDevMode: originalSession.isDevMode,
      sshConfig: stripPassphrase(originalSession.sshConfig),
    };

    // Store the forked session
    this.store.set(`sessions.${forkedSessionId}`, forkedSession);

    // Map the fork to its own session ID so getMessages() finds the forked transcript
    // ({forkedSessionId}.jsonl) directly, without triggering orphan-transcript search
    // that could re-point the fork back to the parent's SDK session.
    this.store.set(`sdkSessionMappings.${forkedSessionId}`, forkedSessionId);

    // Add to discovered sessions cache
    this.discoveredSessionsCache.set(forkedSessionId, forkedSession);
    this.persistDiscoveredSessions();

    // Emit event to notify UI
    this.emit('sessionsUpdated', this.getMergedSessions());

    console.log(`[Session] Created forked session ${forkedSessionId} from ${sessionId} at message ${rewindToMessageId}`);

    return forkedSession;
  }

  /**
   * Create a conversation fork from a parent session using the Claude Agent SDK's
   * native `forkSession()`. The SDK handles transcript copying, compaction summary,
   * and session ID generation — we just create the Build session record and wire
   * up the relationship fields.
   *
   * @param parentSessionId ID of the parent session to fork from
   * @param forkPoint Message ID to fork at, or 'end' to fork at current end of conversation
   * @param initialUserMessage Optional first message to send to the fork (not added yet, caller handles sending)
   */
  async createForkFromInput(
    parentSessionId: string,
    forkPoint: string,
    _initialUserMessage?: string
  ): Promise<Session> {
    const parentSession = await this.getSession(parentSessionId);
    requireForkSession(parentSession, parentSessionId, 'Fork');

    // Resolve the SDK session ID for the parent — this is what the SDK knows
    // the session as (may differ from our internal parentSessionId).
    const rawMappedParentSdkSessionId = this.store.get(`sdkSessionMappings.${parentSessionId}`) as string | undefined;
    // A Build session id and a Claude SDK conversation id are both UUIDs, so
    // syntax validation cannot tell them apart. Remote sessions must only
    // trust ids that were explicitly recorded by the SDK. Falling back to the
    // Build id here poisons the child with --resume=<build-tab-id>; the error
    // then remains dormant while another harness (for example Codex) handles
    // the child's early turns.
    const rawParentSdkSessionId = rawMappedParentSdkSessionId === 'new'
      ? undefined
      : rawMappedParentSdkSessionId
        || parentSession.sdkSessionId
        || (parentSession.sshConfig ? undefined : parentSessionId);
    const parentSdkSessionId = normalizeClaudeSdkSessionId(
      rawParentSdkSessionId
    );

    let forkedSessionId: string;
    let forkedSdkSessionId: string | undefined;

    // For local sessions, use the SDK's native forkSession which handles
    // transcript copying with compaction summaries. For SSH sessions the
    // transcript lives on the remote machine where the SDK can't reach it,
    // so we create a lightweight fork record and let the first query use
    // `resume` + `forkSession: true` to fork server-side.
    if (!parentSession.sshConfig) {
      if (!parentSdkSessionId) {
        throw new Error('Cannot fork a local session before its native Claude conversation has started');
      }
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { forkSession } = require('@anthropic-ai/claude-agent-sdk') as { forkSession: (sessionId: string, options?: { upToMessageId?: string; title?: string; dir?: string }) => Promise<{ sessionId: string }> };
      const forkOptions: { upToMessageId?: string; title?: string; dir?: string } = {};
      if (forkPoint !== 'end') {
        forkOptions.upToMessageId = forkPoint;
      }
      forkOptions.title = `${parentSession.name} (fork)`;
      const projectsDirOverride = process.env.CLAUDE_PROJECTS_DIR;
      if (projectsDirOverride) {
        forkOptions.dir = projectsDirOverride;
      }

      console.log(`[Session] Forking via SDK: parent=${parentSdkSessionId} forkPoint=${forkPoint}`);
      const result = await forkSession(parentSdkSessionId, forkOptions);
      forkedSessionId = result.sessionId;
      forkedSdkSessionId = result.sessionId;
      console.log(`[Session] SDK fork created: ${forkedSdkSessionId}`);
    } else {
      // SSH session: create a new session ID. The first sendMessage call will
      // use `resume: parentSdkSessionId` + `forkSession: true` via the SDK
      // query options, which forks the remote transcript server-side.
      forkedSessionId = uuid();
      forkedSdkSessionId = parentSdkSessionId; // Resume from parent, SDK will fork on first query
      if (parentSdkSessionId) {
        console.log(`[Session] SSH fork: new session ${forkedSessionId}, will resume+fork from ${parentSdkSessionId}`);
      } else {
        console.log(`[Session] SSH fork: new session ${forkedSessionId}, parent has no native Claude session; using cloned Build context`);
      }
    }

    const forkedSession: Session = {
      ...parentSession,
      id: forkedSessionId,
      name: `${parentSession.name} (fork)`,
      // A fork is a new topic. Never inherit the parent's title locks: doing so
      // makes the dynamic Cerebras namer treat the new tab as user-renamed.
      manualName: undefined,
      manuallyRenamedAt: undefined,
      aiGeneratedName: undefined,
      autoTitleGeneratedAt: undefined,
      sdkSessionId: parentSession.sshConfig ? undefined : forkedSdkSessionId,
      createdAt: new Date(),
      updatedAt: new Date(),
      forkCreatedAt: new Date(),
      parentSessionId: parentSessionId,
      childSessionIds: [],
      forkPoint: forkPoint,
      isRoot: false,
      model: parentSession.model,
      branch: parentSession.branch,
      worktreePath: parentSession.worktreePath,
      repoPath: parentSession.repoPath,
      isDevMode: parentSession.isDevMode,
      sshConfig: stripPassphrase(parentSession.sshConfig),
      // For SSH forks: tell streamMessage to use resume+forkSession on first query
      ...(parentSession.sshConfig && parentSdkSessionId ? { forkFromSdkSessionId: parentSdkSessionId } : {}),
    };

    // Store the forked session
    this.store.set(`sessions.${forkedSessionId}`, forkedSession);

    const buildTranscriptClone = transcriptService.cloneTranscript(parentSessionId, forkedSessionId, {
      upToMessageId: forkPoint === 'end' ? undefined : forkPoint,
    });
    if (buildTranscriptClone.copied > 0) {
      console.log(
        `[Session] Cloned ${buildTranscriptClone.copied} Build transcript entries for fork ${forkedSessionId}`
      );
    }

    // Map to the SDK session ID so getMessages() finds the transcript.
    // For SSH forks, map to the parent SDK ID so messages load from parent
    // until the first query forks the remote transcript.
    this.store.set(`sdkSessionMappings.${forkedSessionId}`, forkedSdkSessionId || 'new');

    // Update parent session: add to childSessionIds, mark as root if not already
    const updatedParent = {
      ...parentSession,
      childSessionIds: [...(parentSession.childSessionIds || []), forkedSessionId],
      isRoot: parentSession.isRoot ?? true,
    };
    this.store.set(`sessions.${parentSessionId}`, updatedParent);

    // Add to discovered sessions cache
    this.discoveredSessionsCache.set(forkedSessionId, forkedSession);
    this.persistDiscoveredSessions();

    // Emit event to notify UI of both updates
    this.emit('sessionsUpdated', this.getMergedSessions());

    console.log(`[Session] Created conversation fork ${forkedSessionId} from parent ${parentSessionId}`);

    // The shared dynamic title service names this after the first completed
    // response. It uses Cerebras, has better result context, and emits the
    // normal session update event. Avoid racing it with the legacy Haiku path.

    return forkedSession;
  }

  /**
   * Fork the native conversation in place for Fast Stack. Unlike a normal
   * conversation fork, the Build session id and visible pane do not change.
   * The next turn resumes the new native fork (or a fresh Build-context turn
   * when no native transcript is available), and subsequent turns continue
   * normally from that replacement branch.
   */
  async fastStackForkInPlace(sessionId: string, prepare?: () => void): Promise<{
    forked: boolean;
    mode: 'native' | 'remote' | 'fresh-context';
    parentSdkSessionId?: string;
    sdkSessionId?: string;
    error?: string;
  }> {
    const session = await this.getSession(sessionId);
    requireForkSession(session, sessionId, 'Fast Stack');
    prepare?.();

    const parentSdkSessionId = normalizeClaudeSdkSessionId(
      (this.store.get(`sdkSessionMappings.${sessionId}`) as string | undefined)
      || session.sdkSessionId
    );
    const fastStackAt = new Date();
    const baseSession: Session = { ...session };
    delete baseSession.forkFromSdkSessionId;

    if (session.sshConfig && parentSdkSessionId) {
      const updatedSession: Session = {
        ...baseSession,
        sdkSessionId: undefined,
        forkFromSdkSessionId: parentSdkSessionId,
        fastStackCount: (session.fastStackCount || 0) + 1,
        lastFastStackAt: fastStackAt,
        updatedAt: fastStackAt,
      };
      this.store.set(`sessions.${sessionId}`, updatedSession);
      this.store.set(`sdkSessionMappings.${sessionId}`, parentSdkSessionId);
      this.discoveredSessionsCache.set(sessionId, updatedSession);
      this.persistDiscoveredSessions();
      this.emit('sessionsUpdated', this.getMergedSessions());
      console.log(`[Session] Fast Stack prepared remote in-place fork for ${sessionId.substring(0, 8)} from ${parentSdkSessionId.substring(0, 8)}`);
      return { forked: true, mode: 'remote', parentSdkSessionId };
    }

    if (parentSdkSessionId) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { forkSession } = require('@anthropic-ai/claude-agent-sdk') as {
          forkSession: (sdkSessionId: string, options?: { title?: string; dir?: string }) => Promise<{ sessionId: string }>;
        };
        const forkOptions: { title?: string; dir?: string } = {
          title: `${session.name} (Fast Stack)`,
        };
        if (process.env.CLAUDE_PROJECTS_DIR) {
          forkOptions.dir = process.env.CLAUDE_PROJECTS_DIR;
        }
        const result = await forkSession(parentSdkSessionId, forkOptions);
        const updatedSession: Session = {
          ...baseSession,
          sdkSessionId: result.sessionId,
          fastStackCount: (session.fastStackCount || 0) + 1,
          lastFastStackAt: fastStackAt,
          updatedAt: fastStackAt,
        };
        this.store.set(`sessions.${sessionId}`, updatedSession);
        this.store.set(`sdkSessionMappings.${sessionId}`, result.sessionId);
        this.store.set(`sdkSessionBaseline.${sessionId}`, fastStackAt.getTime());
        this.discoveredSessionsCache.set(sessionId, updatedSession);
        this.persistDiscoveredSessions();
        this.emit('sessionsUpdated', this.getMergedSessions());
        console.log(
          `[Session] Fast Stack forked in place for ${sessionId.substring(0, 8)}: `
          + `${parentSdkSessionId.substring(0, 8)} -> ${result.sessionId.substring(0, 8)}`
        );
        return {
          forked: true,
          mode: 'native',
          parentSdkSessionId,
          sdkSessionId: result.sessionId,
        };
      } catch (error) {
        console.warn(`[Session] Native Fast Stack fork failed for ${sessionId.substring(0, 8)}; using fresh Build context:`, error);
        const message = error instanceof Error ? error.message : String(error);
        const updatedSession: Session = {
          ...baseSession,
          sdkSessionId: undefined,
          fastStackCount: (session.fastStackCount || 0) + 1,
          lastFastStackAt: fastStackAt,
          updatedAt: fastStackAt,
        };
        this.store.set(`sessions.${sessionId}`, updatedSession);
        this.store.set(`sdkSessionMappings.${sessionId}`, 'new');
        this.store.delete(`sdkSessionBaseline.${sessionId}`);
        this.discoveredSessionsCache.set(sessionId, updatedSession);
        this.persistDiscoveredSessions();
        this.emit('sessionsUpdated', this.getMergedSessions());
        return { forked: false, mode: 'fresh-context', parentSdkSessionId, error: message };
      }
    }

    const updatedSession: Session = {
      ...baseSession,
      sdkSessionId: undefined,
      fastStackCount: (session.fastStackCount || 0) + 1,
      lastFastStackAt: fastStackAt,
      updatedAt: fastStackAt,
    };
    this.store.set(`sessions.${sessionId}`, updatedSession);
    this.store.set(`sdkSessionMappings.${sessionId}`, 'new');
    this.store.delete(`sdkSessionBaseline.${sessionId}`);
    this.discoveredSessionsCache.set(sessionId, updatedSession);
    this.persistDiscoveredSessions();
    this.emit('sessionsUpdated', this.getMergedSessions());
    console.log(`[Session] Fast Stack starting fresh with merged Build context for ${sessionId.substring(0, 8)}`);
    return { forked: false, mode: 'fresh-context' };
  }

  /**
   * Generate an AI-powered name for a conversation fork
   * Uses Claude Haiku to create a 2-3 word descriptive name
   * @param forkedSessionId ID of the forked session to name
   * @param parentSession Parent session for context
   * @param userMessage The user's message that created this fork
   */
  private async generateForkName(
    forkedSessionId: string,
    parentSession: Session,
    userMessage: string
  ): Promise<void> {
    const settingsStore = new CachedStore({ name: 'claudette-settings' });
    const apiKey = (settingsStore.get('anthropicApiKey') as string | undefined)?.trim() || undefined;

    if (!apiKey) {
      console.log('[Session] No API key for fork naming, using fallback');
      // Use fallback name based on fork count
      const forkCount = (parentSession.childSessionIds?.length || 0);
      const fallbackName = `Fork ${forkCount}`;
      await this.updateSession(forkedSessionId, { aiGeneratedName: fallbackName });
      return;
    }

    try {
      const anthropic = new Anthropic({ apiKey });

      console.log('[Session] Generating AI name for fork:', forkedSessionId);

      const response = await anthropic.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 50,
        messages: [{
          role: 'user',
          content: `Generate a concise 3-word name for this conversation fork.

Parent conversation: "${parentSession.name}"
New direction: "${userMessage.slice(0, 200)}"

Only return the short name (exactly 3 words), nothing else.`
        }]
      });

      const generatedName = sanitizeSessionTitle(response.content[0]?.type === 'text'
        ? response.content[0].text.trim()
        : null);

      if (generatedName) {
        await this.updateSession(forkedSessionId, {
          aiGeneratedName: generatedName,
          name: generatedName // Update the main name too
        });
        console.log('[Session] Generated fork name:', generatedName);
        // Notify renderer so fork tabs update immediately
        this.emit('sessionsUpdated', this.getMergedSessions());
      }
    } catch (error) {
      console.error('[Session] Failed to generate AI fork name:', error);
      // Use fallback on error
      const forkCount = (parentSession.childSessionIds?.length || 0);
      const fallbackName = `Fork ${forkCount}`;
      await this.updateSession(forkedSessionId, { aiGeneratedName: fallbackName });
      this.emit('sessionsUpdated', this.getMergedSessions());
    }
  }

  /**
   * Backfill AI-generated names for forks that don't have one yet.
   * Reads the first user message from each fork's transcript and uses Haiku to name it.
   */
  private backfillForkNames(): void {
    (async () => {
      try {
        const allSessions = this.getMergedSessions();
        const unnamedForks = allSessions.filter(
          s => s.parentSessionId && !s.aiGeneratedName
        );

        if (unnamedForks.length === 0) return;
        console.log(`[Session] Backfilling names for ${unnamedForks.length} unnamed forks`);

        for (const fork of unnamedForks) {
          // Read the fork's transcript to find the first user message
          const firstMessage = await this.getFirstUserMessage(fork.id);
          if (!firstMessage) {
            // No message found — use a simple fallback
            await this.updateSession(fork.id, { aiGeneratedName: `Fork` });
            continue;
          }

          const parentSession = allSessions.find(s => s.id === fork.parentSessionId);
          if (parentSession) {
            await this.generateForkName(fork.id, parentSession, firstMessage);
          } else {
            // No parent found — generate name from message alone
            await this.generateForkNameStandalone(fork.id, firstMessage);
          }
        }
      } catch (error) {
        console.error('[Session] Failed to backfill fork names:', error);
      }
    })();
  }

  /**
   * Read the first user message from a session's transcript file.
   */
  private async getFirstUserMessage(sessionId: string): Promise<string | null> {
    const claudeProjectsDir = getClaudeProjectsDir();

    try {
      const entries = await fs.readdir(claudeProjectsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const transcriptFile = path.join(claudeProjectsDir, entry.name, `${sessionId}.jsonl`);
        try {
          await fs.access(transcriptFile);
          const content = await fs.readFile(transcriptFile, 'utf-8');
          const lines = content.split('\n').filter(l => l.trim());
          for (const line of lines) {
            try {
              const parsed = JSON.parse(line);
              if (parsed.type === 'human' && parsed.message?.content) {
                const text = typeof parsed.message.content === 'string'
                  ? parsed.message.content
                  : parsed.message.content.find?.((c: { type: string; text?: string }) => c.type === 'text')?.text;
                if (text) return text;
              }
            } catch { /* skip malformed line */ }
          }
          return null; // Transcript exists but no user message found
        } catch { /* transcript not in this dir */ }
      }
    } catch { /* projects dir doesn't exist */ }
    return null;
  }

  /**
   * Generate a fork name without parent context.
   */
  private async generateForkNameStandalone(forkedSessionId: string, userMessage: string): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const settingsStore = new Store({ name: 'claudette-settings' }) as any;
    const apiKey = settingsStore.get('anthropicApiKey') as string | undefined;

    if (!apiKey) {
      await this.updateSession(forkedSessionId, { aiGeneratedName: 'Fork' });
      return;
    }

    try {
      const anthropic = new Anthropic({ apiKey });
      const response = await anthropic.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 50,
        messages: [{
          role: 'user',
          content: `Generate a concise 3-word name for this conversation fork based on the message: "${userMessage.slice(0, 200)}"

Only return the short name (3 words), nothing else.`
        }]
      });

      const generatedName = sanitizeSessionTitle(response.content[0]?.type === 'text'
        ? response.content[0].text.trim()
        : null);

      if (generatedName) {
        await this.updateSession(forkedSessionId, {
          aiGeneratedName: generatedName,
          name: generatedName
        });
        console.log('[Session] Backfilled fork name:', generatedName);
        this.emit('sessionsUpdated', this.getMergedSessions());
      }
    } catch (error) {
      console.error('[Session] Failed to generate standalone fork name:', error);
      await this.updateSession(forkedSessionId, { aiGeneratedName: 'Fork' });
    }
  }

  async updateSession(sessionId: string, updates: Partial<Session>): Promise<Session> {
    const session = await this.getSession(sessionId);
    if (!session) {
      // Silently ignore updates for ephemeral (discovered) sessions
      // These are read-only and recreated on each discovery
      console.log('[Session] Ignoring update for ephemeral session:', sessionId);
      // Return a minimal session object to satisfy the caller
      return {
        id: sessionId,
        name: 'Ephemeral Session',
        repoPath: '',
        worktreePath: '',
        branch: 'main',
        status: 'running',
        ports: { web: 3000, api: 8080, debug: 9229 },
        setupScript: '',
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    }

    // A turn can advance the stored run while getSession yields.
    const current = (this.store.get(`sessions.${sessionId}`) as Session | undefined) ?? session;
    checkSessionUpdate(current, sessionId, updates);
    const updatedSession = {
      ...current,
      ...updates,
      id: current.id, // Prevent ID changes
      updatedAt: new Date(),
    };

    // If setup script changed, update the file
    if (updates.setupScript) {
      const setupPath = path.join(current.worktreePath, '.grep', 'setup.sh');
      await fs.writeFile(setupPath, updates.setupScript, { mode: 0o755 });
    }

    this.store.set(`sessions.${sessionId}`, updatedSession);
    return updatedSession;
  }
}

/**
 * Arc sync (main process): one sign-in sync for every Build browser.
 *
 * The Arc import used to be an action on one browser view. Now it is a single
 * app-wide setting: the chosen Arc profile's cookies go into every Build
 * cookie jar at once (ARC_SYNC_TARGETS: the shared jar behind all chat browser
 * tabs and windows, Q's, the Calendar panel's), and Build keeps following Arc
 * on its own:
 *  - a manual sync (the browser toolbar menu) copies everything and remembers
 *    the profile;
 *  - after that, background syncs run on launch, every 15 minutes and when a
 *    Build window gets focus. They only copy cookies Arc changed since the last
 *    sync (last_update_utc cursor), so a sign-in made in Arc shows up in Build
 *    without touching the rest of the jar.
 *
 * A background sync never runs before the first manual one: that is when macOS
 * asks for access to "Arc Safe Storage". A failure that would repeat (access
 * denied, profile gone) pauses background syncs until a manual sync works.
 * Cookie values never leave the main process and are never logged.
 */
import { app, session as electronSession } from 'electron';
import Store from 'electron-store';
import type { ArcSyncResult, ArcSyncState } from '../../shared/types';
import {
  ARC_SYNC_FOCUS_THROTTLE_MS,
  ARC_SYNC_INTERVAL_MS,
  ARC_SYNC_STARTUP_DELAY_MS,
  ARC_SYNC_TARGETS,
  arcErrorPausesAutoSync,
  autoSyncMinGap,
  laterArcCursor,
  shouldAutoSync,
} from '../../shared/utils/arc-sync';
import { arcBrowserImportService } from './arc-browser-import.service';

const STORE_KEY = 'arcSync';

interface StoredArcSync {
  profileId?: string;
  profileName?: string;
  auto?: boolean;
  lastSyncAt?: string;
  lastResult?: ArcSyncResult;
  lastError?: string;
  /** Background syncs stopped after a failure that would repeat. */
  paused?: boolean;
  /** Newest Arc last_update_utc already copied (decimal µs). */
  cursor?: string;
}

class ArcSyncService {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private store: any = null;
  private inFlight: Promise<ArcSyncResult> | null = null;
  private lastAttemptAt = 0;
  private started = false;
  private listener: ((state: ArcSyncState) => void) | null = null;

  private stored(): StoredArcSync {
    if (!this.store) this.store = new Store({ name: 'claudette-settings' });
    const value = this.store.get(STORE_KEY);
    return value && typeof value === 'object' ? value as StoredArcSync : {};
  }

  private save(patch: Partial<StoredArcSync>): void {
    const next: Record<string, unknown> = { ...this.stored(), ...patch };
    for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
    this.store.set(STORE_KEY, next);
    this.listener?.(this.getState());
  }

  getState(): ArcSyncState {
    const stored = this.stored();
    return {
      ...(stored.profileId ? { profileId: stored.profileId, profileName: stored.profileName } : {}),
      auto: stored.auto !== false,
      syncing: !!this.inFlight,
      ...(stored.lastSyncAt ? { lastSyncAt: stored.lastSyncAt } : {}),
      ...(stored.lastResult ? { lastResult: stored.lastResult } : {}),
      ...(stored.lastError ? { lastError: stored.lastError } : {}),
    };
  }

  setAuto(auto: boolean): ArcSyncState {
    // Turning it back on is AJ's go-ahead to try again after a failure.
    this.save({ auto, ...(auto ? { paused: false } : {}) });
    return this.getState();
  }

  /**
   * Copy the Arc profile's sign-ins into every Build browser. `manual` (AJ
   * asked) copies everything; a background sync only copies what Arc changed.
   */
  syncNow(profileId?: string, opts: { manual?: boolean } = {}): Promise<ArcSyncResult> {
    if (this.inFlight) {
      // A background request joins the sync that is running. A manual one must not: AJ may
      // have picked another profile, and expects a full copy. It runs right after.
      if (!opts.manual) return this.inFlight;
      return this.inFlight.catch(() => undefined).then(() => this.syncNow(profileId, opts));
    }
    const run = this.run(profileId, !!opts.manual).finally(() => {
      this.inFlight = null;
      this.listener?.(this.getState());
    });
    this.inFlight = run;
    this.listener?.(this.getState());
    return run;
  }

  private async run(requestedProfileId: string | undefined, manual: boolean): Promise<ArcSyncResult> {
    const before = this.stored();
    const profileId = requestedProfileId || before.profileId;
    if (!profileId) throw new Error('Pick an Arc profile to sync from.');
    this.lastAttemptAt = Date.now();
    const sameProfile = before.profileId === profileId;
    // A manual sync, or a new profile, copies the whole jar; otherwise only the changes.
    const since = !manual && sameProfile ? before.cursor : undefined;
    try {
      const outcome = await arcBrowserImportService.importCookiesInto(
        profileId,
        ARC_SYNC_TARGETS.map((target) => ({
          session: electronSession.fromPartition(target.partition),
          hostSuffixes: target.hostSuffixes,
        })),
        // A background pass never replaces a cookie Build already has live: that
        // would swap a session out from under open pages (see keepLiveCookies).
        { sinceUpdateUtc: since, keepLiveCookies: !manual },
      );
      // The chat browser takes every site, so its numbers describe the sync.
      const result: ArcSyncResult = {
        profileId: outcome.profileId,
        profileName: outcome.profileName,
        ...outcome.results[0],
        importedAt: outcome.importedAt,
        browsers: outcome.results.filter((entry) => entry.imported > 0).length,
        incremental: outcome.incremental,
      };
      this.save({
        profileId: outcome.profileId,
        profileName: outcome.profileName,
        lastSyncAt: outcome.importedAt,
        // Keep the last sync that copied something on show; a quiet background pass is not news.
        ...(manual || result.imported > 0 || !before.lastResult ? { lastResult: result } : {}),
        lastError: undefined,
        paused: false,
        // The cursor moves even when a write failed. A cookie Electron refuses is refused every
        // time, so holding the cursor back for it would make each background sync re-read an
        // ever larger range. A cookie that failed once is copied when Arc next updates it, or
        // by the next manual (full) sync.
        cursor: sameProfile ? laterArcCursor(before.cursor, outcome.cursor) : outcome.cursor,
      });
      const perBrowser = ARC_SYNC_TARGETS.map((target, index) => `${target.id}=${outcome.results[index].imported}`).join(', ');
      if (manual || result.imported > 0) {
        console.log(`[ArcSync] ${manual ? 'Manual' : 'Background'} ${outcome.incremental ? 'incremental' : 'full'} sync from Arc profile "${outcome.profileName}": ${perBrowser} (${result.failed} failed)`);
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const paused = arcErrorPausesAutoSync(message);
      this.save({ lastError: message, ...(paused ? { paused: true } : {}) });
      console.warn(`[ArcSync] ${manual ? 'Manual' : 'Background'} sync failed${paused ? ' (background syncs paused until a manual sync works)' : ''}: ${message}`);
      throw error;
    }
  }

  private maybeAutoSync(minGapMs: number): void {
    const stored = this.stored();
    const due = shouldAutoSync({
      profileId: stored.profileId,
      auto: stored.auto !== false,
      syncing: !!this.inFlight,
      paused: stored.paused,
      lastAttemptAt: this.lastAttemptAt,
    }, Date.now(), autoSyncMinGap(!!stored.cursor, minGapMs));
    if (!due) return;
    this.syncNow(undefined, { manual: false }).catch(() => undefined);
  }

  /** Start background syncs (idempotent). `listener` gets every state change, for the renderer. */
  start(listener: (state: ArcSyncState) => void): void {
    this.listener = listener;
    if (this.started || process.platform !== 'darwin') return;
    this.started = true;
    setTimeout(() => this.maybeAutoSync(0), ARC_SYNC_STARTUP_DELAY_MS);
    setInterval(() => this.maybeAutoSync(ARC_SYNC_INTERVAL_MS / 2), ARC_SYNC_INTERVAL_MS);
    // AJ signs in to something in Arc, then comes back to Build: pick it up right away.
    app.on('browser-window-focus', () => this.maybeAutoSync(ARC_SYNC_FOCUS_THROTTLE_MS));
  }
}

export const arcSyncService = new ArcSyncService();

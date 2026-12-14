/**
 * Arc sync: one import fills every Build browser, and a background sync only
 * copies what Arc changed. Runs the real import service against a temporary
 * Arc cookie database (plain-text values, so no Keychain) and fake cookie jars.
 *
 *   node -r ts-node/register/transpile-only test/arc-sync.test.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Session as ElectronSession } from 'electron';
import { ArcBrowserImportService } from '../src/main/services/arc-browser-import.service';
import {
  ARC_SYNC_TARGETS,
  arcErrorPausesAutoSync,
  autoSyncMinGap,
  ARC_SYNC_FOCUS_THROTTLE_MS,
  ARC_SYNC_INTERVAL_MS,
  hostMatchesSuffixes,
  laterArcCursor,
  normalizeArcCursor,
  shouldAutoSync,
} from '../src/shared/utils/arc-sync';

let checks = 0;
const ok = (cond: unknown, msg: string) => { assert.ok(cond, msg); checks += 1; };
const same = (actual: unknown, expected: unknown, msg: string) => { assert.deepEqual(actual, expected, msg); checks += 1; };

// ─── pure rules ─────────────────────────────────────────────────────────────
same(ARC_SYNC_TARGETS.map((t) => t.id), ['browser', 'q', 'calendar'], 'a sync covers every Build browser');
ok(!ARC_SYNC_TARGETS[0].hostSuffixes, 'the chat browser takes every site');
ok(new Set(ARC_SYNC_TARGETS.map((t) => t.partition)).size === ARC_SYNC_TARGETS.length, 'each target is its own cookie jar');
ok(hostMatchesSuffixes('.github.com', undefined), 'no filter: every host matches');
ok(hostMatchesSuffixes('.chatgpt.com', ['chatgpt.com', 'openai.com']) && hostMatchesSuffixes('auth.openai.com', ['chatgpt.com', 'openai.com']), 'a site and its subdomains match');
ok(!hostMatchesSuffixes('notopenai.com', ['openai.com']) && !hostMatchesSuffixes('.github.com', ['google.com']), 'look-alike and other hosts do not match');

const base = { profileId: 'Default', auto: true, syncing: false };
ok(shouldAutoSync(base, 1000, 0), 'a followed profile syncs in the background');
ok(!shouldAutoSync({ ...base, profileId: undefined }, 1000, 0), 'never before a first manual sync picked a profile');
ok(!shouldAutoSync({ ...base, auto: false }, 1000, 0), 'not when "keep in sync" is off');
ok(!shouldAutoSync({ ...base, syncing: true }, 1000, 0), 'not while a sync runs');
ok(!shouldAutoSync({ ...base, paused: true }, 1000, 0), 'not after a failure that would repeat');
ok(!shouldAutoSync({ ...base, lastAttemptAt: 900 }, 1000, 500) && shouldAutoSync({ ...base, lastAttemptAt: 400 }, 1000, 500), 'focus syncs are throttled');
ok(autoSyncMinGap(true, ARC_SYNC_FOCUS_THROTTLE_MS) === ARC_SYNC_FOCUS_THROTTLE_MS, 'with a cursor, a focus sync only waits for its throttle');
ok(autoSyncMinGap(false, ARC_SYNC_FOCUS_THROTTLE_MS) >= ARC_SYNC_INTERVAL_MS / 2 && autoSyncMinGap(false, 0) >= ARC_SYNC_INTERVAL_MS / 2, 'without a cursor a background sync is a full copy, so it is never focus-fast');
ok(arcErrorPausesAutoSync('Arc Safe Storage access was denied. Allow Keychain access, then try again.'), 'a denied Keychain request pauses background syncs');
ok(arcErrorPausesAutoSync('That Arc profile is no longer available.'), 'a missing profile pauses background syncs');
ok(!arcErrorPausesAutoSync('Arc cookies are busy. Close Arc briefly and try the import again.'), 'a busy database is retried');
ok(normalizeArcCursor('13400000000000000') === '13400000000000000' && !normalizeArcCursor('0') && !normalizeArcCursor('1; DROP TABLE cookies') && !normalizeArcCursor(12 as unknown), 'only a plain number is a cursor');
ok(laterArcCursor('5', '12') === '12' && laterArcCursor(undefined, '7') === '7' && laterArcCursor('9', undefined) === '9', 'the cursor only moves forward');

// ─── the import, against a temporary Arc profile ────────────────────────────
if (process.platform === 'darwin') {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-sync-test-'));
  try {
    fs.mkdirSync(path.join(userData, 'Default'));
    fs.writeFileSync(path.join(userData, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Work' } } } }));
    const db = path.join(userData, 'Default', 'Cookies');
    const micro = (unixSeconds: number) => String((BigInt(unixSeconds) + 11_644_473_600n) * 1_000_000n);
    const future = micro(Math.floor(Date.now() / 1000) + 86_400);
    const past = micro(Math.floor(Date.now() / 1000) - 86_400);
    const OLD = '13400000000000000';
    const NEW = '13400000000999999';
    // host, name, value, expires, has_expires, top_frame_site_key, last_update_utc
    const rows: Array<[string, string, string, string, number, string, string]> = [
      ['.github.com', 'user_session', 'gh-old', future, 1, '', OLD],
      ['.chatgpt.com', '__Secure-session', 'gpt-old', future, 1, '', OLD],
      ['accounts.google.com', 'LSID', 'google-old', future, 1, '', OLD],
      ['.linear.app', 'expired', 'gone', past, 1, '', OLD],
      ['.youtube.com', 'partitioned', 'chips', future, 1, 'https://example.com', OLD],
      ['.github.com', 'logged_in', 'gh-new', future, 1, '', NEW],
      ['auth.openai.com', 'oai-auth', 'oai-new', '0', 0, '', NEW],
    ];
    const sql = [
      'CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);',
      "INSERT INTO meta VALUES('version','24');",
      'CREATE TABLE cookies(creation_utc INTEGER, host_key TEXT, top_frame_site_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, last_access_utc INTEGER, has_expires INTEGER, is_persistent INTEGER, priority INTEGER, samesite INTEGER, source_scheme INTEGER, source_port INTEGER, last_update_utc INTEGER);',
      ...rows.map(([host, name, value, expires, hasExpires, topFrame, updated]) => (
        `INSERT INTO cookies VALUES(${updated},'${host}','${topFrame}','${name}','${value}',x'','/',${expires},1,1,${updated},${hasExpires},1,1,1,2,443,${updated});`
      )),
    ].join('\n');
    execFileSync('/usr/bin/sqlite3', [db], { input: sql });

    type Jar = { names: string[]; flushed: number; session: ElectronSession };
    type Held = { domain: string; path: string; name: string; expirationDate?: number };
    const jar = (held: Held[] = []): Jar => {
      const state: Jar = { names: [], flushed: 0, session: undefined as unknown as ElectronSession };
      state.session = {
        cookies: {
          get: async () => held,
          set: async (details: { name: string; url: string }) => { state.names.push(`${new URL(details.url).hostname}:${details.name}`); },
          flushStore: async () => { state.flushed += 1; },
        },
      } as unknown as ElectronSession;
      return state;
    };
    const targets = () => {
      const jars = ARC_SYNC_TARGETS.map(() => jar());
      return { jars, list: ARC_SYNC_TARGETS.map((target, index) => ({ session: jars[index].session, hostSuffixes: target.hostSuffixes })) };
    };

    const service = new ArcBrowserImportService(userData);
    (async () => {
      // A manual sync: everything valid, into every browser in one pass.
      const full = targets();
      const first = await service.importCookiesInto('Default', full.list);
      same(full.jars[0].names.sort(), ['accounts.google.com:LSID', 'auth.openai.com:oai-auth', 'chatgpt.com:__Secure-session', 'github.com:logged_in', 'github.com:user_session'],
        'the chat browser gets every live, unpartitioned cookie');
      same(full.jars[1].names.sort(), ['auth.openai.com:oai-auth', 'chatgpt.com:__Secure-session'], 'Q gets only the ChatGPT/OpenAI sign-in');
      same(full.jars[2].names.sort(), ['accounts.google.com:LSID'], 'Calendar gets only the Google sign-in');
      same(first.results.map((r) => r.imported), [5, 2, 1], 'per-browser counts');
      same(first.results[0].skipped, 2, 'the expired and the partitioned cookie are skipped');
      ok(first.results.every((r) => r.failed === 0), 'nothing failed');
      ok(full.jars.every((j) => j.flushed === 1), 'each filled jar is flushed once');
      ok(first.cursor === NEW && !first.incremental, 'a full sync reports the newest Arc update as its cursor');
      ok(first.profileName === 'Work', 'the profile name comes from Arc');

      // A background sync: only what Arc changed after the cursor.
      const delta = targets();
      const second = await service.importCookiesInto('Default', delta.list, { sinceUpdateUtc: OLD });
      same(delta.jars[0].names.sort(), ['auth.openai.com:oai-auth', 'github.com:logged_in'], 'only cookies Arc changed since the cursor are copied');
      same(delta.jars[1].names, ['auth.openai.com:oai-auth'], 'the change reaches Q too');
      same(delta.jars[2].names, [], 'nothing new for Calendar');
      ok(delta.jars[2].flushed === 0, 'an untouched jar is not flushed');
      ok(second.incremental && second.cursor === NEW, 'the background sync is marked incremental and keeps the cursor');

      // A background sync keeps cookies the jar already holds live: replacing
      // GitHub's session under an open PR broke its merge buttons. Expired
      // copies and missing cookies are still filled in.
      const nowS = Math.floor(Date.now() / 1000);
      const keeper = jar([
        { domain: '.github.com', path: '/', name: 'logged_in', expirationDate: nowS + 3600 },
        { domain: 'auth.openai.com', path: '/', name: 'oai-auth', expirationDate: nowS - 60 },
      ]);
      const kept = await service.importCookiesInto('Default', [{ session: keeper.session }], { sinceUpdateUtc: OLD, keepLiveCookies: true });
      same(keeper.names, ['auth.openai.com:oai-auth'], 'a live cookie is kept; an expired copy is refreshed');
      ok(kept.results[0].imported === 1 && kept.results[0].skipped >= 1, 'the kept cookie counts as skipped');
      const manualOver = jar([{ domain: '.github.com', path: '/', name: 'logged_in' }]);
      await service.importCookiesInto('Default', [{ session: manualOver.session }], { sinceUpdateUtc: OLD });
      ok(manualOver.names.includes('github.com:logged_in'), 'without keepLiveCookies (manual) a live cookie is replaced');

      // Nothing new: nothing written anywhere.
      const quiet = targets();
      const third = await service.importCookiesInto('Default', quiet.list, { sinceUpdateUtc: NEW });
      ok(quiet.jars.every((j) => j.names.length === 0 && j.flushed === 0) && third.incremental, 'an up-to-date jar is left alone');

      // A bad cursor falls back to a full sync instead of reaching SQL.
      const safe = targets();
      const fourth = await service.importCookiesInto('Default', safe.list, { sinceUpdateUtc: '0 OR 1=1' });
      ok(!fourth.incremental && safe.jars[0].names.length === 5, 'an invalid cursor means a full sync');

      // The single-browser entry point (Q's own button) still works.
      const single = jar();
      const one = await service.importCookies('Default', single.session, { hostSuffixes: ['chatgpt.com', 'openai.com'] });
      ok(one.imported === 2 && single.names.length === 2, 'importCookies still fills one jar');

      await assert.rejects(service.importCookiesInto('../Default', full.list), /Invalid Arc profile/);
      await assert.rejects(service.importCookiesInto('Profile 9', full.list), /no longer available/);
      checks += 2;
    })().then(() => {
      fs.rmSync(userData, { recursive: true, force: true });
      console.log(`arc sync: ${checks} checks passed`);
    }).catch((error) => {
      fs.rmSync(userData, { recursive: true, force: true });
      console.error(error);
      process.exit(1);
    });
  } catch (error) {
    fs.rmSync(userData, { recursive: true, force: true });
    throw error;
  }
} else {
  console.log(`arc sync: ${checks} checks passed (import checks need macOS)`);
}

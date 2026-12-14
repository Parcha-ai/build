import { execFile } from 'child_process';
import {
  createDecipheriv,
  createHash,
  pbkdf2Sync,
  timingSafeEqual,
} from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { CookiesSetDetails, Session as ElectronSession } from 'electron';
import type { ArcBrowserProfile, ArcCookieImportResult } from '../../shared/types';
import { hostMatchesSuffixes, normalizeArcCursor } from '../../shared/utils/arc-sync';

const ARC_SAFE_STORAGE_SERVICE = 'Arc Safe Storage';
const CHROMIUM_EPOCH_OFFSET_SECONDS = 11_644_473_600n;
const SQLITE_PATH = '/usr/bin/sqlite3';
const SECURITY_PATH = '/usr/bin/security';

interface ArcProfileInfo {
  name?: string;
}

interface ArcLocalState {
  profile?: {
    info_cache?: Record<string, ArcProfileInfo>;
  };
}

export interface ArcCookieRow {
  hostKey: string;
  topFrameSiteKey: string;
  name: string;
  value: string;
  encryptedValueHex: string;
  path: string;
  expiresUtc: string;
  isSecure: number;
  isHttpOnly: number;
  hasExpires: number;
  sameSite: number;
  sourceScheme: number;
}

/** One cookie jar to fill. `hostSuffixes` limits it to those sites (and their subdomains). */
export interface ArcImportTarget {
  session: ElectronSession;
  hostSuffixes?: string[];
}

export interface ArcMultiImportResult {
  profileId: string;
  profileName: string;
  importedAt: string;
  /** One entry per target, in the order given. */
  results: Array<{ imported: number; skipped: number; failed: number }>;
  /** Newest last_update_utc in Arc's cookie DB at the time of the import (decimal µs), when the DB has it. */
  cursor?: string;
  /** True when only cookies updated after `sinceUpdateUtc` were read. */
  incremental: boolean;
}

interface CommandResult {
  stdout: string;
  stderr: string;
}

function runFile(
  executable: string,
  args: string[],
  timeout = 15_000,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

function sameSiteFromChromium(value: number): CookiesSetDetails['sameSite'] {
  switch (value) {
    case 0:
      return 'no_restriction';
    case 1:
      return 'lax';
    case 2:
      return 'strict';
    default:
      return 'unspecified';
  }
}

export function deriveArcCookieKey(password: string): Buffer {
  return pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
}

/**
 * Chromium cookie DB version 24 prepends SHA-256(host_key) to the plaintext
 * before encryption. Verifying and removing it prevents a cookie from being
 * imported for the wrong domain if a copied database row is malformed.
 */
export function decryptArcCookieValue(
  encryptedValueHex: string,
  hostKey: string,
  databaseVersion: number,
  key: Buffer,
): string | null {
  try {
    const encrypted = Buffer.from(encryptedValueHex, 'hex');
    if (encrypted.length <= 3 || encrypted.subarray(0, 3).toString('ascii') !== 'v10') {
      return null;
    }

    const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
    const plaintext = Buffer.concat([
      decipher.update(encrypted.subarray(3)),
      decipher.final(),
    ]);

    if (databaseVersion >= 24) {
      if (plaintext.length < 32) return null;
      const expectedDomainHash = createHash('sha256').update(hostKey).digest();
      if (!timingSafeEqual(plaintext.subarray(0, 32), expectedDomainHash)) {
        return null;
      }
      return plaintext.subarray(32).toString('utf8');
    }

    return plaintext.toString('utf8');
  } catch {
    return null;
  }
}

export function chromiumCookieTimeToUnixSeconds(value: string): number | undefined {
  try {
    const chromiumMicroseconds = BigInt(value);
    if (chromiumMicroseconds <= 0n) return undefined;
    const unixSeconds = (chromiumMicroseconds / 1_000_000n) - CHROMIUM_EPOCH_OFFSET_SECONDS;
    if (unixSeconds <= 0n) return undefined;
    return Number(unixSeconds);
  } catch {
    return undefined;
  }
}

/**
 * Arc keeps session cookies (no expiry) across restarts, but Electron never
 * writes them to disk, so a sign-in that rests on one vanished when Build
 * quit and Arc had to be imported again. Imported session cookies get
 * Chromium's longest cookie lifetime instead; the Arc sync refreshes them
 * whenever Arc changes them.
 */
export const IMPORTED_SESSION_COOKIE_LIFETIME_SECONDS = 400 * 24 * 60 * 60;

export function cookieSetDetails(
  row: ArcCookieRow,
  value: string,
  nowSeconds = Date.now() / 1000,
): CookiesSetDetails | null {
  const host = row.hostKey.replace(/^\./, '').trim();
  if (!host || /[\s/]/.test(host)) return null;

  const secure = Boolean(row.isSecure) || row.sourceScheme === 2;
  const cookiePath = row.path.startsWith('/') ? row.path : '/';
  const url = `${secure ? 'https' : 'http'}://${host}${cookiePath}`;

  try {
    new URL(url);
  } catch {
    return null;
  }

  const details: CookiesSetDetails = {
    url,
    name: row.name,
    value,
    path: cookiePath,
    secure,
    httpOnly: Boolean(row.isHttpOnly),
    sameSite: sameSiteFromChromium(row.sameSite),
  };

  // Omitting domain preserves Chromium host-only cookies. Electron normalizes
  // an explicitly supplied domain to a leading-dot domain cookie.
  if (row.hostKey.startsWith('.')) {
    details.domain = row.hostKey;
  }

  if (row.hasExpires) {
    const expirationDate = chromiumCookieTimeToUnixSeconds(row.expiresUtc);
    if (expirationDate !== undefined) details.expirationDate = expirationDate;
  } else {
    details.expirationDate = Math.floor(nowSeconds) + IMPORTED_SESSION_COOKIE_LIFETIME_SECONDS;
  }

  return details;
}

/** Chromium's host_key and Electron's cookie.domain agree: ".site" for domain cookies, "site" for host-only. */
function cookieKey(domain: string, cookiePath: string, name: string): string {
  return `${domain}\t${cookiePath}\t${name}`;
}

async function liveCookieKeys(target: ElectronSession, nowSeconds: number): Promise<Set<string>> {
  const existing = await target.cookies.get({}).catch(() => []);
  return new Set(existing
    .filter((cookie) => !cookie.expirationDate || cookie.expirationDate > nowSeconds)
    .map((cookie) => cookieKey(cookie.domain || '', cookie.path || '/', cookie.name)));
}

export class ArcBrowserImportService {
  private readonly userDataPath: string;

  constructor(userDataPath = path.join(os.homedir(), 'Library', 'Application Support', 'Arc', 'User Data')) {
    this.userDataPath = userDataPath;
  }

  private assertSupported(): void {
    if (process.platform !== 'darwin') {
      throw new Error('Arc browser import is currently available on macOS only.');
    }
  }

  private async readLocalState(): Promise<ArcLocalState> {
    try {
      const content = await fs.readFile(path.join(this.userDataPath, 'Local State'), 'utf8');
      return JSON.parse(content) as ArcLocalState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('Arc browser data was not found on this Mac.');
      }
      throw new Error('Arc profile information could not be read.');
    }
  }

  private async getCookieCount(cookieDbPath: string): Promise<number> {
    try {
      const { stdout } = await runFile(
        SQLITE_PATH,
        ['-readonly', cookieDbPath, 'SELECT COUNT(*) FROM cookies;'],
      );
      return Number.parseInt(stdout.trim(), 10) || 0;
    } catch {
      return 0;
    }
  }

  async listProfiles(): Promise<ArcBrowserProfile[]> {
    this.assertSupported();
    const localState = await this.readLocalState();
    const profileInfo = localState.profile?.info_cache || {};
    const entries = await fs.readdir(this.userDataPath, { withFileTypes: true });

    const profiles = await Promise.all(entries
      .filter((entry) => entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/.test(entry.name)))
      .map(async (entry): Promise<ArcBrowserProfile | null> => {
        const info = profileInfo[entry.name];
        const name = info?.name?.trim() || (entry.name === 'Default' ? 'Default' : entry.name);
        if (name === '__ARC_SYSTEM_PROFILE') return null;

        const cookieDbPath = path.join(this.userDataPath, entry.name, 'Cookies');
        try {
          await fs.access(cookieDbPath);
        } catch {
          return null;
        }

        return {
          id: entry.name,
          name,
          isDefault: entry.name === 'Default',
          cookieCount: await this.getCookieCount(cookieDbPath),
        };
      }));

    return profiles
      .filter((profile): profile is ArcBrowserProfile => profile !== null)
      .sort((left, right) => Number(right.isDefault) - Number(left.isDefault) || left.name.localeCompare(right.name));
  }

  /**
   * One profile by id, without counting cookies: a background sync runs often
   * and must not start a sqlite3 process per Arc profile just to check a name.
   */
  private async findProfile(profileId: string): Promise<{ id: string; name: string } | null> {
    if (profileId !== 'Default' && !/^Profile \d+$/.test(profileId)) return null;
    const localState = await this.readLocalState();
    const name = localState.profile?.info_cache?.[profileId]?.name?.trim() || profileId;
    if (name === '__ARC_SYSTEM_PROFILE') return null;
    try {
      await fs.access(path.join(this.userDataPath, profileId, 'Cookies'));
    } catch {
      return null;
    }
    return { id: profileId, name };
  }

  private async createCookieDatabaseSnapshot(sourcePath: string): Promise<{ path: string; cleanup: () => Promise<void> }> {
    const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'build-arc-cookie-import-'));
    const snapshotPath = path.join(temporaryDirectory, 'Cookies');
    const quotedSnapshotPath = `'${snapshotPath.replace(/'/g, "''")}'`;

    try {
      await runFile(SQLITE_PATH, ['-readonly', sourcePath, `.backup ${quotedSnapshotPath}`], 30_000);
    } catch {
      await fs.rm(temporaryDirectory, { recursive: true, force: true });
      throw new Error('Arc cookies are busy. Close Arc briefly and try the import again.');
    }

    return {
      path: snapshotPath,
      cleanup: () => fs.rm(temporaryDirectory, { recursive: true, force: true }),
    };
  }

  /**
   * Read cookie rows from a snapshot. With `sinceUpdateUtc` (and a DB that has
   * last_update_utc, Chromium cookie DB v18+), only rows Arc wrote after that
   * moment are read, which keeps a background sync small.
   */
  private async readCookieRows(
    cookieDbPath: string,
    sinceUpdateUtc?: string,
  ): Promise<{ version: number; rows: ArcCookieRow[]; cursor?: string; incremental: boolean }> {
    const versionResult = await runFile(
      SQLITE_PATH,
      ['-readonly', cookieDbPath, "SELECT value FROM meta WHERE key = 'version';"],
    );
    const version = Number.parseInt(versionResult.stdout.trim(), 10) || 0;
    const columns = await runFile(
      SQLITE_PATH,
      ['-readonly', cookieDbPath, "SELECT name FROM pragma_table_info('cookies');"],
    );
    const hasUpdateTime = columns.stdout.split('\n').some((name) => name.trim() === 'last_update_utc');
    const since = hasUpdateTime ? normalizeArcCursor(sinceUpdateUtc) : undefined;
    const query = `
      SELECT
        host_key AS hostKey,
        top_frame_site_key AS topFrameSiteKey,
        name,
        value,
        hex(encrypted_value) AS encryptedValueHex,
        path,
        CAST(expires_utc AS TEXT) AS expiresUtc,
        is_secure AS isSecure,
        is_httponly AS isHttpOnly,
        has_expires AS hasExpires,
        samesite AS sameSite,
        source_scheme AS sourceScheme
      FROM cookies${since ? ` WHERE last_update_utc > ${since}` : ''};
    `;
    const cookieResult = await runFile(SQLITE_PATH, ['-readonly', '-json', cookieDbPath, query], 30_000);
    const rows = cookieResult.stdout.trim()
      ? JSON.parse(cookieResult.stdout) as ArcCookieRow[]
      : [];
    let cursor: string | undefined;
    if (hasUpdateTime) {
      const newest = await runFile(
        SQLITE_PATH,
        ['-readonly', cookieDbPath, 'SELECT CAST(MAX(last_update_utc) AS TEXT) FROM cookies;'],
      );
      cursor = normalizeArcCursor(newest.stdout.trim());
    }
    return { version, rows, cursor, incremental: !!since };
  }

  private async getSafeStoragePassword(): Promise<string> {
    try {
      const { stdout } = await runFile(
        SECURITY_PATH,
        ['find-generic-password', '-w', '-s', ARC_SAFE_STORAGE_SERVICE],
        30_000,
      );
      const password = stdout.replace(/\r?\n$/, '');
      if (!password) throw new Error('empty password');
      return password;
    } catch {
      throw new Error('Arc Safe Storage access was denied. Allow Keychain access, then try again.');
    }
  }

  /** Arc's cookie key for this app run. Asking the Keychain once keeps a background sync from prompting again. */
  private cookieKey: Buffer | undefined;

  private async getCookieKey(): Promise<Buffer> {
    if (!this.cookieKey) this.cookieKey = deriveArcCookieKey(await this.getSafeStoragePassword());
    return this.cookieKey;
  }

  /**
   * Copy an Arc profile's cookies into an Electron session. `hostSuffixes` limits the
   * copy to those sites (e.g. the Q panel only takes ChatGPT/OpenAI sign-in cookies).
   */
  async importCookies(profileId: string, targetSession: ElectronSession, options: { hostSuffixes?: string[] } = {}): Promise<ArcCookieImportResult> {
    const result = await this.importCookiesInto(profileId, [{ session: targetSession, hostSuffixes: options.hostSuffixes }]);
    return {
      profileId: result.profileId,
      profileName: result.profileName,
      ...result.results[0],
      importedAt: result.importedAt,
    };
  }

  /**
   * Copy an Arc profile's cookies into several cookie jars in one pass: Arc's
   * database is read and decrypted once, then each jar gets the cookies for its
   * sites. With `sinceUpdateUtc`, only cookies Arc changed after that moment.
   */
  async importCookiesInto(
    profileId: string,
    targets: ArcImportTarget[],
    options: {
      sinceUpdateUtc?: string;
      /**
       * Leave cookies the jar already holds (unexpired) as they are; only add
       * missing or expired ones. Background syncs use this: replacing a live
       * session cookie under an open page breaks it. GitHub keeps each
       * browser's CSRF secret in `_gh_sess`, so copying Arc's over Build's made
       * every merge/approve button on an open PR fail until a reload.
       */
      keepLiveCookies?: boolean;
    } = {},
  ): Promise<ArcMultiImportResult> {
    this.assertSupported();
    if (!profileId || profileId.includes('/') || profileId.includes('\\') || profileId.includes('\0')) {
      throw new Error('Invalid Arc profile.');
    }
    if (targets.length === 0) throw new Error('No browser to import into.');

    const profile = await this.findProfile(profileId);
    if (!profile) throw new Error('That Arc profile is no longer available.');

    const sourcePath = path.join(this.userDataPath, profile.id, 'Cookies');
    const snapshot = await this.createCookieDatabaseSnapshot(sourcePath);

    try {
      const { version, rows, cursor, incremental } = await this.readCookieRows(snapshot.path, options.sinceUpdateUtc);
      const key = rows.some((row) => row.value === '' && row.encryptedValueHex)
        ? await this.getCookieKey()
        : undefined;

      const results = targets.map(() => ({ imported: 0, skipped: 0, failed: 0 }));
      const nowSeconds = Date.now() / 1000;
      const liveKeys = options.keepLiveCookies
        ? await Promise.all(targets.map((target) => liveCookieKeys(target.session, nowSeconds)))
        : null;

      // Keep the Electron cookie store responsive while importing a large Arc
      // profile rather than scheduling thousands of writes simultaneously.
      for (let start = 0; start < rows.length; start += 50) {
        const batch = rows.slice(start, start + 50);
        await Promise.all(batch.map(async (row) => {
          const wanted = targets.map((target) => hostMatchesSuffixes(row.hostKey, target.hostSuffixes));
          const skipAll = () => { results.forEach((result) => { result.skipped += 1; }); };
          if (!wanted.some(Boolean)) { skipAll(); return; }

          // Electron's cookie API cannot faithfully represent CHIPS partition
          // keys, so do not widen partitioned cookies into global cookies.
          if (row.topFrameSiteKey) { skipAll(); return; }

          const expirationDate = row.hasExpires
            ? chromiumCookieTimeToUnixSeconds(row.expiresUtc)
            : undefined;
          if (row.hasExpires && (!expirationDate || expirationDate <= nowSeconds)) { skipAll(); return; }

          const value = row.value !== ''
            ? row.value
            : row.encryptedValueHex
              ? (key ? decryptArcCookieValue(row.encryptedValueHex, row.hostKey, version, key) : null)
              : '';
          if (value === null) { skipAll(); return; }

          const details = cookieSetDetails(row, value);
          if (!details) { skipAll(); return; }

          await Promise.all(targets.map(async (target, index) => {
            if (!wanted[index]) { results[index].skipped += 1; return; }
            if (liveKeys?.[index].has(cookieKey(row.hostKey, row.path.startsWith('/') ? row.path : '/', row.name))) { results[index].skipped += 1; return; }
            try {
              await target.session.cookies.set(details);
              results[index].imported += 1;
            } catch {
              results[index].failed += 1;
            }
          }));
        }));
      }

      await Promise.all(targets.map((target, index) => (
        results[index].imported > 0 ? target.session.cookies.flushStore() : undefined
      )));
      return {
        profileId: profile.id,
        profileName: profile.name,
        importedAt: new Date().toISOString(),
        results,
        cursor,
        incremental,
      };
    } finally {
      await snapshot.cleanup();
    }
  }
}

export const arcBrowserImportService = new ArcBrowserImportService();

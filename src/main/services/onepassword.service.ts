/**
 * 1Password integration for the browser preview, backed by the 1Password CLI (`op`).
 *
 * Why the CLI and not the browser extension: Electron lacks the extension APIs
 * 1Password needs (alarms/offscreen/...), every Build browser partition would
 * need its own sign-in, and desktop-app integration rejects ad-hoc signed apps.
 * The CLI talks to the desktop app over its own trusted channel and unlocks with
 * Touch ID once the user enables Settings → Developer → Integrate with 1Password CLI.
 *
 * Security rules for this file:
 *  - Secrets (password, TOTP) only ever leave via getCredential(), which is
 *    main-process only and consumed by browserService.fillCredentials().
 *  - Never log op stdout from `item get`, and never put secrets in thrown errors.
 *  - execFile only (no shell), with explicit timeouts.
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type {
  OnePasswordErrorCode,
  OnePasswordListResult,
  OnePasswordLoginSummary,
  OnePasswordStatus,
} from '../../shared/types';
import { rankLoginsForUrl, siteIdentity } from './onepassword-match';

const OP_CANDIDATE_PATHS = ['/opt/homebrew/bin/op', '/usr/local/bin/op', '/usr/bin/op'];
// Commands that may wait on a Touch ID / app approval prompt.
const AUTH_TIMEOUT_MS = 90_000;
const QUICK_TIMEOUT_MS = 10_000;
const LIST_CACHE_TTL_MS = 60_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

const INTEGRATION_HELP = 'Open the 1Password app → Settings → Developer and turn on "Integrate with 1Password CLI", then try again.';

export class OnePasswordError extends Error {
  constructor(message: string, readonly code: OnePasswordErrorCode) {
    super(message);
    this.name = 'OnePasswordError';
  }
}

interface OpAccount {
  account_uuid: string;
  url?: string;
  email?: string;
}

interface OpListItem {
  id: string;
  title?: string;
  category?: string;
  additional_information?: string;
  vault?: { id?: string; name?: string };
  urls?: Array<{ href?: string; primary?: boolean }>;
}

interface OpField {
  id?: string;
  type?: string;
  purpose?: string;
  label?: string;
  value?: string;
  totp?: string;
}

interface OpItemDetail {
  id: string;
  category?: string;
  urls?: Array<{ href?: string }>;
  fields?: OpField[];
}

interface CachedLogin extends Omit<OnePasswordLoginSummary, 'matchScore'> {
  accountId: string;
  itemId: string;
}

/** Main-process-only credential bundle. Never send this over IPC. */
export interface OnePasswordCredential {
  username?: string;
  password?: string;
  totp?: string;
  urls: string[];
}

interface ExecResult {
  stdout: string;
  stderr: string;
}

function classifyOpFailure(stderr: string, timedOut: boolean): OnePasswordError {
  const text = stderr.replace(/\[ERROR\]\s*\S+\s+\S+\s*/g, '').trim();
  if (timedOut) {
    return new OnePasswordError('Timed out waiting for 1Password. Approve the 1Password prompt (Touch ID) and try again.', 'timeout');
  }
  if (/authoriz\w* (?:was )?(?:denied|dismissed|cancel)|cancel(?:l)?ed|user (?:denied|declined)/i.test(text)) {
    return new OnePasswordError('1Password access was cancelled.', 'auth-cancelled');
  }
  if (/not currently signed in|account is not signed in|no accounts configured|signin|sign in|integration/i.test(text)) {
    return new OnePasswordError(`1Password CLI is not connected to the 1Password app. ${INTEGRATION_HELP}`, 'integration-off');
  }
  if (/desktop app|connect(?:ing|ion)? to (?:the )?1password|1password app|lost connection|is not running|locked/i.test(text)) {
    return new OnePasswordError('Could not reach the 1Password app. Make sure it is running and unlocked.', 'app-unavailable');
  }
  // op error text never contains item secrets, but keep it short.
  return new OnePasswordError(text.split('\n')[0]?.slice(0, 300) || '1Password CLI failed.', 'unknown');
}

class OnePasswordService {
  private opPath: string | null | undefined;
  private accounts: { value: OpAccount[]; at: number } | null = null;
  private listCache: { logins: CachedLogin[]; warnings: string[]; at: number } | null = null;
  private listInFlight: Promise<{ logins: CachedLogin[]; warnings: string[] }> | null = null;

  /** Locate `op` without a shell. Packaged apps launched from Finder get a minimal PATH. */
  resolveOpPath(): string | null {
    if (this.opPath !== undefined && (this.opPath === null || fs.existsSync(this.opPath))) {
      return this.opPath;
    }
    const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    const candidates = [...OP_CANDIDATE_PATHS, ...pathDirs.map((dir) => path.join(dir, 'op'))];
    for (const candidate of candidates) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) {
          this.opPath = candidate;
          return candidate;
        }
      } catch {
        // keep looking
      }
    }
    // Don't cache a miss forever: the user may install op while Build is open.
    this.opPath = undefined;
    return null;
  }

  private run(args: string[], timeoutMs: number): Promise<ExecResult> {
    const opPath = this.resolveOpPath();
    if (!opPath) {
      return Promise.reject(new OnePasswordError(
        '1Password CLI (op) is not installed. Install it with `brew install 1password-cli`, then enable CLI integration in the 1Password app.',
        'not-installed',
      ));
    }
    const env = { ...process.env };
    // Ensure op can find its helpers and the app socket regardless of how Build was launched.
    env.PATH = [path.dirname(opPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', env.PATH || ''].filter(Boolean).join(path.delimiter);

    return new Promise((resolve, reject) => {
      execFile(opPath, args, { timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, env, windowsHide: true }, (error, stdout, stderr) => {
        if (error) {
          const timedOut = Boolean((error as NodeJS.ErrnoException & { killed?: boolean }).killed) || (error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            this.opPath = undefined;
            reject(new OnePasswordError('1Password CLI (op) could not be started.', 'not-installed'));
            return;
          }
          reject(classifyOpFailure(String(stderr || ''), timedOut));
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      });
    });
  }

  private async listAccounts(force = false): Promise<OpAccount[]> {
    if (!force && this.accounts && Date.now() - this.accounts.at < LIST_CACHE_TTL_MS) {
      return this.accounts.value;
    }
    // `op account list` reads local config / the app's account list; it does not prompt.
    const { stdout } = await this.run(['account', 'list', '--format', 'json'], QUICK_TIMEOUT_MS);
    const parsed = stdout.trim() ? JSON.parse(stdout) as OpAccount[] : [];
    const accounts = Array.isArray(parsed) ? parsed.filter((account) => typeof account?.account_uuid === 'string') : [];
    this.accounts = { value: accounts, at: Date.now() };
    return accounts;
  }

  async status(): Promise<OnePasswordStatus> {
    if (!this.resolveOpPath()) {
      return {
        installed: false,
        accountCount: 0,
        errorCode: 'not-installed',
        error: '1Password CLI (op) is not installed. Install it with `brew install 1password-cli`, then enable CLI integration in the 1Password app.',
      };
    }
    try {
      const { stdout } = await this.run(['--version'], QUICK_TIMEOUT_MS);
      const accounts = await this.listAccounts(true);
      if (accounts.length === 0) {
        return { installed: true, version: stdout.trim(), accountCount: 0, errorCode: 'integration-off', error: `No 1Password accounts are available to the CLI. ${INTEGRATION_HELP}` };
      }
      return { installed: true, version: stdout.trim(), accountCount: accounts.length };
    } catch (error) {
      const opError = error instanceof OnePasswordError ? error : new OnePasswordError(String(error), 'unknown');
      return { installed: true, accountCount: 0, errorCode: opError.code, error: opError.message };
    }
  }

  private async fetchAllLogins(): Promise<{ logins: CachedLogin[]; warnings: string[] }> {
    const accounts = await this.listAccounts();
    if (accounts.length === 0) {
      throw new OnePasswordError(`No 1Password accounts are available to the CLI. ${INTEGRATION_HELP}`, 'integration-off');
    }
    const logins: CachedLogin[] = [];
    const warnings: string[] = [];
    let firstError: OnePasswordError | null = null;
    // Sequential on purpose: the first call raises the Touch ID prompt and the
    // rest reuse that authorization instead of stacking parallel prompts.
    for (const account of accounts) {
      try {
        const { stdout } = await this.run(
          ['item', 'list', '--categories', 'Login', '--format', 'json', '--account', account.account_uuid],
          AUTH_TIMEOUT_MS,
        );
        const items = stdout.trim() ? JSON.parse(stdout) as OpListItem[] : [];
        for (const item of Array.isArray(items) ? items : []) {
          if (!item?.id) continue;
          logins.push({
            key: `${account.account_uuid}:${item.id}`,
            accountId: account.account_uuid,
            itemId: item.id,
            title: item.title || '(untitled)',
            username: item.additional_information || undefined,
            vault: item.vault?.name || '',
            urls: (item.urls || []).map((entry) => entry?.href).filter((href): href is string => typeof href === 'string' && href.length > 0),
          });
        }
      } catch (error) {
        const opError = error instanceof OnePasswordError ? error : new OnePasswordError(String(error), 'unknown');
        firstError ??= opError;
        // A cancelled prompt applies to every account; don't nag once per account.
        if (opError.code === 'auth-cancelled' || opError.code === 'timeout' || opError.code === 'not-installed') throw opError;
        warnings.push(`${account.url || account.email || 'account'}: ${opError.message}`);
      }
    }
    if (logins.length === 0 && firstError) throw firstError;
    return { logins, warnings };
  }

  private async getAllLogins(): Promise<{ logins: CachedLogin[]; warnings: string[] }> {
    if (this.listCache && Date.now() - this.listCache.at < LIST_CACHE_TTL_MS) {
      return this.listCache;
    }
    if (!this.listInFlight) {
      this.listInFlight = this.fetchAllLogins()
        .then((result) => {
          this.listCache = { ...result, at: Date.now() };
          return result;
        })
        .finally(() => {
          this.listInFlight = null;
        });
    }
    return this.listInFlight;
  }

  /**
   * Login metadata for the picker: items matching the page's site first, then
   * (when includeAll) every other login with matchScore 0 for "Search all logins".
   */
  async listLoginsForUrl(pageUrl: string, options: { includeAll?: boolean; refresh?: boolean } = {}): Promise<OnePasswordListResult> {
    if (options.refresh) this.listCache = null;
    const { logins, warnings } = await this.getAllLogins();
    const toSummary = (login: CachedLogin, matchScore: number): OnePasswordLoginSummary => ({
      key: login.key,
      title: login.title,
      username: login.username,
      vault: login.vault,
      urls: login.urls,
      matchScore,
    });
    const ranked = siteIdentity(pageUrl) ? rankLoginsForUrl(logins, pageUrl) : [];
    const result = ranked.map((login) => toSummary(login, login.matchScore));
    if (options.includeAll) {
      const matched = new Set(ranked.map((login) => login.key));
      const rest = logins
        .filter((login) => !matched.has(login.key))
        .sort((a, b) => a.title.localeCompare(b.title))
        .map((login) => toSummary(login, 0));
      result.push(...rest);
    }
    return { logins: result, warnings };
  }

  /**
   * MAIN PROCESS ONLY. Reads the item's secrets from op. The caller must not
   * log, persist, or forward the result anywhere except into the page's fields.
   */
  async getCredential(itemKey: string): Promise<OnePasswordCredential> {
    const match = /^([A-Za-z0-9]{1,64}):([A-Za-z0-9]{1,64})$/.exec(itemKey);
    if (!match) throw new OnePasswordError('Invalid 1Password item.', 'unknown');
    const [, accountId, itemId] = match;
    // Only items we listed ourselves may be read: the key must be in our list.
    const { logins } = await this.getAllLogins();
    if (!logins.some((login) => login.accountId === accountId && login.itemId === itemId)) {
      throw new OnePasswordError('That 1Password login is no longer available. Refresh and try again.', 'unknown');
    }

    const { stdout } = await this.run(['item', 'get', itemId, '--account', accountId, '--format', 'json', '--reveal'], AUTH_TIMEOUT_MS);
    let detail: OpItemDetail;
    try {
      detail = JSON.parse(stdout) as OpItemDetail;
    } catch {
      throw new OnePasswordError('1Password returned an unreadable item.', 'unknown');
    }
    const fields = Array.isArray(detail.fields) ? detail.fields : [];
    const byPurpose = (purpose: string) => fields.find((field) => field.purpose === purpose && typeof field.value === 'string' && field.value.length > 0);
    const byId = (id: string) => fields.find((field) => field.id === id && typeof field.value === 'string' && field.value.length > 0);
    const otpField = fields.find((field) => field.type === 'OTP' && typeof field.totp === 'string' && /^\d{4,10}$/.test(field.totp));

    return {
      username: (byPurpose('USERNAME') || byId('username'))?.value,
      password: (byPurpose('PASSWORD') || byId('password'))?.value,
      totp: otpField?.totp,
      urls: (detail.urls || []).map((entry) => entry?.href).filter((href): href is string => typeof href === 'string' && href.length > 0),
    };
  }

  clearCache(): void {
    this.listCache = null;
    this.accounts = null;
  }
}

export const onePasswordService = new OnePasswordService();

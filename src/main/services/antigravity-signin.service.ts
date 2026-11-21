/**
 * Google sign-in for the Antigravity CLI (agy) on this Mac or an SSH machine.
 *
 * `agy acp --login` prints a Google sign-in URL, then waits on stdin for the
 * authorization code (or the full URL of the page Google lands on) and exits
 * once credentials are cached on that machine. Build runs it over a plain
 * pipe (locally) or an SSH exec channel (remote), shows the URL, opens it in
 * the user's browser, and writes the pasted code back to stdin. The user does
 * the OAuth themselves; Build never sees their Google password.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as os from 'os';
import { randomUUID } from 'crypto';
import type { ClientChannel } from 'ssh2';
import type { SSHConfig } from '../../shared/types';
import { sshService } from './ssh.service';
import { getAntigravityService } from './antigravity.service';
import { extractAgyLoginUrl, normaliseAgyLoginCode, parseAgyModelsOutput, isAgyAuthRequiredOutput } from '../../shared/utils/antigravity';

const REMOTE_PATH = 'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/bin:$PATH"';
const URL_WAIT_MS = 30_000;
const CODE_WAIT_MS = 60_000;
const LOGIN_TTL_MS = 15 * 60_000;

export interface AgySignInStart {
  loginId: string;
  url: string;
}

export interface AgySignInStatus {
  signedIn: boolean;
  installed: boolean;
  detail?: string;
}

interface PendingLogin {
  id: string;
  label: string;
  write: (data: string) => void;
  kill: () => void;
  output: () => string;
  exited: Promise<number | null>;
  sshKey?: string;
  sshConfig?: SSHConfig;
  timer: ReturnType<typeof setTimeout>;
}

class AntigravitySignInService {
  private pending = new Map<string, PendingLogin>();

  /** Start `agy acp --login`; resolves once agy has printed the sign-in URL. */
  async start(sshConfig?: SSHConfig): Promise<AgySignInStart> {
    const id = randomUUID();
    let buffer = '';
    const append = (chunk: Buffer | string) => {
      buffer = (buffer + chunk.toString()).slice(-16_000);
    };

    let login: PendingLogin;
    if (sshConfig) {
      const sshKey = `agy-signin-${id}`;
      const command = `bash -lc ${quote(`${REMOTE_PATH} && cd "$HOME" && agy_bin="$(command -v agy)" || { echo "Antigravity CLI (agy) is not installed on this machine" >&2; exit 127; }; exec "$agy_bin" acp --login`)}`;
      const channel: ClientChannel = await sshService.openInteractiveCommand(sshKey, sshConfig, command);
      channel.on('data', append);
      channel.stderr?.on('data', append);
      const exited = new Promise<number | null>((resolve) => channel.on('close', (code: number | null) => resolve(code ?? null)));
      login = {
        id,
        label: sshConfig.host,
        write: (data) => channel.write(data),
        kill: () => {
          try { channel.signal('KILL'); } catch { /* ignore */ }
          try { channel.close(); } catch { /* ignore */ }
        },
        output: () => buffer,
        exited,
        sshKey,
        sshConfig,
        timer: setTimeout(() => this.cancel(id), LOGIN_TTL_MS),
      };
    } else {
      const binary = getAntigravityService().findBinary();
      if (!binary) throw new Error('Antigravity CLI (agy) is not installed. Install it with: brew install --cask antigravity-cli');
      const child: ChildProcess = spawn(binary, ['acp', '--login'], { cwd: os.homedir(), stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdout?.on('data', append);
      child.stderr?.on('data', append);
      const exited = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
        child.once('error', () => resolve(-1));
      });
      login = {
        id,
        label: 'This Mac',
        write: (data) => child.stdin?.write(data),
        kill: () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } },
        output: () => buffer,
        exited,
        timer: setTimeout(() => this.cancel(id), LOGIN_TTL_MS),
      };
    }
    this.pending.set(id, login);

    const deadline = Date.now() + URL_WAIT_MS;
    let exitCode: number | null | undefined;
    login.exited.then((code) => { exitCode = code; });
    while (Date.now() < deadline) {
      const url = extractAgyLoginUrl(login.output());
      if (url) {
        console.log(`[Antigravity SignIn] ${login.label}: sign-in URL ready`);
        return { loginId: id, url };
      }
      if (exitCode !== undefined) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const out = login.output().trim();
    this.cleanup(id);
    if (exitCode === 0) throw new Error('ALREADY_SIGNED_IN');
    throw new Error(out.split('\n').filter(Boolean).pop() || 'agy did not print a sign-in link');
  }

  /** Send the pasted authorization code; resolves once agy confirms and the machine lists models. */
  async submit(loginId: string, rawCode: string): Promise<AgySignInStatus> {
    const login = this.pending.get(loginId);
    if (!login) throw new Error('This sign-in has expired. Start again.');
    const code = normaliseAgyLoginCode(rawCode);
    if (!code) throw new Error('Paste the authorization code first.');
    const before = login.output().length;
    login.write(`${code}\n`);

    const exit = await Promise.race([
      login.exited,
      new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), CODE_WAIT_MS)),
    ]);
    const after = login.output().slice(before).trim();
    const sshConfig = login.sshConfig;
    this.cleanup(loginId);
    if (exit === 'timeout') throw new Error('agy did not finish signing in within a minute.');
    if (exit !== 0) {
      throw new Error(after.split('\n').filter(Boolean).pop() || `agy exited with code ${exit}`);
    }
    const status = await this.status(sshConfig);
    if (!sshConfig) await getAntigravityService().listModels({ force: true });
    console.log(`[Antigravity SignIn] ${login.label}: signedIn=${status.signedIn}`);
    return status;
  }

  cancel(loginId: string): void {
    this.cleanup(loginId);
  }

  /** Signed-in probe: `agy models` refuses before sign-in. */
  async status(sshConfig?: SSHConfig): Promise<AgySignInStatus> {
    if (!sshConfig) {
      const listing = await getAntigravityService().listModels({ force: true });
      return { installed: listing.installed, signedIn: listing.authenticated, detail: listing.detail };
    }
    const key = `agy-status-${randomUUID()}`;
    try {
      const out = await sshService.runRemoteCommand(
        key,
        sshConfig,
        `${REMOTE_PATH}; if ! command -v agy >/dev/null 2>&1; then echo __AGY_MISSING__; exit 0; fi; timeout 25 agy models 2>&1 || true`,
      );
      if (out.includes('__AGY_MISSING__')) return { installed: false, signedIn: false, detail: 'Antigravity CLI is not installed on this machine' };
      if (parseAgyModelsOutput(out).length > 0) return { installed: true, signedIn: true };
      return {
        installed: true,
        signedIn: false,
        detail: isAgyAuthRequiredOutput(out) ? 'Installed; not signed in' : out.trim().split('\n').pop()?.slice(0, 200),
      };
    } finally {
      sshService.disconnect(key);
    }
  }

  private cleanup(loginId: string): void {
    const login = this.pending.get(loginId);
    if (!login) return;
    this.pending.delete(loginId);
    clearTimeout(login.timer);
    login.kill();
    if (login.sshKey) sshService.disconnect(login.sshKey);
  }
}

function quote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

let instance: AntigravitySignInService | null = null;
export function getAntigravitySignInService(): AntigravitySignInService {
  if (!instance) instance = new AntigravitySignInService();
  return instance;
}

/**
 * ~/.ssh/config discovery, Codex-style.
 *
 * - listHostAliases(): concrete Host aliases (wildcards, negations and
 *   github.com skipped), following Include directives.
 * - resolveAlias(): what OpenSSH would actually use, via `ssh -G <alias>`
 *   (5 s timeout). We never parse option semantics ourselves.
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { APP_NAME } from '../../shared/constants/brand';

export interface ResolvedSshAlias {
  alias: string;
  hostname?: string;
  username?: string;
  port?: number;
  /** First identity file from `ssh -G` that exists on disk. */
  identityFile?: string;
  /** All identity files `ssh -G` reported (may include defaults that don't exist). */
  identityFiles: string[];
  identityAgent?: string;
  proxyJump?: string;
  proxyCommand?: string;
}

const SKIPPED_ALIASES = new Set(['github.com', 'gitlab.com', 'bitbucket.org', 'ssh.github.com']);
const MAX_INCLUDE_DEPTH = 8;

export const expandTilde = (p: string): string =>
  p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;

function defaultConfigPath(): string {
  return path.join(os.homedir(), '.ssh', 'config');
}

/** Split an ssh_config line into keyword + args, honouring double quotes and `Key=Value`. */
export function tokenizeSshConfigLine(line: string): { keyword: string; args: string[] } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const m = trimmed.match(/^([A-Za-z]+)\s*(?:=\s*|\s+)(.*)$/);
  if (!m) return null;
  const args: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let t: RegExpExecArray | null;
  while ((t = re.exec(m[2]))) args.push(t[1] ?? t[2]);
  return { keyword: m[1].toLowerCase(), args };
}

/** Expand an Include pattern (supports `*` / `?` in any path segment). */
function expandIncludePattern(pattern: string): string[] {
  let abs = expandTilde(pattern);
  if (!path.isAbsolute(abs)) abs = path.join(os.homedir(), '.ssh', abs);
  if (!/[*?]/.test(abs)) return [abs];

  const segments = abs.split('/').filter(Boolean);
  let current = ['/'];
  for (const seg of segments) {
    const next: string[] = [];
    if (!/[*?]/.test(seg)) {
      for (const dir of current) next.push(path.join(dir, seg));
    } else {
      const re = new RegExp('^' + seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
      for (const dir of current) {
        try {
          for (const name of fs.readdirSync(dir).sort()) if (re.test(name)) next.push(path.join(dir, name));
        } catch {
          /* unreadable dir */
        }
      }
    }
    current = next;
  }
  return current;
}

const isConcreteAlias = (alias: string): boolean =>
  !!alias && !/[*?!]/.test(alias) && !alias.startsWith('-') && !SKIPPED_ALIASES.has(alias.toLowerCase());

/** Parse ssh config text into concrete aliases, following Include. Exported for tests. */
export function parseHostAliases(
  text: string,
  readInclude: (file: string) => string | null,
  depth = 0,
  seen: Set<string> = new Set(),
): string[] {
  const aliases: string[] = [];
  let inMatchBlock = false;
  for (const line of text.split(/\r?\n/)) {
    const tok = tokenizeSshConfigLine(line);
    if (!tok) continue;
    if (tok.keyword === 'match') {
      inMatchBlock = true;
      continue;
    }
    if (tok.keyword === 'host') {
      inMatchBlock = false;
      for (const alias of tok.args) if (isConcreteAlias(alias)) aliases.push(alias);
      continue;
    }
    if (tok.keyword === 'include' && !inMatchBlock && depth < MAX_INCLUDE_DEPTH) {
      for (const pattern of tok.args) {
        for (const file of expandIncludePattern(pattern)) {
          if (seen.has(file)) continue;
          seen.add(file);
          const included = readInclude(file);
          if (included) aliases.push(...parseHostAliases(included, readInclude, depth + 1, seen));
        }
      }
    }
  }
  return Array.from(new Set(aliases));
}

export function listHostAliases(configPath: string = defaultConfigPath()): string[] {
  let text: string;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch {
    return [];
  }
  const read = (file: string) => {
    try {
      return fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null;
    } catch {
      return null;
    }
  };
  return parseHostAliases(text, read, 0, new Set([configPath]));
}

/** Parse `ssh -G` output. Exported for tests. */
export function parseSshG(alias: string, output: string): ResolvedSshAlias {
  const values = new Map<string, string[]>();
  for (const line of output.split(/\r?\n/)) {
    const idx = line.indexOf(' ');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).toLowerCase();
    const value = line.slice(idx + 1).trim();
    values.set(key, [...(values.get(key) || []), value]);
  }
  const first = (key: string): string | undefined => {
    const v = values.get(key)?.[0];
    return v && v.toLowerCase() !== 'none' ? v : undefined;
  };
  const identityFiles = (values.get('identityfile') || []).filter((f) => f.toLowerCase() !== 'none');
  const identityFile = identityFiles.map(expandTilde).find((f) => {
    try {
      return fs.statSync(f).isFile();
    } catch {
      return false;
    }
  });
  const port = Number(first('port'));
  const identityAgent = first('identityagent');
  return {
    alias,
    hostname: first('hostname'),
    username: first('user'),
    port: Number.isFinite(port) && port > 0 ? port : undefined,
    identityFile,
    identityFiles,
    identityAgent: identityAgent && identityAgent !== 'SSH_AUTH_SOCK' ? expandTilde(identityAgent.replace(/^"|"$/g, '')) : undefined,
    proxyJump: first('proxyjump'),
    proxyCommand: first('proxycommand'),
  };
}

export function resolveAlias(alias: string, timeoutMs = 5000): Promise<ResolvedSshAlias> {
  // Guard against option injection and multi-token input.
  if (!alias || alias.startsWith('-') || /\s/.test(alias)) {
    return Promise.reject(new Error(`Invalid SSH host alias: ${JSON.stringify(alias)}`));
  }
  return new Promise((resolve, reject) => {
    execFile('ssh', ['-G', alias], { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`ssh -G ${alias} failed: ${(stderr || error.message).toString().trim()}`));
        return;
      }
      resolve(parseSshG(alias, stdout.toString()));
    });
  });
}

/** Human-readable reason a resolved alias can't be used yet, or null. */
export function unsupportedProxyReason(resolved: Pick<ResolvedSshAlias, 'alias' | 'proxyJump' | 'proxyCommand'>): string | null {
  if (resolved.proxyJump) {
    return `"${resolved.alias}" uses ProxyJump (${resolved.proxyJump}), which ${APP_NAME} does not support yet.`;
  }
  if (resolved.proxyCommand) {
    return `"${resolved.alias}" uses ProxyCommand, which ${APP_NAME} does not support yet.`;
  }
  return null;
}

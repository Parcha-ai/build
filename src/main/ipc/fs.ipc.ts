import { IpcMain, shell } from 'electron';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { hostFor } from '../services/hosts/workspace-host';
import { createHash } from 'crypto';
import { sessionService } from './session.ipc';
import { sshService } from '../services/ssh.service';
import { chatFilePathFromHref } from '../../shared/utils/chat-links';
import { isChatMediaPath, parseChatMediaUrl } from '../../shared/utils/chat-media';

function stripPathLineSuffix(filePath: string): string {
  const match = filePath.match(/^(.+):(\d+)(?::\d+)?$/);
  if (!match) return filePath;
  const basePath = match[1];
  if (!basePath.includes('/') && !basePath.includes('\\')) return filePath;
  return basePath;
}

function resolveFilePathForSession(filePath: string, worktreePath?: string): string {
  const normalized = stripPathLineSuffix(chatFilePathFromHref(filePath));
  if (!worktreePath || path.isAbsolute(normalized)) return normalized;
  return path.resolve(worktreePath, normalized);
}

interface SearchMatch {
  lineNumber: number;
  lineContent: string;
}

interface SearchResult {
  filePath: string;
  relativePath: string;
  fileName: string;
  matches: SearchMatch[];
  matchCount: number;
}

function parseGrepOutput(output: string, basePath: string, maxResults: number): SearchResult[] {
  const fileMap = new Map<string, SearchMatch[]>();
  const lines = output.split('\n');
  let totalMatches = 0;

  for (const line of lines) {
    if (totalMatches >= maxResults) break;
    if (!line) continue;

    // grep -n output format: filepath:lineNumber:content
    const match = line.match(/^(.+?):(\d+):(.*)$/);
    if (!match) continue;

    const [, filePath, lineNumStr, lineContent] = match;
    const lineNumber = parseInt(lineNumStr, 10);
    if (isNaN(lineNumber)) continue;

    if (!fileMap.has(filePath)) {
      fileMap.set(filePath, []);
    }
    fileMap.get(filePath)!.push({ lineNumber, lineContent: lineContent.trimEnd() });
    totalMatches++;
  }

  const results: SearchResult[] = [];
  for (const [filePath, matches] of fileMap) {
    const relativePath = path.relative(basePath, filePath);
    const fileName = path.basename(filePath);
    results.push({ filePath, relativePath, fileName, matches, matchCount: matches.length });
  }

  return results;
}

// No sessionless workspace operations. Project setup is handled by DEV_CHECK_WORKTREE_SETUP.
async function fileWorkspace(sessionId: string, capability: 'files.read' | 'files.write' = 'files.read') {
  const session = sessionId && await sessionService.getSession(sessionId);
  if (!session || session.id !== sessionId) throw new Error('Chat not found. File access is disabled.');
  const host = hostFor(session);
  host.require(capability);
  if (host.kind === 'ssh' && session.sshConfig) {
    const root = session.worktreePath || session.sshConfig.remoteWorkdir || '~';
    if (root !== session.worktreePath || !path.posix.isAbsolute(root)) {
      let worktreePath = root;
      if (!path.posix.isAbsolute(root)) {
        // Desktop path.resolve would prepend the Mac cwd to an SSH "~" root.
        const home = await sshService.runRemoteCommand(sessionId, session.sshConfig, 'printf %s "$HOME"');
        if (!path.posix.isAbsolute(home)) throw new Error('Cannot resolve the SSH home directory.');
        worktreePath = path.posix.resolve(home, root.replace(/^~(\/|$)/, ''));
      }
      const resolved = { ...session, worktreePath };
      return { session: resolved, host: hostFor(resolved) };
    }
  }
  return { session, host };
}

export function registerFsHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(IPC_CHANNELS.FS_LIST_FILES, async (_event, sessionId: string, query?: string) => {
    const { session, host } = await fileWorkspace(sessionId);
    if (!session.worktreePath) return [];
    const files = await host.files.list();
    if (!query?.trim()) return files;
    const lowerQuery = query.toLowerCase();
    return files.filter(f => f.name.toLowerCase().includes(lowerQuery) ||
      f.relativePath.toLowerCase().includes(lowerQuery)).slice(0, 50);
  });

  ipcMain.handle(IPC_CHANNELS.FS_READ_FILE, async (_event, filePath: string, sessionId: string) => {
    try {
      const { session, host } = await fileWorkspace(sessionId);
      const normalizedFilePath = resolveFilePathForSession(filePath, session.worktreePath || session.repoPath);
      return { success: true, content: await host.files.read(normalizedFilePath) };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

  // Open generated artifacts in the host OS. Resolve relative Markdown links
  // against the session worktree instead of Electron's process cwd.
  ipcMain.handle(IPC_CHANNELS.FS_OPEN_PATH, async (_event, filePath: string, sessionId: string) => {
    try {
      const { session, host } = await fileWorkspace(sessionId);
      const resolvedPath = resolveFilePathForSession(filePath, session.worktreePath || session.repoPath);
      if (host.kind === 'ssh' && session.sshConfig) {
        const fingerprint = createHash('sha256')
          .update(`${session.id}\0${resolvedPath}`)
          .digest('hex')
          .slice(0, 16);
        const safeSessionId = session.id.replace(/[^a-zA-Z0-9._-]/g, '_');
        const safeName = path.basename(resolvedPath).replace(/[^a-zA-Z0-9._-]/g, '_') || 'artifact';
        const localPath = path.join(os.tmpdir(), 'claudette-artifacts', safeSessionId, `${fingerprint}-${safeName}`);
        await sshService.downloadRemoteFile(session.id, session.sshConfig, resolvedPath, localPath);
        const error = await shell.openPath(localPath);
        return error
          ? { success: false, path: localPath, error }
          : { success: true, path: localPath };
      }
      if (host.kind !== 'local' && host.kind !== 'docker') throw new Error('Opening files is unavailable on this host.');
      const error = await shell.openPath(resolvedPath);
      return error
        ? { success: false, path: resolvedPath, error }
        : { success: true, path: resolvedPath };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle(IPC_CHANNELS.FS_WRITE_FILE, async (_event, filePath: string, content: string, sessionId: string) => {
    try {
      const { session, host } = await fileWorkspace(sessionId, 'files.write');
      const normalizedFilePath = resolveFilePathForSession(filePath, session.worktreePath || session.repoPath);
      await host.files.write(normalizedFilePath, content);
      return { success: true };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

  // Search files by content using grep
  ipcMain.handle(IPC_CHANNELS.FS_SEARCH_FILES, async (
    _event,
    sessionId: string,
    searchTerm: string,
    options?: { caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean; maxResults?: number }
  ) => {
    const { session, host } = await fileWorkspace(sessionId);
    if (!session.worktreePath || !searchTerm) return [];

    const maxResults = options?.maxResults || 200;

    const args = [
      '-rn',
      '--include=*.ts', '--include=*.tsx', '--include=*.js', '--include=*.jsx',
      '--include=*.json', '--include=*.py', '--include=*.rb', '--include=*.go',
      '--include=*.rs', '--include=*.java', '--include=*.c', '--include=*.cpp',
      '--include=*.h', '--include=*.hpp', '--include=*.cs', '--include=*.php',
      '--include=*.swift', '--include=*.kt', '--include=*.scala', '--include=*.html',
      '--include=*.css', '--include=*.scss', '--include=*.yaml', '--include=*.yml',
      '--include=*.xml', '--include=*.sql', '--include=*.sh', '--include=*.md',
      '--include=*.toml', '--include=*.vue', '--include=*.svelte',
      '--exclude-dir=node_modules', '--exclude-dir=.git', '--exclude-dir=dist',
      '--exclude-dir=build', '--exclude-dir=.next', '--exclude-dir=__pycache__',
      '--exclude-dir=.venv', '--exclude-dir=venv', '--exclude-dir=coverage',
    ];

    if (!options?.caseSensitive) args.push('-i');
    if (options?.wholeWord) args.push('-w');
    if (!options?.regex) args.push('-F');

    args.push('--', searchTerm, session.worktreePath);

    const output = await host.exec(['grep', ...args]);
    return parseGrepOutput(output, session.worktreePath, maxResults);
  });

  // Search for symbols (functions, classes, methods, etc.)
  ipcMain.handle(IPC_CHANNELS.FS_SEARCH_SYMBOLS, async (_event, sessionId: string, query: string) => {
    const { session, host } = await fileWorkspace(sessionId);
    if (!session.worktreePath || !query?.trim()) {
      return [];
    }

    const files = await host.files.list();
    const symbolResults: Array<{
      name: string;
      kind: string;
      path: string;
      relativePath: string;
      lineNumber: number;
      detail: string;
    }> = [];

    const lowerQuery = query.toLowerCase();

    // Symbol patterns for common languages
    const symbolPatterns = [
      // TypeScript/JavaScript function/const declarations
      /^(?:export\s+)?(?:async\s+)?(?:function|const|let|var)\s+(\w+)/,
      // TypeScript/JavaScript class declarations
      /^(?:export\s+)?(?:abstract\s+)?class\s+(\w+)/,
      // TypeScript interface/type declarations
      /^(?:export\s+)?(?:interface|type)\s+(\w+)/,
      // TypeScript/JavaScript method declarations (class methods)
      /^\s*(?:public|private|protected|static|async|readonly|\s)*(\w+)\s*(?:<[^>]*>)?\s*\(/,
      // Python function/class
      /^(?:async\s+)?def\s+(\w+)/,
      /^class\s+(\w+)/,
      // Go function/type
      /^func\s+(?:\([^)]+\)\s+)?(\w+)/,
      /^type\s+(\w+)/,
      // Rust function/struct/impl
      /^(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/,
      /^(?:pub\s+)?struct\s+(\w+)/,
      /^impl(?:<[^>]*>)?\s+(\w+)/,
    ];

    for (const file of files.filter((f) => f.type === 'file').slice(0, 100)) {
      try {
        const content = await host.files.read(file.path);
        const lines = content.split('\n');

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];

          for (const pattern of symbolPatterns) {
            const match = line.match(pattern);
            if (match && match[1]) {
              const symbolName = match[1];

              // Filter by query
              if (symbolName.toLowerCase().includes(lowerQuery)) {
                // Determine symbol kind
                let kind = 'symbol';
                if (/class\s/.test(line)) kind = 'class';
                else if (/interface\s/.test(line)) kind = 'interface';
                else if (/type\s/.test(line)) kind = 'type';
                else if (/(?:function|def|fn)\s/.test(line) || /^\s*(?:async\s+)?(\w+)\s*\(/.test(line)) kind = 'function';
                else if (/struct\s/.test(line)) kind = 'struct';
                else if (/const\s/.test(line)) kind = 'const';

                symbolResults.push({
                  name: symbolName,
                  kind,
                  path: file.path,
                  relativePath: file.relativePath,
                  lineNumber: i + 1,
                  detail: line.trim().substring(0, 80),
                });

                // Only include first match per line
                break;
              }
            }
          }
        }
      } catch {
        // Skip files that can't be read
      }
    }

    // Sort by relevance (exact match first, then starts with, then includes)
    symbolResults.sort((a, b) => {
      const aLower = a.name.toLowerCase();
      const bLower = b.name.toLowerCase();
      const aExact = aLower === lowerQuery;
      const bExact = bLower === lowerQuery;
      if (aExact && !bExact) return -1;
      if (!aExact && bExact) return 1;
      const aStarts = aLower.startsWith(lowerQuery);
      const bStarts = bLower.startsWith(lowerQuery);
      if (aStarts && !bStarts) return -1;
      if (!aStarts && bStarts) return 1;
      return a.name.length - b.name.length;
    });

    return symbolResults.slice(0, 30);
  });
}

// ── build-media:// — serves files referenced by markdown images in chat ──
// Remote (SSH) files are downloaded into a local cache first. Agents often
// overwrite the same output path while iterating, so cached copies expire.
const CHAT_MEDIA_TTL_MS = 60_000;
const chatMediaDownloads = new Map<string, Promise<string>>();

async function cachedRemoteMedia(sessionId: string, sshConfig: Parameters<typeof sshService.downloadRemoteFile>[1], remotePath: string): Promise<string> {
  const fingerprint = createHash('sha256').update(`${sessionId}\0${remotePath}`).digest('hex').slice(0, 24);
  const safeName = path.basename(remotePath).replace(/[^a-zA-Z0-9._-]/g, '_') || 'media';
  const localPath = path.join(os.tmpdir(), 'claudette-chat-media', `${fingerprint}-${safeName}`);
  const stat = await fs.stat(localPath).catch(() => null);
  if (stat && Date.now() - stat.mtimeMs < CHAT_MEDIA_TTL_MS) return localPath;
  const pending = chatMediaDownloads.get(localPath);
  if (pending) return pending;
  const download = (async () => {
    const partial = `${localPath}.${process.pid}.part`;
    try {
      await sshService.downloadRemoteFile(sessionId, sshConfig, remotePath, partial);
      await fs.rename(partial, localPath);
    } catch (error) {
      await fs.unlink(partial).catch(() => undefined);
      if (stat) return localPath; // serve the stale copy rather than nothing
      throw error;
    }
    return localPath;
  })().finally(() => chatMediaDownloads.delete(localPath));
  chatMediaDownloads.set(localPath, download);
  return download;
}

export async function resolveChatMediaFile(url: string): Promise<string | null> {
  const parsed = parseChatMediaUrl(url);
  if (!parsed?.sessionId) return null;
  const workspace = await fileWorkspace(parsed.sessionId).catch(() => null);
  if (!workspace) return null;
  const { session, host } = workspace;
  const filePath = resolveFilePathForSession(parsed.filePath, session.worktreePath || session.repoPath);
  if (!isChatMediaPath(filePath)) return null;
  if (host.kind === 'ssh' && session.sshConfig) return cachedRemoteMedia(session.id, session.sshConfig, filePath);
  return host.kind === 'local' || host.kind === 'docker' ? filePath : null;
}

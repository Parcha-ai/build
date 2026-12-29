import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { FileEntry } from '../hosts/local-files';
import { ComputerClient, ComputerError, decodeBytes, WORKSPACE } from './computer-client';

const CHUNK = 512 * 1024;
const MAX_FILE = 32 * 1024 * 1024;
const ignored = new Set(['.git', 'node_modules', '.next', '__pycache__', '.venv', 'venv', 'coverage', '.cache']);
type Stat = { type: 'file' | 'dir' | 'symlink' | 'other'; mode: number; size: number; mtimeMs: number };
type Page = { entries: Array<Stat & { path: string }>; truncated: boolean };
type Chunk = { data: string; size: number; eof: boolean };

function workspacePath(input: string) {
  const relative = input.startsWith(WORKSPACE + '/') ? input.slice(WORKSPACE.length + 1) : input;
  if (/[\\\0]/.test(relative) || relative.split('/').some(part => !part || part === '..' || part === '.')) {
    throw new Error('Invalid path outside the sandbox workspace.');
  }
  return WORKSPACE + '/' + relative;
}

export class ComputerFiles {
  constructor(private readonly client: ComputerClient) {}

  async list(): Promise<FileEntry[]> {
    await this.client.ready('files');
    const files = new Map<string, FileEntry>();
    const pending = [WORKSPACE];
    for (const path of pending) {
      const cursors = new Set<string>();
      let offset = 0;
      for (;;) {
        const page = await this.client.call<Page>('files.list', { path, depth: 16, offset });
        if (!Array.isArray(page.entries) || typeof page.truncated !== 'boolean' || (page.truncated && !page.entries.length)) {
          throw new Error('Invalid sandbox file listing.');
        }
        for (const entry of page.entries) {
          if (entry.type !== 'dir' && entry.type !== 'file') continue;
          const absolute = workspacePath(entry.path);
          if (!absolute.startsWith(path + '/')) throw new Error('Unexpected sandbox file path.');
          const relativePath = absolute.slice(WORKSPACE.length + 1);
          if (relativePath.split('/').some(part => ignored.has(part))) continue;
          const name = posix.basename(absolute);
          const folder = entry.type === 'dir';
          if (folder && absolute.slice(path.length + 1).split('/').length === 16 && !files.has(absolute)) pending.push(absolute);
          files.set(absolute, { name, path: absolute, relativePath, type: folder ? 'folder' : 'file',
            extension: folder ? undefined : posix.extname(name).toLowerCase() });
        }
        if (!page.truncated) break;
        const cursor = page.entries[page.entries.length - 1].path;
        if (cursors.has(cursor)) throw new Error('Sandbox file listing stopped advancing.');
        cursors.add(cursor);
        offset += page.entries.length;
      }
    }
    return [...files.values()];
  }

  // The daemon follows links in intermediate directories. Inspect each component
  // without following the last link, including when a path was typed by hand.
  private async inspect(path: string, create: boolean): Promise<Stat | undefined> {
    const parts = path.slice(WORKSPACE.length + 1).split('/');
    let current = WORKSPACE;
    for (const part of parts) {
      current += '/' + part;
      let stat: Stat;
      try {
        stat = await this.client.call<Stat>('files.stat', { path: current, follow: false });
      } catch (error) {
        if (create && error instanceof ComputerError && error.code === 'not_found') return;
        throw error;
      }
      if (stat.type !== (current === path ? 'file' : 'dir')) throw new Error('Sandbox paths cannot cross links or special files.');
      if (current === path) return stat;
    }
  }

  async read(input: string): Promise<string> {
    const path = workspacePath(input);
    await this.client.ready('files');
    const stat = await this.inspect(path, false);
    if (!stat || !Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > MAX_FILE) throw new Error('Cannot open this sandbox file. The editor limit is 32 MiB.');
    const chunks: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const page = await this.client.call<Chunk>('files.read', { path, offset, length: CHUNK });
      const bytes = decodeBytes(page.data);
      offset += bytes.length;
      if (page.size !== stat.size || offset > stat.size || bytes.length > CHUNK || (!page.eof && !bytes.length)
          || page.eof !== (offset === stat.size)) throw new Error('Incomplete or changed sandbox file. Reopen it.');
      chunks.push(bytes);
      if (page.eof) break;
    }
    if (chunks.length > 1) {
      const after = await this.inspect(path, false);
      if (after?.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error('Sandbox file changed during read. Reopen it.');
    }
    const data = Buffer.concat(chunks);
    const ext = posix.extname(path).slice(1).toLowerCase();
    if (/^(png|jpe?g|gif|svg|webp|ico|bmp)$/.test(ext)) {
      return 'data:image/' + (ext === 'svg' ? 'svg+xml' : ext === 'jpg' ? 'jpeg' : ext) + ';base64,' + data.toString('base64');
    }
    return data.toString('utf8');
  }

  async write(input: string, content: string): Promise<void> {
    const path = workspacePath(input);
    if (typeof content !== 'string' || Buffer.byteLength(content) > MAX_FILE) throw new Error('Expected text up to 32 MiB.');
    await this.client.ready('files');
    const existing = await this.inspect(path, true);
    const temp = posix.dirname(path) + '/.build-' + randomUUID();
    const bytes = Buffer.from(content);
    try {
      // A failed or interrupted chunk must never truncate the editor's target.
      for (let offset = 0; offset < bytes.length || offset === 0; offset += CHUNK) {
        const chunk = bytes.subarray(offset, offset + CHUNK);
        const last = offset + chunk.length === bytes.length;
        const result = await this.client.call<{ size: number }>('files.write', {
          path: temp, data: chunk.toString('base64'), parents: true, offset: offset || undefined,
          mode: last ? (existing ? existing.mode & 0o777 : 0o644) : 0o600,
        });
        if (result.size !== offset + chunk.length) throw new Error('Incomplete sandbox write.');
      }
      await this.client.call('files.move', { from: temp, to: path, overwrite: !!existing });
    } catch (error) {
      await this.client.call('files.remove', { path: temp }).catch(() => undefined);
      throw error;
    }
  }
}

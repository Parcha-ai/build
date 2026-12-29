import * as path from 'path';
import * as fs from 'fs/promises';

export interface FileEntry {
  name: string;
  path: string;
  relativePath: string;
  type: 'file' | 'folder';
  extension?: string;
}

// Directories to skip when listing files
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '__pycache__',
  '.pytest_cache',
  'dist',
  'build',
  '.venv',
  'venv',
  '.idea',
  '.vscode',
  'coverage',
  '.cache',
  '.turbo',
]);

export async function listFilesRecursive(
  dirPath: string,
  basePath: string,
  maxDepth = 30,  // Deep traversal for complex project structures
  currentDepth = 0
): Promise<FileEntry[]> {
  if (currentDepth >= maxDepth) return [];

  const entries: FileEntry[] = [];

  try {
    const items = await fs.readdir(dirPath, { withFileTypes: true });

    for (const item of items) {
      // Skip ignored directories
      if (item.isDirectory() && IGNORED_DIRS.has(item.name)) continue;
      // Skip hidden files (except .env files which are often referenced)
      if (item.name.startsWith('.') && !item.name.startsWith('.env')) continue;

      const fullPath = path.join(dirPath, item.name);
      const relativePath = path.relative(basePath, fullPath);

      if (item.isDirectory()) {
        entries.push({
          name: item.name,
          path: fullPath,
          relativePath,
          type: 'folder',
        });

        // Recurse into subdirectories
        const subEntries = await listFilesRecursive(fullPath, basePath, maxDepth, currentDepth + 1);
        entries.push(...subEntries);
      } else if (item.isFile()) {
        const ext = path.extname(item.name).toLowerCase();
        // Include all files - no filtering
        entries.push({
          name: item.name,
          path: fullPath,
          relativePath,
          type: 'file',
          extension: ext,
        });
      }
    }
  } catch (error) {
    console.error(`Error listing directory ${dirPath}:`, error);
  }

  return entries;
}

export async function readLocalFile(filePath: string): Promise<string> {
  if (!/\.(png|jpe?g|gif|svg|webp|ico|bmp)$/i.test(filePath)) return fs.readFile(filePath, 'utf-8');
  const buffer = await fs.readFile(filePath);
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const mime = ext === 'svg' ? 'svg+xml' : ext === 'jpg' ? 'jpeg' : ext;
  return `data:image/${mime};base64,${buffer.toString('base64')}`;
}

export async function writeLocalFile(root: string, filePath: string, content: string): Promise<void> {
  const resolved = path.resolve(filePath);
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Path is outside the session worktree');
  }
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, content, 'utf-8');
}

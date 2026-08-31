import * as fs from 'fs/promises';
import { createHash } from 'crypto';
import * as os from 'os';
import * as path from 'path';

export const MCP_REMOTE_PACKAGE_VERSION = '0.1.38';
export const MCP_REMOTE_PACKAGE = `mcp-remote@${MCP_REMOTE_PACKAGE_VERSION}`;
// mcp-remote 0.1.38 still stores auth under its 0.1.37 runtime directory.
export const MCP_REMOTE_AUTH_DIR_NAME = 'mcp-remote-0.1.37';

const exists = (target: string) => fs.access(target).then(() => true, () => false);

export async function hasCompletedMcpRemoteAuth(
  remoteUrl: string,
  authRoot = path.join(os.homedir(), '.mcp-auth'),
): Promise<boolean> {
  const prefix = createHash('md5').update(remoteUrl).digest('hex');
  const authDir = path.join(authRoot, MCP_REMOTE_AUTH_DIR_NAME);
  try {
    const [tokens, clientInfo] = await Promise.all([
      fs.readFile(path.join(authDir, `${prefix}_tokens.json`), 'utf8').then(JSON.parse),
      fs.readFile(path.join(authDir, `${prefix}_client_info.json`), 'utf8').then(JSON.parse),
    ]);
    return Boolean(
      tokens && typeof tokens.access_token === 'string' && tokens.access_token
      && clientInfo && typeof clientInfo.client_id === 'string' && clientInfo.client_id,
    );
  } catch {
    return false;
  }
}

/** Copy completed OAuth records into the directory used by the pinned runtime. */
export async function ensurePinnedMcpRemoteAuthDirectory(
  authRoot = path.join(os.homedir(), '.mcp-auth'),
): Promise<{ authDir: string; migratedFiles: number }> {
  const authDir = path.join(authRoot, MCP_REMOTE_AUTH_DIR_NAME);
  await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
  const versions = (await fs.readdir(authRoot, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && /^mcp-remote-\d/.test(entry.name) && entry.name !== MCP_REMOTE_AUTH_DIR_NAME)
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));

  let migratedFiles = 0;
  const visited = new Set<string>();
  for (const version of versions) {
    const sourceDir = path.join(authRoot, version);
    const files = await fs.readdir(sourceDir, { withFileTypes: true }).catch(() => []);
    for (const entry of files) {
      if (!entry.isFile() || !/^[0-9a-f]{32}_tokens\.json$/.test(entry.name)) continue;
      const prefix = entry.name.slice(0, -'tokens.json'.length);
      if (visited.has(prefix)) continue;
      visited.add(prefix);
      for (const suffix of ['tokens.json', 'client_info.json', 'scopes.json']) {
        const fileName = `${prefix}${suffix}`;
        const source = path.join(sourceDir, fileName);
        const destination = path.join(authDir, fileName);
        if (!(await exists(source)) || await exists(destination)) continue;
        await fs.copyFile(source, destination);
        await fs.chmod(destination, 0o600).catch(() => undefined);
        migratedFiles += 1;
      }
    }
  }
  return { authDir, migratedFiles };
}

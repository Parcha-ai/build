/**
 * First launch of AgentRun Build: copy the previous app's data into this
 * app's folder. AgentRun Desktop (this app's earlier name) wins over Build
 * when both exist, since it holds the newer chats.
 *
 * Runs when this module is imported, and index.ts imports it first. Several
 * services open their electron-store as soon as they are imported; if the copy
 * waited for app 'ready' they would start from empty stores and later write
 * those over the copied files.
 */
import { app } from 'electron';

/** Earlier names of this app, newest first. */
const PREVIOUS_APP_DIRS = ['AgentRun Desktop', 'Build'];

export function migrateFromBuild(): void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require('fs');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const pathModule = require('path');
  const newDir = app.getPath('userData');
  const marker = pathModule.join(newDir, '.migrated-from-build');
  if (process.env.GREP_DEV_USER_DATA || fs.existsSync(marker)) return;
  const oldDir = PREVIOUS_APP_DIRS
    .map((name) => pathModule.join(pathModule.dirname(newDir), name))
    .find((dir: string) => dir !== newDir && fs.existsSync(pathModule.join(dir, 'claudette-sessions.json')));
  if (!oldDir) return;
  console.log('[Migration] Copying data from', oldDir, '→', newDir);
  fs.mkdirSync(newDir, { recursive: true });
  for (const entry of fs.readdirSync(oldDir)) {
    // Every store (claudette-*.json, build-*.json, …), skipping backups and logs.
    if (!/\.json$/.test(entry) || entry === 'Preferences') continue;
    try {
      fs.copyFileSync(pathModule.join(oldDir, entry), pathModule.join(newDir, entry));
    } catch (err) {
      console.error(`[Migration] Failed to copy ${entry}:`, err);
    }
  }
  for (const dir of ['sessions', 'claudette-message-cache', 'Local Storage', 'Extensions']) {
    const src = pathModule.join(oldDir, dir);
    const dst = pathModule.join(newDir, dir);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    try {
      fs.cpSync(src, dst, { recursive: true });
    } catch (err) {
      console.error(`[Migration] Failed to copy ${dir}:`, err);
    }
  }
  fs.writeFileSync(marker, `${new Date().toISOString()} from ${oldDir}`);
  // The Grep Build migration in index.ts looks beside this folder; this data is newer.
  fs.writeFileSync(pathModule.join(newDir, '.migrated-from-grep-build'), new Date().toISOString());
  console.log('[Migration] Data copied from', oldDir);
}

try {
  migrateFromBuild();
} catch (error) {
  console.error('[Migration] Copying the previous app\'s data failed:', error);
}

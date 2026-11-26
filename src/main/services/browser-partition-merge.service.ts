/**
 * One-time merge of the old per-chat browser cookie jars into the shared one.
 *
 * Until v0.5.111 every chat family had its own partition (persist:browser-<id>),
 * so a login in one chat's browser was missing in every other. All tabs now use
 * persist:browser. This copies cookies from each old partition into it, oldest
 * jar first so the most recently used login for a site wins. Old partitions are
 * left on disk untouched. localStorage / IndexedDB are not merged.
 */
import { app, session as electronSession, type Cookie } from 'electron';
import fs from 'fs';
import path from 'path';
import { SHARED_BROWSER_PARTITION } from '../../shared/utils/browser-partition';
import { cookieSetDetails } from '../../shared/utils/cookie-merge';

const MARKER = 'browser-partitions-merged.json';

export async function mergeLegacyBrowserPartitions(): Promise<void> {
  const userData = app.getPath('userData');
  const marker = path.join(userData, MARKER);
  if (fs.existsSync(marker)) return;
  const dir = path.join(userData, 'Partitions');
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((name) => name.startsWith('browser-')); } catch { /* no partitions yet */ }

  const lastUsed = (name: string): number => {
    for (const file of ['Cookies', path.join('Network', 'Cookies')]) {
      try { return fs.statSync(path.join(dir, name, file)).mtimeMs; } catch { /* try next */ }
    }
    return 0;
  };
  const ordered = names.map((name) => ({ name, at: lastUsed(name) })).filter((p) => p.at > 0).sort((a, b) => a.at - b.at);

  const shared = electronSession.fromPartition(SHARED_BROWSER_PARTITION);
  let copied = 0;
  let failed = 0;
  const now = Date.now() / 1000;
  for (const { name } of ordered) {
    let cookies: Cookie[] = [];
    try { cookies = await electronSession.fromPartition(`persist:${name}`).cookies.get({}); } catch { continue; }
    // One jar at a time keeps "newest jar wins"; within a jar, set in parallel.
    const live = cookies.filter((cookie) => !cookie.expirationDate || cookie.expirationDate >= now);
    for (let i = 0; i < live.length; i += 500) {
      const results = await Promise.allSettled(live.slice(i, i + 500).map((cookie) => shared.cookies.set(cookieSetDetails(cookie))));
      for (const result of results) { if (result.status === 'fulfilled') copied++; else failed++; }
    }
  }
  await shared.cookies.flushStore().catch(() => undefined);
  fs.writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), partitions: ordered.length, copied, failed }));
  console.log(`[Browser] Merged ${copied} cookies from ${ordered.length} per-chat browser profiles into the shared one (${failed} failed)`);
}

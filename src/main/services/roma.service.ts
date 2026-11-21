/**
 * Roma task tracker (roma.app) — Build's to-do list can live in Roma.
 *
 * Roma has no local API: everything goes through its hosted MCP server
 * (https://api.roma.app/mcp, Streamable HTTP) authorised with OAuth 2.1
 * (dynamic client registration + PKCE S256), all handled by the MCP SDK's
 * OAuthClientProvider support. The redirect is a loopback listener on
 * 127.0.0.1:<random port>/callback (RFC 8252 §7.3).
 *
 * Secrets (client registration, tokens, PKCE verifier) are encrypted with
 * Electron safeStorage in their own store and never logged. safeStorage is only
 * touched once the user connects (or connected before), because on unsigned
 * dev builds it triggers a Keychain prompt.
 *
 * Tool argument shapes come from https://roma.app/developers/tools.md (the
 * page Roma generates from its live tools/list). On every connection we also
 * call tools/list, log names + input schemas ('[Roma]') and strip arguments
 * the live schema doesn't know before calling (sanitizeToolArgs).
 */
import http from 'http';
import crypto from 'crypto';
import type { AddressInfo } from 'net';
import { app, shell } from 'electron';
// Types come from the SDK's declaration files; the runtime modules are
// required lazily below (webpack resolves them to the CJS build).
import type { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import type { StreamableHTTPClientTransport as McpTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthClientProvider, OAuthDiscoveryState } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { RomaStatus } from '../../shared/types';
import {
  normalizeRomaItem,
  normalizeRomaItems,
  normalizeRomaLists,
  pickTaskList,
  sanitizeToolArgs,
  startOfLocalDayIso,
  type JsonSchemaLike,
  type RomaList,
  type RomaTask,
} from '../../shared/utils/roma-mapping';

export const ROMA_MCP_URL = 'https://api.roma.app/mcp';
const DEFAULT_WEB_ORIGIN = 'https://roma.app';
const STORE_NAME = 'claudette-roma';
const AUTH_TIMEOUT_MS = 5 * 60 * 1000;
/** create_items / update_items above 20 entries turn into a background job. */
const INLINE_BATCH = 20;

interface RomaSecrets {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  discoveryState?: OAuthDiscoveryState;
}

interface KvStore {
  get(key: string, defaultValue?: unknown): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
}

interface ToolInfo {
  name: string;
  inputSchema?: JsonSchemaLike;
}

class RomaAuthRequiredError extends Error {
  constructor() {
    super('Roma sign-in expired. Reconnect Roma in Settings → Connections.');
    this.name = 'RomaAuthRequiredError';
  }
}

function successPage(ok: boolean, detail: string): string {
  const title = ok ? 'Connected to Roma' : 'Roma sign-in failed';
  const esc = detail.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; height:100vh; display:flex; align-items:center; justify-content:center;
         background:#0F0F0F; color:#EDEDED; font:14px/1.5 Geist, -apple-system, system-ui, sans-serif; }
  .card { padding:28px 32px; border-radius:14px; background:#171717; box-shadow: inset 0 0 0 1px rgba(255,255,255,0.08); max-width:380px; }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:8px; background:${ok ? '#3FB950' : '#F85149'}; }
  h1 { font-size:15px; font-weight:600; margin:0 0 6px; }
  p { margin:0; color:#A1A1A1; }
</style></head><body><div class="card"><h1><span class="dot"></span>${title}</h1><p>${esc}</p></div></body></html>`;
}

export class RomaService {
  private store: KvStore | null = null;
  private secretsCache: RomaSecrets | null = null;
  private client: McpClient | null = null;
  private clientPromise: Promise<McpClient> | null = null;
  private tools = new Map<string, ToolInfo>();
  private lists: RomaList[] | null = null;
  private tasksListId: string | null = null;
  private lastError: string | undefined;
  private connecting = false;
  private cancelPending: ((reason: Error) => void) | null = null;
  private onChanged: (() => void) | null = null;
  /** True only while the user is driving an interactive sign-in. */
  private interactive = false;
  private redirectUrl: string | undefined;
  private oauthState: string | undefined;

  setChangeListener(listener: () => void): void {
    this.onChanged = listener;
  }

  private emitChanged(): void {
    try { this.onChanged?.(); } catch { /* window gone */ }
  }

  // ── Persistence ─────────────────────────────────────────────────────────

  private getStore(): KvStore {
    if (!this.store) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mod = require('electron-store');
      const Store = mod.default ?? mod;
      this.store = new Store({ name: STORE_NAME }) as KvStore;
    }
    return this.store;
  }

  private hasSecretsBlob(): boolean {
    return typeof this.getStore().get('secrets') === 'string';
  }

  private readSecrets(): RomaSecrets {
    if (this.secretsCache) return this.secretsCache;
    const blob = this.getStore().get('secrets');
    if (typeof blob !== 'string' || !blob) {
      this.secretsCache = {};
      return this.secretsCache;
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { safeStorage } = require('electron');
      const plain = safeStorage.decryptString(Buffer.from(blob, 'base64'));
      this.secretsCache = JSON.parse(plain) as RomaSecrets;
    } catch (error) {
      console.warn('[Roma] Could not decrypt stored credentials:', error instanceof Error ? error.message : error);
      this.secretsCache = {};
    }
    return this.secretsCache;
  }

  private writeSecrets(update: Partial<RomaSecrets>): void {
    const next: RomaSecrets = { ...this.readSecrets(), ...update };
    for (const key of Object.keys(next) as (keyof RomaSecrets)[]) {
      if (next[key] === undefined) delete next[key];
    }
    this.secretsCache = next;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { safeStorage } = require('electron');
    if (!safeStorage.isEncryptionAvailable()) {
      // Keep it in memory for this run only; never write tokens in plain text.
      console.warn('[Roma] safeStorage unavailable — credentials kept in memory only');
      return;
    }
    const encrypted = safeStorage.encryptString(JSON.stringify(next)).toString('base64');
    this.getStore().set('secrets', encrypted);
  }

  private clearSecrets(): void {
    this.secretsCache = {};
    this.getStore().delete('secrets');
  }

  private get selectedListId(): string | null {
    const v = this.getStore().get('selectedListId');
    return typeof v === 'string' && v ? v : null;
  }

  private get webOrigin(): string {
    const v = this.getStore().get('webOrigin');
    return typeof v === 'string' && v ? v : DEFAULT_WEB_ORIGIN;
  }

  private rememberLinks(result: unknown): void {
    const links = (result as { links?: { webOrigin?: unknown } } | null)?.links;
    if (links && typeof links.webOrigin === 'string' && /^https:\/\//.test(links.webOrigin)) {
      if (links.webOrigin !== this.webOrigin) this.getStore().set('webOrigin', links.webOrigin);
    }
  }

  // ── OAuth provider (MCP SDK) ────────────────────────────────────────────

  private readonly provider: OAuthClientProvider = (() => {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    const metadata = (): OAuthClientMetadata => ({
      client_name: 'Build',
      redirect_uris: self.redirectUrl ? [self.redirectUrl] : ['http://127.0.0.1/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      // offline_access: ask for a refresh token so the connection survives token expiry.
      scope: 'offline_access',
    });
    return {
      get redirectUrl() {
        return self.redirectUrl;
      },
      get clientMetadata() {
        return metadata();
      },
      state: () => {
        self.oauthState = crypto.randomBytes(16).toString('hex');
        return self.oauthState;
      },
      clientInformation: () => self.readSecrets().clientInformation,
      saveClientInformation: (info: OAuthClientInformationMixed) => self.writeSecrets({ clientInformation: info }),
      tokens: () => self.readSecrets().tokens,
      saveTokens: (tokens: OAuthTokens) => {
        console.log(`[Roma] Tokens saved (refresh token: ${tokens.refresh_token ? 'yes' : 'no'}, expires_in: ${tokens.expires_in ?? 'n/a'})`);
        self.writeSecrets({ tokens });
      },
      redirectToAuthorization: async (authorizationUrl: URL) => {
        if (!self.interactive) {
          // A background refresh failed: never pop a browser on the user.
          throw new RomaAuthRequiredError();
        }
        console.log(`[Roma] Opening browser for sign-in at ${authorizationUrl.origin}${authorizationUrl.pathname}`);
        await shell.openExternal(authorizationUrl.toString());
      },
      saveCodeVerifier: (codeVerifier: string) => self.writeSecrets({ codeVerifier }),
      codeVerifier: () => {
        const v = self.readSecrets().codeVerifier;
        if (!v) throw new Error('No PKCE code verifier saved');
        return v;
      },
      saveDiscoveryState: (state: OAuthDiscoveryState) => self.writeSecrets({ discoveryState: state }),
      discoveryState: () => self.readSecrets().discoveryState,
      invalidateCredentials: (scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') => {
        console.log(`[Roma] Invalidating credentials: ${scope}`);
        if (scope === 'all') self.clearSecrets();
        else if (scope === 'client') self.writeSecrets({ clientInformation: undefined });
        else if (scope === 'tokens') self.writeSecrets({ tokens: undefined });
        else if (scope === 'verifier') self.writeSecrets({ codeVerifier: undefined });
        else if (scope === 'discovery') self.writeSecrets({ discoveryState: undefined });
      },
    } as OAuthClientProvider;
  })();

  // ── Connection ──────────────────────────────────────────────────────────

  private isSignedIn(): boolean {
    if (!this.hasSecretsBlob() && !this.secretsCache?.tokens) return false;
    return !!this.readSecrets().tokens?.access_token;
  }

  private async getClient(): Promise<McpClient> {
    if (this.client) return this.client;
    if (this.clientPromise) return this.clientPromise;
    this.clientPromise = (async () => {
      if (!this.isSignedIn()) throw new RomaAuthRequiredError();
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { Client } = require('@modelcontextprotocol/sdk/client/index.js') as typeof import('@modelcontextprotocol/sdk/client/index.js');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js') as typeof import('@modelcontextprotocol/sdk/client/streamableHttp.js');
      const transport: McpTransport = new StreamableHTTPClientTransport(new URL(ROMA_MCP_URL), { authProvider: this.provider });
      const client = new Client({ name: 'Build', version: app.getVersion() }, { capabilities: {} });
      client.onclose = () => {
        if (this.client === client) this.client = null;
      };
      await client.connect(transport);
      await this.loadTools(client);
      this.client = client;
      return client;
    })();
    try {
      return await this.clientPromise;
    } catch (error) {
      this.handleError(error);
      throw error;
    } finally {
      this.clientPromise = null;
    }
  }

  private async loadTools(client: McpClient): Promise<void> {
    const result = await client.listTools();
    this.tools.clear();
    for (const tool of result.tools) {
      this.tools.set(tool.name, { name: tool.name, inputSchema: tool.inputSchema as JsonSchemaLike });
    }
    console.log(`[Roma] tools/list → ${result.tools.length} tools: ${result.tools.map((t) => t.name).join(', ')}`);
    for (const name of ['get_context', 'list_lists', 'list_items', 'create_items', 'update_items', 'delete_items']) {
      const tool = this.tools.get(name);
      console.log(`[Roma] ${name} inputSchema: ${tool ? JSON.stringify(tool.inputSchema) : '(not offered)'}`);
    }
  }

  private handleError(error: unknown): void {
    const name = (error as { name?: string })?.name;
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof RomaAuthRequiredError || name === 'UnauthorizedError' || /invalid_grant|unauthori[sz]ed/i.test(message)) {
      this.lastError = new RomaAuthRequiredError().message;
      this.client = null;
    } else {
      this.lastError = message;
    }
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const client = await this.getClient();
    const tool = this.tools.get(name);
    if (this.tools.size > 0 && !tool) throw new Error(`Roma doesn't offer the ${name} tool`);
    const checked = sanitizeToolArgs(tool?.inputSchema, args);
    if (checked.dropped.length) console.warn(`[Roma] ${name}: dropped args not in live schema: ${checked.dropped.join(', ')}`);
    if (checked.missing.length) console.warn(`[Roma] ${name}: live schema requires missing args: ${checked.missing.join(', ')}`);
    try {
      const result = await client.callTool({ name, arguments: checked.args });
      const text = Array.isArray(result.content)
        ? (result.content as { type: string; text?: string }[]).filter((c) => c.type === 'text').map((c) => c.text || '').join('\n')
        : '';
      if (result.isError) throw new Error(text || `Roma ${name} failed`);
      let structured = result.structuredContent as Record<string, unknown> | undefined;
      if (!structured && text) {
        try { structured = JSON.parse(text); } catch { structured = { text }; }
      }
      this.lastError = undefined;
      this.rememberLinks(structured);
      return structured ?? {};
    } catch (error) {
      this.handleError(error);
      throw error;
    }
  }

  /** Interactive sign-in: loopback listener → browser → code → tokens → MCP. */
  async connect(): Promise<RomaStatus> {
    if (this.connecting) return this.status();
    this.connecting = true;
    this.lastError = undefined;
    this.emitChanged();
    let server: http.Server | null = null;
    let timer: NodeJS.Timeout | null = null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { auth } = require('@modelcontextprotocol/sdk/client/auth.js') as typeof import('@modelcontextprotocol/sdk/client/auth.js');

      let resolveCode: (code: string) => void = () => undefined;
      let rejectCode: (error: Error) => void = () => undefined;
      const codePromise = new Promise<string>((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
      codePromise.catch(() => undefined);

      server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (url.pathname !== '/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
          return;
        }
        const error = url.searchParams.get('error');
        const code = url.searchParams.get('code');
        const state = url.searchParams.get('state');
        const send = (ok: boolean, detail: string) => {
          res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(successPage(ok, detail));
        };
        if (error) {
          const description = url.searchParams.get('error_description') || error;
          send(false, `${description}. You can close this tab and try again from Build.`);
          rejectCode(new Error(`Roma sign-in was not completed: ${description}`));
        } else if (!code) {
          send(false, 'No authorisation code came back. You can close this tab and try again from Build.');
          rejectCode(new Error('Roma sign-in returned no code'));
        } else if (this.oauthState && state !== this.oauthState) {
          send(false, 'The sign-in response did not match this request. Try again from Build.');
          rejectCode(new Error('Roma sign-in state mismatch'));
        } else {
          send(true, 'Build can now read and update your Roma tasks. You can close this tab and go back to Build.');
          resolveCode(code);
        }
      });
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(0, '127.0.0.1', () => resolve());
      });
      const port = (server.address() as AddressInfo).port;
      this.redirectUrl = `http://127.0.0.1:${port}/callback`;
      console.log(`[Roma] Loopback OAuth listener on ${this.redirectUrl}`);

      // The loopback port changes every sign-in, so register a fresh client
      // (its redirect_uris must match) and start from clean tokens.
      this.client = null;
      this.clearSecrets();

      timer = setTimeout(() => rejectCode(new Error('Timed out waiting for the Roma sign-in (5 minutes).')), AUTH_TIMEOUT_MS);
      this.cancelPending = (reason) => rejectCode(reason);

      this.interactive = true;
      const first = await auth(this.provider, { serverUrl: ROMA_MCP_URL });
      if (first !== 'AUTHORIZED') {
        const code = await codePromise;
        const second = await auth(this.provider, { serverUrl: ROMA_MCP_URL, authorizationCode: code });
        if (second !== 'AUTHORIZED') throw new Error('Roma did not authorise Build');
      }
      this.interactive = false;
      this.writeSecrets({ codeVerifier: undefined });

      await this.getClient();
      await this.refreshMeta();
      console.log(`[Roma] Connected${this.getStore().get('account') ? ` as ${this.getStore().get('account')}` : ''}`);
    } catch (error) {
      this.handleError(error);
      if (!this.readSecrets().tokens) this.clearSecrets();
      console.warn('[Roma] Connect failed:', error instanceof Error ? error.message : error);
    } finally {
      this.interactive = false;
      this.connecting = false;
      this.cancelPending = null;
      this.oauthState = undefined;
      if (timer) clearTimeout(timer);
      server?.close();
      this.emitChanged();
    }
    return this.status();
  }

  cancelConnect(): void {
    this.cancelPending?.(new Error('Sign-in cancelled'));
  }

  async disconnect(): Promise<RomaStatus> {
    try { await this.client?.close(); } catch { /* ignore */ }
    this.client = null;
    this.tools.clear();
    this.lists = null;
    this.tasksListId = null;
    this.lastError = undefined;
    this.clearSecrets();
    const store = this.getStore();
    store.delete('account');
    store.delete('selectedListId');
    console.log('[Roma] Disconnected (credentials cleared)');
    this.emitChanged();
    return this.status();
  }

  /** Account name + lists (get_context for the person, list_lists for the lists). */
  private async refreshMeta(): Promise<void> {
    try {
      const ctx = await this.callTool('get_context', {});
      const user = (ctx.user ?? {}) as Record<string, unknown>;
      const account = [user.name, user.displayName, user.email].find((v) => typeof v === 'string' && v) as string | undefined;
      if (account) this.getStore().set('account', account);
    } catch (error) {
      console.warn('[Roma] get_context failed:', error instanceof Error ? error.message : error);
    }
    const listsResult = await this.callTool('list_lists', { suppressOptions: true });
    const { lists, tasksListId } = normalizeRomaLists(listsResult);
    this.lists = lists;
    this.tasksListId = tasksListId;
    const picked = pickTaskList(lists, tasksListId, this.selectedListId);
    if (picked) this.getStore().set('selectedListId', picked);
  }

  /** noFetch: answer from local state only (no network), for hot paths like loading the to-do list. */
  async status(opts?: { refresh?: boolean; noFetch?: boolean }): Promise<RomaStatus> {
    const connected = this.isSignedIn();
    if (connected && !this.connecting && !opts?.noFetch && (opts?.refresh || !this.lists)) {
      try { await this.refreshMeta(); } catch { /* error captured in lastError */ }
    }
    const selectedListId = connected ? this.selectedListId : null;
    const account = this.getStore().get('account');
    return {
      connected: this.isSignedIn(),
      connecting: this.connecting,
      account: typeof account === 'string' ? account : undefined,
      lists: this.lists?.filter((l) => l.isTaskList) ?? undefined,
      selectedListId,
      selectedListName: this.lists?.find((l) => l.id === selectedListId)?.name,
      webOrigin: this.webOrigin,
      error: this.lastError,
      canDelete: this.tools.size === 0 ? true : this.tools.has('delete_items'),
    };
  }

  async selectList(listId: string): Promise<RomaStatus> {
    if (this.lists && !this.lists.some((l) => l.id === listId && l.isTaskList)) {
      throw new Error('That Roma list does not keep tasks');
    }
    this.getStore().set('selectedListId', listId);
    this.emitChanged();
    return this.status();
  }

  private listArg(): Record<string, unknown> {
    const id = this.selectedListId ?? this.tasksListId;
    return { listId: id ?? 'tasks' };
  }

  // ── Tasks ───────────────────────────────────────────────────────────────

  /** Open items plus those completed since local midnight. */
  async listTasks(): Promise<RomaTask[]> {
    const base = this.listArg();
    const [open, doneToday] = await Promise.all([
      this.callTool('list_items', { ...base, limit: 200 }),
      this.callTool('list_items', { ...base, completedAfter: startOfLocalDayIso(), taskStatus: ['done'], sort: 'completed', limit: 100 }),
    ]);
    const origin = this.webOrigin;
    const all = [...normalizeRomaItems(open.items, origin), ...normalizeRomaItems(doneToday.items, origin)];
    const byId = new Map<string, RomaTask>();
    for (const task of all) byId.set(task.id, task);
    return Array.from(byId.values());
  }

  async createTasks(entries: { title: string; externalId?: string }[]): Promise<(RomaTask | null)[]> {
    const out: (RomaTask | null)[] = [];
    for (let i = 0; i < entries.length; i += INLINE_BATCH) {
      const chunk = entries.slice(i, i + INLINE_BATCH);
      const result = await this.callTool('create_items', {
        ...this.listArg(),
        items: chunk.map((e) => (e.externalId ? { title: e.title, externalId: e.externalId } : { title: e.title })),
      });
      const created = Array.isArray(result.items) ? result.items : [];
      const existing = Array.isArray(result.existing) ? result.existing : [];
      const failed = Array.isArray(result.failed) ? result.failed : [];
      if (failed.length) console.warn(`[Roma] create_items: ${failed.length} entr${failed.length === 1 ? 'y' : 'ies'} failed: ${JSON.stringify(failed).slice(0, 500)}`);
      const rows = [...created, ...existing];
      // Match rows back to entries by title (Roma answers in order, but be safe).
      const pool = normalizeRomaItems(rows, this.webOrigin);
      for (const entry of chunk) {
        const idx = pool.findIndex((t) => t.title === entry.title);
        out.push(idx >= 0 ? pool.splice(idx, 1)[0] : (pool.shift() ?? null));
      }
    }
    return out;
  }

  async createTask(title: string): Promise<RomaTask> {
    const [task] = await this.createTasks([{ title }]);
    if (!task) throw new Error('Roma did not return the new task');
    return task;
  }

  async updateTask(itemId: string, changes: { title?: string; completed?: boolean }): Promise<RomaTask | null> {
    const item: Record<string, unknown> = { itemId };
    if (typeof changes.title === 'string') item.title = changes.title;
    const args: Record<string, unknown> = { items: [item] };
    // The user ticking the box in Build is the user's own action.
    if (typeof changes.completed === 'boolean') args.taskStatus = changes.completed ? 'completed' : 'todo';
    const result = await this.callTool('update_items', args);
    const rows = Array.isArray(result.items) ? result.items : [];
    const row = rows.find((r) => normalizeRomaItem(r)?.id === itemId) ?? rows[0];
    return normalizeRomaItem(row, this.webOrigin);
  }

  /** Soft delete (Roma keeps it in its trash ~30 days). */
  async deleteTask(itemId: string): Promise<void> {
    if (this.tools.size > 0 && !this.tools.has('delete_items')) throw new Error('Roma does not support deleting items');
    const result = await this.callTool('delete_items', { itemIds: [itemId] });
    const refused = Array.isArray(result.refused) ? result.refused : [];
    if (refused.includes(itemId)) throw new Error('Roma refused to delete that item');
  }

  /** Open Roma: the Mac app when installed (yamo://), else the web app. */
  async open(url?: string): Promise<void> {
    if (url) {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || !/(^|\.)roma\.app$/.test(parsed.hostname)) throw new Error('Not a Roma link');
      await shell.openExternal(parsed.toString());
      return;
    }
    const hasApp = !!app.getApplicationNameForProtocol('yamo://');
    await shell.openExternal(hasApp ? 'yamo://' : this.webOrigin);
  }
}

export const romaService = new RomaService();

/**
 * The AgentRun servers Build knows and the credentials it holds for them.
 *
 * Server records live in their own electron-store. Credentials (the owner's
 * session cookie, or an API key) are encrypted with Electron safeStorage, so they
 * sit in the macOS Keychain's protection, never in plain settings. Passwords are
 * never stored: sign-in trades one for the server's session cookie.
 */
import { randomUUID } from 'node:crypto';
import type { AgentRunServer } from '../../../shared/types/agentrun';
import { AgentRunApiError, AgentRunClient, normalizeServerUrl, type AgentRunCredential } from './agentrun-client';
import { APP_NAME } from '../../../shared/constants/brand';

interface KeyValueStore {
  get(key: string, fallback?: unknown): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
}

interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

function loadStore(name: string): KeyValueStore {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod = require('electron-store');
  const Store = mod.default ?? mod;
  return new Store({ name }) as KeyValueStore;
}

export class AgentRunServersService {
  private serversStore: KeyValueStore | null = null;
  private secretsStore: KeyValueStore | null = null;
  /** Decrypted credentials, so safeStorage is asked once per server per launch. */
  private credentials = new Map<string, AgentRunCredential>();

  constructor(private deps: { servers?: KeyValueStore; secrets?: KeyValueStore; safeStorage?: SafeStorageLike | null } = {}) {}

  private servers(): KeyValueStore {
    this.serversStore ??= this.deps.servers ?? loadStore('build-agentrun-servers');
    return this.serversStore;
  }

  private secrets(): KeyValueStore {
    this.secretsStore ??= this.deps.secrets ?? loadStore('build-agentrun-secrets');
    return this.secretsStore;
  }

  private safeStorage(): SafeStorageLike | null {
    if (this.deps.safeStorage !== undefined) return this.deps.safeStorage;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      return require('electron').safeStorage ?? null;
    } catch {
      return null;
    }
  }

  list(): AgentRunServer[] {
    const all = this.servers().get('servers', {}) as Record<string, AgentRunServer>;
    return Object.values(all).sort((a, b) => a.addedAt.localeCompare(b.addedAt));
  }

  get(serverId: string): AgentRunServer | undefined {
    return (this.servers().get('servers', {}) as Record<string, AgentRunServer>)[serverId];
  }

  private save(server: AgentRunServer): AgentRunServer {
    const all = { ...(this.servers().get('servers', {}) as Record<string, AgentRunServer>) };
    all[server.id] = server;
    this.servers().set('servers', all);
    return server;
  }

  private storeCredential(serverId: string, credential: AgentRunCredential): void {
    const safe = this.safeStorage();
    this.credentials.set(serverId, credential);
    if (!safe?.isEncryptionAvailable()) {
      console.warn('[AgentRun] safeStorage unavailable; keeping this sign-in in memory only');
      return;
    }
    const blob = safe.encryptString(JSON.stringify(credential)).toString('base64');
    this.secrets().set(`credentials.${serverId}`, blob);
  }

  credential(serverId: string): AgentRunCredential | undefined {
    const cached = this.credentials.get(serverId);
    if (cached) return cached;
    const blob = this.secrets().get(`credentials.${serverId}`) as string | undefined;
    const safe = this.safeStorage();
    if (!blob || !safe?.isEncryptionAvailable()) return undefined;
    try {
      const credential = JSON.parse(safe.decryptString(Buffer.from(blob, 'base64'))) as AgentRunCredential;
      this.credentials.set(serverId, credential);
      return credential;
    } catch (error) {
      console.warn('[AgentRun] Could not read the saved sign-in:', error instanceof Error ? error.message : error);
      return undefined;
    }
  }

  private forgetCredential(serverId: string): void {
    this.credentials.delete(serverId);
    this.secrets().delete(`credentials.${serverId}`);
  }

  client(serverId: string): AgentRunClient {
    const server = this.get(serverId);
    if (!server) throw new Error(`That AgentRun server is no longer in ${APP_NAME}`);
    return new AgentRunClient(server.url, this.credential(serverId));
  }

  /** Probe an address and remember it. Re-adding a known address refreshes it. */
  async add(rawUrl: string, label?: string): Promise<AgentRunServer> {
    const url = normalizeServerUrl(rawUrl);
    const client = new AgentRunClient(url);
    const capabilities = await client.capabilities();
    const session = await client.authSession().catch(() => undefined);
    const existing = this.list().find((server) => server.url === url);
    return this.save({
      id: existing?.id ?? randomUUID(),
      url,
      label: label?.trim() || existing?.label || new URL(url).host,
      authKind: existing?.authKind,
      signedIn: existing?.signedIn ?? false,
      capabilities,
      passwordSet: session?.password_set,
      addedAt: existing?.addedAt ?? new Date().toISOString(),
      checkedAt: new Date().toISOString(),
    });
  }

  async signIn(serverId: string, password: string): Promise<AgentRunServer> {
    const server = this.get(serverId);
    if (!server) throw new Error(`That AgentRun server is no longer in ${APP_NAME}`);
    const client = new AgentRunClient(server.url);
    try {
      const cookie = await client.signIn(password);
      this.storeCredential(serverId, { kind: 'session', cookie });
    } catch (error) {
      if (error instanceof AgentRunApiError && error.code === 'rate_limited') {
        throw new Error(`Too many sign-in attempts. Try again in ${Math.ceil((error.retryAfterMs ?? 60_000) / 1000)} s.`);
      }
      if (error instanceof AgentRunApiError && error.status === 401) throw new Error('That is not the server’s password.');
      throw error;
    }
    return this.save({ ...server, authKind: 'session', signedIn: true, lastError: undefined, checkedAt: new Date().toISOString() });
  }

  async useApiKey(serverId: string, apiKey: string): Promise<AgentRunServer> {
    const server = this.get(serverId);
    if (!server) throw new Error(`That AgentRun server is no longer in ${APP_NAME}`);
    const token = apiKey.trim();
    const client = new AgentRunClient(server.url, { kind: 'bearer', token });
    await client.request('GET', '/agents', undefined, { query: { limit: 1 } });
    this.storeCredential(serverId, { kind: 'bearer', token });
    return this.save({ ...server, authKind: 'apiKey', signedIn: true, lastError: undefined, checkedAt: new Date().toISOString() });
  }

  async signOut(serverId: string): Promise<AgentRunServer | undefined> {
    const server = this.get(serverId);
    if (!server) return undefined;
    const credential = this.credential(serverId);
    if (credential?.kind === 'session') await new AgentRunClient(server.url, credential).signOut();
    this.forgetCredential(serverId);
    return this.save({ ...server, signedIn: false, authKind: undefined });
  }

  remove(serverId: string): void {
    this.forgetCredential(serverId);
    const all = { ...(this.servers().get('servers', {}) as Record<string, AgentRunServer>) };
    delete all[serverId];
    this.servers().set('servers', all);
  }

  /** Re-read capabilities and check the held credential still works. */
  async refresh(serverId: string): Promise<AgentRunServer> {
    const server = this.get(serverId);
    if (!server) throw new Error(`That AgentRun server is no longer in ${APP_NAME}`);
    const credential = this.credential(serverId);
    const client = new AgentRunClient(server.url, credential);
    try {
      const capabilities = await client.capabilities();
      let signedIn = false;
      if (credential) {
        try {
          await client.request('GET', '/agents', undefined, { query: { limit: 1 } });
          signedIn = true;
        } catch (error) {
          if (!(error instanceof AgentRunApiError && (error.status === 401 || error.status === 403))) throw error;
          this.forgetCredential(serverId);
        }
      }
      return this.save({ ...server, capabilities, signedIn, authKind: signedIn ? server.authKind : undefined, lastError: undefined, checkedAt: new Date().toISOString() });
    } catch (error) {
      return this.save({ ...server, lastError: error instanceof Error ? error.message : String(error), checkedAt: new Date().toISOString() });
    }
  }

  /** Called when the server refuses the credential mid-use. */
  markSignedOut(serverId: string): void {
    const server = this.get(serverId);
    this.forgetCredential(serverId);
    if (server) this.save({ ...server, signedIn: false, authKind: undefined, lastError: 'The server ended this sign-in. Sign in again.' });
  }
}

export const agentRunServersService = new AgentRunServersService();

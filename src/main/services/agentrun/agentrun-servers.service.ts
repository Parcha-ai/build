/**
 * The AgentRun servers Build knows and the credentials it holds for them.
 *
 * Server records live in their own electron-store. Credentials (the owner's
 * session cookie, or an API key) are encrypted with Electron safeStorage, so they
 * sit in the macOS Keychain's protection, never in plain settings. Passwords are
 * never stored: sign-in trades one for the server's session cookie.
 */
import { randomUUID } from 'node:crypto';
import type { AgentRunCapabilitiesSummary, AgentRunHarnessInfo, AgentRunPayer, AgentRunServer } from '../../../shared/types/agentrun';
import { AgentRunApiError, AgentRunClient, normalizeServerUrl, type AgentRunCredential } from './agentrun-client';
import { APP_NAME } from '../../../shared/constants/brand';

type Data = Record<string, unknown>;
const isData = (v: unknown): v is Data => typeof v === 'object' && v !== null && !Array.isArray(v);
const data = (v: unknown): Data => isData(v) ? v : {};
const records = (v: unknown): Data[] => Array.isArray(v) ? v.filter(isData) : [];
const asText = (v: unknown): string | undefined => typeof v === 'string' && v.trim() ? v.trim() : undefined;
const strings = (v: unknown): string[] => Array.isArray(v)
  ? [...new Set(v.filter((s): s is string => typeof s === 'string' && !!s.trim()))] : [];

function readHarness(h: Data): AgentRunHarnessInfo {
  const promises = data(h.promises);
  const models = strings(h.models);
  const readyModels = strings(h.ready_models).filter((model) => models.includes(model));
  const payers: AgentRunPayer[] = [];
  // Optional extension to v2. Beta.83 does not declare a payer. Never turn its
  // promises.billing or its list of enabled providers into an account identity.
  for (const { model, box, kind, account } of records(h.payers)) {
    if (typeof model !== 'string' || typeof box !== 'string' || !readyModels.includes(model)
      || (kind !== 'plan' && kind !== 'api') || typeof account !== 'string' || !account.trim()
      || account.length > 120 || /[\p{Cc}\p{Cf}]/u.test(account)) continue;
    payers.push({ model, box, kind, account: account.trim() });
  }
  return {
    id: String(h.id), label: asText(h.label) || String(h.id),
    available: h.available === true, reason: asText(h.reason), steer: h.steer === true,
    defaultModel: asText(h.default_model), models, readyModels, payers,
    resume: asText(promises.resume), toolGate: asText(promises.tool_gate),
    effortLevels: strings(h.effort_levels),
    modelEffortLevels: Object.fromEntries(Object.entries(data(h.model_effort_levels))
      .filter(([model]) => readyModels.includes(model)).map(([model, levels]) => [model, strings(levels)])),
  };
}

/** The original chat client summary drops ready_models, per-harness controls and route evidence. */
export async function readMachineCapabilities(client: AgentRunClient): Promise<AgentRunCapabilitiesSummary> {
  const raw = await client.request<Data>('GET', '/capabilities', undefined, { timeoutMs: 15_000 });
  if (raw?.contract !== 'agentrun.v2/0') throw new Error('This address did not return AgentRun v2 capabilities.');
  const server = data(raw.server);
  const places = data(raw.places);
  const defaults = data(places.default_place);
  const models = data(raw.models);
  return {
    contract: raw.contract, backend: asText(raw.backend) || 'local',
    serverName: asText(server.name), serverVersion: asText(server.version),
    harnesses: records(raw.harnesses).filter((h) => asText(h.id)).map(readHarness),
    boxes: records(places.boxes).filter((b) => asText(b.id)).map((b) => ({
      id: String(b.id), available: b.available === true, reason: asText(b.reason),
    })),
    defaultPlace: asText(defaults.mode), defaultBox: asText(defaults.box),
    defaultModel: asText(models.default), modelsReady: models.ready === true,
  };
}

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
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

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
    this.changed();
    return server;
  }

  /** An outstanding HTTP request must never resurrect a server the user removed. */
  private current(serverId: string): AgentRunServer {
    const server = this.get(serverId);
    if (!server) throw new Error(`That AgentRun server is no longer in ${APP_NAME}`);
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
    const server = this.current(serverId);
    return new AgentRunClient(server.url, this.credential(serverId));
  }

  private async probe(url: string) {
    const client = new AgentRunClient(url);
    const capabilities = await readMachineCapabilities(client);
    const session = await client.authSession().catch(() => undefined);
    return { capabilities, passwordSet: session?.password_set, checkedAt: new Date().toISOString() };
  }

  /** Probe an address and remember it. Re-adding a known address refreshes it. */
  async add(rawUrl: string, label?: string): Promise<AgentRunServer> {
    const url = normalizeServerUrl(rawUrl);
    const probe = await this.probe(url);
    const existing = this.list().find((server) => server.url === url);
    if (existing) {
      if (label?.trim()) this.save({ ...existing, label: label.trim() });
      return this.refresh(existing.id);
    }
    return this.save({
      id: randomUUID(), url, label: label?.trim() || new URL(url).host,
      signedIn: false, connectionState: 'signed-out', addedAt: new Date().toISOString(), ...probe,
    });
  }

  async update(serverId: string, rawUrl: string, label: string): Promise<AgentRunServer> {
    const current = this.current(serverId);
    const url = normalizeServerUrl(rawUrl);
    const nextLabel = label.trim() || new URL(url).host;
    if (url === current.url) return this.save({ ...current, label: nextLabel });

    // A new origin must never inherit the old cookie, cached agent ids or chat dispatch.
    // Probe before changing anything, then replace the server in one metadata write.
    const probe = await this.probe(url);
    this.current(serverId);
    if (this.list().some((server) => server.url === url)) throw new Error('That AgentRun address is already saved.');
    const replacement: AgentRunServer = {
      id: randomUUID(), url, label: nextLabel, signedIn: false, connectionState: 'signed-out',
      addedAt: new Date().toISOString(), ...probe,
    };
    const all = { ...(this.servers().get('servers', {}) as Record<string, AgentRunServer>) };
    delete all[serverId];
    all[replacement.id] = replacement;
    this.servers().set('servers', all);
    this.forgetCredential(serverId);
    this.servers().delete(`agents.${serverId}`);
    this.changed();
    return replacement;
  }

  /** A binding may be pending if the server accepted the agent but not its repo trigger. */
  agent(serverId: string, key: string): { id: string; bound: boolean } | undefined {
    return this.servers().get(`agents.${serverId}.${key}`) as { id: string; bound: boolean } | undefined;
  }

  rememberAgent(serverId: string, key: string, id: string, bound: boolean): void {
    this.current(serverId);
    this.servers().set(`agents.${serverId}.${key}`, { id, bound });
  }

  // Kept under the server's agent cache so replacing/removing the server clears consent.
  billingConfirmed(serverId: string, key: string): boolean {
    return this.servers().get(`agents.${serverId}.billing.${key}`) === true;
  }

  rememberBilling(serverId: string, key: string): void {
    this.current(serverId);
    this.servers().set(`agents.${serverId}.billing.${key}`, true);
  }

  async signIn(serverId: string, password: string): Promise<AgentRunServer> {
    const server = this.current(serverId);
    const client = new AgentRunClient(server.url);
    try {
      const cookie = await client.signIn(password);
      this.current(serverId);
      this.storeCredential(serverId, { kind: 'session', cookie });
    } catch (error) {
      if (error instanceof AgentRunApiError && error.code === 'rate_limited') {
        throw new Error(`Too many sign-in attempts. Try again in ${Math.ceil((error.retryAfterMs ?? 60_000) / 1000)} s.`);
      }
      if (error instanceof AgentRunApiError && error.status === 401) throw new Error('That is not the server’s password.');
      throw error;
    }
    return this.save({ ...this.current(serverId), connectionState: 'connected', authKind: 'session', signedIn: true, lastError: undefined, checkedAt: new Date().toISOString() });
  }

  async useApiKey(serverId: string, apiKey: string): Promise<AgentRunServer> {
    const server = this.current(serverId);
    const token = apiKey.trim();
    const client = new AgentRunClient(server.url, { kind: 'bearer', token });
    await client.request('GET', '/agents', undefined, { query: { limit: 1 } });
    this.current(serverId);
    this.storeCredential(serverId, { kind: 'bearer', token });
    return this.save({ ...this.current(serverId), connectionState: 'connected', authKind: 'apiKey', signedIn: true, lastError: undefined, checkedAt: new Date().toISOString() });
  }

  async signOut(serverId: string): Promise<AgentRunServer | undefined> {
    const server = this.get(serverId);
    if (!server) return undefined;
    const credential = this.credential(serverId);
    if (credential?.kind === 'session') await new AgentRunClient(server.url, credential).signOut();
    if (this.credential(serverId) !== credential || !this.get(serverId)) return this.get(serverId);
    this.forgetCredential(serverId);
    return this.save({ ...this.current(serverId), signedIn: false, connectionState: 'signed-out', authKind: undefined, lastError: undefined });
  }

  remove(serverId: string): void {
    this.current(serverId);
    this.forgetCredential(serverId);
    this.servers().delete(`agents.${serverId}`);
    const all = { ...(this.servers().get('servers', {}) as Record<string, AgentRunServer>) };
    delete all[serverId];
    this.servers().set('servers', all);
    this.changed();
  }

  /** Re-read capabilities and check the held credential still works. */
  async refresh(serverId: string): Promise<AgentRunServer> {
    const server = this.current(serverId);
    const credential = this.credential(serverId);
    const client = new AgentRunClient(server.url, credential);
    let capabilities = server.capabilities;
    let connectionState: AgentRunServer['connectionState'] = 'signed-out';
    let lastError: string | undefined;
    try {
      capabilities = await readMachineCapabilities(client);
      if (credential) {
        await client.request('GET', '/agents', undefined, { query: { limit: 1 } });
        connectionState = 'connected';
      }
    } catch (error) {
      if (error instanceof AgentRunApiError && error.status === 403) {
        // A permissions refusal is not proof of an expired session.
        connectionState = 'refused';
        lastError = 'AgentRun refused access (403).';
      } else if (error instanceof AgentRunApiError && error.status === 401) {
        lastError = 'Sign in to this AgentRun server.';
      } else {
        connectionState = 'unreachable';
        lastError = 'Could not reach the AgentRun server. Check the address and network.';
      }
    }
    const current = this.current(serverId);
    // Ignore a stale probe if someone signed in or out while it was in flight.
    if (credential !== this.credential(serverId)) return current;
    if (credential && connectionState === 'signed-out') this.forgetCredential(serverId);
    const signedIn = !!credential && connectionState !== 'signed-out';
    return this.save({
      ...current, capabilities, connectionState, signedIn, authKind: signedIn ? current.authKind : undefined,
      lastError, checkedAt: new Date().toISOString(),
    });
  }

  /** Called when the server refuses the credential mid-use. */
  markSignedOut(serverId: string): void {
    const server = this.get(serverId);
    this.forgetCredential(serverId);
    if (server) this.save({ ...server, signedIn: false, connectionState: 'signed-out', authKind: undefined, lastError: 'The server ended this sign-in. Sign in again.' });
  }
}

export const agentRunServersService = new AgentRunServersService();

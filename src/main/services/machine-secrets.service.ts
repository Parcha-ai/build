/**
 * Machine secrets: SSH key passphrases, kept OUT of claudette-sessions.
 *
 * - Default: in-memory only (lost on quit; the UI re-prompts).
 * - Opt-in "remember": encrypted with Electron safeStorage and written to a
 *   separate store. safeStorage is ONLY touched when the user opted in (or
 *   previously opted in), because on unsigned dev builds it triggers a
 *   Keychain prompt.
 *
 * Secrets are addressed by every key that can identify the machine: the
 * workspace machineId (when known) and the legacy 'ssh:user@host' key, so
 * sessions created before the registry still find their passphrase.
 */
import type { SSHConfig } from '../../shared/types';

const REMEMBERED_STORE_NAME = 'claudette-machine-secrets';

/** Minimal subset of Electron's safeStorage we depend on (injectable for tests). */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/** Minimal key/value store (electron-store compatible; injectable for tests). */
export interface SecretBlobStore {
  get(key: string, defaultValue?: unknown): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
}

type ConfigLike = Pick<SSHConfig, 'host' | 'username'> & Partial<Pick<SSHConfig, 'machineId' | 'port'>>;

export function legacyMachineKey(config: Pick<SSHConfig, 'host' | 'username'>): string {
  return `ssh:${config.username}@${config.host}`;
}

export function secretKeysForConfig(config: ConfigLike): string[] {
  const keys: string[] = [];
  if (config.machineId) keys.push(config.machineId);
  if (config.host && config.username) keys.push(legacyMachineKey(config));
  return keys;
}

/** Return a copy of an SSHConfig without its passphrase (safe to persist). */
export function stripPassphrase<T extends { passphrase?: string } | undefined>(config: T): T {
  if (!config || !('passphrase' in config)) return config;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { passphrase: _drop, ...rest } = config as { passphrase?: string };
  return rest as T;
}

export class MachineSecretsService {
  private memory = new Map<string, string>();
  private blobStore: SecretBlobStore | null;
  private safeStorage: SafeStorageLike | null;
  private readonly injected: boolean;

  constructor(deps?: { blobStore?: SecretBlobStore | null; safeStorage?: SafeStorageLike | null }) {
    this.injected = !!deps;
    this.blobStore = deps?.blobStore ?? null;
    this.safeStorage = deps?.safeStorage ?? null;
  }

  private getBlobStore(): SecretBlobStore | null {
    if (this.blobStore || this.injected) return this.blobStore;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mod = require('electron-store');
      const Store = mod.default ?? mod;
      this.blobStore = new Store({ name: REMEMBERED_STORE_NAME }) as SecretBlobStore;
    } catch {
      this.blobStore = null;
    }
    return this.blobStore;
  }

  private getSafeStorage(): SafeStorageLike | null {
    if (this.safeStorage || this.injected) return this.safeStorage;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { safeStorage } = require('electron');
      this.safeStorage = safeStorage ?? null;
    } catch {
      this.safeStorage = null;
    }
    return this.safeStorage;
  }

  private rememberedBlobs(): Record<string, string> {
    const store = this.getBlobStore();
    const value = store?.get('passphrases', {});
    return value && typeof value === 'object' ? { ...(value as Record<string, string>) } : {};
  }

  /** True when safeStorage can encrypt. Only call when the user is opting in. */
  canRemember(): boolean {
    try {
      return !!this.getSafeStorage()?.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  /**
   * Store a passphrase for the given keys. remember=false keeps it in memory
   * only (and forgets any previously remembered copy). remember=true also
   * writes a safeStorage blob; if encryption is unavailable it stays in memory
   * and returns false.
   */
  set(keys: string[], passphrase: string, remember: boolean): boolean {
    const uniqueKeys = Array.from(new Set(keys.filter(Boolean)));
    if (!uniqueKeys.length) return false;
    for (const key of uniqueKeys) this.memory.set(key, passphrase);

    const blobs = this.rememberedBlobs();
    const hadRemembered = uniqueKeys.some((key) => key in blobs);
    if (!remember) {
      if (hadRemembered) {
        for (const key of uniqueKeys) delete blobs[key];
        this.getBlobStore()?.set('passphrases', blobs);
      }
      return true;
    }
    const safeStorage = this.canRemember() ? this.getSafeStorage() : null;
    if (!safeStorage) return false;
    const encrypted = safeStorage.encryptString(passphrase).toString('base64');
    for (const key of uniqueKeys) blobs[key] = encrypted;
    this.getBlobStore()?.set('passphrases', blobs);
    return true;
  }

  /** Look up a passphrase by any of the keys (memory first, then remembered blobs). */
  get(keys: string[]): string | undefined {
    for (const key of keys) {
      const hit = this.memory.get(key);
      if (hit !== undefined) return hit;
    }
    // Only touch safeStorage when a remembered blob exists for this machine:
    // that means the user opted in earlier, so a Keychain prompt is expected.
    const blobs = this.rememberedBlobs();
    for (const key of keys) {
      const blob = blobs[key];
      if (!blob) continue;
      try {
        const plain = this.getSafeStorage()?.decryptString(Buffer.from(blob, 'base64'));
        if (plain !== undefined) {
          for (const k of keys) this.memory.set(k, plain);
          return plain;
        }
      } catch (error) {
        console.warn('[MachineSecrets] Failed to decrypt remembered passphrase:', error instanceof Error ? error.message : error);
      }
    }
    return undefined;
  }

  getForConfig(config: ConfigLike): string | undefined {
    return this.get(secretKeysForConfig(config));
  }

  /** Fill a missing passphrase on a runtime SSHConfig (returns a copy when filled). */
  fillPassphrase<T extends ConfigLike & { passphrase?: string }>(config: T): T {
    if (config.passphrase) return config;
    const passphrase = this.getForConfig(config);
    return passphrase ? { ...config, passphrase } : config;
  }

  /** Remember a passphrase seen on an SSHConfig at runtime (memory only). */
  captureFromConfig(config: (ConfigLike & { passphrase?: string }) | undefined): void {
    if (!config?.passphrase) return;
    for (const key of secretKeysForConfig(config)) this.memory.set(key, config.passphrase);
  }

  forget(keys: string[]): void {
    for (const key of keys) this.memory.delete(key);
    const blobs = this.rememberedBlobs();
    if (keys.some((key) => key in blobs)) {
      for (const key of keys) delete blobs[key];
      this.getBlobStore()?.set('passphrases', blobs);
    }
  }

  hasRemembered(keys: string[]): boolean {
    const blobs = this.rememberedBlobs();
    return keys.some((key) => !!blobs[key]);
  }
}

export const machineSecrets = new MachineSecretsService();

/**
 * One-time migration: move sessions.*.sshConfig.passphrase out of the
 * sessions store. Passphrases go to memory; they are also written to
 * safeStorage only if encryption is available AND the session carried an
 * explicit remember flag (no such flag existed before, so in practice this is
 * memory-only and the user is asked again after the next restart).
 * Idempotent: a second run finds nothing to move.
 */
export function migrateSessionPassphrases(
  sessionStore: { get(key: string, d?: unknown): unknown; set(key: string, v: unknown): void; flushToDisk?: () => void },
  secrets: MachineSecretsService = machineSecrets,
): { moved: number; remembered: number } {
  const sessions = (sessionStore.get('sessions', {}) || {}) as Record<string, { sshConfig?: SSHConfig & { rememberPassphrase?: boolean } } | null>;
  let moved = 0;
  let remembered = 0;
  for (const [id, session] of Object.entries(sessions)) {
    const ssh = session?.sshConfig;
    if (!ssh || typeof ssh.passphrase !== 'string') continue;
    if (ssh.passphrase) {
      const wantsRemember = ssh.rememberPassphrase === true && secrets.canRemember();
      const stored = secrets.set(secretKeysForConfig(ssh), ssh.passphrase, wantsRemember);
      if (wantsRemember && stored) remembered += 1;
    }
    const cleaned: Record<string, unknown> = { ...ssh };
    delete cleaned.passphrase;
    delete cleaned.rememberPassphrase;
    sessionStore.set(`sessions.${id}.sshConfig`, cleaned);
    moved += 1;
  }
  if (moved > 0) {
    sessionStore.flushToDisk?.();
    console.log(`[MachineSecrets] Moved ${moved} SSH passphrase(s) out of the sessions store (${remembered} remembered via safeStorage)`);
  }
  return { moved, remembered };
}

/**
 * JSON.stringify replacer that drops `passphrase` from any SSHConfig-shaped
 * object. Installed on the sessions CachedStore as a last line of defence so
 * no code path (forks, status updates, renderer round-trips) can write one.
 */
export function passphraseStrippingReplacer(this: unknown, key: string, value: unknown): unknown {
  if (key === 'passphrase' || key === 'rememberPassphrase') {
    const holder = this as Record<string, unknown> | null;
    if (holder && typeof holder === 'object' && 'host' in holder && 'username' in holder) {
      if (key === 'passphrase' && typeof value === 'string' && value) {
        machineSecrets.captureFromConfig(holder as unknown as SSHConfig);
      }
      return undefined;
    }
  }
  return value;
}

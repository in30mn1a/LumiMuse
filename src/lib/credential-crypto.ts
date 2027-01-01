import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'crypto';
import type Database from 'better-sqlite3';

export const ENCRYPTED_CREDENTIAL_PREFIX = 'enc:v1:';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96-bit random IV
const AUTH_TAG_LENGTH = 16; // 128-bit GCM authentication tag
const KEY_LENGTH = 32; // 256-bit AES key
const HKDF_SALT = Buffer.from('lumimuse:credential-encryption:salt:v1', 'utf8');
const HKDF_INFO = Buffer.from('lumimuse:credential-encryption:aes-256-gcm:v1', 'utf8');
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_DERIVED_KEY_CACHE_SIZE = 32;

const IMAGE_GEN_CREDENTIAL_FIELDS = [
  'nai_api_key',
  'nai_custom_api_key',
  'custom_api_key',
] as const;

const MEMORY_ENGINE_CREDENTIAL_FIELDS = [
  'embedding_api_key',
  'reranker_api_key',
] as const;

const derivedKeyCache = new Map<string, Buffer>();

export class CredentialEncryptionConfigError extends Error {
  constructor(message = 'Neither DATA_ENCRYPTION_KEY nor AUTH_SECRET is configured') {
    super(message);
    this.name = 'CredentialEncryptionConfigError';
  }
}

export class CredentialDecryptionError extends Error {
  constructor(message = 'Failed to decrypt stored credential') {
    super(message);
    this.name = 'CredentialDecryptionError';
  }
}

function parseKeyList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0);
}

function resolveKeyMaterials(): { primary: string | null; all: string[] } {
  const dataKeys = parseKeyList(process.env.DATA_ENCRYPTION_KEY);
  const authSecret = process.env.AUTH_SECRET?.trim() || '';
  const previousKeys = parseKeyList(process.env.DATA_ENCRYPTION_PREVIOUS_KEYS);

  let primary: string | null = null;
  const ordered: string[] = [];

  if (dataKeys.length > 0) {
    primary = dataKeys[0];
    ordered.push(...dataKeys);
  } else if (authSecret) {
    primary = authSecret;
    ordered.push(authSecret);
  }

  ordered.push(...previousKeys);

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const key of ordered) {
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(key);
    }
  }

  return { primary, all: unique };
}

function deriveAesKey(secret: string): Buffer {
  const cached = derivedKeyCache.get(secret);
  if (cached) return cached;

  const derived = Buffer.from(
    hkdfSync('sha256', Buffer.from(secret, 'utf8'), HKDF_SALT, HKDF_INFO, KEY_LENGTH),
  );
  if (derivedKeyCache.size >= MAX_DERIVED_KEY_CACHE_SIZE) {
    const oldestKey = derivedKeyCache.keys().next().value;
    if (oldestKey !== undefined) derivedKeyCache.delete(oldestKey);
  }
  derivedKeyCache.set(secret, derived);
  return derived;
}

/** Returns true if a primary encryption key (DATA_ENCRYPTION_KEY or AUTH_SECRET) is configured. */
export function hasEncryptionKeyConfigured(): boolean {
  return resolveKeyMaterials().primary !== null;
}

/** Returns all configured raw encryption key secrets (for secret redaction). */
export function getConfiguredEncryptionSecrets(): string[] {
  return resolveKeyMaterials().all;
}

export function isEncryptedCredential(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_CREDENTIAL_PREFIX);
}

/**
 * Encrypts a non-empty credential string with AES-256-GCM using a unique 96-bit random IV.
 * Empty strings are returned unchanged.
 * Fails closed with CredentialEncryptionConfigError when no encryption key is configured.
 */
export function encryptCredential(plaintext: string): string {
  if (!plaintext) return '';

  const { primary } = resolveKeyMaterials();
  if (!primary) {
    throw new CredentialEncryptionConfigError(
      'Cannot encrypt credential: neither DATA_ENCRYPTION_KEY nor AUTH_SECRET is configured.',
    );
  }

  const key = deriveAesKey(primary);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${ENCRYPTED_CREDENTIAL_PREFIX}${iv.toString('base64url')}.${authTag.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

/**
 * Decrypts an `enc:v1:` credential envelope.
 * - Empty strings return `""`.
 * - Unprefixed legacy plaintext strings are returned as-is.
 * - Any malformed, tampered, or undecryptable `enc:v1:` envelope throws CredentialDecryptionError.
 */
export function decryptCredential(stored: string): string {
  if (!stored) return '';
  if (!isEncryptedCredential(stored)) return stored;

  const payload = stored.slice(ENCRYPTED_CREDENTIAL_PREFIX.length);
  const parts = payload.split('.');
  if (parts.length !== 3) {
    throw new CredentialDecryptionError('Corrupted encrypted credential: invalid envelope format.');
  }

  const [ivB64, tagB64, cipherB64] = parts;
  if (!BASE64URL_RE.test(ivB64) || !BASE64URL_RE.test(tagB64) || !BASE64URL_RE.test(cipherB64)) {
    throw new CredentialDecryptionError('Corrupted encrypted credential: invalid base64url encoding.');
  }

  const iv = Buffer.from(ivB64, 'base64url');
  const authTag = Buffer.from(tagB64, 'base64url');
  const ciphertext = Buffer.from(cipherB64, 'base64url');

  // Verify exact component lengths and canonical base64url encoding so tampering with any byte fails closed.
  if (
    iv.length !== IV_LENGTH ||
    authTag.length !== AUTH_TAG_LENGTH ||
    ciphertext.length === 0 ||
    iv.toString('base64url') !== ivB64 ||
    authTag.toString('base64url') !== tagB64 ||
    ciphertext.toString('base64url') !== cipherB64
  ) {
    throw new CredentialDecryptionError('Corrupted encrypted credential: invalid component length or encoding.');
  }

  const { all } = resolveKeyMaterials();
  if (all.length === 0) {
    throw new CredentialDecryptionError(
      'Cannot decrypt stored credential: neither DATA_ENCRYPTION_KEY nor AUTH_SECRET is configured.',
    );
  }

  for (const secret of all) {
    try {
      const key = deriveAesKey(secret);
      const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
      // Try next configured key (rotation fallback).
    }
  }

  throw new CredentialDecryptionError(
    'Failed to decrypt stored credential: authentication tag mismatch or invalid encryption key.',
  );
}

export function encryptProviderApiKey(plaintext: string): string {
  return plaintext ? encryptCredential(plaintext) : '';
}

export function decryptProviderApiKey(raw: unknown): string {
  return typeof raw === 'string' && raw.length > 0 ? decryptCredential(raw) : '';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function transformObjectFields(
  obj: Record<string, unknown>,
  fields: readonly string[],
  transform: (value: string) => string,
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...obj };
  for (const field of fields) {
    const raw = copy[field];
    if (typeof raw === 'string') {
      copy[field] = transform(raw);
    }
  }
  return copy;
}

function transformWebSearchValue(
  obj: Record<string, unknown>,
  transform: (value: string) => string,
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...obj };
  if (isPlainObject(copy.api_keys)) {
    const transformedKeys: Record<string, unknown> = { ...copy.api_keys };
    for (const [providerId, rawKey] of Object.entries(transformedKeys)) {
      if (typeof rawKey === 'string') {
        transformedKeys[providerId] = transform(rawKey);
      }
    }
    copy.api_keys = transformedKeys;
  }
  if (typeof copy.api_key === 'string') {
    copy.api_key = transform(copy.api_key);
  }
  return copy;
}

/**
 * Encrypts credential fields within a `settings` table value before persisting to SQLite.
 * Non-credential settings keys are returned unchanged.
 */
export function encryptSettingValue(key: string, value: unknown): unknown {
  if (key === 'api_key') {
    return typeof value === 'string' ? encryptCredential(value) : value;
  }
  if (key === 'image_gen' && isPlainObject(value)) {
    return transformObjectFields(value, IMAGE_GEN_CREDENTIAL_FIELDS, encryptCredential);
  }
  if (key === 'memory_engine' && isPlainObject(value)) {
    return transformObjectFields(value, MEMORY_ENGINE_CREDENTIAL_FIELDS, encryptCredential);
  }
  if (key === 'web_search' && isPlainObject(value)) {
    return transformWebSearchValue(value, encryptCredential);
  }
  return value;
}

/**
 * Decrypts credential fields within a `settings` table value after loading from SQLite.
 * Non-credential settings keys are returned unchanged.
 */
export function decryptSettingValue(key: string, value: unknown): unknown {
  if (key === 'api_key') {
    return typeof value === 'string' ? decryptCredential(value) : value;
  }
  if (key === 'image_gen' && isPlainObject(value)) {
    return transformObjectFields(value, IMAGE_GEN_CREDENTIAL_FIELDS, decryptCredential);
  }
  if (key === 'memory_engine' && isPlainObject(value)) {
    return transformObjectFields(value, MEMORY_ENGINE_CREDENTIAL_FIELDS, decryptCredential);
  }
  if (key === 'web_search' && isPlainObject(value)) {
    return transformWebSearchValue(value, decryptCredential);
  }
  return value;
}

/**
 * Shared helper for reading an `api_providers` row with its `api_key` decrypted.
 */
export function readProviderCredentials(
  db: Database.Database,
  providerId: string,
): { api_base: string; api_key: string; model: string } | undefined {
  const row = db
    .prepare('SELECT api_base, api_key, model FROM api_providers WHERE id = ?')
    .get(providerId) as { api_base: string; api_key: string; model: string } | undefined;
  if (!row) return undefined;
  return {
    api_base: row.api_base,
    api_key: decryptProviderApiKey(row.api_key),
    model: row.model,
  };
}

function encryptOnlyPlaintext(value: string): { value: string; changed: boolean } {
  if (!value || isEncryptedCredential(value)) {
    return { value, changed: false };
  }
  return { value: encryptCredential(value), changed: true };
}

function migrateSettingRecord(key: string, rawJson: string): { nextJson: string; changed: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    parsed = rawJson;
  }

  let changed = false;
  const encryptField = (raw: string): string => {
    const result = encryptOnlyPlaintext(raw);
    if (result.changed) changed = true;
    return result.value;
  };

  let next: unknown = parsed;
  if (key === 'api_key' && typeof parsed === 'string') {
    next = encryptField(parsed);
  } else if (key === 'image_gen' && isPlainObject(parsed)) {
    next = transformObjectFields(parsed, IMAGE_GEN_CREDENTIAL_FIELDS, encryptField);
  } else if (key === 'memory_engine' && isPlainObject(parsed)) {
    next = transformObjectFields(parsed, MEMORY_ENGINE_CREDENTIAL_FIELDS, encryptField);
  } else if (key === 'web_search' && isPlainObject(parsed)) {
    next = transformWebSearchValue(parsed, encryptField);
  }

  return { nextJson: changed ? JSON.stringify(next) : rawJson, changed };
}

function hasPlaintextSettingValue(key: string, rawJson: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    parsed = rawJson;
  }

  const isPlaintext = (value: unknown): boolean =>
    typeof value === 'string' && value.length > 0 && !isEncryptedCredential(value);

  if (key === 'api_key') return isPlaintext(parsed);
  if (key === 'image_gen' && isPlainObject(parsed)) {
    return IMAGE_GEN_CREDENTIAL_FIELDS.some(field => isPlaintext(parsed[field]));
  }
  if (key === 'memory_engine' && isPlainObject(parsed)) {
    return MEMORY_ENGINE_CREDENTIAL_FIELDS.some(field => isPlaintext(parsed[field]));
  }
  if (key === 'web_search' && isPlainObject(parsed)) {
    if (isPlaintext(parsed.api_key)) return true;
    if (isPlainObject(parsed.api_keys)) {
      return Object.values(parsed.api_keys).some(isPlaintext);
    }
  }
  return false;
}

function tableExists(db: Database.Database, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { ok: number } | undefined;
  return Boolean(row?.ok);
}

export interface CredentialMigrationResult {
  providersMigrated: number;
  settingsMigrated: number;
  skippedDueToMissingKey: boolean;
}

/**
 * Idempotent one-time startup migration that encrypts all unprefixed plaintext API keys
 * in `api_providers` and `settings` inside a single SQLite transaction.
 */
export function migratePlaintextCredentials(db: Database.Database): CredentialMigrationResult {
  const hasProvidersTable = tableExists(db, 'api_providers');
  const hasSettingsTable = tableExists(db, 'settings');
  if (!hasProvidersTable && !hasSettingsTable) {
    return { providersMigrated: 0, settingsMigrated: 0, skippedDueToMissingKey: false };
  }

  const plaintextProviders = hasProvidersTable
    ? (db.prepare("SELECT id, api_key FROM api_providers WHERE api_key IS NOT NULL AND api_key != ''").all() as Array<{
      id: string;
      api_key: string;
    }>).filter(row => !isEncryptedCredential(row.api_key))
    : [];

  const credentialSettingRows = hasSettingsTable
    ? (db.prepare(
      "SELECT key, value FROM settings WHERE key IN ('api_key', 'image_gen', 'memory_engine', 'web_search')",
    ).all() as Array<{ key: string; value: string }>).filter(row => hasPlaintextSettingValue(row.key, row.value))
    : [];

  if (plaintextProviders.length === 0 && credentialSettingRows.length === 0) {
    return { providersMigrated: 0, settingsMigrated: 0, skippedDueToMissingKey: false };
  }

  if (!hasEncryptionKeyConfigured()) {
    console.error(
      '[lumimuse] ERROR: Found plaintext API keys in SQLite, but neither DATA_ENCRYPTION_KEY nor AUTH_SECRET is configured. ' +
      'Set DATA_ENCRYPTION_KEY (or AUTH_SECRET) to encrypt stored credentials at rest.',
    );
    return { providersMigrated: 0, settingsMigrated: 0, skippedDueToMissingKey: true };
  }

  let providersMigrated = 0;
  let settingsMigrated = 0;

  const runMigration = db.transaction(() => {
    if (plaintextProviders.length > 0) {
      const updateProvider = db.prepare('UPDATE api_providers SET api_key = ? WHERE id = ?');
      for (const row of plaintextProviders) {
        updateProvider.run(encryptProviderApiKey(row.api_key), row.id);
        providersMigrated += 1;
      }
    }

    if (credentialSettingRows.length > 0) {
      const updateSetting = db.prepare('UPDATE settings SET value = ? WHERE key = ?');
      for (const row of credentialSettingRows) {
        const { nextJson, changed } = migrateSettingRecord(row.key, row.value);
        if (changed) {
          updateSetting.run(nextJson, row.key);
          settingsMigrated += 1;
        }
      }
    }
  });

  runMigration();

  return { providersMigrated, settingsMigrated, skippedDueToMissingKey: false };
}

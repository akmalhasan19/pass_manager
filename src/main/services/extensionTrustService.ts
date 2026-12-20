/**
 * Browser Extension Trust & Interactive Pairing Service.
 *
 * Menyimpan daftar klien extension yang sudah dipasangkan secara interaktif
 * di `{userData}/trusted-extensions.json` (hanya public key — tidak pernah
 * private key atau kredensial), mengelola challenge discovery single-use,
 * antrean pending pairing dengan TTL, serta verifikasi identitas ECDSA P-256.
 *
 * @module services/extensionTrustService
 */

import { app } from 'electron';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, createPublicKey, randomBytes, verify as cryptoVerify } from 'node:crypto';
import { atomicWriteFile } from '../database/connection';
import { EXTENSION_PAIRING_CONFIG } from '../../shared/constants';
import type {
  ExtensionBrowserId,
  PendingExtensionPairing,
  TrustedExtensionClient,
} from '../../shared/types';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TRUST_STORE_VERSION = 1;
const TRUST_STORE_FILENAME = 'trusted-extensions.json';
const CHALLENGE_TTL_MS = 60_000;
const MAX_CHALLENGE_LENGTH = 1024;
const MAX_ORIGIN_LENGTH = 512;
const MAX_FIELD_LENGTH = 512;
const MAX_LABEL_LENGTH = EXTENSION_PAIRING_CONFIG.MAX_LABEL_LENGTH;
const MAX_TRUSTED_CLIENTS = EXTENSION_PAIRING_CONFIG.MAX_TRUSTED_CLIENTS;
const MAX_PENDING_PAIRINGS = EXTENSION_PAIRING_CONFIG.MAX_PENDING_PAIRINGS;
const PAIRING_TIMEOUT_MS = EXTENSION_PAIRING_CONFIG.PAIRING_TIMEOUT_MS;
const SAS_CODE_LENGTH = EXTENSION_PAIRING_CONFIG.SAS_CODE_LENGTH;

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_REGEX = /[\u0000-\u001f\u007f]/g;
const VALID_BROWSERS: readonly ExtensionBrowserId[] = [
  'chrome',
  'edge',
  'brave',
  'firefox',
  'other',
];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TrustStoreFile {
  version: 1;
  clients: TrustedExtensionClient[];
}

interface IssuedChallenge {
  nonce: string;
  expiresAt: number;
}

export type PendingPairingResolution =
  | { approved: true; client: TrustedExtensionClient }
  | { approved: false; reason: string; request?: PendingExtensionPairing };

interface PendingPairingRecord {
  request: PendingExtensionPairing;
  timer: ReturnType<typeof setTimeout> | null;
  waiters: Set<(resolution: PendingPairingResolution) => void>;
}

export interface CreatePendingPairingInput {
  extensionId: string;
  origin: string;
  browser: ExtensionBrowserId;
  identityPublicKey: string;
  sasCode: string;
  suggestedLabel?: string;
}

export type RevokeHook = (clientId: string, client: TrustedExtensionClient) => void;

// ---------------------------------------------------------------------------
// In-memory state
// ---------------------------------------------------------------------------

const challenges = new Map<string, IssuedChallenge>();
const pendingPairings = new Map<string, PendingPairingRecord>();
const revokeHooks = new Set<RevokeHook>();

// ---------------------------------------------------------------------------
// Path & persistence
// ---------------------------------------------------------------------------

export function getTrustedExtensionsPath(): string {
  const userDataPath = app?.getPath?.('userData') ?? join(process.cwd(), 'data');
  return join(userDataPath, TRUST_STORE_FILENAME);
}

function isNonEmptyString(value: unknown, maxLength = MAX_FIELD_LENGTH): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isBrowserId(value: unknown): value is ExtensionBrowserId {
  return typeof value === 'string' && (VALID_BROWSERS as readonly string[]).includes(value);
}

function validateStoredClient(raw: unknown): TrustedExtensionClient | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  if (!isNonEmptyString(obj.clientId, 128)) return null;
  if (!isNonEmptyString(obj.extensionId, MAX_FIELD_LENGTH)) return null;
  if (!isNonEmptyString(obj.origin, MAX_ORIGIN_LENGTH)) return null;
  if (!isNonEmptyString(obj.label, MAX_LABEL_LENGTH)) return null;
  if (!isBrowserId(obj.browser)) return null;
  if (!isNonEmptyString(obj.identityPublicKey, 4096)) return null;
  if (typeof obj.keyFingerprint !== 'string' || !/^[0-9a-f]{8}$/.test(obj.keyFingerprint)) {
    return null;
  }
  if (!isFiniteTimestamp(obj.pairedAt) || !isFiniteTimestamp(obj.lastSeenAt)) return null;

  return {
    clientId: obj.clientId.trim(),
    extensionId: obj.extensionId.trim(),
    origin: obj.origin.trim(),
    label: sanitizeExtensionLabel(obj.label),
    browser: obj.browser,
    identityPublicKey: obj.identityPublicKey.trim(),
    keyFingerprint: obj.keyFingerprint,
    pairedAt: obj.pairedAt,
    lastSeenAt: obj.lastSeenAt,
  };
}

function parseTrustStore(raw: unknown): TrustStoreFile {
  let candidate: unknown = raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.clients)) {
      candidate = obj.clients;
    } else {
      candidate = [];
    }
  }
  if (!Array.isArray(candidate)) {
    return { version: TRUST_STORE_VERSION, clients: [] };
  }
  const clients: TrustedExtensionClient[] = [];
  const seen = new Set<string>();
  for (const entry of candidate) {
    if (clients.length >= MAX_TRUSTED_CLIENTS) break;
    const client = validateStoredClient(entry);
    if (!client) continue;
    const key = `${client.extensionId.toLowerCase()}|${client.identityPublicKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    clients.push(client);
  }
  return { version: TRUST_STORE_VERSION, clients };
}

function readTrustStore(): TrustStoreFile {
  try {
    const filePath = getTrustedExtensionsPath();
    if (!existsSync(filePath)) {
      return { version: TRUST_STORE_VERSION, clients: [] };
    }
    const raw = readFileSync(filePath, 'utf-8');
    return parseTrustStore(JSON.parse(raw));
  } catch {
    return { version: TRUST_STORE_VERSION, clients: [] };
  }
}

function writeTrustStore(clients: TrustedExtensionClient[]): void {
  const capped = clients.slice(0, MAX_TRUSTED_CLIENTS);
  const payload: TrustStoreFile = {
    version: TRUST_STORE_VERSION,
    clients: capped,
  };
  const filePath = getTrustedExtensionsPath();
  atomicWriteFile(filePath, Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf-8'));
  // Defense in depth on POSIX: hanya pemilik yang boleh membaca daftar trust.
  if (process.platform !== 'win32') {
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Best-effort; filesystem bisa tidak mendukung chmod.
    }
  }
}

// ---------------------------------------------------------------------------
// Sanitization helpers
// ---------------------------------------------------------------------------

export function sanitizeExtensionLabel(label: string, fallback = 'Browser Extension'): string {
  const cleaned = String(label ?? '')
    .replace(CONTROL_CHARS_REGEX, '')
    .trim()
    .slice(0, MAX_LABEL_LENGTH);
  if (cleaned.length > 0) return cleaned;
  const fallbackClean = String(fallback ?? '')
    .replace(CONTROL_CHARS_REGEX, '')
    .trim()
    .slice(0, MAX_LABEL_LENGTH);
  return fallbackClean.length > 0 ? fallbackClean : 'Browser Extension';
}

function normalizeExtensionKey(id: string): string {
  const trimmed = id.trim().toLowerCase();
  if (trimmed.startsWith('chrome-extension://') || trimmed.startsWith('moz-extension://')) {
    return trimmed.replace(/\/+$/, '');
  }
  return `chrome-extension://${trimmed.replace(/\/+$/, '')}`;
}

function getDefaultSuggestedLabel(browser: ExtensionBrowserId): string {
  switch (browser) {
    case 'chrome':
      return 'Chrome Extension';
    case 'edge':
      return 'Edge Extension';
    case 'brave':
      return 'Brave Extension';
    case 'firefox':
      return 'Firefox Extension';
    default:
      return 'Browser Extension';
  }
}

// ---------------------------------------------------------------------------
// Discovery challenge
// ---------------------------------------------------------------------------

/**
 * Terbitkan challenge single-use 32-byte CSPRNG yang terikat pada origin
 * extension dan berlaku 60 detik.
 */
export function issueDiscoveryChallenge(origin: string): {
  challengeNonce: string;
  expiresAt: number;
} {
  if (!isNonEmptyString(origin, MAX_ORIGIN_LENGTH)) {
    throw new Error('Invalid extension origin');
  }
  const now = Date.now();
  purgeExpiredChallenges(now);
  const nonce = randomBytes(32).toString('base64');
  const expiresAt = now + CHALLENGE_TTL_MS;
  // Satu challenge aktif per origin — penggantian lama membatalkan yang lama.
  challenges.set(origin, { nonce, expiresAt });
  return { challengeNonce: nonce, expiresAt };
}

function purgeExpiredChallenges(now: number): void {
  for (const [origin, challenge] of challenges) {
    if (challenge.expiresAt <= now) {
      challenges.delete(origin);
    }
  }
}

/**
 * Konsumsi challenge untuk origin tertentu. Single-use: challenge selalu
 * dihapus saat dicocokkan (atau sudah kadaluwarsa), berhasil atau gagal.
 */
export function consumeDiscoveryChallenge(origin: string, nonce: string): boolean {
  if (
    !isNonEmptyString(origin, MAX_ORIGIN_LENGTH) ||
    !isNonEmptyString(nonce, MAX_CHALLENGE_LENGTH)
  ) {
    return false;
  }
  const now = Date.now();
  const stored = challenges.get(origin);
  if (!stored) return false;
  challenges.delete(origin);
  if (stored.expiresAt <= now) return false;
  return stored.nonce === nonce;
}

// ---------------------------------------------------------------------------
// Cryptographic identity helpers
// ---------------------------------------------------------------------------

/**
 * Verifikasi signature ECDSA P-256 (SHA-256) atas challenge nonce.
 * Mendukung signature IEEE P1363 (64 byte, format Web Crypto) maupun DER.
 */
export function verifyClientIdentitySignature(
  identityPublicKeyBase64: string,
  nonce: string,
  signatureBase64: string,
): boolean {
  try {
    if (
      !isNonEmptyString(identityPublicKeyBase64, 8192) ||
      !isNonEmptyString(nonce, MAX_CHALLENGE_LENGTH) ||
      !isNonEmptyString(signatureBase64, 4096)
    ) {
      return false;
    }

    const keyDer = Buffer.from(identityPublicKeyBase64, 'base64');
    const signature = Buffer.from(signatureBase64, 'base64');
    if (keyDer.length === 0 || signature.length === 0) return false;

    // Tolak key non-EC / kurva selain P-256.
    const spki = createPublicKey({
      key: Buffer.from(identityPublicKeyBase64, 'base64'),
      format: 'der',
      type: 'spki',
    });
    if (spki.asymmetricKeyType !== 'ec') return false;
    const curve = (spki.asymmetricKeyDetails as { namedCurve?: string } | undefined)?.namedCurve;
    if (curve && curve !== 'prime256v1' && curve !== 'P-256') return false;

    const data = Buffer.from(nonce, 'utf-8');
    // Web Crypto ECDSA menghasilkan signature raw r||s 64 byte (P1363).
    if (signature.length === 64) {
      return cryptoVerify('sha256', data, { key: spki, dsaEncoding: 'ieee-p1363' }, signature);
    }
    return cryptoVerify('sha256', data, { key: spki }, signature);
  } catch {
    return false;
  }
}

/**
 * Hitung kode SAS 6 karakter Crockford Base32 dari
 * SHA-256(identityPublicKey || hostEcdhPublicKey || challengeNonce).
 */
export function computeSasCode(
  identityPublicKey: string,
  hostEcdhPublicKey: string,
  nonce: string,
): string {
  const digest = createHash('sha256')
    .update(Buffer.from(String(identityPublicKey), 'utf-8'))
    .update(Buffer.from(String(hostEcdhPublicKey), 'utf-8'))
    .update(Buffer.from(String(nonce), 'utf-8'))
    .digest();

  // Ambil 30 bit pertama (6 karakter * 5 bit) dari 4 byte awal digest.
  const value = digest.readUInt32BE(0) >>> 2;
  let code = '';
  const remaining = value;
  for (let i = 0; i < SAS_CODE_LENGTH; i++) {
    const shift = (SAS_CODE_LENGTH - 1 - i) * 5;
    const index = (remaining >>> shift) & 0x1f;
    code += CROCKFORD_ALPHABET[index];
  }
  return code;
}

/** 8 hex char pertama SHA-256(identityPublicKey) untuk tampilan & audit. */
export function computeKeyFingerprint(identityPublicKey: string): string {
  return createHash('sha256').update(String(identityPublicKey), 'utf-8').digest('hex').slice(0, 8);
}

// ---------------------------------------------------------------------------
// Pending pairing queue
// ---------------------------------------------------------------------------

function purgeExpiredPendingPairings(now: number): void {
  for (const [pairingId, record] of pendingPairings) {
    if (record.request.expiresAt <= now) {
      settlePendingPairing(pairingId, {
        approved: false,
        reason: 'timeout',
        request: record.request,
      });
    }
  }
}

function settlePendingPairing(pairingId: string, resolution: PendingPairingResolution): void {
  const record = pendingPairings.get(pairingId);
  if (!record) return;
  pendingPairings.delete(pairingId);
  if (record.timer) {
    clearTimeout(record.timer);
    record.timer = null;
  }
  for (const waiter of record.waiters) {
    try {
      waiter(resolution);
    } catch {
      // Waiter tidak boleh mengganggu pembersihan state.
    }
  }
  record.waiters.clear();
}

export interface CreatePendingPairingResult {
  request: PendingExtensionPairing;
}

/**
 * Buat permintaan pairing baru. Melempar error bila antrean penuh
 * (`MAX_PENDING_PAIRINGS`) setelah membersihkan entri kadaluwarsa.
 */
export function createPendingPairing(input: CreatePendingPairingInput): PendingExtensionPairing {
  const now = Date.now();
  purgeExpiredPendingPairings(now);

  if (pendingPairings.size >= MAX_PENDING_PAIRINGS) {
    throw new Error('Too many pending pairing requests');
  }

  const browser: ExtensionBrowserId = isBrowserId(input.browser) ? input.browser : 'other';
  const extensionId = String(input.extensionId ?? '').trim();
  const origin = String(input.origin ?? '').trim();
  const identityPublicKey = String(input.identityPublicKey ?? '').trim();
  const sasCode = String(input.sasCode ?? '')
    .trim()
    .toUpperCase();

  if (
    !isNonEmptyString(extensionId, MAX_FIELD_LENGTH) ||
    !isNonEmptyString(origin, MAX_ORIGIN_LENGTH) ||
    !isNonEmptyString(identityPublicKey, 4096) ||
    !isNonEmptyString(sasCode, SAS_CODE_LENGTH)
  ) {
    throw new Error('Invalid pairing request');
  }

  const suggestedLabel = sanitizeExtensionLabel(
    input.suggestedLabel ?? getDefaultSuggestedLabel(browser),
    getDefaultSuggestedLabel(browser),
  );
  const pairingId = `pair_${randomBytes(12).toString('hex')}`;
  const expiresAt = now + PAIRING_TIMEOUT_MS;

  const request: PendingExtensionPairing = {
    pairingId,
    extensionId,
    origin,
    browser,
    identityPublicKey,
    keyFingerprint: computeKeyFingerprint(identityPublicKey),
    sasCode,
    suggestedLabel,
    expiresAt,
  };

  const record: PendingPairingRecord = {
    request,
    timer: null,
    waiters: new Set(),
  };

  record.timer = setTimeout(() => {
    settlePendingPairing(pairingId, {
      approved: false,
      reason: 'timeout',
      request,
    });
  }, PAIRING_TIMEOUT_MS);
  const timerWithUnref = record.timer as unknown as { unref?: () => void };
  timerWithUnref.unref?.();

  pendingPairings.set(pairingId, record);
  return request;
}

/** Daftarkan waiter untuk hasil keputusan pairing. */
export function waitForPendingPairing(pairingId: string): Promise<PendingPairingResolution> {
  return new Promise((resolve) => {
    const record = pendingPairings.get(pairingId);
    if (!record) {
      resolve({
        approved: false,
        reason: 'expired',
      });
      return;
    }
    record.waiters.add(resolve);
  });
}

export function getPendingPairing(pairingId: string): PendingExtensionPairing | null {
  purgeExpiredPendingPairings(Date.now());
  return pendingPairings.get(pairingId)?.request ?? null;
}

export function listPendingPairings(): PendingExtensionPairing[] {
  purgeExpiredPendingPairings(Date.now());
  return Array.from(pendingPairings.values()).map((record) => record.request);
}

export type ApprovePairingResult =
  | { ok: true; client: TrustedExtensionClient }
  | { ok: false; error: string };

/**
 * Setujui pending pairing: simpan klien ke trusted-extensions.json dan
 * selesaikan waiter. Mengembalikan client yang tersimpan.
 */
export function approvePendingPairing(pairingId: string, label: string): ApprovePairingResult {
  purgeExpiredPendingPairings(Date.now());
  const record = pendingPairings.get(pairingId);
  if (!record) {
    return { ok: false, error: 'Pairing request not found or expired' };
  }

  const store = readTrustStore();
  const now = Date.now();
  const existingIndex = store.clients.findIndex(
    (client) =>
      normalizeExtensionKey(client.extensionId) ===
        normalizeExtensionKey(record.request.extensionId) &&
      client.identityPublicKey === record.request.identityPublicKey,
  );

  if (existingIndex < 0 && store.clients.length >= MAX_TRUSTED_CLIENTS) {
    return { ok: false, error: 'Maximum number of trusted clients reached' };
  }

  const sanitizedLabel = sanitizeExtensionLabel(label, record.request.suggestedLabel);
  const client: TrustedExtensionClient = {
    clientId:
      existingIndex >= 0
        ? store.clients[existingIndex]!.clientId
        : `client_${randomBytes(12).toString('hex')}`,
    extensionId: record.request.extensionId,
    origin: record.request.origin,
    label: sanitizedLabel,
    browser: record.request.browser,
    identityPublicKey: record.request.identityPublicKey,
    keyFingerprint: record.request.keyFingerprint,
    pairedAt: existingIndex >= 0 ? store.clients[existingIndex]!.pairedAt : now,
    lastSeenAt: now,
  };

  if (existingIndex >= 0) {
    store.clients[existingIndex] = client;
  } else {
    store.clients.push(client);
  }

  try {
    writeTrustStore(store.clients);
  } catch {
    return { ok: false, error: 'Failed to persist trusted client' };
  }

  settlePendingPairing(pairingId, { approved: true, client });
  return { ok: true, client };
}

export type RejectPairingResult =
  | { ok: true; request: PendingExtensionPairing }
  | { ok: false; error: string };

/**
 * Tolak pending pairing. Alasan default "rejected"; alasan internal
 * lain seperti "cancelled" dipakai saat socket ditutup.
 */
export function rejectPendingPairing(pairingId: string, reason = 'rejected'): RejectPairingResult {
  const record = pendingPairings.get(pairingId);
  if (!record) {
    return { ok: false, error: 'Pairing request not found or expired' };
  }
  settlePendingPairing(pairingId, {
    approved: false,
    reason,
    request: record.request,
  });
  return { ok: true, request: record.request };
}

/** Selesaikan semua pending pairing (mis. saat server berhenti). */
export function clearPendingPairings(reason = 'cancelled'): void {
  for (const [pairingId, record] of Array.from(pendingPairings.entries())) {
    settlePendingPairing(pairingId, {
      approved: false,
      reason,
      request: record.request,
    });
  }
}

// ---------------------------------------------------------------------------
// Trusted client CRUD
// ---------------------------------------------------------------------------

export function listTrustedClients(): TrustedExtensionClient[] {
  const store = readTrustStore();
  return [...store.clients].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
}

export function findTrustedClient(
  extensionId: string,
  identityPublicKey: string,
): TrustedExtensionClient | null {
  if (
    !isNonEmptyString(extensionId, MAX_FIELD_LENGTH) ||
    !isNonEmptyString(identityPublicKey, 4096)
  ) {
    return null;
  }
  const targetKey = normalizeExtensionKey(extensionId);
  const store = readTrustStore();
  return (
    store.clients.find(
      (client) =>
        (normalizeExtensionKey(client.extensionId) === targetKey ||
          normalizeExtensionKey(client.origin) === targetKey) &&
        client.identityPublicKey === identityPublicKey,
    ) ?? null
  );
}

export function touchClientLastSeen(clientId: string): TrustedExtensionClient | null {
  if (!isNonEmptyString(clientId, 128)) return null;
  const store = readTrustStore();
  const index = store.clients.findIndex((client) => client.clientId === clientId);
  if (index < 0) return null;
  const updated: TrustedExtensionClient = {
    ...store.clients[index]!,
    lastSeenAt: Date.now(),
  };
  store.clients[index] = updated;
  try {
    writeTrustStore(store.clients);
  } catch {
    // Tetap kembalikan data di memori; persistence best-effort untuk touch.
  }
  return updated;
}

export function revokeTrustedClient(clientId: string): TrustedExtensionClient | null {
  if (!isNonEmptyString(clientId, 128)) return null;
  const store = readTrustStore();
  const index = store.clients.findIndex((client) => client.clientId === clientId);
  if (index < 0) return null;
  const [removed] = store.clients.splice(index, 1);
  if (!removed) return null;
  try {
    writeTrustStore(store.clients);
  } catch {
    // Best-effort; klien tetap dianggap dicabut di memori proses ini.
  }
  for (const hook of revokeHooks) {
    try {
      hook(removed.clientId, removed);
    } catch {
      // Hook pemutus WS tidak boleh menggagalkan revoke.
    }
  }
  return removed;
}

export function isExtensionTrusted(extensionId: string): boolean {
  if (!isNonEmptyString(extensionId, MAX_FIELD_LENGTH)) return false;
  const targetKey = normalizeExtensionKey(extensionId);
  const store = readTrustStore();
  return store.clients.some(
    (client) =>
      normalizeExtensionKey(client.extensionId) === targetKey ||
      normalizeExtensionKey(client.origin) === targetKey,
  );
}

/** Daftarkan hook untuk memutus koneksi WS aktif saat klien dicabut. */
export function onTrustedClientRevoked(hook: RevokeHook): () => void {
  revokeHooks.add(hook);
  return () => {
    revokeHooks.delete(hook);
  };
}

/** Reset state in-memory untuk test (tidak menyentuh file di disk). */
export function resetExtensionTrustInMemoryState(): void {
  challenges.clear();
  for (const [pairingId, record] of Array.from(pendingPairings.entries())) {
    settlePendingPairing(pairingId, {
      approved: false,
      reason: 'reset',
      request: record.request,
    });
  }
  pendingPairings.clear();
  revokeHooks.clear();
}

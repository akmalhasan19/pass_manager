import { createHash } from 'node:crypto';
import type {
  Item,
  HealthReport,
  InsecureUrlEntry,
  DuplicateLoginGroup,
  TwoFactorCoverageSummary,
  CustomFieldType,
  ExpirySummary,
  ExpiringCredentialEntry,
  WeakPasswordEntry,
  DormantAccountEntry,
} from '../../shared/types';
import { EXPIRY_TRACKING_CONFIG, USAGE_TRACKING_CONFIG } from '../../shared/constants';
import { normalizeHostname } from '../../shared/urlMatching';
import { evaluatePasswordStrengthDetailed } from './passwordStrengthEngine';

export interface PasswordHealthOptions {
  weakThreshold: number;
  oldDays: number;
  /** Opsional (v0.9.0): kandidat field tanggal hasil dekripsi sementara untuk deteksi kedaluwarsa. */
  customDateFields?: DecryptedExpiryFieldInput[];
  /** Opsional (v0.9.0): waktu acuan epoch ms untuk deteksi kedaluwarsa (default: sekarang). */
  nowMs?: number;
  /** Opsional (v0.16.0): ambang hari tanpa pemakaian untuk audit akun dormant. */
  dormantDays?: number;
}

/** Input kandidat field tanggal terdekripsi sementara untuk deteksi kedaluwarsa (v0.9.0 Fase 1). */
export interface DecryptedExpiryFieldInput {
  itemId: string;
  fieldLabel: string;
  value: string;
}

const DEFAULT_OPTIONS: PasswordHealthOptions = {
  weakThreshold: 12,
  oldDays: 90,
};

/**
 * Hashes a password using SHA-256 for reuse detection.
 * Used to compare passwords without exposing plaintext.
 * @param password - The plaintext password to hash
 * @returns Hex-encoded SHA-256 hash
 */
function hashPassword(password: string): string {
  return createHash('sha256').update(password).digest('hex');
}

/**
 * Evaluates a single password for weakness using the pattern-aware offline
 * strength engine (v0.13.0): length/variety, common-word + l33tspeak patterns,
 * keyboard walks, sequences/repetition, date patterns, context tokens, and
 * effective entropy.
 * @param password - The password to evaluate
 * @param context - Optional non-sensitive context (username, url)
 * @returns Object with `isWeak` flag, optional `reasonCode` and `reason` string
 */
function evaluatePasswordStrength(
  password: string,
  context?: { username?: string; url?: string },
): { isWeak: boolean; reason?: string; reasonCode?: WeakPasswordEntry['reasonCode'] } {
  const result = evaluatePasswordStrengthDetailed(password, context);
  return {
    isWeak: result.isWeak,
    reason: result.reason || undefined,
    reasonCode: result.reasonCode ?? undefined,
  };
}

/**
 * Returns true when a hostname refers to the local machine or a private
 * (RFC1918 / mDNS / LAN) network, so plain `http://` there is not flagged
 * as an insecure public URL (anti false-positive per design v0.8.0 §5.2).
 * Covers: `localhost` and `*.localhost`, `127.0.0.1`, `::1`, `0.0.0.0`,
 * `*.local`, `*.lan`, and RFC1918 ranges `10.*`, `192.168.*`,
 * `172.16.*`–`172.31.*`.
 */
export function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0') {
    return true;
  }
  if (host.endsWith('.local') || host.endsWith('.lan')) return true;

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const octets = ipv4.slice(1).map((o) => Number(o));
    if (octets.some((o) => o > 255)) return false;
    const [a, b] = octets;
    if (a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  return false;
}

/**
 * Detects items that store a password and use an explicit public `http://`
 * URL (non-local host). URLs without an explicit scheme are not flagged.
 */
export function detectInsecureUrls(
  items: Item[],
  passwords: Map<string, string>,
): InsecureUrlEntry[] {
  const results: InsecureUrlEntry[] = [];
  for (const item of items) {
    const url = item.url?.trim() ?? '';
    if (!url) continue;
    if (!passwords.get(item.id)) continue;

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:') continue;
    if (isLocalOrPrivateHost(parsed.hostname)) continue;

    results.push({ itemId: item.id, title: item.title, url });
  }
  return results;
}

/**
 * Detects duplicate login entries: same normalized host (lowercase, `www.`
 * stripped) and same trimmed lowercase username across multiple items.
 * Groups with `count > 1` are returned sorted from most to least items.
 */
export function detectDuplicateLogins(items: Item[]): DuplicateLoginGroup[] {
  const groups = new Map<
    string,
    { domain: string; username: string; items: Array<{ itemId: string; title: string }> }
  >();

  for (const item of items) {
    const rawUrl = item.url?.trim() ?? '';
    const username = (item.username ?? '').trim().toLowerCase();
    if (!rawUrl || !username) continue;

    let parsed: URL;
    try {
      parsed = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
    } catch {
      continue;
    }

    let host = normalizeHostname(parsed.hostname);
    if (host.startsWith('www.')) host = host.slice(4);
    if (!host) continue;

    const key = `${host}::${username}`;
    const existing = groups.get(key) ?? { domain: host, username, items: [] };
    existing.items.push({ itemId: item.id, title: item.title });
    groups.set(key, existing);
  }

  const results: DuplicateLoginGroup[] = [];
  for (const [key, group] of groups) {
    if (group.items.length > 1) {
      results.push({
        key,
        domain: group.domain,
        username: group.username,
        count: group.items.length,
        items: group.items,
      });
    }
  }
  results.sort((a, b) => b.count - a.count);
  return results;
}

/**
 * Computes 2FA (TOTP) coverage across login items. A login item is one that
 * has a password or a non-empty URL, so pure secure notes do not distort
 * the percentage. `favoritesWithoutTwoFactor` lists favorite login items
 * that have no TOTP configured.
 */
export function computeTwoFactorCoverage(
  items: Item[],
  passwords: Map<string, string>,
): TwoFactorCoverageSummary {
  let totalLoginItems = 0;
  let withTwoFactor = 0;
  const favoritesWithoutTwoFactor: TwoFactorCoverageSummary['favoritesWithoutTwoFactor'] = [];

  for (const item of items) {
    const hasPassword = Boolean(passwords.get(item.id));
    const hasUrl = Boolean(item.url?.trim());
    if (!hasPassword && !hasUrl) continue;

    totalLoginItems++;
    const hasTwoFactor = Boolean(item.otpSecretEncrypted || item.otp);
    if (hasTwoFactor) {
      withTwoFactor++;
    } else if (item.isFavorite) {
      favoritesWithoutTwoFactor.push({ itemId: item.id, title: item.title, url: item.url ?? '' });
    }
  }

  const withoutTwoFactor = totalLoginItems - withTwoFactor;
  return {
    totalLoginItems,
    withTwoFactor,
    withoutTwoFactor,
    coveragePercent:
      totalLoginItems === 0 ? 100 : Math.round((withTwoFactor / totalLoginItems) * 100),
    favoritesWithoutTwoFactor,
  };
}

// ---------------------------------------------------------------------------
// Credential & Secret Expiry Tracking (v0.9.0 Fase 1)
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

/** Kata kunci label non-expiry (pengecualian anti false-positive). */
const NON_EXPIRY_LABEL_KEYWORDS = [
  'birth',
  'dob',
  'lahir',
  'created',
  'dibuat',
  'issued',
  'terbit',
  'start',
  'mulai',
  'joined',
  'registered',
  'purchased',
] as const;

/** Kata kunci label expiry eksplisit. */
const EXPIRY_LABEL_KEYWORDS = [
  'expir',
  'valid thru',
  'valid until',
  'kadaluarsa',
  'kedaluwarsa',
  'berlaku',
  'renew',
  'rotation',
  'rotate',
  'due date',
] as const;

function labelIncludesAny(labelLower: string, keywords: readonly string[]): boolean {
  return keywords.some((keyword) => labelLower.includes(keyword));
}

/**
 * Klasifikasi kandidat field kedaluwarsa berdasarkan tipe & label.
 * Selalu `false` untuk `'hidden'` dan `'url'`. Field `'date'` lolos jika label
 * cocok kata kunci expiry ATAU tidak cocok kata kunci non-expiry; field
 * `'text'` hanya lolos jika label cocok kata kunci expiry eksplisit.
 */
export function isExpiryFieldCandidate(fieldType: CustomFieldType, label: string): boolean {
  if (fieldType === 'hidden' || fieldType === 'url') return false;
  const labelLower = label.toLowerCase();
  const matchesExpiry = labelIncludesAny(labelLower, EXPIRY_LABEL_KEYWORDS);
  if (fieldType === 'date') {
    return matchesExpiry || !labelIncludesAny(labelLower, NON_EXPIRY_LABEL_KEYWORDS);
  }
  // 'text': hanya label expiry eksplisit (mis. "Expiry Date" template `card` v0.8.0).
  return matchesExpiry;
}

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function toIsoDateString(year: number, month: number, day: number): string {
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

/**
 * Mem-parse nilai tanggal kedaluwarsa menjadi `{ isoDate, utcMs }` (midnight UTC).
 * Mendukung ISO `YYYY-MM-DD` (validasi kalender nyata, tahun dalam rentang
 * `MIN_VALID_YEAR..MAX_VALID_YEAR`) dan format kartu `MM/YY`, `MM-YY`,
 * `MM/YYYY`, `MM-YYYY` (dinormalisasi ke hari terakhir bulan tersebut).
 * Input kosong/format tidak dikenali → `null`.
 */
export function parseExpiryDate(rawValue: string): { isoDate: string; utcMs: number } | null {
  const value = rawValue.trim();
  if (!value) return null;

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    if (
      year < EXPIRY_TRACKING_CONFIG.MIN_VALID_YEAR ||
      year > EXPIRY_TRACKING_CONFIG.MAX_VALID_YEAR ||
      !isRealCalendarDate(year, month, day)
    ) {
      return null;
    }
    return { isoDate: toIsoDateString(year, month, day), utcMs: Date.UTC(year, month - 1, day) };
  }

  const cardMatch = /^(\d{2})[/-](\d{2}|\d{4})$/.exec(value);
  if (cardMatch) {
    const month = Number(cardMatch[1]);
    const yearPart = cardMatch[2];
    const year = yearPart.length === 2 ? 2000 + Number(yearPart) : Number(yearPart);
    if (
      month < 1 ||
      month > 12 ||
      year < EXPIRY_TRACKING_CONFIG.MIN_VALID_YEAR ||
      year > EXPIRY_TRACKING_CONFIG.MAX_VALID_YEAR
    ) {
      return null;
    }
    // Kartu berlaku hingga akhir bulan: normalisasi ke hari terakhir bulan tersebut.
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return {
      isoDate: toIsoDateString(year, month, lastDay),
      utcMs: Date.UTC(year, month - 1, lastDay),
    };
  }

  return null;
}

/** Normalisasi epoch ms ke UTC midnight. */
function toUtcMidnightMs(ms: number): number {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/**
 * Mendeteksi kredensial kedaluwarsa / segera kedaluwarsa dari kandidat field
 * tanggal terdekripsi sementara. Klasifikasi: `expired` (`daysRemaining < 0`)
 * vs `expiring_soon` (`0..soonDays`). Entries diurutkan deterministik:
 * `daysRemaining ASC`, lalu `title.localeCompare`.
 */
export function detectExpiringCredentials(
  items: Item[],
  decryptedDateFields: DecryptedExpiryFieldInput[],
  options?: { soonDays?: number; nowMs?: number },
): ExpirySummary {
  const soonDays = options?.soonDays ?? EXPIRY_TRACKING_CONFIG.SOON_THRESHOLD_DAYS;
  const todayUtcMs = toUtcMidnightMs(options?.nowMs ?? Date.now());
  const titleById = new Map<string, string>(items.map((item) => [item.id, item.title]));

  const entries: ExpiringCredentialEntry[] = [];
  for (const field of decryptedDateFields) {
    const title = titleById.get(field.itemId);
    if (title === undefined) continue;

    const parsed = parseExpiryDate(field.value);
    if (!parsed) continue;

    const daysRemaining = Math.floor((parsed.utcMs - todayUtcMs) / DAY_MS);
    if (daysRemaining > soonDays) continue;

    entries.push({
      itemId: field.itemId,
      title,
      fieldLabel: field.fieldLabel,
      expiresOn: parsed.isoDate,
      daysRemaining,
      status: daysRemaining < 0 ? 'expired' : 'expiring_soon',
    });
  }

  entries.sort((a, b) => a.daysRemaining - b.daysRemaining || a.title.localeCompare(b.title));

  return {
    expiredCount: entries.filter((entry) => entry.status === 'expired').length,
    expiringSoonCount: entries.filter((entry) => entry.status === 'expiring_soon').length,
    entries,
  };
}

/**
 * Mendeteksi akun dormant (v0.16.0): hanya item ber-password/OTP (secure note
 * murni dikecualikan). Acuan waktu = `lastUsedAt ?? createdAt`. Diurutkan dari
 * yang paling lama tidak dipakai. Tidak memengaruhi skor A–F.
 */
export function detectDormantAccounts(
  items: Item[],
  options?: { dormantDays?: number; nowMs?: number },
): DormantAccountEntry[] {
  const dormantDays = Math.max(
    1,
    options?.dormantDays ?? USAGE_TRACKING_CONFIG.DEFAULT_DORMANT_DAYS,
  );
  const nowMs = options?.nowMs ?? Date.now();
  const thresholdMs = dormantDays * DAY_MS;

  const entries: DormantAccountEntry[] = [];
  for (const item of items) {
    if (!item.passwordEncrypted && !item.otpSecretEncrypted) continue;
    const referenceTimestamp = item.lastUsedAt ?? item.createdAt;
    const ageMs = nowMs - referenceTimestamp;
    if (ageMs <= thresholdMs) continue;
    entries.push({
      itemId: item.id,
      title: item.title,
      username: item.username ?? '',
      url: item.url ?? '',
      folderId: item.folderId,
      lastUsedAt: item.lastUsedAt ?? null,
      referenceTimestamp,
      daysInactive: Math.floor(ageMs / DAY_MS),
    });
  }

  entries.sort((a, b) => b.daysInactive - a.daysInactive || a.title.localeCompare(b.title));
  return entries;
}

/**
 * Analyzes the health of all passwords in the vault.
 *
 * Checks for:
 * - **Weak passwords**: Shorter than 12 chars or fewer than 3 character types
 * - **Reused passwords**: Identical passwords used across multiple items (SHA-256 hash comparison)
 * - **Old passwords**: Password unchanged for >90 days (`passwordUpdatedAt`, falling back to `updatedAt` for legacy items)
 * - **Insecure URLs** (v0.8.0): Password items on explicit public `http://` URLs
 * - **Duplicate logins** (v0.8.0): Same normalized host + username across items
 * - **2FA coverage** (v0.8.0): Share of login items with TOTP configured
 * - **Expiring credentials** (v0.9.0): Credential & secret expiry dari custom fields tanggal terdekripsi sementara; tidak memengaruhi skor A–F
 *
 * Returns an overall score (A-F) based on the ratio of weak/reused passwords.
 * The A–F formula is intentionally unchanged by the v0.8.0 additions.
 *
 * @param items - Array of all items in the vault
 * @param passwords - Map of item ID to decrypted plaintext password
 * @param options - Optional thresholds for oldDays and scoring
 * @returns HealthReport with total counts, score, and detailed lists
 */
export function analyzeHealth(
  items: Item[],
  passwords: Map<string, string>,
  options: Partial<PasswordHealthOptions> = {},
): HealthReport {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const now = Date.now();
  const oldThresholdMs = opts.oldDays * 24 * 60 * 60 * 1000;

  const weakPasswords: HealthReport['weakPasswords'] = [];
  const reusedPasswords: HealthReport['reusedPasswords'] = [];
  const oldPasswords: HealthReport['oldPasswords'] = [];

  const passwordHashMap = new Map<string, Array<{ itemId: string; title: string }>>();
  let strongCount = 0;
  let weakCount = 0;

  for (const item of items) {
    const password = passwords.get(item.id);
    if (!password) continue;

    const hash = hashPassword(password);
    const existing = passwordHashMap.get(hash) || [];
    existing.push({ itemId: item.id, title: item.title });
    passwordHashMap.set(hash, existing);

    const strength = evaluatePasswordStrength(password, {
      username: item.username ?? undefined,
      url: item.url ?? undefined,
    });
    if (strength.isWeak) {
      weakCount++;
      weakPasswords.push({
        itemId: item.id,
        title: item.title,
        reason: strength.reason || 'Weak',
        ...(strength.reasonCode ? { reasonCode: strength.reasonCode } : {}),
      });
    } else {
      strongCount++;
    }

    // Password age is measured from the last password change, not from the
    // item's generic updatedAt — editing title/notes/tags must not make an
    // outdated password look fresh. Items created before password tracking
    // existed fall back to updatedAt.
    const ageMs = now - (item.passwordUpdatedAt ?? item.updatedAt);
    if (ageMs > oldThresholdMs) {
      const daysSinceChange = Math.floor(ageMs / (24 * 60 * 60 * 1000));
      oldPasswords.push({
        itemId: item.id,
        title: item.title,
        daysSinceChange,
      });
    }
  }

  for (const [hash, passwordItems] of passwordHashMap.entries()) {
    if (passwordItems.length > 1) {
      reusedPasswords.push({
        hash,
        count: passwordItems.length,
        items: passwordItems,
      });
    }
  }

  const total = items.length;
  const reused = reusedPasswords.reduce((sum, g) => sum + g.count, 0) - reusedPasswords.length;

  let score: HealthReport['score'] = 'A';
  const weakRatio = total > 0 ? weakCount / total : 0;
  const reusedRatio = total > 0 ? reused / total : 0;
  if (weakRatio > 0.5 || reusedRatio > 0.5) {
    score = 'F';
  } else if (weakRatio > 0.3 || reusedRatio > 0.3) {
    score = 'D';
  } else if (weakRatio > 0.15 || reusedRatio > 0.15) {
    score = 'C';
  } else if (weakRatio > 0.05 || reusedRatio > 0.05) {
    score = 'B';
  } else {
    score = 'A';
  }

  return {
    total,
    weak: weakPasswords.length,
    reused: reusedPasswords.length,
    old: oldPasswords.length,
    strong: strongCount,
    score,
    weakPasswords,
    reusedPasswords,
    oldPasswords,
    // v0.8.0 Fase 2: expanded audit (additive — skor A–F tidak berubah).
    insecureUrls: detectInsecureUrls(items, passwords),
    duplicateLogins: detectDuplicateLogins(items),
    twoFactorCoverage: computeTwoFactorCoverage(items, passwords),
    // v0.9.0 Fase 1: expiry tracking (aditif — skor A–F tidak berubah).
    expiringCredentials: detectExpiringCredentials(items, opts.customDateFields ?? [], {
      nowMs: opts.nowMs,
    }),
    // v0.16.0 Fase 1: dormant account audit (aditif — skor A–F tidak berubah).
    dormantAccounts: detectDormantAccounts(items, {
      dormantDays: opts.dormantDays,
      nowMs: opts.nowMs,
    }),
  };
}

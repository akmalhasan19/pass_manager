import { createHash } from 'node:crypto';
import type {
  Item,
  HealthReport,
  InsecureUrlEntry,
  DuplicateLoginGroup,
  TwoFactorCoverageSummary,
} from '../../shared/types';

export interface PasswordHealthOptions {
  weakThreshold: number;
  oldDays: number;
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
 * Evaluates a single password for weakness based on length,
 * character variety, and common pattern checks.
 * @param password - The password to evaluate
 * @returns Object with `isWeak` flag and optional `reason` string
 */
function evaluatePasswordStrength(password: string): { isWeak: boolean; reason?: string } {
  if (password.length < 8) {
    return { isWeak: true, reason: 'Shorter than 8 characters' };
  }
  if (password.length < 12) {
    return { isWeak: true, reason: 'Shorter than 12 characters' };
  }
  let variety = 0;
  if (/[a-z]/.test(password)) variety++;
  if (/[A-Z]/.test(password)) variety++;
  if (/\d/.test(password)) variety++;
  if (/[^a-zA-Z0-9]/.test(password)) variety++;
  if (variety < 3) {
    return { isWeak: true, reason: 'Lacks character variety' };
  }
  const common = [
    'password',
    '123456',
    'qwerty',
    'admin',
    'letmein',
    'welcome',
    'monkey',
    'dragon',
    'master',
    'passw0rd',
  ];
  const lower = password.toLowerCase();
  for (const word of common) {
    if (lower.includes(word)) {
      return { isWeak: true, reason: `Contains common pattern "${word}"` };
    }
  }
  return { isWeak: false };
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

    let host = parsed.hostname.toLowerCase();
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

    const strength = evaluatePasswordStrength(password);
    if (strength.isWeak) {
      weakCount++;
      weakPasswords.push({
        itemId: item.id,
        title: item.title,
        reason: strength.reason || 'Weak',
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
  };
}

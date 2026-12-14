/**
 * HIBP Breached Password Audit Service (opt-in, zero-knowledge k-anonymity).
 *
 * SECURITY INVARIANTS:
 * - Plaintext passwords are decrypted transiently in the main process only to
 *   compute their SHA-1 hash, and are wiped BEFORE the first network request.
 * - Only the 5-character SHA-1 prefix ever leaves the device
 *   (`GET https://api.pwnedpasswords.com/range/{PREFIX}`); suffix matching
 *   happens locally against the in-memory hash map, which is wiped afterwards.
 * - Requests run in the main process using built-in `fetch`, so the renderer
 *   CSP in `src/main/index.ts` is never loosened for this feature.
 * - `Add-Padding: true` is always sent so response sizes reveal nothing about
 *   whether a suffix matched.
 *
 * @module services/hibpService
 */

import { createHash } from 'node:crypto';
import { HIBP_CONFIG } from '../../shared/constants';
import { decryptString } from '../crypto/encryption';
import { secureClearString } from '../../shared/secureMemory';
import type { BreachCheckReport, BreachedPasswordEntry, Item } from '../../shared/types';

export interface BreachProgress {
  completed: number;
  total: number;
}

/** Minimal item shape needed for a breach check (id/title + encrypted password). */
export type BreachCheckItem = Pick<Item, 'id' | 'title' | 'passwordEncrypted'>;

/** Error code surfaced when every HIBP range request failed (e.g. offline). */
export const HIBP_NETWORK_UNAVAILABLE = 'NETWORK_UNAVAILABLE';

const SHA1_PREFIX_LENGTH = 5;
const RETRY_DELAY_MS = 250;

interface PrefixGroupEntry {
  itemId: string;
  title: string;
  suffix: string;
}

/**
 * Compute the SHA-1 prefix/suffix split for a password.
 * Returns uppercase hex: 5-char prefix + 35-char suffix.
 */
export function computeSha1PrefixSuffix(password: string): { prefix: string; suffix: string } {
  const hash = createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase();
  return {
    prefix: hash.slice(0, SHA1_PREFIX_LENGTH),
    suffix: hash.slice(SHA1_PREFIX_LENGTH),
  };
}

/**
 * Parse a HIBP range response body ("SUFFIX:COUNT" per line) into a map of
 * uppercase suffix -> breach count. Padding lines (count === 0) and malformed
 * lines are ignored.
 */
export function parseRangeResponse(body: string): Map<string, number> {
  const results = new Map<string, number>();
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const separatorIndex = line.indexOf(':');
    if (separatorIndex <= 0) continue;
    const suffix = line.slice(0, separatorIndex).trim().toUpperCase();
    const count = Number.parseInt(line.slice(separatorIndex + 1).trim(), 10);
    if (!suffix || !Number.isFinite(count) || count <= 0) continue;
    results.set(suffix, count);
  }
  return results;
}

function createAbortError(): Error {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(createAbortError());
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Fetch one HIBP range partition by its 5-char SHA-1 prefix and parse it.
 *
 * Retries exactly once on HTTP 429/503 (rate limited / unavailable). Each
 * attempt is bounded by `HIBP_CONFIG.REQUEST_TIMEOUT_MS` and by the caller's
 * optional AbortSignal. Network errors, timeouts and non-retryable HTTP
 * statuses throw.
 */
export async function fetchRangeByPrefix(
  prefix: string,
  signal?: AbortSignal,
): Promise<Map<string, number>> {
  const normalizedPrefix = prefix.toUpperCase();
  if (!/^[0-9A-F]{5}$/.test(normalizedPrefix)) {
    throw new Error('HIBP prefix must be exactly 5 uppercase hex characters.');
  }
  if (signal?.aborted) {
    throw createAbortError();
  }

  const url = `${HIBP_CONFIG.API_BASE_URL}${normalizedPrefix}`;

  for (let attempt = 0; attempt <= 1; attempt++) {
    const controller = new AbortController();
    const timeoutTimer = setTimeout(() => controller.abort(), HIBP_CONFIG.REQUEST_TIMEOUT_MS);
    const forwardAbort = () => controller.abort();
    signal?.addEventListener('abort', forwardAbort, { once: true });

    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          'Add-Padding': 'true',
          'User-Agent': HIBP_CONFIG.USER_AGENT,
        },
        signal: controller.signal,
      });

      if (response.status === 429 || response.status === 503) {
        // Best-effort release of the response body before retrying/failing.
        try {
          await response.body?.cancel();
        } catch {
          // Body already consumed or unavailable in tests — nothing to release.
        }
        if (attempt === 0) {
          await delayWithSignal(RETRY_DELAY_MS, signal);
          continue;
        }
        throw new Error(`HIBP request failed with status ${response.status}`);
      }

      if (!response.ok) {
        throw new Error(`HIBP request failed with status ${response.status}`);
      }

      const body = await response.text();
      return parseRangeResponse(body);
    } finally {
      clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', forwardAbort);
    }
  }

  // Unreachable: the loop either returns or throws. Kept for the TS checker.
  throw new Error('HIBP request failed');
}

/**
 * Check every password in the vault against the HIBP pwned-passwords range API.
 *
 * Flow (security-critical ordering):
 *  1. Decrypt each password transiently, hash it (SHA-1), and wipe the
 *     plaintext immediately — ALL passwords are hashed and wiped before the
 *     first network request is made.
 *  2. Group items by 5-char prefix so duplicate prefixes (reused passwords or
 *     prefix collisions) produce exactly one network request.
 *  3. Query each unique prefix with a concurrency pool of at most
 *     `HIBP_CONFIG.MAX_CONCURRENCY`, reporting progress after each prefix.
 *  4. Match suffixes locally, then wipe the hash map.
 *
 * Throws an `AbortError` when `signal` aborts, and an error whose message is
 * `NETWORK_UNAVAILABLE` when every prefix request failed (offline). Partial
 * failures are reported via `failedCount` in the returned report.
 */
export async function checkVaultBreaches(
  items: BreachCheckItem[],
  masterKey: Buffer,
  onProgress?: (progress: BreachProgress) => void,
  signal?: AbortSignal,
): Promise<BreachCheckReport> {
  if (!masterKey || masterKey.length !== 32) {
    throw new Error('A valid 32-byte master key is required for the breach check.');
  }
  if (signal?.aborted) {
    throw createAbortError();
  }

  // prefix -> entries (itemId/title/suffix). Plaintext never outlives this loop.
  const groups = new Map<string, PrefixGroupEntry[]>();
  let totalChecked = 0;

  for (const item of items) {
    if (!item.passwordEncrypted) continue;
    let plaintext: string | null = null;
    try {
      plaintext = decryptString(Buffer.from(item.passwordEncrypted), masterKey);
      if (!plaintext) continue;
      const { prefix, suffix } = computeSha1PrefixSuffix(plaintext);
      const entry: PrefixGroupEntry = { itemId: item.id, title: item.title, suffix };
      const group = groups.get(prefix);
      if (group) {
        group.push(entry);
      } else {
        groups.set(prefix, [entry]);
      }
      totalChecked++;
    } catch {
      // Skip items whose password cannot be decrypted (corrupt/legacy rows).
    } finally {
      // SECURITY: Wipe plaintext before any network request is issued.
      if (plaintext !== null) {
        plaintext = secureClearString(plaintext);
      }
    }
  }

  const prefixes = [...groups.keys()];
  const totalPrefixes = prefixes.length;
  const breachedItems: BreachedPasswordEntry[] = [];
  let failedCount = 0;
  let completed = 0;
  let aborted = false;

  try {
    if (totalPrefixes === 0) {
      return {
        checkedAt: Date.now(),
        totalChecked,
        breachedCount: 0,
        breachedItems,
        failedCount: 0,
      };
    }

    let nextIndex = 0;
    const workerCount = Math.min(HIBP_CONFIG.MAX_CONCURRENCY, totalPrefixes);

    const runWorker = async (): Promise<void> => {
      while (!aborted) {
        if (signal?.aborted) {
          aborted = true;
          return;
        }
        const currentIndex = nextIndex++;
        if (currentIndex >= totalPrefixes) return;
        const prefix = prefixes[currentIndex];
        const entries = groups.get(prefix) ?? [];

        try {
          const range = await fetchRangeByPrefix(prefix, signal);
          for (const entry of entries) {
            const breachCount = range.get(entry.suffix);
            if (breachCount !== undefined && breachCount > 0) {
              breachedItems.push({
                itemId: entry.itemId,
                title: entry.title,
                breachCount,
              });
            }
          }
        } catch {
          if (signal?.aborted) {
            aborted = true;
            return;
          }
          failedCount++;
        }

        completed++;
        try {
          onProgress?.({ completed, total: totalPrefixes });
        } catch {
          // Progress listeners (IPC/UI) must never break the audit itself.
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    if (aborted || signal?.aborted) {
      throw createAbortError();
    }

    if (failedCount >= totalPrefixes) {
      throw new Error(HIBP_NETWORK_UNAVAILABLE);
    }

    return {
      checkedAt: Date.now(),
      totalChecked,
      breachedCount: breachedItems.length,
      breachedItems,
      failedCount,
    };
  } finally {
    // SECURITY: Release all hash material (suffixes) held in memory.
    for (const entries of groups.values()) {
      entries.length = 0;
    }
    groups.clear();
  }
}

import { UNLOCK_THROTTLE_CONFIG } from '../../shared/constants';
import type { UnlockThrottleStatus } from '../../shared/types';

/**
 * Per-vault throttle bucket. Lives only in Main Process RAM: nothing is
 * persisted to disk, so there is no file an attacker could delete to reset
 * the cooldown and no metadata on disk that leaks unlock activity.
 */
interface ThrottleBucket {
  failedAttempts: number;
  lockedUntil: number | null;
}

const buckets = new Map<string, ThrottleBucket>();

function resolveNow(now?: number): number {
  return typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
}

function toStatus(bucket: ThrottleBucket | undefined, now: number): UnlockThrottleStatus {
  if (!bucket) {
    return { isThrottled: false, retryAfterMs: 0, failedAttempts: 0, lockedUntil: null };
  }
  if (bucket.lockedUntil !== null && now < bucket.lockedUntil) {
    return {
      isThrottled: true,
      retryAfterMs: bucket.lockedUntil - now,
      failedAttempts: bucket.failedAttempts,
      lockedUntil: bucket.lockedUntil,
    };
  }
  // Cooldown has elapsed: the user may try again, but failedAttempts is
  // intentionally retained (until a successful unlock/reset) so the next
  // failure escalates to the following backoff level.
  return {
    isThrottled: false,
    retryAfterMs: 0,
    failedAttempts: bucket.failedAttempts,
    lockedUntil: bucket.lockedUntil,
  };
}

/**
 * Returns the current throttle status for a vault without mutating state.
 */
export function checkThrottle(vaultId: string, now?: number): UnlockThrottleStatus {
  return toStatus(buckets.get(vaultId), resolveNow(now));
}

/**
 * Records a failed credential verification for a vault and returns the new
 * status. The delay comes from UNLOCK_THROTTLE_CONFIG.BACKOFF_SCHEDULE_MS
 * indexed by the (1-based) consecutive failure count, capped at the last
 * entry / MAX_DELAY_MS.
 */
export function recordFailure(vaultId: string, now?: number): UnlockThrottleStatus {
  const ts = resolveNow(now);
  const bucket = buckets.get(vaultId) ?? { failedAttempts: 0, lockedUntil: null };
  bucket.failedAttempts += 1;

  const schedule = UNLOCK_THROTTLE_CONFIG.BACKOFF_SCHEDULE_MS;
  const index = Math.min(bucket.failedAttempts - 1, schedule.length - 1);
  const delay = Math.min(schedule[index] ?? 0, UNLOCK_THROTTLE_CONFIG.MAX_DELAY_MS);

  bucket.lockedUntil = delay > 0 ? ts + delay : null;
  buckets.set(vaultId, bucket);

  return toStatus(bucket, ts);
}

/**
 * Clears the throttle bucket for a vault. Called immediately on successful
 * unlock / recovery.
 */
export function resetThrottle(vaultId: string): void {
  buckets.delete(vaultId);
}

/**
 * Clears every throttle bucket. Intended for tests / app reset cleanup.
 */
export function clearAllThrottles(): void {
  buckets.clear();
}

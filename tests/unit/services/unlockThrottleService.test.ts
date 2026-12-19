import { beforeEach, describe, expect, it } from 'vitest';
import {
  checkThrottle,
  clearAllThrottles,
  recordFailure,
  resetThrottle,
} from '../../../src/main/services/unlockThrottleService';
import { UNLOCK_THROTTLE_CONFIG } from '../../../src/shared/constants';

describe('unlockThrottleService', () => {
  const vaultId = 'vault-1';

  beforeEach(() => {
    clearAllThrottles();
  });

  it('starts unthrottled with zero failed attempts', () => {
    expect(checkThrottle(vaultId, 0)).toEqual({
      isThrottled: false,
      retryAfterMs: 0,
      failedAttempts: 0,
      lockedUntil: null,
    });
  });

  it('applies the full backoff schedule for attempts 1-8+', () => {
    const expectedDelays = [0, 0, 0, 2_000, 5_000, 15_000, 30_000, 60_000, 60_000];
    let now = 1_000_000;

    expectedDelays.forEach((expectedDelay, index) => {
      const status = recordFailure(vaultId, now);
      expect(status.failedAttempts).toBe(index + 1);
      expect(status.retryAfterMs).toBe(expectedDelay);
      expect(status.isThrottled).toBe(expectedDelay > 0);
      expect(status.lockedUntil).toBe(expectedDelay > 0 ? now + expectedDelay : null);
      // Advance past any cooldown so the next failure is recorded.
      now += expectedDelay + 1;
    });

    expect(UNLOCK_THROTTLE_CONFIG.BACKOFF_SCHEDULE_MS).toEqual([
      0, 0, 0, 2_000, 5_000, 15_000, 30_000, 60_000,
    ]);
    expect(UNLOCK_THROTTLE_CONFIG.FREE_ATTEMPTS).toBe(3);
    expect(UNLOCK_THROTTLE_CONFIG.MAX_DELAY_MS).toBe(60_000);
  });

  it('reports remaining time while throttled', () => {
    const start = 500_000;
    recordFailure(vaultId, start);
    recordFailure(vaultId, start);
    recordFailure(vaultId, start);
    const fourth = recordFailure(vaultId, start);

    expect(fourth.isThrottled).toBe(true);
    expect(fourth.retryAfterMs).toBe(2_000);
    expect(fourth.lockedUntil).toBe(start + 2_000);

    const midway = checkThrottle(vaultId, start + 500);
    expect(midway).toEqual({
      isThrottled: true,
      retryAfterMs: 1_500,
      failedAttempts: 4,
      lockedUntil: start + 2_000,
    });
  });

  it('retains failedAttempts after cooldown elapses', () => {
    const start = 100_000;
    recordFailure(vaultId, start);
    recordFailure(vaultId, start);
    recordFailure(vaultId, start);
    recordFailure(vaultId, start);

    const afterCooldown = checkThrottle(vaultId, start + 2_000);
    expect(afterCooldown.isThrottled).toBe(false);
    expect(afterCooldown.retryAfterMs).toBe(0);
    expect(afterCooldown.failedAttempts).toBe(4);

    // Next failure escalates to the following backoff level (5s).
    const fifth = recordFailure(vaultId, start + 2_000);
    expect(fifth.failedAttempts).toBe(5);
    expect(fifth.retryAfterMs).toBe(5_000);
  });

  it('isolates throttle state per vault', () => {
    const start = 10_000;
    recordFailure('vault-a', start);
    recordFailure('vault-a', start);
    recordFailure('vault-a', start);
    recordFailure('vault-a', start);

    expect(checkThrottle('vault-a', start).isThrottled).toBe(true);
    expect(checkThrottle('vault-b', start)).toEqual({
      isThrottled: false,
      retryAfterMs: 0,
      failedAttempts: 0,
      lockedUntil: null,
    });

    recordFailure('vault-b', start);
    expect(checkThrottle('vault-b', start).failedAttempts).toBe(1);
    expect(checkThrottle('vault-a', start).failedAttempts).toBe(4);
  });

  it('resets state on success via resetThrottle', () => {
    const start = 777_000;
    recordFailure(vaultId, start);
    recordFailure(vaultId, start);
    recordFailure(vaultId, start);
    recordFailure(vaultId, start);
    expect(checkThrottle(vaultId, start).failedAttempts).toBe(4);

    resetThrottle(vaultId);

    expect(checkThrottle(vaultId, start)).toEqual({
      isThrottled: false,
      retryAfterMs: 0,
      failedAttempts: 0,
      lockedUntil: null,
    });
  });

  it('clearAllThrottles removes every bucket', () => {
    recordFailure('vault-a', 0);
    recordFailure('vault-b', 0);
    clearAllThrottles();
    expect(checkThrottle('vault-a', 0).failedAttempts).toBe(0);
    expect(checkThrottle('vault-b', 0).failedAttempts).toBe(0);
  });
});

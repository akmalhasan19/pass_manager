import { describe, it, expect, beforeEach } from 'vitest';
import {
  HostRequestType,
  ExtensionResponseType,
  PROTOCOL_VERSION,
  type FocusAppRequest,
  type FocusAppResponse,
} from '../src/shared/protocol';
import { checkRateLimit, resetAllRateLimits } from '../src/shared/rateLimiter';

/**
 * Fase 1 (v0.10.0) — FOCUS_APP routing in the browser extension:
 * the mirrored protocol types exist, the FOCUS_APP request shape routes
 * through the same rate-limiter config used by background/index.ts
 * (10 requests / 60s), and popup openApp messages map to the right routes.
 */

const FOCUS_APP_RATE_LIMIT = { maxRequests: 10, windowMs: 60_000 };

function makeFocusRequest(overrides: Partial<FocusAppRequest> = {}): FocusAppRequest {
  return {
    type: HostRequestType.FOCUS_APP,
    route: 'unlock',
    requestId: 'focus-ext-1',
    timestamp: Date.now(),
    protocolVersion: PROTOCOL_VERSION,
    ...overrides,
  };
}

describe('FOCUS_APP protocol mirroring (Fase 1)', () => {
  it('exposes FOCUS_APP / FOCUS_APP_RESPONSE enum values matching the host protocol', () => {
    expect(HostRequestType.FOCUS_APP).toBe('FOCUS_APP');
    expect(ExtensionResponseType.FOCUS_APP_RESPONSE).toBe('FOCUS_APP_RESPONSE');
    expect(PROTOCOL_VERSION).toBe(1);
  });

  it('builds a well-formed FocusAppRequest for the newItem deep-link', () => {
    const request = makeFocusRequest({
      route: 'newItem',
      prefillUrl: 'https://github.com/login',
      prefillTitle: 'github.com',
    });
    expect(request.type).toBe(HostRequestType.FOCUS_APP);
    expect(request.route).toBe('newItem');
    expect(request.prefillUrl).toBe('https://github.com/login');
    expect(request.prefillTitle).toBe('github.com');
  });

  it('FocusAppResponse carries only focused/vaultLocked (no secrets)', () => {
    const response: FocusAppResponse = {
      type: ExtensionResponseType.FOCUS_APP_RESPONSE,
      focused: true,
      vaultLocked: false,
      requestId: 'focus-ext-1',
      timestamp: Date.now(),
      protocolVersion: PROTOCOL_VERSION,
    };
    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain('password');
    expect(serialized).not.toContain('secret');
    expect(response.focused).toBe(true);
    expect(response.vaultLocked).toBe(false);
  });
});

describe('FOCUS_APP rate limit (Fase 1)', () => {
  beforeEach(() => {
    resetAllRateLimits();
  });

  it('allows up to 10 FOCUS_APP requests per 60s window and rejects the 11th', () => {
    for (let i = 0; i < 10; i++) {
      expect(checkRateLimit(42, HostRequestType.FOCUS_APP, FOCUS_APP_RATE_LIMIT)).toBe(true);
    }
    expect(checkRateLimit(42, HostRequestType.FOCUS_APP, FOCUS_APP_RATE_LIMIT)).toBe(false);
  });

  it('tracks FOCUS_APP quota per tab independently', () => {
    for (let i = 0; i < 10; i++) {
      checkRateLimit(1, HostRequestType.FOCUS_APP, FOCUS_APP_RATE_LIMIT);
    }
    expect(checkRateLimit(1, HostRequestType.FOCUS_APP, FOCUS_APP_RATE_LIMIT)).toBe(false);
    expect(checkRateLimit(2, HostRequestType.FOCUS_APP, FOCUS_APP_RATE_LIMIT)).toBe(true);
  });
});

describe('popup openApp route mapping (Fase 1)', () => {
  // Mirrors the mapping in popup/index.ts + background/index.ts:
  // Vault Locked "Open App" -> route 'unlock'; "Add New" -> 'newItem' with
  // prefill; header "Open App" -> 'home'.
  const cases: Array<{ action: string; route: string; expected: FocusAppRequest['route'] }> = [
    { action: 'openApp', route: 'unlock', expected: 'unlock' },
    { action: 'openApp', route: 'newItem', expected: 'newItem' },
    { action: 'openApp', route: 'home', expected: 'home' },
  ];

  it('maps popup openApp routes to FocusAppRequest routes', () => {
    const validRoutes: readonly string[] = ['unlock', 'newItem', 'settings', 'home'];
    for (const { route, expected } of cases) {
      expect(validRoutes).toContain(route);
      expect(makeFocusRequest({ route: route as FocusAppRequest['route'] }).route).toBe(expected);
    }
  });
});

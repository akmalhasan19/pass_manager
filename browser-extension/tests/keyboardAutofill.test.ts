import { describe, it, expect, vi } from 'vitest';
import {
  AUTOFILL_CYCLE_WINDOW_MS,
  EMPTY_KEYBOARD_AUTOFILL_STATE,
  runKeyboardAutofill,
  selectAutofillCandidate,
  sortAutofillCandidates,
  type KeyboardAutofillDeps,
  type KeyboardAutofillState,
} from '../src/shared/autofillShortcut';
import {
  ExtensionResponseType,
  type EncryptedCredentialItem,
  type ExtensionResponse,
} from '../src/shared/protocol';
import { getFaviconUrl, getMonogram } from '../src/shared/favicon';

/**
 * Fase 2 / Task 2.5 — keyboard shortcut autofill orchestration and favicon privacy.
 */

const base = {
  requestId: 'req-1',
  timestamp: 0,
  protocolVersion: 1,
};

function makeItem(overrides: Partial<EncryptedCredentialItem> = {}): EncryptedCredentialItem {
  return {
    id: 'item-1',
    title: 'GitHub',
    username: 'octocat',
    passwordEncrypted: '',
    url: 'https://github.com',
    isFavorite: false,
    emoji: null,
    otpCode: null,
    otpRemainingSeconds: null,
    ...overrides,
  };
}

function makeDeps(overrides: Partial<KeyboardAutofillDeps> = {}) {
  const deps: KeyboardAutofillDeps = {
    getActiveTab: vi.fn().mockResolvedValue({ id: 7, url: 'https://github.com/login' }),
    checkRateLimit: vi.fn().mockReturnValue(true),
    showToast: vi.fn(),
    getMatchingItems: vi.fn(),
    getCredentials: vi.fn(),
    sendAutofill: vi.fn(),
    pulseSuccess: vi.fn(),
    ...overrides,
  };
  return deps;
}

function matchingResponse(items: EncryptedCredentialItem[]): ExtensionResponse {
  return {
    ...base,
    type: ExtensionResponseType.MATCHING_ITEMS_RESPONSE,
    items,
    matchedDomain: 'github.com',
    totalCount: items.length,
  } as ExtensionResponse;
}

function credentialsResponse(item: Partial<EncryptedCredentialItem> & {
  password?: string;
  otpCode?: string;
}): ExtensionResponse {
  return {
    ...base,
    type: ExtensionResponseType.CREDENTIALS_RESPONSE,
    item: makeItem(item),
  } as ExtensionResponse;
}

describe('keyboard autofill shortcut', () => {
  it('autofills a single exact-domain match and pulses success', async () => {
    const deps = makeDeps();
    vi.mocked(deps.getMatchingItems).mockResolvedValue(matchingResponse([makeItem()]));
    vi.mocked(deps.getCredentials).mockResolvedValue(
      credentialsResponse({ password: 'super-secret', otpCode: '123456' }),
    );

    const { outcome } = await runKeyboardAutofill(deps, { ...EMPTY_KEYBOARD_AUTOFILL_STATE }, 1000);

    expect(outcome).toMatchObject({ status: 'autofilled', itemId: 'item-1', index: 0, total: 1 });
    expect(deps.getCredentials).toHaveBeenCalledWith('item-1');
    expect(deps.sendAutofill).toHaveBeenCalledWith(7, {
      username: 'octocat',
      password: 'super-secret',
      otp: '123456',
    });
    expect(deps.pulseSuccess).toHaveBeenCalledTimes(1);
    expect(deps.showToast).toHaveBeenCalledWith(7, expect.stringContaining('Autofilled GitHub'));
  });

  it('cycles through multiple accounts when pressed repeatedly within 2 seconds', async () => {
    const deps = makeDeps();
    const items = [
      makeItem({ id: 'a', username: 'alice', title: 'GitHub A' }),
      makeItem({ id: 'b', username: 'bob', title: 'GitHub B' }),
    ];
    vi.mocked(deps.getMatchingItems).mockResolvedValue(matchingResponse(items));
    vi.mocked(deps.getCredentials).mockImplementation(async (itemId: string) =>
      credentialsResponse({
        id: itemId,
        username: itemId === 'a' ? 'alice' : 'bob',
        password: `pw-${itemId}`,
      }),
    );

    const first = await runKeyboardAutofill(deps, { ...EMPTY_KEYBOARD_AUTOFILL_STATE }, 1000);
    expect(first.outcome).toMatchObject({ status: 'autofilled', itemId: 'a', index: 0 });
    expect(deps.showToast).toHaveBeenLastCalledWith(7, expect.stringContaining('(1/2)'));

    const second = await runKeyboardAutofill(deps, first.state, 1500);
    expect(second.outcome).toMatchObject({ status: 'autofilled', itemId: 'b', index: 1 });
    expect(deps.sendAutofill).toHaveBeenLastCalledWith(7, {
      username: 'bob',
      password: 'pw-b',
      otp: '',
    });
    expect(deps.showToast).toHaveBeenLastCalledWith(7, expect.stringContaining('(2/2)'));

    const third = await runKeyboardAutofill(deps, second.state, 1900);
    expect(third.outcome).toMatchObject({ status: 'autofilled', itemId: 'a', index: 0 });
  });

  it('resets cycling after the cycle window or on a different tab', async () => {
    const items = [makeItem({ id: 'a' }), makeItem({ id: 'b', url: 'https://github.com' })];
    const pageUrl = 'https://github.com/login';
    const sorted = sortAutofillCandidates(items, pageUrl);
    expect(sorted.map((i) => i.id)).toEqual(['a', 'b']);

    const first = selectAutofillCandidate(sorted, 7, pageUrl, 1000, {
      ...EMPTY_KEYBOARD_AUTOFILL_STATE,
    });
    expect(first?.index).toBe(0);

    const sameWindow = selectAutofillCandidate(sorted, 7, pageUrl, 1000 + AUTOFILL_CYCLE_WINDOW_MS - 1, first!.state);
    expect(sameWindow?.index).toBe(1);

    const afterWindow = selectAutofillCandidate(sorted, 7, pageUrl, 1000 + AUTOFILL_CYCLE_WINDOW_MS, first!.state);
    expect(afterWindow?.index).toBe(0);

    const otherTab = selectAutofillCandidate(sorted, 8, pageUrl, 1200, first!.state);
    expect(otherTab?.index).toBe(0);
  });

  it('prioritizes exact domain then favorite', () => {
    const items = [
      makeItem({ id: 'sub', url: 'https://accounts.github.com' }),
      makeItem({ id: 'fav', url: 'https://other.com', isFavorite: true }),
      makeItem({ id: 'exact', url: 'https://www.github.com/login', isFavorite: false }),
    ];
    const sorted = sortAutofillCandidates(items, 'https://github.com/login');
    expect(sorted[0].id).toBe('exact');
    expect(sorted[1].id).toBe('fav');
    expect(sorted[2].id).toBe('sub');
  });

  it('shows a locked toast when the vault is locked', async () => {
    const deps = makeDeps();
    vi.mocked(deps.getMatchingItems).mockResolvedValue({
      ...base,
      type: ExtensionResponseType.VAULT_LOCKED,
      message: 'Locked',
    } as ExtensionResponse);

    const { outcome } = await runKeyboardAutofill(deps, { ...EMPTY_KEYBOARD_AUTOFILL_STATE }, 1000);

    expect(outcome.status).toBe('vault-locked');
    expect(deps.getCredentials).not.toHaveBeenCalled();
    expect(deps.showToast).toHaveBeenCalledWith(7, expect.stringMatching(/locked/i));
  });

  it('shows a no-match toast when no credentials match', async () => {
    const deps = makeDeps();
    vi.mocked(deps.getMatchingItems).mockResolvedValue({
      ...base,
      type: ExtensionResponseType.NO_MATCH_FOUND,
      searchedDomain: 'github.com',
      searchedUrl: 'https://github.com/login',
    } as ExtensionResponse);

    const { outcome } = await runKeyboardAutofill(deps, { ...EMPTY_KEYBOARD_AUTOFILL_STATE }, 1000);

    expect(outcome.status).toBe('no-match');
    expect(deps.getCredentials).not.toHaveBeenCalled();
    expect(deps.showToast).toHaveBeenCalledWith(
      7,
      'No matching credentials for this site.',
    );
  });

  it('rejects autofill when the anti-phishing domain check fails', async () => {
    const deps = makeDeps({
      getActiveTab: vi.fn().mockResolvedValue({ id: 7, url: 'https://paypal.com.evil.example/login' }),
    });
    vi.mocked(deps.getMatchingItems).mockResolvedValue(
      matchingResponse([makeItem({ url: 'https://paypal.com' })]),
    );

    const { outcome } = await runKeyboardAutofill(deps, { ...EMPTY_KEYBOARD_AUTOFILL_STATE }, 1000);

    expect(outcome.status).toBe('anti-phishing-blocked');
    expect(deps.getCredentials).not.toHaveBeenCalled();
    expect(deps.sendAutofill).not.toHaveBeenCalled();
    expect(deps.showToast).toHaveBeenCalledWith(7, expect.stringMatching(/Autofill blocked/i));
  });

  it('reports disconnected host when the handshake is not ready', async () => {
    const deps = makeDeps({
      getMatchingItems: vi.fn().mockRejectedValue(new Error('Handshake not complete')),
    });

    const { outcome } = await runKeyboardAutofill(deps, { ...EMPTY_KEYBOARD_AUTOFILL_STATE }, 1000);

    expect(outcome.status).toBe('host-disconnected');
    expect(deps.showToast).toHaveBeenCalledWith(7, expect.stringMatching(/not connected/i));
  });

  it('ignores non-http(s) tabs', async () => {
    const deps = makeDeps({
      getActiveTab: vi.fn().mockResolvedValue({ id: 7, url: 'chrome://extensions' }),
    });
    const { outcome } = await runKeyboardAutofill(deps, { ...EMPTY_KEYBOARD_AUTOFILL_STATE }, 1000);
    expect(outcome.status).toBe('invalid-url');
    expect(deps.getMatchingItems).not.toHaveBeenCalled();
  });

  it('rate-limits repeated shortcut presses', async () => {
    const deps = makeDeps({ checkRateLimit: vi.fn().mockReturnValue(false) });
    const { outcome } = await runKeyboardAutofill(deps, { ...EMPTY_KEYBOARD_AUTOFILL_STATE }, 1000);
    expect(outcome.status).toBe('rate-limited');
    expect(deps.getMatchingItems).not.toHaveBeenCalled();
    expect(deps.showToast).toHaveBeenCalledWith(7, expect.stringMatching(/Too many/i));
  });
});

describe('favicon privacy', () => {
  it('returns an empty URL when external favicons are disabled', () => {
    expect(getFaviconUrl('https://github.com/login', false)).toBe('');
  });

  it('uses the Google Favicon service only when explicitly enabled', () => {
    const url = getFaviconUrl('https://github.com/login', true);
    expect(url).toContain('https://www.google.com/s2/favicons?domain=github.com');
  });

  it('returns an empty URL for invalid or non-http(s) URLs', () => {
    expect(getFaviconUrl('not a url', true)).toBe('');
    expect(getFaviconUrl('file:///etc/passwd', true)).toBe('');
  });

  it('derives a deterministic local monogram from the hostname', () => {
    expect(getMonogram('https://github.com/login')).toBe('GI');
    expect(getMonogram('https://www.example.com')).toBe('EX');
    expect(getMonogram('', 'GitHub')).toBe('GI');
  });
});

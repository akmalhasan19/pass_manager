import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  CONTEXT_MENU_CARD_EMPTY_ID,
  CONTEXT_MENU_CARD_PARENT_ID,
  CONTEXT_MENU_CARD_PREFIX,
  CONTEXT_MENU_GENERATE_PASSWORD_ID,
  CONTEXT_MENU_LOGIN_EMPTY_ID,
  CONTEXT_MENU_LOGIN_PARENT_ID,
  CONTEXT_MENU_LOGIN_PREFIX,
  CONTEXT_MENU_MAX_CARDS,
  CONTEXT_MENU_MAX_LOGINS,
  CONTEXT_MENU_MAX_OTPS,
  CONTEXT_MENU_OTP_PARENT_ID,
  CONTEXT_MENU_OTP_PREFIX,
  CONTEXT_MENU_ROOT_ID,
  CONTEXT_MENU_SEPARATOR_ID,
  CONTEXT_MENU_UNLOCK_ID,
  buildContextMenuSpecs,
  isHttpOrHttpsUrl,
  isHttpsUrl,
  parseContextMenuId,
  runContextMenuAction,
  toContextMenuCardCandidate,
  toContextMenuLoginCandidate,
  type ContextMenuActionDeps,
  type ContextMenuLoginCandidate,
} from '../src/shared/contextMenu';
import {
  ExtensionResponseType,
  type CardDetailsResponse,
  type CardSummaryMetadata,
  type DecryptedCredentialsResponse,
  type EncryptedCredentialItem,
  type ExtensionResponse,
  type MatchingItemsResponse,
} from '../src/shared/protocol';

/**
 * Fase 3 / Task 3.5 — right-click context menu builder, parser, and click
 * action runner. Menu labels never contain secrets, card filling is HTTPS-only,
 * login filling passes anti-phishing checks, and all secrets are wiped via
 * secureClearString() in finally blocks.
 */

vi.mock('../src/shared/secureMemory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/secureMemory')>();
  return {
    ...actual,
    secureClearString: vi.fn(actual.secureClearString),
  };
});

import { secureClearString } from '../src/shared/secureMemory';

const base = {
  requestId: 'req-1',
  timestamp: 0,
  protocolVersion: 1,
};

function makeItem(
  overrides: Partial<EncryptedCredentialItem> = {},
): EncryptedCredentialItem {
  return {
    id: 'item-1',
    title: 'GitHub',
    username: 'octocat',
    passwordEncrypted: 'ENCRYPTED_PASSWORD_BLOB',
    url: 'https://github.com',
    isFavorite: false,
    emoji: null,
    otpCode: null,
    otpRemainingSeconds: null,
    ...overrides,
  };
}

function makeCardSummary(
  overrides: Partial<CardSummaryMetadata> = {},
): CardSummaryMetadata {
  return {
    itemId: 'card-1',
    title: 'Personal Visa',
    cardholderName: 'Jane Doe',
    brand: 'visa',
    last4: '4242',
    expiryDisplay: '08/28',
    isFavorite: false,
    ...overrides,
  };
}

function matchingResponse(items: EncryptedCredentialItem[]): ExtensionResponse {
  const response: MatchingItemsResponse = {
    ...base,
    type: ExtensionResponseType.MATCHING_ITEMS_RESPONSE,
    items,
    matchedDomain: 'github.com',
    totalCount: items.length,
  };
  return response;
}

function credentialsResponse(
  item: EncryptedCredentialItem & { password?: string; otpCode?: string },
): DecryptedCredentialsResponse {
  return {
    ...base,
    type: ExtensionResponseType.CREDENTIALS_RESPONSE,
    item,
  };
}

function cardDetailsResponse(overrides: Partial<CardDetailsResponse> = {}): CardDetailsResponse {
  return {
    ...base,
    type: ExtensionResponseType.CARD_DETAILS_RESPONSE,
    itemId: 'card-1',
    cardholderName: 'Jane Doe',
    cardNumber: '4242424242424242',
    expMonth: '08',
    expYear: '2028',
    cvv: '731',
    brand: 'visa',
    expiryDisplay: '08/28',
    ...overrides,
  };
}

function makeDeps(overrides: Partial<ContextMenuActionDeps> = {}): ContextMenuActionDeps {
  return {
    checkRateLimit: vi.fn().mockReturnValue(true),
    showToast: vi.fn().mockResolvedValue(undefined),
    getMatchingItems: vi.fn(),
    getCredentials: vi.fn(),
    getCardDetails: vi.fn(),
    sendMessage: vi.fn().mockResolvedValue({ success: true }),
    focusApp: vi.fn().mockResolvedValue(undefined),
    pulseSuccess: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.mocked(secureClearString).mockClear();
});

// ---------------------------------------------------------------------------
// Menu builder
// ---------------------------------------------------------------------------

describe('buildContextMenuSpecs', () => {
  it('shows only Unlock SecurePass Manager while the vault is locked/disconnected', () => {
    const specs = buildContextMenuSpecs({
      vaultReady: false,
      pageUrl: 'https://github.com/login',
      loginItems: [{ itemId: 'item-1', title: 'GitHub', username: 'octocat' }],
      cardItems: [{ itemId: 'card-1', brand: 'visa', last4: '4242', expiryDisplay: '08/28' }],
    });

    expect(specs).toEqual([
      {
        id: CONTEXT_MENU_UNLOCK_ID,
        title: 'Unlock SecurePass Manager',
        contexts: ['editable'],
      },
    ]);
  });

  it('produces no items when enableContextMenu is explicitly false', () => {
    expect(
      buildContextMenuSpecs({
        vaultReady: true,
        enableContextMenu: false,
        pageUrl: 'https://github.com/login',
        loginItems: [{ itemId: 'item-1', title: 'GitHub', username: 'octocat' }],
      }),
    ).toEqual([]);
    expect(
      buildContextMenuSpecs({ vaultReady: false, enableContextMenu: false }),
    ).toEqual([]);
  });

  it('builds the full deterministic menu on an HTTPS page', () => {
    const specs = buildContextMenuSpecs({
      vaultReady: true,
      pageUrl: 'https://github.com/login',
      loginItems: [
        { itemId: 'item-1', title: 'GitHub', username: 'octocat', hasOtp: true },
        { itemId: 'item-2', title: 'GitHub Work', username: 'work@corp.com' },
      ],
      cardItems: [
        { itemId: 'card-1', brand: 'visa', last4: '4242', expiryDisplay: '08/28' },
        { itemId: 'card-2', brand: 'mastercard', last4: '1234', expiryDisplay: '11/27' },
      ],
    });

    expect(specs.every((spec) => spec.contexts?.join(',') === 'editable')).toBe(true);
    expect(specs[0]).toMatchObject({
      id: CONTEXT_MENU_ROOT_ID,
      title: 'SecurePass Manager',
    });
    expect(specs.find((spec) => spec.id === CONTEXT_MENU_LOGIN_PARENT_ID)).toMatchObject({
      title: 'Autofill Login',
      parentId: CONTEXT_MENU_ROOT_ID,
    });
    expect(specs.find((spec) => spec.id === `${CONTEXT_MENU_LOGIN_PREFIX}item-1`)).toMatchObject({
      title: 'GitHub (octocat)',
      parentId: CONTEXT_MENU_LOGIN_PARENT_ID,
    });
    expect(specs.find((spec) => spec.id === `${CONTEXT_MENU_LOGIN_PREFIX}item-2`)).toMatchObject({
      title: 'GitHub Work (work@corp.com)',
      parentId: CONTEXT_MENU_LOGIN_PARENT_ID,
    });
    expect(specs.find((spec) => spec.id === CONTEXT_MENU_OTP_PARENT_ID)).toMatchObject({
      title: 'Fill TOTP Code',
      parentId: CONTEXT_MENU_ROOT_ID,
    });
    expect(specs.filter((spec) => spec.id.startsWith(CONTEXT_MENU_OTP_PREFIX))).toEqual([
      expect.objectContaining({
        id: `${CONTEXT_MENU_OTP_PREFIX}item-1`,
        title: 'GitHub (2FA)',
      }),
    ]);
    expect(specs.find((spec) => spec.id === CONTEXT_MENU_CARD_PARENT_ID)).toMatchObject({
      title: 'Fill Credit Card',
      parentId: CONTEXT_MENU_ROOT_ID,
    });
    expect(specs.find((spec) => spec.id === `${CONTEXT_MENU_CARD_PREFIX}card-1`)).toMatchObject({
      title: 'Visa •••• 4242 (08/28)',
    });
    expect(specs.find((spec) => spec.id === `${CONTEXT_MENU_CARD_PREFIX}card-2`)).toMatchObject({
      title: 'Mastercard •••• 1234 (11/27)',
    });
    expect(specs.find((spec) => spec.id === CONTEXT_MENU_SEPARATOR_ID)).toMatchObject({
      type: 'separator',
      parentId: CONTEXT_MENU_ROOT_ID,
    });
    expect(specs[specs.length - 1]).toMatchObject({
      id: CONTEXT_MENU_GENERATE_PASSWORD_ID,
      title: 'Generate & Fill Password',
      parentId: CONTEXT_MENU_ROOT_ID,
    });
  });

  it('shows disabled placeholders when no logins or cards match', () => {
    const specs = buildContextMenuSpecs({
      vaultReady: true,
      pageUrl: 'https://example.com/login',
      loginItems: [],
      cardItems: [],
    });

    expect(specs.find((spec) => spec.id === CONTEXT_MENU_LOGIN_EMPTY_ID)).toMatchObject({
      title: '(No matching logins for this site)',
      enabled: false,
      parentId: CONTEXT_MENU_LOGIN_PARENT_ID,
    });
    expect(specs.find((spec) => spec.id === CONTEXT_MENU_CARD_EMPTY_ID)).toMatchObject({
      title: '(No saved cards)',
      enabled: false,
      parentId: CONTEXT_MENU_CARD_PARENT_ID,
    });
    expect(specs.find((spec) => spec.id === CONTEXT_MENU_GENERATE_PASSWORD_ID)).toBeDefined();
  });

  it('hides Fill Credit Card on plain HTTP pages', () => {
    const specs = buildContextMenuSpecs({
      vaultReady: true,
      pageUrl: 'http://example.com/login',
      loginItems: [{ itemId: 'item-1', title: 'Example', username: 'user' }],
      cardItems: [{ itemId: 'card-1', brand: 'visa', last4: '4242', expiryDisplay: '08/28' }],
    });

    expect(specs.some((spec) => spec.id === CONTEXT_MENU_LOGIN_PARENT_ID)).toBe(true);
    expect(specs.some((spec) => spec.id === CONTEXT_MENU_CARD_PARENT_ID)).toBe(false);
    expect(specs.some((spec) => spec.id.startsWith(CONTEXT_MENU_CARD_PREFIX))).toBe(false);
  });

  it('hides Fill Credit Card when card autofill is disabled', () => {
    const specs = buildContextMenuSpecs({
      vaultReady: true,
      pageUrl: 'https://example.com/checkout',
      cardAutofillEnabled: false,
      cardItems: [{ itemId: 'card-1', brand: 'visa', last4: '4242', expiryDisplay: '08/28' }],
    });

    expect(specs.some((spec) => spec.id === CONTEXT_MENU_CARD_PARENT_ID)).toBe(false);
    expect(specs.some((spec) => spec.id === CONTEXT_MENU_GENERATE_PASSWORD_ID)).toBe(true);
  });

  it('on non-HTTP(S) pages only exposes Generate & Fill Password', () => {
    const specs = buildContextMenuSpecs({
      vaultReady: true,
      pageUrl: 'chrome://extensions',
      loginItems: [{ itemId: 'item-1', title: 'GitHub', username: 'octocat', hasOtp: true }],
      cardItems: [{ itemId: 'card-1', brand: 'visa', last4: '4242', expiryDisplay: '08/28' }],
    });

    expect(specs.map((spec) => spec.id)).toEqual([
      CONTEXT_MENU_ROOT_ID,
      CONTEXT_MENU_GENERATE_PASSWORD_ID,
    ]);
  });

  it('caps logins, TOTP items, and cards at 8 each', () => {
    const loginItems: ContextMenuLoginCandidate[] = Array.from({ length: 12 }, (_, index) => ({
      itemId: `login-${index}`,
      title: `Login ${index}`,
      username: `user${index}@example.com`,
      hasOtp: true,
    }));
    const cardItems = Array.from({ length: 12 }, (_, index) => ({
      itemId: `card-${index}`,
      brand: 'visa',
      last4: String(4000 + index),
      expiryDisplay: '08/28',
    }));

    const specs = buildContextMenuSpecs({
      vaultReady: true,
      pageUrl: 'https://example.com/login',
      loginItems,
      cardItems,
    });

    expect(
      specs.filter((spec) => spec.id.startsWith(CONTEXT_MENU_LOGIN_PREFIX) && !spec.id.startsWith(CONTEXT_MENU_LOGIN_PARENT_ID)),
    ).toHaveLength(CONTEXT_MENU_MAX_LOGINS);
    expect(
      specs.filter((spec) => spec.id.startsWith(CONTEXT_MENU_OTP_PREFIX)),
    ).toHaveLength(CONTEXT_MENU_MAX_OTPS);
    expect(
      specs.filter((spec) => spec.id.startsWith(CONTEXT_MENU_CARD_PREFIX)),
    ).toHaveLength(CONTEXT_MENU_MAX_CARDS);
  });

  it('keeps labels free of secrets and control characters', () => {
    const item = makeItem({
      title: 'Git\nHub\u0000',
      username: 'octocat',
      passwordEncrypted: 'SECRET_PASSWORD_BLOB',
      otpCode: '654321',
    });
    const loginCandidate = toContextMenuLoginCandidate(item);
    const cardCandidate = toContextMenuCardCandidate(makeCardSummary());

    const specs = buildContextMenuSpecs({
      vaultReady: true,
      pageUrl: 'https://github.com/login',
      loginItems: [loginCandidate],
      cardItems: [cardCandidate],
    });

    const labels = specs.map((spec) => spec.title ?? '').join('\n');
    expect(labels).not.toContain('SECRET_PASSWORD_BLOB');
    expect(labels).not.toContain('654321');
    expect(labels).not.toContain('Git\nHub');
    expect(labels).not.toContain('\u0000');
    expect(labels).toContain('Git Hub (octocat)');
    expect(cardCandidate).not.toHaveProperty('cardNumber');
    expect(cardCandidate).not.toHaveProperty('cvv');
  });

  it('ignores invalid item IDs and duplicate menu entries', () => {
    const specs = buildContextMenuSpecs({
      vaultReady: true,
      pageUrl: 'https://github.com/login',
      loginItems: [
        { itemId: 'bad id', title: 'Bad' },
        { itemId: 'valid-1', title: 'First Login', username: 'first@example.com' },
        { itemId: 'valid-1', title: 'Duplicate', username: 'duplicate' },
      ],
    });

    expect(specs.filter((spec) => spec.id.startsWith(CONTEXT_MENU_LOGIN_PREFIX))).toEqual([
      expect.objectContaining({
        id: `${CONTEXT_MENU_LOGIN_PREFIX}valid-1`,
        title: 'First Login (first@example.com)',
      }),
    ]);
  });
});

describe('URL guards', () => {
  it('accepts only http(s) URLs for login actions', () => {
    expect(isHttpOrHttpsUrl('https://example.com/login')).toBe(true);
    expect(isHttpOrHttpsUrl('http://example.com/login')).toBe(true);
    expect(isHttpOrHttpsUrl('chrome://extensions')).toBe(false);
    expect(isHttpOrHttpsUrl('file:///tmp/page.html')).toBe(false);
    expect(isHttpOrHttpsUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpOrHttpsUrl(`https://example.com/${'a'.repeat(2048)}`)).toBe(false);
    expect(isHttpOrHttpsUrl(null)).toBe(false);
  });

  it('accepts only https URLs for card actions', () => {
    expect(isHttpsUrl('https://shop.example/checkout')).toBe(true);
    expect(isHttpsUrl('http://shop.example/checkout')).toBe(false);
    expect(isHttpsUrl('about:blank')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Deterministic parser
// ---------------------------------------------------------------------------

describe('parseContextMenuId', () => {
  it('parses static and item-specific menu IDs', () => {
    expect(parseContextMenuId(CONTEXT_MENU_ROOT_ID)).toEqual({ kind: 'root' });
    expect(parseContextMenuId(CONTEXT_MENU_LOGIN_PARENT_ID)).toEqual({ kind: 'login-parent' });
    expect(parseContextMenuId(CONTEXT_MENU_OTP_PARENT_ID)).toEqual({ kind: 'otp-parent' });
    expect(parseContextMenuId(CONTEXT_MENU_CARD_PARENT_ID)).toEqual({ kind: 'card-parent' });
    expect(parseContextMenuId(CONTEXT_MENU_GENERATE_PASSWORD_ID)).toEqual({
      kind: 'generate-password',
    });
    expect(parseContextMenuId(CONTEXT_MENU_UNLOCK_ID)).toEqual({ kind: 'unlock' });
    expect(parseContextMenuId('sp-login:item_1-a')).toEqual({
      kind: 'login',
      itemId: 'item_1-a',
    });
    expect(parseContextMenuId('sp-otp:item-1')).toEqual({ kind: 'otp', itemId: 'item-1' });
    expect(parseContextMenuId('sp-card:card-1')).toEqual({ kind: 'card', itemId: 'card-1' });
  });

  it('rejects malformed or unsafe menu IDs', () => {
    expect(parseContextMenuId(null)).toBeNull();
    expect(parseContextMenuId(undefined)).toBeNull();
    expect(parseContextMenuId(42)).toBeNull();
    expect(parseContextMenuId('sp-unknown')).toBeNull();
    expect(parseContextMenuId('sp-login:')).toBeNull();
    expect(parseContextMenuId('sp-login:bad id')).toBeNull();
    expect(parseContextMenuId('sp-login:../secret')).toBeNull();
    expect(parseContextMenuId(`sp-card:${'a'.repeat(129)}`)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Click action runner
// ---------------------------------------------------------------------------

describe('runContextMenuAction', () => {
  it('focuses the desktop app unlock route for sp-unlock', async () => {
    const deps = makeDeps();
    const outcome = await runContextMenuAction({ kind: 'unlock' }, undefined, deps);

    expect(outcome).toEqual({ status: 'unlocked' });
    expect(deps.focusApp).toHaveBeenCalledWith('unlock');
    expect(deps.getMatchingItems).not.toHaveBeenCalled();
  });

  it('generates a password locally, sends it to the tab, and wipes it in finally', async () => {
    const generated = 'G3n-Er@ted!Pass';
    let captured: unknown;
    const deps = makeDeps({
      generatePassword: vi.fn().mockReturnValue(generated),
      sendMessage: vi.fn().mockImplementation(async (_tabId, message) => {
        captured = { ...message };
        return { success: true };
      }),
    });

    const outcome = await runContextMenuAction(
      parseContextMenuId(CONTEXT_MENU_GENERATE_PASSWORD_ID),
      { id: 7, url: 'https://github.com/login' },
      deps,
    );

    expect(outcome).toEqual({ status: 'generated' });
    expect(captured).toEqual({
      type: 'CONTEXT_FILL_VALUE',
      value: generated,
      isPassword: true,
    });
    expect(deps.pulseSuccess).toHaveBeenCalledTimes(1);
    expect(deps.checkRateLimit).toHaveBeenCalledWith(
      7,
      'context-menu:generate-password',
      expect.objectContaining({ maxRequests: 20 }),
    );
    expect(vi.mocked(secureClearString).mock.calls.map((call) => call[0])).toContain(generated);
  });

  it('fills a matching login, returns metadata-safe payload, and wipes secrets', async () => {
    const matchedItem = makeItem({ url: 'https://github.com', username: 'octocat' });
    const decryptedItem = {
      ...makeItem({ id: 'item-1', title: 'GitHub', username: 'octocat' }),
      password: 'super-secret-pw',
      otpCode: '123456',
    };
    let captured: unknown;
    const deps = makeDeps({
      getMatchingItems: vi.fn().mockResolvedValue(matchingResponse([matchedItem])),
      getCredentials: vi.fn().mockResolvedValue(credentialsResponse(decryptedItem)),
      sendMessage: vi.fn().mockImplementation(async (_tabId, message) => {
        captured = { ...message };
        return { success: true };
      }),
    });

    const outcome = await runContextMenuAction(
      parseContextMenuId('sp-login:item-1'),
      { id: 7, url: 'https://github.com/login' },
      deps,
    );

    expect(outcome).toEqual({ status: 'filled' });
    expect(captured).toEqual({
      type: 'CONTEXT_FILL_LOGIN',
      itemId: 'item-1',
      username: 'octocat',
      password: 'super-secret-pw',
      otp: '123456',
    });
    expect(deps.getCredentials).toHaveBeenCalledWith('item-1');
    expect(deps.pulseSuccess).toHaveBeenCalledTimes(1);
    expect(decryptedItem.password).toBe('');
    expect(decryptedItem.otpCode).toBe('');
    const cleared = vi.mocked(secureClearString).mock.calls.map((call) => call[0]);
    expect(cleared).toContain('super-secret-pw');
    expect(cleared).toContain('123456');
  });

  it('fills only the TOTP code for sp-otp', async () => {
    let captured: unknown;
    const deps = makeDeps({
      getMatchingItems: vi
        .fn()
        .mockResolvedValue(matchingResponse([makeItem({ url: 'https://github.com' })])),
      getCredentials: vi.fn().mockResolvedValue(
        credentialsResponse({
          ...makeItem(),
          password: 'super-secret-pw',
          otpCode: '123456',
        }),
      ),
      sendMessage: vi.fn().mockImplementation(async (_tabId, message) => {
        captured = { ...message };
        return { success: true };
      }),
    });

    const outcome = await runContextMenuAction(
      parseContextMenuId('sp-otp:item-1'),
      { id: 7, url: 'https://github.com/login' },
      deps,
    );

    expect(outcome).toEqual({ status: 'filled' });
    expect(captured).toEqual({
      type: 'CONTEXT_FILL_VALUE',
      value: '123456',
      isPassword: false,
    });
    expect(vi.mocked(secureClearString).mock.calls.map((call) => call[0])).toContain('123456');
  });

  it('rejects logins when the anti-phishing domain check fails', async () => {
    const deps = makeDeps({
      getMatchingItems: vi
        .fn()
        .mockResolvedValue(matchingResponse([makeItem({ url: 'https://paypal.com' })])),
    });

    const outcome = await runContextMenuAction(
      parseContextMenuId('sp-login:item-1'),
      { id: 7, url: 'https://paypal.com.evil.example/login' },
      deps,
    );

    expect(outcome).toEqual({ status: 'anti-phishing-blocked' });
    expect(deps.getCredentials).not.toHaveBeenCalled();
    expect(deps.sendMessage).not.toHaveBeenCalled();
    expect(deps.showToast).toHaveBeenCalledWith(
      7,
      expect.stringMatching(/Autofill blocked/i),
    );
  });

  it('rejects clicks for items that no longer match the tab', async () => {
    const deps = makeDeps({
      getMatchingItems: vi.fn().mockResolvedValue(matchingResponse([])),
    });

    const outcome = await runContextMenuAction(
      parseContextMenuId('sp-login:missing-item'),
      { id: 7, url: 'https://github.com/login' },
      deps,
    );

    expect(outcome).toEqual({ status: 'anti-phishing-blocked' });
    expect(deps.getCredentials).not.toHaveBeenCalled();
    expect(deps.sendMessage).not.toHaveBeenCalled();
  });

  it('reports vault locked and host disconnected states', async () => {
    const lockedDeps = makeDeps({
      getMatchingItems: vi.fn().mockResolvedValue({
        ...base,
        type: ExtensionResponseType.VAULT_LOCKED,
        message: 'Locked',
      } as ExtensionResponse),
    });
    const locked = await runContextMenuAction(
      parseContextMenuId('sp-login:item-1'),
      { id: 7, url: 'https://github.com/login' },
      lockedDeps,
    );
    expect(locked).toEqual({ status: 'vault-locked' });
    expect(lockedDeps.getCredentials).not.toHaveBeenCalled();

    const disconnectedDeps = makeDeps({
      getMatchingItems: vi.fn().mockRejectedValue(new Error('Handshake not complete')),
    });
    const disconnected = await runContextMenuAction(
      parseContextMenuId('sp-login:item-1'),
      { id: 7, url: 'https://github.com/login' },
      disconnectedDeps,
    );
    expect(disconnected).toEqual({ status: 'host-disconnected' });
    expect(disconnectedDeps.showToast).toHaveBeenCalledWith(
      7,
      expect.stringMatching(/not connected/i),
    );
  });

  it('enforces login URL scheme and rate limits', async () => {
    const schemeDeps = makeDeps();
    const schemeOutcome = await runContextMenuAction(
      parseContextMenuId('sp-login:item-1'),
      { id: 7, url: 'chrome://extensions' },
      schemeDeps,
    );
    expect(schemeOutcome).toEqual({ status: 'invalid-url' });
    expect(schemeDeps.getMatchingItems).not.toHaveBeenCalled();

    const limitedDeps = makeDeps({
      checkRateLimit: vi.fn().mockReturnValue(false),
    });
    const limitedOutcome = await runContextMenuAction(
      parseContextMenuId('sp-login:item-1'),
      { id: 7, url: 'https://github.com/login' },
      limitedDeps,
    );
    expect(limitedOutcome).toEqual({ status: 'rate-limited' });
    expect(limitedDeps.getMatchingItems).not.toHaveBeenCalled();
  });

  it('fills a card on HTTPS and wipes card number and CVV', async () => {
    const details = cardDetailsResponse();
    let captured: Record<string, unknown> | undefined;
    const deps = makeDeps({
      getCardDetails: vi.fn().mockResolvedValue(details),
      sendMessage: vi.fn().mockImplementation(async (_tabId, message) => {
        captured = { ...message };
        return { success: true };
      }),
    });

    const outcome = await runContextMenuAction(
      parseContextMenuId('sp-card:card-1'),
      { id: 7, url: 'https://shop.example/checkout' },
      deps,
    );

    expect(outcome).toEqual({ status: 'filled' });
    expect(captured).toEqual({
      type: 'CONTEXT_FILL_CARD',
      cardholderName: 'Jane Doe',
      cardNumber: '4242424242424242',
      expMonth: '08',
      expYear: '2028',
      cvv: '731',
    });
    expect(deps.getCardDetails).toHaveBeenCalledWith('card-1', 'https://shop.example/checkout');
    expect(details.cardNumber).toBe('');
    expect(details.cvv).toBe('');
    const cleared = vi.mocked(secureClearString).mock.calls.map((call) => call[0]);
    expect(cleared).toContain('4242424242424242');
    expect(cleared).toContain('731');
  });

  it('rejects card filling on non-HTTPS pages before contacting the host', async () => {
    const deps = makeDeps({
      getCardDetails: vi.fn().mockResolvedValue(cardDetailsResponse()),
    });

    const outcome = await runContextMenuAction(
      parseContextMenuId('sp-card:card-1'),
      { id: 7, url: 'http://shop.example/checkout' },
      deps,
    );

    expect(outcome).toEqual({ status: 'insecure-page' });
    expect(deps.getCardDetails).not.toHaveBeenCalled();
    expect(deps.sendMessage).not.toHaveBeenCalled();
    expect(deps.showToast).toHaveBeenCalledWith(7, expect.stringMatching(/HTTPS/i));
  });

  it('handles a cold-start click using only the parsed ID and fresh dependencies', async () => {
    const deps = makeDeps({
      getMatchingItems: vi
        .fn()
        .mockResolvedValue(matchingResponse([makeItem({ title: 'GitHub', url: 'https://github.com' })])),
      getCredentials: vi.fn().mockResolvedValue(
        credentialsResponse({
          ...makeItem(),
          password: 'cold-start-pw',
          otpCode: '',
        }),
      ),
    });

    const outcome = await runContextMenuAction(
      parseContextMenuId('sp-login:item-1'),
      { id: 7, url: 'https://github.com/login' },
      deps,
    );

    expect(outcome).toEqual({ status: 'filled' });
    expect(deps.sendMessage).toHaveBeenCalledTimes(1);
    const [tabId, message] = vi.mocked(deps.sendMessage).mock.calls[0]!;
    expect(tabId).toBe(7);
    expect((message as { type?: string }).type).toBe('CONTEXT_FILL_LOGIN');
  });

  it('treats a content-script no_target response as a failed send', async () => {
    const deps = makeDeps({
      generatePassword: vi.fn().mockReturnValue('G3n-Er@ted!Pass'),
      sendMessage: vi.fn().mockResolvedValue({ success: false, reason: 'no_target' }),
    });

    const outcome = await runContextMenuAction(
      parseContextMenuId(CONTEXT_MENU_GENERATE_PASSWORD_ID),
      { id: 7, url: 'https://github.com/login' },
      deps,
    );

    expect(outcome).toEqual({ status: 'no-target' });
    expect(deps.pulseSuccess).not.toHaveBeenCalled();
  });
});

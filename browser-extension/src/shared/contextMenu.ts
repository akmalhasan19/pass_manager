/**
 * Deterministic right-click context menu builder and click-action runner.
 *
 * Kept free of chrome.* globals so it can be unit tested with injected
 * dependencies. The background service worker supplies the real transport,
 * rate limiter, tab messaging, and icon helpers.
 *
 * SECURITY: Menu labels are derived only from non-secret metadata (title,
 * username, card brand/last4/expiry). Secret values are wiped with
 * secureClearString() in `finally` blocks.
 *
 * @module shared/contextMenu
 */

import {
  ExtensionResponseType,
  type CardDetailsResponse,
  type CardSummaryMetadata,
  type DecryptedCredentialsResponse,
  type EncryptedCredentialItem,
  type ExtensionResponse,
  type MatchingItemsResponse,
} from './protocol';
import { checkMultiDomainMatch } from './anti-phishing';
import { secureClearString } from './secureMemory';
import { generatePassword } from '@app-shared/passwordGenerator';
import type { RateLimitConfig } from './rateLimiter';

// ---------------------------------------------------------------------------
// Deterministic menu IDs
// ---------------------------------------------------------------------------

export const CONTEXT_MENU_ROOT_ID = 'sp-root';
export const CONTEXT_MENU_LOGIN_PARENT_ID = 'sp-login-parent';
export const CONTEXT_MENU_OTP_PARENT_ID = 'sp-otp-parent';
export const CONTEXT_MENU_CARD_PARENT_ID = 'sp-card-parent';
export const CONTEXT_MENU_GENERATE_PASSWORD_ID = 'sp-gen-pw';
export const CONTEXT_MENU_UNLOCK_ID = 'sp-unlock';
export const CONTEXT_MENU_SEPARATOR_ID = 'sp-separator';
export const CONTEXT_MENU_LOGIN_EMPTY_ID = 'sp-login-empty';
export const CONTEXT_MENU_CARD_EMPTY_ID = 'sp-card-empty';
export const CONTEXT_MENU_LOGIN_PREFIX = 'sp-login:';
export const CONTEXT_MENU_OTP_PREFIX = 'sp-otp:';
export const CONTEXT_MENU_CARD_PREFIX = 'sp-card:';

export const CONTEXT_MENU_MAX_LOGINS = 8;
export const CONTEXT_MENU_MAX_OTPS = 8;
export const CONTEXT_MENU_MAX_CARDS = 8;
export const CONTEXT_MENU_TARGET_TTL_MS = 30_000;
export const CONTEXT_MENU_REBUILD_DEBOUNCE_MS = 250;

export const CONTEXT_MENU_RATE_LIMITS: Record<'login' | 'card' | 'generate', RateLimitConfig> = {
  login: { maxRequests: 10, windowMs: 60_000 },
  card: { maxRequests: 10, windowMs: 60_000 },
  generate: { maxRequests: 20, windowMs: 60_000 },
};

const VALID_ITEM_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_URL_LENGTH = 2048;

export type ParsedContextMenuId =
  | { kind: 'root' }
  | { kind: 'login-parent' }
  | { kind: 'otp-parent' }
  | { kind: 'card-parent' }
  | { kind: 'generate-password' }
  | { kind: 'unlock' }
  | { kind: 'login'; itemId: string }
  | { kind: 'otp'; itemId: string }
  | { kind: 'card'; itemId: string };

/**
 * Parse a context menu item ID. Self-describing IDs keep the click handler
 * working after an MV3 service worker cold start with no RAM state.
 */
export function parseContextMenuId(menuItemId: unknown): ParsedContextMenuId | null {
  if (typeof menuItemId !== 'string') return null;
  switch (menuItemId) {
    case CONTEXT_MENU_ROOT_ID:
      return { kind: 'root' };
    case CONTEXT_MENU_LOGIN_PARENT_ID:
      return { kind: 'login-parent' };
    case CONTEXT_MENU_OTP_PARENT_ID:
      return { kind: 'otp-parent' };
    case CONTEXT_MENU_CARD_PARENT_ID:
      return { kind: 'card-parent' };
    case CONTEXT_MENU_GENERATE_PASSWORD_ID:
      return { kind: 'generate-password' };
    case CONTEXT_MENU_UNLOCK_ID:
      return { kind: 'unlock' };
    default:
      break;
  }

  const prefixes: Array<{
    prefix: string;
    kind: 'login' | 'otp' | 'card';
  }> = [
    { prefix: CONTEXT_MENU_LOGIN_PREFIX, kind: 'login' },
    { prefix: CONTEXT_MENU_OTP_PREFIX, kind: 'otp' },
    { prefix: CONTEXT_MENU_CARD_PREFIX, kind: 'card' },
  ];

  for (const { prefix, kind } of prefixes) {
    if (!menuItemId.startsWith(prefix)) continue;
    const itemId = menuItemId.slice(prefix.length);
    if (!VALID_ITEM_ID.test(itemId)) return null;
    return { kind, itemId };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Menu builder
// ---------------------------------------------------------------------------

export interface ContextMenuLoginCandidate {
  itemId: string;
  title?: string | null;
  username?: string | null;
  url?: string | null;
  additionalUrls?: string[] | null;
  /** True when the saved item has a TOTP secret configured. */
  hasOtp?: boolean;
}

export interface ContextMenuCardCandidate {
  itemId: string;
  title?: string | null;
  brand?: string | null;
  last4?: string | null;
  expiryDisplay?: string | null;
}

export interface ContextMenuSpec {
  id: string;
  title?: string;
  parentId?: string;
  contexts?: Array<'editable'>;
  enabled?: boolean;
  type?: 'normal' | 'separator';
}

export interface BuildContextMenuSpecsInput {
  vaultReady: boolean;
  pageUrl?: string | null;
  loginItems?: ContextMenuLoginCandidate[];
  cardItems?: ContextMenuCardCandidate[];
  /** Hide the card submenu when false (defaults to true). */
  cardAutofillEnabled?: boolean;
  /** When explicitly false, no menu items are produced. */
  enableContextMenu?: boolean;
}

/** Map a matching credential response item to builder metadata (zero secrets). */
export function toContextMenuLoginCandidate(
  item: EncryptedCredentialItem,
): ContextMenuLoginCandidate {
  const maybeFlagged = item as EncryptedCredentialItem & { hasOtp?: boolean };
  return {
    itemId: item.id,
    title: item.title,
    username: item.username,
    url: item.url,
    additionalUrls: item.additionalUrls ?? [],
    hasOtp:
      maybeFlagged.hasOtp === true ||
      (typeof item.otpCode === 'string' && item.otpCode.length > 0),
  };
}

/** Map a LIST_CARDS metadata summary to builder metadata (zero secrets). */
export function toContextMenuCardCandidate(
  card: CardSummaryMetadata,
): ContextMenuCardCandidate {
  return {
    itemId: card.itemId,
    title: card.title,
    brand: card.brand,
    last4: card.last4,
    expiryDisplay: card.expiryDisplay,
  };
}

function parseUrl(url: unknown): URL | null {
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_URL_LENGTH) {
    return null;
  }
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** True only for valid http: or https: URLs (max 2048 chars). */
export function isHttpOrHttpsUrl(url: unknown): url is string {
  const parsed = parseUrl(url);
  return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
}

/** True only for valid https: URLs (max 2048 chars). */
export function isHttpsUrl(url: unknown): url is string {
  const parsed = parseUrl(url);
  return parsed !== null && parsed.protocol === 'https:';
}

function getHostname(url: string): string {
  try {
    return new URL(url).hostname
      .trim()
      .toLowerCase()
      .replace(/^www\./, '')
      .replace(/\.+$/, '');
  } catch {
    return '';
  }
}

/** Strip control characters and cap label length; never receives secret values. */
function sanitizeLabel(value: unknown, maxLength = 80): string {
  if (typeof value !== 'string') return '';
  const cleaned = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function formatLoginLabel(item: ContextMenuLoginCandidate): string {
  const title = sanitizeLabel(item.title, 64);
  const username = sanitizeLabel(item.username, 64);
  if (title && username && title.toLowerCase() !== username.toLowerCase()) {
    return sanitizeLabel(`${title} (${username})`, 96);
  }
  return title || username || 'Untitled login';
}

function formatOtpLabel(item: ContextMenuLoginCandidate): string {
  const base = sanitizeLabel(item.title, 64) || sanitizeLabel(item.username, 64) || 'Untitled login';
  return sanitizeLabel(`${base} (2FA)`, 96);
}

const CARD_BRAND_LABELS: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  amex: 'Amex',
  jcb: 'JCB',
  discover: 'Discover',
  generic: 'Card',
};

function formatCardLabel(card: ContextMenuCardCandidate): string {
  const rawBrand = typeof card.brand === 'string' ? card.brand.trim().toLowerCase() : '';
  const brand =
    CARD_BRAND_LABELS[rawBrand] || sanitizeLabel(card.brand, 32) || 'Card';
  const digits = String(card.last4 ?? '')
    .replace(/\D/g, '')
    .slice(-4);
  const base = digits ? `${brand} •••• ${digits}` : `${brand} ••••`;
  const expiry = sanitizeLabel(card.expiryDisplay, 16);
  return sanitizeLabel(expiry ? `${base} (${expiry})` : base, 80);
}

function takeUniqueByItemId<T extends { itemId: string }>(items: T[], limit: number): T[] {
  const result: T[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || typeof item.itemId !== 'string') continue;
    if (!VALID_ITEM_ID.test(item.itemId)) continue;
    if (seen.has(item.itemId)) continue;
    seen.add(item.itemId);
    result.push(item);
    if (result.length >= limit) break;
  }
  return result;
}

/**
 * Build the deterministic flat list of chrome.contextMenus.create specs.
 * Locked/disconnected vaults only expose "Unlock SecurePass Manager".
 */
export function buildContextMenuSpecs(input: BuildContextMenuSpecsInput): ContextMenuSpec[] {
  if (input.enableContextMenu === false) {
    return [];
  }

  const editableContexts: Array<'editable'> = ['editable'];

  if (input.vaultReady !== true) {
    return [
      {
        id: CONTEXT_MENU_UNLOCK_ID,
        title: 'Unlock SecurePass Manager',
        contexts: editableContexts,
      },
    ];
  }

  const specs: ContextMenuSpec[] = [
    {
      id: CONTEXT_MENU_ROOT_ID,
      title: 'SecurePass Manager',
      contexts: editableContexts,
    },
  ];

  const pageUrl = typeof input.pageUrl === 'string' ? input.pageUrl : '';
  const isHttpPage = isHttpOrHttpsUrl(pageUrl);

  if (isHttpPage) {
    const loginItems = takeUniqueByItemId(
      Array.isArray(input.loginItems) ? input.loginItems : [],
      CONTEXT_MENU_MAX_LOGINS,
    );

    specs.push({
      id: CONTEXT_MENU_LOGIN_PARENT_ID,
      title: 'Autofill Login',
      parentId: CONTEXT_MENU_ROOT_ID,
      contexts: editableContexts,
    });

    if (loginItems.length === 0) {
      specs.push({
        id: CONTEXT_MENU_LOGIN_EMPTY_ID,
        title: '(No matching logins for this site)',
        parentId: CONTEXT_MENU_LOGIN_PARENT_ID,
        contexts: editableContexts,
        enabled: false,
      });
    } else {
      for (const item of loginItems) {
        specs.push({
          id: `${CONTEXT_MENU_LOGIN_PREFIX}${item.itemId}`,
          title: formatLoginLabel(item),
          parentId: CONTEXT_MENU_LOGIN_PARENT_ID,
          contexts: editableContexts,
        });
      }
    }

    const otpItems = takeUniqueByItemId(
      loginItems.filter((item) => item.hasOtp === true),
      CONTEXT_MENU_MAX_OTPS,
    );
    if (otpItems.length > 0) {
      specs.push({
        id: CONTEXT_MENU_OTP_PARENT_ID,
        title: 'Fill TOTP Code',
        parentId: CONTEXT_MENU_ROOT_ID,
        contexts: editableContexts,
      });
      for (const item of otpItems) {
        specs.push({
          id: `${CONTEXT_MENU_OTP_PREFIX}${item.itemId}`,
          title: formatOtpLabel(item),
          parentId: CONTEXT_MENU_OTP_PARENT_ID,
          contexts: editableContexts,
        });
      }
    }
  }

  const showCards =
    isHttpPage &&
    isHttpsUrl(pageUrl) &&
    input.cardAutofillEnabled !== false;

  if (showCards) {
    const cardItems = takeUniqueByItemId(
      Array.isArray(input.cardItems) ? input.cardItems : [],
      CONTEXT_MENU_MAX_CARDS,
    );

    specs.push({
      id: CONTEXT_MENU_CARD_PARENT_ID,
      title: 'Fill Credit Card',
      parentId: CONTEXT_MENU_ROOT_ID,
      contexts: editableContexts,
    });

    if (cardItems.length === 0) {
      specs.push({
        id: CONTEXT_MENU_CARD_EMPTY_ID,
        title: '(No saved cards)',
        parentId: CONTEXT_MENU_CARD_PARENT_ID,
        contexts: editableContexts,
        enabled: false,
      });
    } else {
      for (const card of cardItems) {
        specs.push({
          id: `${CONTEXT_MENU_CARD_PREFIX}${card.itemId}`,
          title: formatCardLabel(card),
          parentId: CONTEXT_MENU_CARD_PARENT_ID,
          contexts: editableContexts,
        });
      }
    }
  }

  if (isHttpPage) {
    specs.push({
      id: CONTEXT_MENU_SEPARATOR_ID,
      type: 'separator',
      parentId: CONTEXT_MENU_ROOT_ID,
      contexts: editableContexts,
    });
  }

  specs.push({
    id: CONTEXT_MENU_GENERATE_PASSWORD_ID,
    title: 'Generate & Fill Password',
    parentId: CONTEXT_MENU_ROOT_ID,
    contexts: editableContexts,
  });

  return specs;
}

// ---------------------------------------------------------------------------
// Click action runner
// ---------------------------------------------------------------------------

export type ContextFillMessage =
  | { type: 'CONTEXT_FILL_VALUE'; value: string; isPassword: boolean }
  | {
      type: 'CONTEXT_FILL_LOGIN';
      itemId: string;
      username: string;
      password: string;
      otp: string;
    }
  | {
      type: 'CONTEXT_FILL_CARD';
      cardholderName: string;
      cardNumber: string;
      expMonth: string;
      expYear: string;
      cvv: string;
    };

export interface ContextMenuTabInfo {
  id?: number;
  url?: string;
}

export interface ContextMenuActionDeps {
  checkRateLimit: (
    tabId: number | undefined,
    key: string,
    config: RateLimitConfig,
  ) => boolean;
  showToast: (tabId: number, message: string) => void | Promise<void>;
  getMatchingItems: (url: string) => Promise<ExtensionResponse>;
  getCredentials: (itemId: string) => Promise<ExtensionResponse>;
  getCardDetails: (itemId: string, pageUrl: string) => Promise<ExtensionResponse>;
  sendMessage: (
    tabId: number,
    message: ContextFillMessage,
  ) => Promise<unknown> | void;
  focusApp: (route: 'unlock') => Promise<ExtensionResponse | void> | void;
  generatePassword?: () => string;
  pulseSuccess: () => void;
}

export type ContextMenuActionOutcome =
  | { status: 'ignored' }
  | { status: 'unlocked' }
  | { status: 'generated' }
  | { status: 'filled' }
  | { status: 'invalid-url' }
  | { status: 'insecure-page' }
  | { status: 'rate-limited' }
  | { status: 'vault-locked' }
  | { status: 'host-disconnected' }
  | { status: 'anti-phishing-blocked' }
  | { status: 'no-secret' }
  | { status: 'no-target' }
  | { status: 'send-failed' }
  | { status: 'error' };

function getSendFailureOutcome(result: unknown): ContextMenuActionOutcome | null {
  if (
    result &&
    typeof result === 'object' &&
    (result as { success?: boolean }).success === false
  ) {
    const reason = (result as { reason?: string }).reason;
    return { status: reason === 'no_target' ? 'no-target' : 'send-failed' };
  }
  return null;
}

/**
 * Execute a context menu click. Stateless (cold-start safe): the item ID alone
 * identifies the action and item, and all secrets are wiped in `finally`.
 */
export async function runContextMenuAction(
  parsed: ParsedContextMenuId | null,
  tab: ContextMenuTabInfo | undefined,
  deps: ContextMenuActionDeps,
): Promise<ContextMenuActionOutcome> {
  if (!parsed) return { status: 'ignored' };

  if (parsed.kind === 'unlock') {
    try {
      await deps.focusApp('unlock');
      return { status: 'unlocked' };
    } catch {
      return { status: 'error' };
    }
  }

  if (
    parsed.kind === 'root' ||
    parsed.kind === 'login-parent' ||
    parsed.kind === 'otp-parent' ||
    parsed.kind === 'card-parent'
  ) {
    return { status: 'ignored' };
  }

  const tabId = tab?.id;
  const pageUrl = typeof tab?.url === 'string' ? tab.url : '';

  if (parsed.kind === 'generate-password') {
    if (tabId === undefined) return { status: 'invalid-url' };
    if (
      !deps.checkRateLimit(
        tabId,
        'context-menu:generate-password',
        CONTEXT_MENU_RATE_LIMITS.generate,
      )
    ) {
      await deps.showToast(tabId, 'Too many requests. Please wait a moment and try again.');
      return { status: 'rate-limited' };
    }

    let generated = '';
    let valuePayload: Extract<ContextFillMessage, { type: 'CONTEXT_FILL_VALUE' }> | null = null;
    try {
      generated =
        (deps.generatePassword ? deps.generatePassword() : generatePassword()) || '';
      if (!generated) {
        await deps.showToast(tabId, 'Could not generate a password.');
        return { status: 'error' };
      }
      valuePayload = { type: 'CONTEXT_FILL_VALUE', value: generated, isPassword: true };
      const result = await deps.sendMessage(tabId, valuePayload);
      const failure = getSendFailureOutcome(result);
      if (failure) return failure;
      deps.pulseSuccess();
      return { status: 'generated' };
    } catch {
      await deps.showToast(
        tabId,
        'Could not fill this field. Click inside a text field and try again.',
      );
      return { status: 'send-failed' };
    } finally {
      generated = secureClearString(generated);
      if (valuePayload) {
        valuePayload.value = secureClearString(valuePayload.value);
      }
    }
  }

  if (parsed.kind === 'login' || parsed.kind === 'otp') {
    if (tabId === undefined || !isHttpOrHttpsUrl(pageUrl)) {
      if (tabId !== undefined) {
        await deps.showToast(tabId, 'Autofill is only available on HTTP(S) pages.');
      }
      return { status: 'invalid-url' };
    }

    if (
      !deps.checkRateLimit(
        tabId,
        `context-menu:${parsed.kind}`,
        CONTEXT_MENU_RATE_LIMITS.login,
      )
    ) {
      await deps.showToast(tabId, 'Too many requests. Please wait a moment and try again.');
      return { status: 'rate-limited' };
    }

    let matching: ExtensionResponse;
    try {
      matching = await deps.getMatchingItems(pageUrl);
    } catch {
      await deps.showToast(
        tabId,
        'SecurePass Manager is not connected. Open the app and unlock your vault.',
      );
      return { status: 'host-disconnected' };
    }

    if (matching.type === ExtensionResponseType.VAULT_LOCKED) {
      await deps.showToast(tabId, 'Vault is locked. Unlock it in SecurePass Manager to autofill.');
      return { status: 'vault-locked' };
    }
    if (matching.type === ExtensionResponseType.HOST_SHUTDOWN) {
      await deps.showToast(tabId, 'SecurePass Manager is not connected. Reopen the app.');
      return { status: 'host-disconnected' };
    }
    if (matching.type === ExtensionResponseType.ERROR) {
      const message = (matching as { message?: string }).message ?? '';
      const isDisconnected = /not connected|handshake|session/i.test(message);
      await deps.showToast(
        tabId,
        isDisconnected
          ? 'SecurePass Manager is not connected. Open the app and unlock your vault.'
          : message || 'Could not verify this site before autofill.',
      );
      return { status: isDisconnected ? 'host-disconnected' : 'error' };
    }

    const matchingItems =
      matching.type === ExtensionResponseType.MATCHING_ITEMS_RESPONSE
        ? (matching as MatchingItemsResponse).items ?? []
        : [];
    const stored = matchingItems.find((item) => item.id === parsed.itemId);
    if (!stored) {
      await deps.showToast(tabId, 'Autofill blocked: this login no longer matches this site.');
      return { status: 'anti-phishing-blocked' };
    }

    const pageDomain = getHostname(pageUrl);
    const storedUrls = [stored.url, ...(stored.additionalUrls ?? [])].filter(
      (url): url is string => typeof url === 'string' && url.length > 0,
    );
    const matchResult = checkMultiDomainMatch(pageDomain, storedUrls);
    if (!matchResult.isSafe) {
      const label = stored.title || stored.username || 'this login';
      await deps.showToast(
        tabId,
        `Autofill blocked: this website does not match the saved site for "${label}".`,
      );
      return { status: 'anti-phishing-blocked' };
    }

    let password = '';
    let otp = '';
    let decrypted:
      | (EncryptedCredentialItem & { password?: string; otpCode?: string })
      | null = null;
    let loginPayload: Extract<ContextFillMessage, { type: 'CONTEXT_FILL_LOGIN' }> | null = null;
    let otpPayload: Extract<ContextFillMessage, { type: 'CONTEXT_FILL_VALUE' }> | null = null;

    try {
      let credentialsResponse: ExtensionResponse;
      try {
        credentialsResponse = await deps.getCredentials(parsed.itemId);
      } catch {
        await deps.showToast(
          tabId,
          'SecurePass Manager is not connected. Open the app and unlock your vault.',
        );
        return { status: 'host-disconnected' };
      }

      if (credentialsResponse.type === ExtensionResponseType.VAULT_LOCKED) {
        await deps.showToast(tabId, 'Vault is locked. Unlock it in SecurePass Manager to autofill.');
        return { status: 'vault-locked' };
      }
      if (credentialsResponse.type === ExtensionResponseType.HOST_SHUTDOWN) {
        await deps.showToast(tabId, 'SecurePass Manager is not connected. Reopen the app.');
        return { status: 'host-disconnected' };
      }
      if (credentialsResponse.type !== ExtensionResponseType.CREDENTIALS_RESPONSE) {
        const message =
          credentialsResponse.type === ExtensionResponseType.ERROR
            ? (credentialsResponse as { message?: string }).message ||
              'Unable to retrieve credentials.'
            : 'Unable to retrieve credentials.';
        await deps.showToast(tabId, message);
        return { status: 'error' };
      }

      decrypted = (credentialsResponse as DecryptedCredentialsResponse).item;
      const username =
        typeof decrypted?.username === 'string' && decrypted.username.length > 0
          ? decrypted.username
          : stored.username ?? '';
      password = typeof decrypted?.password === 'string' ? decrypted.password : '';
      otp = typeof decrypted?.otpCode === 'string' ? decrypted.otpCode : '';

      if (parsed.kind === 'otp') {
        if (!otp) {
          await deps.showToast(tabId, 'No OTP code available for this login.');
          return { status: 'no-secret' };
        }
        otpPayload = { type: 'CONTEXT_FILL_VALUE', value: otp, isPassword: false };
        const result = await deps.sendMessage(tabId, otpPayload);
        const failure = getSendFailureOutcome(result);
        if (failure) return failure;
        deps.pulseSuccess();
        return { status: 'filled' };
      }

      if (!username && !password && !otp) {
        await deps.showToast(tabId, 'No saved credentials available for this login.');
        return { status: 'no-secret' };
      }

      loginPayload = {
        type: 'CONTEXT_FILL_LOGIN',
        itemId: parsed.itemId,
        username,
        password,
        otp,
      };
      const result = await deps.sendMessage(tabId, loginPayload);
      const failure = getSendFailureOutcome(result);
      if (failure) return failure;
      deps.pulseSuccess();
      return { status: 'filled' };
    } catch {
      await deps.showToast(
        tabId,
        'Could not fill this page. Click inside a field and try again.',
      );
      return { status: 'send-failed' };
    } finally {
      // SECURITY: Wipe sensitive material before leaving scope.
      password = secureClearString(password);
      otp = secureClearString(otp);
      if (decrypted) {
        if (typeof decrypted.password === 'string') {
          decrypted.password = secureClearString(decrypted.password);
        }
        if (typeof decrypted.otpCode === 'string') {
          decrypted.otpCode = secureClearString(decrypted.otpCode);
        }
      }
      if (loginPayload) {
        loginPayload.password = secureClearString(loginPayload.password);
        loginPayload.otp = secureClearString(loginPayload.otp);
      }
      if (otpPayload) {
        otpPayload.value = secureClearString(otpPayload.value);
      }
    }
  }

  if (parsed.kind === 'card') {
    if (tabId === undefined || !isHttpsUrl(pageUrl)) {
      if (tabId !== undefined) {
        await deps.showToast(
          tabId,
          'Card filling is only available on HTTPS checkout pages.',
        );
      }
      return { status: 'insecure-page' };
    }

    if (
      !deps.checkRateLimit(tabId, 'context-menu:card', CONTEXT_MENU_RATE_LIMITS.card)
    ) {
      await deps.showToast(tabId, 'Too many requests. Please wait a moment and try again.');
      return { status: 'rate-limited' };
    }

    let cardResponse: ExtensionResponse;
    try {
      cardResponse = await deps.getCardDetails(parsed.itemId, pageUrl);
    } catch {
      await deps.showToast(
        tabId,
        'SecurePass Manager is not connected. Open the app and unlock your vault.',
      );
      return { status: 'host-disconnected' };
    }

    if (cardResponse.type === ExtensionResponseType.VAULT_LOCKED) {
      await deps.showToast(tabId, 'Vault is locked. Unlock in the desktop app.');
      return { status: 'vault-locked' };
    }
    if (cardResponse.type === ExtensionResponseType.HOST_SHUTDOWN) {
      await deps.showToast(tabId, 'SecurePass Manager is not connected. Reopen the app.');
      return { status: 'host-disconnected' };
    }
    if (cardResponse.type === ExtensionResponseType.ERROR) {
      const err = cardResponse as { code?: string; message?: string };
      await deps.showToast(tabId, err.message || 'Could not retrieve card details.');
      return { status: 'error' };
    }
    if (cardResponse.type !== ExtensionResponseType.CARD_DETAILS_RESPONSE) {
      await deps.showToast(tabId, 'Could not retrieve card details.');
      return { status: 'error' };
    }

    const details = cardResponse as CardDetailsResponse;
    let cardholderName = typeof details.cardholderName === 'string' ? details.cardholderName : '';
    let cardNumber = typeof details.cardNumber === 'string' ? details.cardNumber : '';
    let expMonth = typeof details.expMonth === 'string' ? details.expMonth : '';
    let expYear = typeof details.expYear === 'string' ? details.expYear : '';
    let cvv = typeof details.cvv === 'string' ? details.cvv : '';
    let cardPayload: Extract<ContextFillMessage, { type: 'CONTEXT_FILL_CARD' }> | null = null;

    try {
      cardPayload = {
        type: 'CONTEXT_FILL_CARD',
        cardholderName,
        cardNumber,
        expMonth,
        expYear,
        cvv,
      };
      const result = await deps.sendMessage(tabId, cardPayload);
      const failure = getSendFailureOutcome(result);
      if (failure) return failure;
      deps.pulseSuccess();
      return { status: 'filled' };
    } catch {
      await deps.showToast(
        tabId,
        'Could not fill this page. Click inside a card field and try again.',
      );
      return { status: 'send-failed' };
    } finally {
      // SECURITY: Wipe sensitive card material before leaving scope.
      cardholderName = secureClearString(cardholderName);
      cardNumber = secureClearString(cardNumber);
      expMonth = secureClearString(expMonth);
      expYear = secureClearString(expYear);
      cvv = secureClearString(cvv);
      details.cardholderName = secureClearString(details.cardholderName);
      details.cardNumber = secureClearString(details.cardNumber);
      details.expMonth = secureClearString(details.expMonth);
      details.expYear = secureClearString(details.expYear);
      details.cvv = secureClearString(details.cvv);
      if (cardPayload) {
        cardPayload.cardholderName = secureClearString(cardPayload.cardholderName);
        cardPayload.cardNumber = secureClearString(cardPayload.cardNumber);
        cardPayload.expMonth = secureClearString(cardPayload.expMonth);
        cardPayload.expYear = secureClearString(cardPayload.expYear);
        cardPayload.cvv = secureClearString(cardPayload.cvv);
      }
    }
  }

  return { status: 'ignored' };
}

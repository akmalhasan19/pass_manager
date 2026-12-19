/**
 * Pure orchestration for the `autofill-active-tab` keyboard shortcut.
 *
 * Kept free of chrome.* globals so it can be unit tested with injected
 * dependencies. The background service worker supplies the real transport,
 * rate limiter, tab messaging, and icon helpers.
 *
 * @module shared/autofillShortcut
 */

import {
  ExtensionResponseType,
  type DecryptedCredentialsResponse,
  type EncryptedCredentialItem,
  type ExtensionResponse,
  type MatchingItemsResponse,
} from './protocol';
import { checkMultiDomainMatch } from './anti-phishing';
import { secureClearString } from './secureMemory';
import type { RateLimitConfig } from './rateLimiter';

export const AUTOFILL_SHORTCUT_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 20,
  windowMs: 60_000,
};

export const AUTOFILL_CYCLE_WINDOW_MS = 2000;

export interface KeyboardAutofillState {
  tabId: number | null;
  domain: string;
  itemIds: string[];
  index: number;
  lastPressAt: number;
}

export const EMPTY_KEYBOARD_AUTOFILL_STATE: KeyboardAutofillState = {
  tabId: null,
  domain: '',
  itemIds: [],
  index: 0,
  lastPressAt: 0,
};

export interface KeyboardAutofillDeps {
  getActiveTab: () => Promise<{ id?: number; url?: string } | undefined>;
  checkRateLimit: (
    tabId: number | undefined,
    key: string,
    config: RateLimitConfig,
  ) => boolean;
  showToast: (tabId: number, message: string) => void | Promise<void>;
  getMatchingItems: (url: string) => Promise<ExtensionResponse>;
  getCredentials: (itemId: string) => Promise<ExtensionResponse>;
  sendAutofill: (
    tabId: number,
    payload: { username: string; password: string; otp: string },
  ) => void | Promise<void>;
  pulseSuccess: () => void;
}

export type KeyboardAutofillOutcome =
  | { status: 'ignored' }
  | { status: 'invalid-url' }
  | { status: 'rate-limited' }
  | { status: 'vault-locked' }
  | { status: 'no-match' }
  | { status: 'anti-phishing-blocked' }
  | { status: 'host-disconnected' }
  | { status: 'error' }
  | { status: 'autofilled'; itemId: string; title: string; index: number; total: number };

function normalizeHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
}

function getHostname(url: string): string {
  try {
    return normalizeHost(new URL(url).hostname);
  } catch {
    return '';
  }
}

/** True only for valid http(s) tab URLs. */
export function isSupportedAutofillUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Priority order: exact domain match -> favorite -> original host order. */
export function sortAutofillCandidates(
  items: EncryptedCredentialItem[],
  pageUrl: string,
): EncryptedCredentialItem[] {
  const pageHost = getHostname(pageUrl);
  return items
    .map((item, order) => ({
      item,
      order,
      exact: getHostname(item.url) === pageHost && pageHost.length > 0 ? 1 : 0,
    }))
    .sort((a, b) => {
      if (a.exact !== b.exact) return b.exact - a.exact;
      if (a.item.isFavorite !== b.item.isFavorite) return a.item.isFavorite ? -1 : 1;
      return a.order - b.order;
    })
    .map((entry) => entry.item);
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * Select the candidate for this keypress, cycling through multiple accounts
 * when the shortcut is pressed repeatedly within the cycle window on the same
 * tab and domain.
 */
export function selectAutofillCandidate(
  candidates: EncryptedCredentialItem[],
  tabId: number,
  pageUrl: string,
  now: number,
  state: KeyboardAutofillState,
): { item: EncryptedCredentialItem; index: number; state: KeyboardAutofillState } | null {
  if (candidates.length === 0) return null;
  const domain = getHostname(pageUrl);
  const ids = candidates.map((item) => item.id);
  const continues =
    state.tabId === tabId &&
    state.domain === domain &&
    now - state.lastPressAt >= 0 &&
    now - state.lastPressAt < AUTOFILL_CYCLE_WINDOW_MS &&
    sameIds(state.itemIds, ids);
  const index = continues ? (state.index + 1) % candidates.length : 0;
  return {
    item: candidates[index],
    index,
    state: {
      tabId,
      domain,
      itemIds: ids,
      index,
      lastPressAt: now,
    },
  };
}

/**
 * Run the full shortcut flow. Never logs or retains secrets: password/otp are
 * wiped in `finally` with `secureClearString`.
 */
export async function runKeyboardAutofill(
  deps: KeyboardAutofillDeps,
  state: KeyboardAutofillState,
  now: number = Date.now(),
): Promise<{ outcome: KeyboardAutofillOutcome; state: KeyboardAutofillState }> {
  const tab = await deps.getActiveTab();
  const tabId = tab?.id;
  if (tabId === undefined || !tab?.url || !isSupportedAutofillUrl(tab.url)) {
    return { outcome: { status: 'invalid-url' }, state };
  }

  if (!deps.checkRateLimit(tabId, 'autofill-active-tab', AUTOFILL_SHORTCUT_RATE_LIMIT)) {
    await deps.showToast(tabId, 'Too many autofill attempts. Please wait a moment and try again.');
    return { outcome: { status: 'rate-limited' }, state };
  }

  let matching: ExtensionResponse;
  try {
    matching = await deps.getMatchingItems(tab.url);
  } catch {
    await deps.showToast(
      tabId,
      'SecurePass Manager is not connected. Open the app and unlock your vault.',
    );
    return { outcome: { status: 'host-disconnected' }, state };
  }

  if (matching.type === ExtensionResponseType.VAULT_LOCKED) {
    await deps.showToast(tabId, 'Vault is locked. Unlock it in SecurePass Manager to autofill.');
    return { outcome: { status: 'vault-locked' }, state };
  }
  if (matching.type === ExtensionResponseType.HOST_SHUTDOWN) {
    await deps.showToast(tabId, 'SecurePass Manager is not connected. Reopen the app.');
    return { outcome: { status: 'host-disconnected' }, state };
  }
  if (matching.type === ExtensionResponseType.ERROR) {
    const message = (matching as { message?: string }).message ?? '';
    const isDisconnected = /not connected|handshake|session/i.test(message);
    await deps.showToast(
      tabId,
      isDisconnected
        ? 'SecurePass Manager is not connected. Open the app and unlock your vault.'
        : message || 'Unable to fetch matching credentials.',
    );
    return { outcome: { status: isDisconnected ? 'host-disconnected' : 'error' }, state };
  }
  if (matching.type === ExtensionResponseType.NO_MATCH_FOUND) {
    await deps.showToast(tabId, 'No matching credentials for this site.');
    return { outcome: { status: 'no-match' }, state };
  }
  if (matching.type !== ExtensionResponseType.MATCHING_ITEMS_RESPONSE) {
    await deps.showToast(tabId, 'No matching credentials for this site.');
    return { outcome: { status: 'no-match' }, state };
  }

  const rawItems = (matching as MatchingItemsResponse).items ?? [];
  const candidates = sortAutofillCandidates(rawItems, tab.url);
  const selection = selectAutofillCandidate(candidates, tabId, tab.url, now, state);
  if (!selection) {
    await deps.showToast(tabId, 'No matching credentials for this site.');
    return { outcome: { status: 'no-match' }, state };
  }

  const selected = selection.item;
  const pageDomain = getHostname(tab.url);
  const storedUrls = [selected.url, ...(selected.additionalUrls ?? [])].filter(Boolean);
  const matchResult = checkMultiDomainMatch(pageDomain, storedUrls);
  if (!matchResult.isSafe) {
    await deps.showToast(
      tabId,
      `Autofill blocked: this website does not match the saved site for "${selected.title || selected.username}".`,
    );
    return { outcome: { status: 'anti-phishing-blocked' }, state: selection.state };
  }

  let password = '';
  let otp = '';
  try {
    let credentialsResponse: ExtensionResponse;
    try {
      credentialsResponse = await deps.getCredentials(selected.id);
    } catch {
      await deps.showToast(
        tabId,
        'SecurePass Manager is not connected. Open the app and unlock your vault.',
      );
      return { outcome: { status: 'host-disconnected' }, state: selection.state };
    }

    if (credentialsResponse.type === ExtensionResponseType.VAULT_LOCKED) {
      await deps.showToast(tabId, 'Vault is locked. Unlock it in SecurePass Manager to autofill.');
      return { outcome: { status: 'vault-locked' }, state: selection.state };
    }
    if (credentialsResponse.type !== ExtensionResponseType.CREDENTIALS_RESPONSE) {
      const message =
        credentialsResponse.type === ExtensionResponseType.ERROR
          ? (credentialsResponse as { message?: string }).message ||
            'Unable to retrieve credentials.'
          : 'Unable to retrieve credentials.';
      await deps.showToast(tabId, message);
      return { outcome: { status: 'error' }, state: selection.state };
    }

    const decrypted = (credentialsResponse as DecryptedCredentialsResponse).item;
    password = typeof decrypted?.password === 'string' ? decrypted.password : '';
    otp = typeof decrypted?.otpCode === 'string' ? decrypted.otpCode : '';
    const username = decrypted?.username ?? selected.username ?? '';

    await deps.sendAutofill(tabId, { username, password, otp });
    deps.pulseSuccess();

    const label = selected.title || selected.username || 'credential';
    const suffix = candidates.length > 1 ? ` (${selection.index + 1}/${candidates.length})` : '';
    await deps.showToast(tabId, `Autofilled ${label}${suffix}`);
    return {
      outcome: {
        status: 'autofilled',
        itemId: selected.id,
        title: selected.title,
        index: selection.index,
        total: candidates.length,
      },
      state: selection.state,
    };
  } finally {
    // SECURITY: Wipe sensitive material before leaving scope
    password = secureClearString(password);
    otp = secureClearString(otp);
  }
}

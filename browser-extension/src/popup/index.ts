/**
 * Popup script for SecurePass Manager Browser Extension.
 *
 * Displays matching credentials for the active tab, provides copy/autofill
 * actions, vault status indicator, and search filtering.
 *
 * @module popup/index
 */

import {
  HostRequestType,
  ExtensionResponseType,
  ErrorCode,
  type GetMatchingItemsRequest,
  type CopyToClipboardRequest,
  type EncryptedCredentialItem,
  type MatchingItemsResponse,
  type NoMatchFoundResponse,
  type VaultLockedResponse,
  type ClipboardConfirmationResponse,
  type SearchItemsRequest,
  type SearchItemsResponse,
  type SearchItemMetadata,
  type ErrorResponse,
  type ExtensionResponse,
  type CardSummaryMetadata,
  type ListCardsRequest,
  type CardsListResponse,
  type GetCardDetailsRequest,
  type CardDetailsResponse,
  type GetItemCustomFieldsRequest,
  type ExtensionCustomFieldMeta,
  type ItemCustomFieldsResponse,
} from '../shared/protocol';
import { secureClearString } from '../shared/secureMemory';
import { generatePassword, generatePassphrase } from '@app-shared/passwordGenerator';
import {
  getFaviconUrl as resolveFaviconUrl,
  getMonogram,
  getMonogramColor,
} from '../shared/favicon';
import {
  getExtensionPreferences,
  type ExtensionPreferences,
} from '../shared/preferences';
import {
  escapeHtml,
} from '../shared/sanitize';

const statusDot = document.getElementById('statusDot')!;
const statusText = document.getElementById('statusText')!;
const pairingBanner = document.getElementById('pairingBanner');
const pairingCodeEl = document.getElementById('pairingCode');
const pairingMetaEl = document.getElementById('pairingMeta');
const vaultName = document.getElementById('vaultName')!;
const vaultBadge = document.getElementById('vaultBadge')!;
const vaultBadgeText = document.getElementById('vaultBadgeText')!;
const matchCount = document.getElementById('matchCount')!;
const searchWrapper = document.getElementById('searchWrapper')!;
const searchSeparator = document.getElementById('searchSeparator')!;
const searchInput = document.getElementById('searchInput') as HTMLInputElement;
const content = document.getElementById('content')!;
const cardsContent = document.getElementById('cardsContent')!;
const tabPasswords = document.getElementById('tabPasswords')!;
const tabCards = document.getElementById('tabCards')!;
const loadingState = document.getElementById('loadingState')!;
const refreshBtn = document.getElementById('refreshBtn')!;
const openAppBtn = document.getElementById('openAppBtn')!;
const settingsBtn = document.getElementById('settingsBtn')!;
const toast = document.getElementById('toast')!;
const generatorBtn = document.getElementById('generatorBtn')!;
const generatorSection = document.getElementById('generatorSection')!;
const genTabPassword = document.getElementById('genTabPassword')!;
const genTabPassphrase = document.getElementById('genTabPassphrase')!;
const generatorOutput = document.getElementById('generatorOutput') as HTMLInputElement;
const genLength = document.getElementById('genLength') as HTMLInputElement;
const genLengthValue = document.getElementById('genLengthValue')!;
const genLengthLabel = document.getElementById('genLengthLabel')!;
const genWords = document.getElementById('genWords') as HTMLInputElement;
const genWordsValue = document.getElementById('genWordsValue')!;
const genWordsLabel = document.getElementById('genWordsLabel')!;
const genRegenerateBtn = document.getElementById('genRegenerateBtn')!;
const genCopyBtn = document.getElementById('genCopyBtn')!;
const genFillBtn = document.getElementById('genFillBtn')!;

let allItems: EncryptedCredentialItem[] = [];
let expandedItemId: string | null = null;

// ---------------------------------------------------------------------------
// Fase 1 v0.18.0: custom fields metadata cache (RAM-only, metadata-only)
// ---------------------------------------------------------------------------

/**
 * Metadata-only cache of custom fields keyed by item ID.
 * Never contains secret values; lives only in popup RAM and is cleared on close.
 */
const customFieldsCache = new Map<string, ExtensionCustomFieldMeta[]>();

window.addEventListener('pagehide', () => {
  customFieldsCache.clear();
});

const CUSTOM_FIELD_TYPE_LABELS: Record<ExtensionCustomFieldMeta['fieldType'], string> = {
  hidden: 'Hidden',
  url: 'URL',
  date: 'Date',
  text: 'Text',
};

function getCustomFieldTypeLabel(fieldType: ExtensionCustomFieldMeta['fieldType']): string {
  return CUSTOM_FIELD_TYPE_LABELS[fieldType] ?? 'Text';
}

function renderCustomFieldBadge(customFieldCount?: number): string {
  if (!customFieldCount || customFieldCount <= 0) return '';
  return `<span class="custom-field-badge" title="${customFieldCount} custom field${customFieldCount === 1 ? '' : 's'}">🧩 ${customFieldCount}</span>`;
}
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let currentPreferences: ExtensionPreferences | null = null;

let activePopupTab: 'passwords' | 'cards' = 'passwords';
let cardSummaries: CardSummaryMetadata[] = [];
let activeTabId: number | null = null;
let activeTabUrl = '';
let activeTabIsHttps = false;

interface FillCardActionResult {
  success: boolean;
  reason?: string;
  message?: string;
}

const DEFAULT_VAULT_LOCKED_MESSAGE = 'Please unlock your vault in the SecurePass app.';
const HOST_DISCONNECTED_MESSAGE = 'SecurePass Manager is not connected to the browser extension.';
const HOST_DISCONNECTED_STEPS = [
  'Open SecurePass Manager and unlock your vault.',
  'Reload this popup or restart the browser extension.',
  'If the desktop app was updated, reinstall the native messaging host from Settings.',
];

function showToast(message: string, durationMs = 2500): void {
  if (toastTimer) clearTimeout(toastTimer);
  toast.textContent = message;
  toast.classList.add('visible');
  toastTimer = setTimeout(() => {
    toast.classList.remove('visible');
    toastTimer = null;
  }, durationMs);
}

function getFaviconUrl(url: string): string {
  return resolveFaviconUrl(url, currentPreferences?.enableExternalFavicons === true);
}

function renderFaviconHtml(url: string, title?: string): string {
  const faviconSrc = getFaviconUrl(url);
  if (faviconSrc) {
    return `<img src="${escapeHtml(faviconSrc)}" alt="" />`;
  }
  const monogram = getMonogram(url, title);
  const color = getMonogramColor(url);
  return `<span class="favicon-fallback" aria-hidden="true" style="background:${escapeHtml(color)}">${escapeHtml(monogram)}</span>`;
}

function getDisplayDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function setVaultStatus(locked: boolean): void {
  vaultBadge.className = locked ? 'vault-badge locked' : 'vault-badge unlocked';
  vaultBadgeText.textContent = locked ? 'Locked' : 'Unlocked';
  vaultBadge.setAttribute('aria-label', locked ? 'Vault locked' : 'Vault unlocked');
}

function setVaultName(name?: string): void {
  const nextName = name?.trim() || 'Active vault';
  vaultName.textContent = nextName;
  vaultName.title = nextName;
}

function setConnectionStatus(state: 'connected' | 'disconnected' | 'connecting', label: string): void {
  statusDot.className = `status-dot ${state}`;
  statusText.textContent = label;
}

function setMatchCount(count: number): void {
  if (count > 0) {
    matchCount.style.display = '';
    matchCount.textContent = String(count);
  } else {
    matchCount.style.display = 'none';
  }
}

async function fetchMatchingItems(): Promise<void> {
  try {
    currentPreferences = await getExtensionPreferences();
  } catch {
    // Keep privacy-first defaults if storage is unavailable.
  }
  setConnectionStatus('connecting', 'Connecting...');
  setVaultName('Checking vault...');
  searchWrapper.style.display = 'none';
  searchSeparator.style.display = 'none';
  content.innerHTML = '';
  content.appendChild(loadingState);
  loadingState.style.display = '';

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tab?.url) {
      setConnectionStatus('disconnected', 'No active tab');
      setVaultStatus(true);
      setVaultName('Unavailable');
      showEmptyState('No active tab detected.', 'Open a website to find matching credentials.');
      return;
    }

    const request: GetMatchingItemsRequest = {
      type: HostRequestType.GET_MATCHING_ITEMS,
      url: tab.url,
      requestId: crypto.randomUUID(),
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    const response = (await chrome.runtime.sendMessage(request)) as ExtensionResponse | undefined;

    if (!response) {
      setConnectionStatus('disconnected', 'Not connected');
      setVaultStatus(true);
      setVaultName('Unavailable');
      showHostDisconnectedState('No response from SecurePass Manager.');
      return;
    }

    handleResponse(response);
  } catch (error) {
    setConnectionStatus('disconnected', 'Not connected');
    setVaultStatus(true);
    setVaultName('Unavailable');
    showHostDisconnectedState(error instanceof Error ? error.message : 'Could not reach SecurePass Manager.');
  }
}

function handleResponse(response: ExtensionResponse): void {
  switch (response.type) {
    case ExtensionResponseType.MATCHING_ITEMS_RESPONSE: {
      const matching = response as MatchingItemsResponse & { vaultName?: string };
      setConnectionStatus('connected', 'Connected');
      setVaultStatus(false);
      setVaultName(matching.vaultName);
      allItems = matching.items || [];
      setMatchCount(allItems.length);
      renderItems(allItems);
      break;
    }
    case ExtensionResponseType.VAULT_LOCKED: {
      const locked = response as VaultLockedResponse;
      setConnectionStatus('connected', 'Vault locked');
      setVaultStatus(true);
      setVaultName('No vault unlocked');
      setMatchCount(0);
      showVaultLockedState(locked.message);
      break;
    }
    case ExtensionResponseType.NO_MATCH_FOUND: {
      const noMatch = response as NoMatchFoundResponse;
      setConnectionStatus('connected', 'Connected');
      setVaultStatus(false);
      setVaultName('Active vault');
      setMatchCount(0);
      showNoMatchState(noMatch.searchedDomain, noMatch.searchedUrl);
      break;
    }
    case ExtensionResponseType.HOST_SHUTDOWN: {
      const shutdown = response as { message: string };
      setConnectionStatus('disconnected', 'Host closed');
      setVaultStatus(true);
      setVaultName('Unavailable');
      setMatchCount(0);
      showHostDisconnectedState(shutdown.message);
      break;
    }
    case ExtensionResponseType.ERROR: {
      const err = response as ErrorResponse;
      if (
        err.code === ErrorCode.HANDSHAKE_REQUIRED
        || err.code === ErrorCode.INVALID_SESSION
        || err.code === ErrorCode.UNAUTHORIZED
      ) {
        setConnectionStatus('disconnected', 'Not connected');
        setVaultStatus(true);
        setVaultName('Unavailable');
        setMatchCount(0);
        showHostDisconnectedState(err.message);
      } else {
        setConnectionStatus('disconnected', 'Error');
        setVaultStatus(true);
        setVaultName('Unavailable');
        setMatchCount(0);
        showErrorState(err.message);
      }
      break;
    }
    default: {
      setConnectionStatus('disconnected', 'Unexpected response');
      setVaultStatus(true);
      setVaultName('Unavailable');
      showEmptyState('Unexpected response from desktop app.', 'Try refreshing.');
      break;
    }
  }
}

function showEmptyState(title: string, desc: string): void {
  searchWrapper.style.display = 'none';
  searchSeparator.style.display = 'none';
  content.innerHTML = `
    <div class="state-message">
      <span class="state-icon" aria-hidden="true">?</span>
      <div class="state-title">${escapeHtml(title)}</div>
      <div class="state-desc">${escapeHtml(desc)}</div>
    </div>
  `;
}

function showVaultLockedState(message?: string): void {
  searchWrapper.style.display = 'none';
  searchSeparator.style.display = 'none';
  const desc = message || DEFAULT_VAULT_LOCKED_MESSAGE;
  content.innerHTML = `
    <div class="state-message">
      <span class="state-icon state-icon-lock" aria-hidden="true">LOCK</span>
      <div class="state-title">Vault Locked</div>
      <div class="state-desc">${escapeHtml(desc)}</div>
      <button class="btn btn-primary state-action" id="statePrimaryAction" type="button">Open App</button>
    </div>
  `;
  document.getElementById('statePrimaryAction')?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'openApp', route: 'unlock' });
  });
}

function showNoMatchState(domain?: string, url?: string): void {
  // Fase 5: keep the vault search box visible so users can search the
  // whole vault even when nothing matches the current site.
  searchWrapper.style.display = '';
  searchSeparator.style.display = '';
  const searched = domain ? ` for ${escapeHtml(domain)}` : '';
  const targetUrl = url || '';
  const safeTargetUrl = targetUrl ? escapeHtml(targetUrl) : '';

  content.innerHTML = `
    <div class="state-message">
      <span class="state-icon" aria-hidden="true">0</span>
      <div class="state-title">No credentials found for this site${searched}</div>
      <div class="state-desc">Add this login from SecurePass Manager or save it after your next successful sign-in.</div>
      ${safeTargetUrl ? `<div class="state-domain" title="${safeTargetUrl}">${safeTargetUrl}</div>` : ''}
      <button class="btn btn-primary state-action" id="statePrimaryAction" type="button">Add New</button>
    </div>
  `;
  document.getElementById('statePrimaryAction')?.addEventListener('click', () => {
    chrome.runtime.sendMessage({
      action: 'openApp',
      route: 'newItem',
      prefillUrl: targetUrl,
      prefillTitle: targetUrl ? getDisplayDomain(targetUrl) : undefined,
    });
  });
}

function showHostDisconnectedState(message?: string): void {
  searchWrapper.style.display = 'none';
  searchSeparator.style.display = 'none';
  const detail = message || HOST_DISCONNECTED_MESSAGE;
  const steps = HOST_DISCONNECTED_STEPS.map((step) => `<li>${escapeHtml(step)}</li>`).join('');

  content.innerHTML = `
    <div class="state-message">
      <span class="state-icon" aria-hidden="true">!</span>
      <div class="state-title">Desktop App Not Connected</div>
      <div class="state-desc">${escapeHtml(detail)}</div>
      <ol class="state-troubleshooting">${steps}</ol>
      <div class="state-actions">
        <button class="btn btn-primary" id="statePrimaryAction" type="button">Open App</button>
        <button class="btn btn-secondary" id="stateSecondaryAction" type="button">Retry</button>
      </div>
    </div>
  `;
  document.getElementById('statePrimaryAction')?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'openApp' });
  });
  document.getElementById('stateSecondaryAction')?.addEventListener('click', () => {
    fetchMatchingItems();
  });
}

function showErrorState(message: string): void {
  searchWrapper.style.display = 'none';
  searchSeparator.style.display = 'none';
  content.innerHTML = `
    <div class="state-message">
      <span class="state-icon" aria-hidden="true">!</span>
      <div class="state-title">Connection Error</div>
      <div class="state-desc">${escapeHtml(message)}</div>
      <div class="state-actions">
        <button class="btn btn-primary" id="statePrimaryAction" type="button">Retry</button>
      </div>
    </div>
  `;
  document.getElementById('statePrimaryAction')?.addEventListener('click', () => {
    fetchMatchingItems();
  });
}

function renderItems(items: EncryptedCredentialItem[]): void {
  removeVaultSearchResults();
  if (items.length === 0) {
    showNoMatchState();
    return;
  }

  searchWrapper.style.display = '';
  searchSeparator.style.display = '';
  searchInput.value = '';
  expandedItemId = null;

  const fragment = document.createDocumentFragment();

  for (const item of items) {
    fragment.appendChild(createItemRow(item));
    fragment.appendChild(createActionsRow(item));
  }

  content.innerHTML = '';
  content.appendChild(fragment);
}

function createItemRow(item: EncryptedCredentialItem): HTMLElement {
  const itemEl = document.createElement('div');
  itemEl.className = 'credential-item';
  itemEl.dataset.id = item.id;

  const faviconHtml = renderFaviconHtml(item.url, item.title);
  const otpBadge = item.otpCode ? '<span class="otp-badge">OTP</span>' : '';
  const customFieldBadge = renderCustomFieldBadge(item.customFieldCount);

  itemEl.innerHTML = `
    <div class="credential-favicon">${faviconHtml}</div>
    <div class="credential-info">
      <div class="credential-title">${escapeHtml(item.title || 'Untitled')}${otpBadge}${customFieldBadge}</div>
      <div class="credential-username">${escapeHtml(item.username)}</div>
    </div>
    <div class="credential-row-actions" aria-label="Quick copy actions">
      <button class="icon-btn" data-action="copy-username" title="Copy username" aria-label="Copy username">U</button>
      <button class="icon-btn" data-action="copy-password" title="Copy password" aria-label="Copy password">P</button>
    </div>
    <div class="credential-chevron" aria-hidden="true">v</div>
  `;

  itemEl.addEventListener('click', () => toggleExpand(item.id));

  for (const btn of itemEl.querySelectorAll<HTMLButtonElement>('[data-action]')) {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      handleAction(btn.dataset.action!, item);
    });
  }

  return itemEl;
}

function createActionsRow(item: EncryptedCredentialItem): HTMLElement {
  const actionsRow = document.createElement('div');
  actionsRow.className = 'credential-actions-row';
  actionsRow.style.display = 'none';
  actionsRow.dataset.forId = item.id;

  const hasCustomFields = !!item.customFieldCount && item.customFieldCount > 0;

  const actions = document.createElement('div');
  actions.className = 'credential-actions';
  actions.innerHTML = `
    <div class="credential-detail">${escapeHtml(getDisplayDomain(item.url))}</div>
    <button class="action-btn primary" data-action="autofill">
      <span class="action-icon" aria-hidden="true">>></span> Autofill
    </button>
    <button class="action-btn" data-action="copy-username">
      <span class="action-icon" aria-hidden="true">U</span> Copy Username
    </button>
    <button class="action-btn" data-action="copy-password">
      <span class="action-icon" aria-hidden="true">P</span> Copy Password
    </button>
    ${item.otpCode ? `
    <button class="action-btn" data-action="copy-otp">
      <span class="action-icon" aria-hidden="true">#</span> Copy OTP
    </button>` : ''}
    ${hasCustomFields ? `
    <button class="action-btn" data-action="toggle-fields" aria-expanded="false">
      <span class="action-icon" aria-hidden="true">🧩</span> Fields
    </button>` : ''}
  `;

  const fieldsPanel = document.createElement('div');
  fieldsPanel.className = 'custom-fields-panel';
  fieldsPanel.dataset.fieldsForId = item.id;
  fieldsPanel.style.display = 'none';
  fieldsPanel.addEventListener('click', (event) => event.stopPropagation());

  actions.addEventListener('click', (event) => event.stopPropagation());

  for (const btn of actions.querySelectorAll<HTMLButtonElement>('[data-action]')) {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (btn.dataset.action === 'toggle-fields') {
        void toggleCustomFieldsPanel(item.id, fieldsPanel, btn);
        return;
      }
      handleAction(btn.dataset.action!, item);
    });
  }

  actionsRow.appendChild(actions);
  if (hasCustomFields) {
    actionsRow.appendChild(fieldsPanel);
  }
  return actionsRow;
}

function toggleExpand(itemId: string): void {
  const wasExpanded = expandedItemId === itemId;

  for (const el of content.querySelectorAll('.credential-item')) {
    el.classList.remove('expanded');
  }
  for (const row of content.querySelectorAll<HTMLElement>('.credential-actions-row')) {
    row.style.display = 'none';
  }

  if (wasExpanded) {
    expandedItemId = null;
    return;
  }

  expandedItemId = itemId;
  content.querySelector(`.credential-item[data-id="${CSS.escape(itemId)}"]`)?.classList.add('expanded');

  const actionsRow = content.querySelector(
    `.credential-actions-row[data-for-id="${CSS.escape(itemId)}"]`,
  ) as HTMLElement | null;
  if (actionsRow) actionsRow.style.display = '';
}

async function handleAction(action: string, item: EncryptedCredentialItem): Promise<void> {
  switch (action) {
    case 'copy-username':
      await copyToClipboard(item.id, 'username');
      break;
    case 'copy-password':
      await copyToClipboard(item.id, 'password');
      break;
    case 'copy-otp':
      await copyToClipboard(item.id, 'otp');
      break;
    case 'autofill':
      await triggerAutofill(item);
      break;
  }
}

async function copyToClipboard(
  itemId: string,
  field: 'username' | 'password' | 'otp' | 'custom_field',
  customFieldId?: string,
  customFieldLabel?: string,
): Promise<void> {
  const preferences = currentPreferences ?? await getExtensionPreferences();
  currentPreferences = preferences;
  const request: CopyToClipboardRequest = {
    type: HostRequestType.COPY_TO_CLIPBOARD,
    itemId,
    field,
    ...(field === 'custom_field' && customFieldId ? { customFieldId } : {}),
    clearAfterSeconds: preferences.clearClipboardAfterCopy
      ? preferences.clipboardClearAfterSeconds
      : undefined,
    requestId: crypto.randomUUID(),
    timestamp: Date.now(),
    protocolVersion: 1,
  };

  try {
    const response = (await chrome.runtime.sendMessage(request)) as ExtensionResponse | undefined;

    if (response?.type === ExtensionResponseType.CLIPBOARD_CONFIRMATION) {
      const conf = response as ClipboardConfirmationResponse;
      const label =
        field === 'custom_field'
          ? (customFieldLabel || 'Field')
          : field === 'otp'
            ? 'OTP code'
            : field === 'username'
              ? 'Username'
              : 'Password';
      showToast(`${label} copied - will clear in ${conf.clearAfterSeconds}s`);
    } else if (response?.type === ExtensionResponseType.VAULT_LOCKED) {
      showToast('Vault is locked. Unlock in the desktop app.');
    } else if (
      response?.type === ExtensionResponseType.ERROR &&
      (response as ErrorResponse).code === ErrorCode.CUSTOM_FIELD_NOT_FOUND
    ) {
      showToast('Custom field not found for this item.');
    } else {
      showToast('Failed to copy. Try again.');
    }
  } catch {
    showToast('Desktop app not connected. Open SecurePass Manager and retry.');
  }
}

// ---------------------------------------------------------------------------
// Fase 1 v0.18.0: lazy-loaded metadata-only custom fields panel
// ---------------------------------------------------------------------------

async function fetchItemCustomFields(
  itemId: string,
): Promise<ExtensionCustomFieldMeta[] | null> {
  const cached = customFieldsCache.get(itemId);
  if (cached) return cached;

  const request: GetItemCustomFieldsRequest = {
    type: HostRequestType.GET_ITEM_CUSTOM_FIELDS,
    itemId,
    requestId: crypto.randomUUID(),
    timestamp: Date.now(),
    protocolVersion: 1,
  };

  try {
    const response = (await chrome.runtime.sendMessage(request)) as ExtensionResponse | undefined;

    if (response?.type === ExtensionResponseType.ITEM_CUSTOM_FIELDS_RESPONSE) {
      const fields = (response as ItemCustomFieldsResponse).fields ?? [];
      customFieldsCache.set(itemId, fields);
      return fields;
    }
    if (response?.type === ExtensionResponseType.VAULT_LOCKED) {
      showToast('Vault is locked. Unlock in the desktop app.');
      return null;
    }
    if (response?.type === ExtensionResponseType.HOST_SHUTDOWN) {
      showToast('SecurePass Manager is closed. Open the app and retry.');
      return null;
    }
    if (response?.type === ExtensionResponseType.ERROR) {
      showToast((response as ErrorResponse).message || 'Could not load custom fields.');
      return null;
    }
    return null;
  } catch {
    showToast('Desktop app not connected. Open SecurePass Manager and retry.');
    return null;
  }
}

async function toggleCustomFieldsPanel(
  itemId: string,
  panel: HTMLElement,
  toggleBtn: HTMLButtonElement,
): Promise<void> {
  const isOpen = panel.style.display !== 'none';
  if (isOpen) {
    panel.style.display = 'none';
    toggleBtn.setAttribute('aria-expanded', 'false');
    return;
  }

  panel.style.display = '';
  toggleBtn.setAttribute('aria-expanded', 'true');

  if (panel.dataset.loaded === 'true') return;

  panel.innerHTML = '<div class="custom-fields-state">Loading fields...</div>';
  const fields = await fetchItemCustomFields(itemId);
  if (!panel.isConnected) return;

  if (fields === null) {
    panel.innerHTML = '<div class="custom-fields-state">Could not load custom fields.</div>';
    return;
  }

  panel.dataset.loaded = 'true';

  if (fields.length === 0) {
    panel.innerHTML = '<div class="custom-fields-state">No custom fields.</div>';
    return;
  }

  // SECURITY: metadata-only render (label + type badge + copy button).
  // Secret values are never received by the popup; copy runs in Main Process.
  panel.innerHTML = fields
    .map((field) => {
      const typeLabel = getCustomFieldTypeLabel(field.fieldType);
      const safeLabel = escapeHtml(field.label || 'Untitled field');
      return `
        <div class="custom-field-row">
          <span class="custom-field-label" title="${safeLabel}">${safeLabel}</span>
          <span class="custom-field-type">${escapeHtml(typeLabel)}</span>
          <button type="button" class="custom-field-copy" data-custom-field-id="${escapeHtml(field.id)}" title="Copy ${safeLabel}">Copy</button>
        </div>`;
    })
    .join('');

  for (const btn of panel.querySelectorAll<HTMLButtonElement>('[data-custom-field-id]')) {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      const fieldId = btn.dataset.customFieldId;
      if (!fieldId) return;
      const field = fields.find((entry) => entry.id === fieldId);
      void copyToClipboard(itemId, 'custom_field', fieldId, field?.label);
    });
  }
}

async function triggerAutofill(item: EncryptedCredentialItem): Promise<void> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      showToast('No active tab.');
      return;
    }

    const credRequest = {
      type: HostRequestType.GET_CREDENTIALS,
      itemId: item.id,
      includeOtp: true,
      requestId: crypto.randomUUID(),
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    const response = (await chrome.runtime.sendMessage(credRequest)) as ExtensionResponse | undefined;

    if (response?.type === ExtensionResponseType.CREDENTIALS_RESPONSE && 'item' in response) {
      const respItem = (response as { item: { password?: string; otpCode?: string; username: string } }).item;

      await chrome.tabs.sendMessage(tab.id, {
        action: 'autofill',
        username: item.username,
        password: respItem.password || '',
        otp: respItem.otpCode || '',
      });

      showToast('Autofill sent.');
    } else if (response?.type === ExtensionResponseType.VAULT_LOCKED) {
      showToast('Vault is locked. Unlock in the desktop app.');
    } else {
      showToast('Could not retrieve credentials.');
    }
  } catch {
    showToast('Autofill failed. Is the page loaded?');
  }
}

function filterItems(query: string): void {
  const q = query.toLowerCase().trim();
  let visibleCount = 0;

  for (const item of allItems) {
    const matches = !q
      || item.title.toLowerCase().includes(q)
      || item.username.toLowerCase().includes(q)
      || item.url.toLowerCase().includes(q);

    const row = content.querySelector(`.credential-item[data-id="${CSS.escape(item.id)}"]`) as HTMLElement | null;
    const actionRow = content.querySelector(`.credential-actions-row[data-for-id="${CSS.escape(item.id)}"]`) as HTMLElement | null;

    if (row) row.style.display = matches ? '' : 'none';
    if (actionRow) actionRow.style.display = matches && expandedItemId === item.id ? '' : 'none';
    if (matches) visibleCount++;
  }

  content.querySelector('.search-empty')?.remove();

  if (visibleCount === 0 && q) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'state-message search-empty';
    emptyEl.innerHTML = `
      <span class="state-icon" aria-hidden="true">?</span>
      <div class="state-title">No matches</div>
      <div class="state-desc">No credentials match "${escapeHtml(query)}".</div>
    `;
    content.appendChild(emptyEl);
  }

  setMatchCount(visibleCount);
}

openAppBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ action: 'openApp', route: 'home' });
});

refreshBtn.addEventListener('click', () => {
  if (activePopupTab === 'cards') {
    void fetchCards();
  } else {
    void fetchMatchingItems();
  }
});

settingsBtn.addEventListener('click', () => {
  // Open settings page in a new tab
  chrome.tabs.create({
    url: chrome.runtime.getURL('src/popup/settings.html'),
    active: false,
  });
  window.close();
});

searchInput.addEventListener('input', () => {
  const query = searchInput.value.trim();
  if (vaultSearchTimer) clearTimeout(vaultSearchTimer);

  if (!query) {
    removeVaultSearchResults();
    filterItems('');
    return;
  }

  vaultSearchTimer = setTimeout(() => {
    void runVaultSearch(query);
  }, 180);
});

// ---------------------------------------------------------------------------
// Fase 5: vault-wide search (SEARCH_ITEMS) -> "Other Vault Items"
// ---------------------------------------------------------------------------

let vaultSearchTimer: ReturnType<typeof setTimeout> | null = null;

async function runVaultSearch(query: string): Promise<void> {
  const request: SearchItemsRequest = {
    type: HostRequestType.SEARCH_ITEMS,
    query,
    requestId: crypto.randomUUID(),
    timestamp: Date.now(),
    protocolVersion: 1,
  };

  try {
    const response = (await chrome.runtime.sendMessage(request)) as ExtensionResponse | undefined;
    if (response?.type === ExtensionResponseType.SEARCH_ITEMS_RESPONSE) {
      renderVaultSearchResults((response as SearchItemsResponse).items);
    } else if (response?.type === ExtensionResponseType.VAULT_LOCKED) {
      showToast('Vault is locked. Unlock in the desktop app.');
    }
  } catch {
    // Keep the local domain-filter state on transport errors.
  }
}

function removeVaultSearchResults(): void {
  document.getElementById('vaultSearchResults')?.remove();
}

function renderVaultSearchResults(items: SearchItemMetadata[]): void {
  removeVaultSearchResults();

  const knownIds = new Set(allItems.map((item) => item.id));
  const others = items.filter((item) => !knownIds.has(item.id));
  if (others.length === 0) return;

  const section = document.createElement('div');
  section.id = 'vaultSearchResults';
  section.className = 'vault-search-results';

  const heading = document.createElement('div');
  heading.className = 'vault-search-heading';
  heading.textContent = 'Other Vault Items';
  section.appendChild(heading);

  for (const item of others) {
    const row = document.createElement('div');
    row.className = 'credential-item';
    row.dataset.id = item.id;

    const faviconHtml = renderFaviconHtml(item.url, item.title);
    const hasCustomFields = !!item.customFieldCount && item.customFieldCount > 0;

    row.innerHTML = `
      <div class="credential-favicon">${faviconHtml}</div>
      <div class="credential-info">
        <div class="credential-title">${escapeHtml(item.title || 'Untitled')}${renderCustomFieldBadge(item.customFieldCount)}</div>
        <div class="credential-username">${escapeHtml(item.username)}</div>
      </div>
      <div class="credential-row-actions">
        ${hasCustomFields ? '<button type="button" class="fields-toggle-btn" aria-expanded="false">Fields</button>' : ''}
      </div>
      <div class="credential-chevron" aria-hidden="true">></div>
    `;

    const fieldsPanel = document.createElement('div');
    fieldsPanel.className = 'custom-fields-panel';
    fieldsPanel.dataset.fieldsForId = item.id;
    fieldsPanel.style.display = 'none';
    fieldsPanel.addEventListener('click', (event) => event.stopPropagation());

    const fieldsToggle = row.querySelector<HTMLButtonElement>('.fields-toggle-btn');
    if (hasCustomFields && fieldsToggle) {
      fieldsToggle.addEventListener('click', (event) => {
        event.stopPropagation();
        void toggleCustomFieldsPanel(item.id, fieldsPanel, fieldsToggle);
      });
    }

    row.addEventListener('click', () => {
      void triggerAutofill({
        id: item.id,
        title: item.title,
        username: item.username,
        url: item.url,
      } as EncryptedCredentialItem);
    });

    section.appendChild(row);
    if (hasCustomFields) {
      section.appendChild(fieldsPanel);
    }
  }

  content.appendChild(section);
}

// ---------------------------------------------------------------------------
// Fase 3: Saved Cards tab (metadata-only list, on-click details retrieval)
// ---------------------------------------------------------------------------

function renderCardsState(
  title: string,
  desc: string,
  actionLabel?: string,
  onAction?: () => void,
): void {
  cardsContent.innerHTML = `
    <div class="state-message">
      <span class="state-icon" aria-hidden="true">CARD</span>
      <div class="state-title">${escapeHtml(title)}</div>
      <div class="state-desc">${escapeHtml(desc)}</div>
      ${actionLabel ? `<button class="btn btn-primary state-action" id="cardsStateAction" type="button">${escapeHtml(actionLabel)}</button>` : ''}
    </div>
  `;
  if (actionLabel && onAction) {
    document.getElementById('cardsStateAction')?.addEventListener('click', onAction);
  }
}

async function fetchCards(): Promise<void> {
  renderCardsState('Loading cards...', 'Reading saved cards from your vault.');

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = tab?.id ?? null;
    activeTabUrl = typeof tab?.url === 'string' ? tab.url : '';
    activeTabIsHttps =
      activeTabUrl.startsWith('https://') && activeTabUrl.length <= 2048;

    const request: ListCardsRequest = {
      type: HostRequestType.LIST_CARDS,
      requestId: crypto.randomUUID(),
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    const response = (await chrome.runtime.sendMessage(request)) as ExtensionResponse | undefined;

    if (!response) {
      setConnectionStatus('disconnected', 'Not connected');
      renderCardsState(
        'Desktop App Not Connected',
        'No response from SecurePass Manager.',
        'Retry',
        () => void fetchCards(),
      );
      return;
    }

    if (response.type === ExtensionResponseType.CARDS_LIST_RESPONSE) {
      cardSummaries = (response as CardsListResponse).cards || [];
      setConnectionStatus('connected', 'Connected');
      setVaultStatus(false);
      setVaultName('Active vault');
      setMatchCount(cardSummaries.length);
      renderCards();
      return;
    }

    cardSummaries = [];
    setMatchCount(0);

    if (response.type === ExtensionResponseType.VAULT_LOCKED) {
      const locked = response as VaultLockedResponse;
      setConnectionStatus('connected', 'Vault locked');
      setVaultStatus(true);
      setVaultName('No vault unlocked');
      renderCardsState(
        'Vault Locked',
        locked.message || DEFAULT_VAULT_LOCKED_MESSAGE,
        'Open App',
        () => chrome.runtime.sendMessage({ action: 'openApp', route: 'unlock' }),
      );
      return;
    }

    if (response.type === ExtensionResponseType.HOST_SHUTDOWN) {
      const shutdown = response as { message: string };
      setConnectionStatus('disconnected', 'Host closed');
      setVaultStatus(true);
      setVaultName('Unavailable');
      renderCardsState('Desktop App Not Connected', shutdown.message, 'Retry', () => void fetchCards());
      return;
    }

    if (response.type === ExtensionResponseType.ERROR) {
      const err = response as ErrorResponse;
      setConnectionStatus('disconnected', 'Error');
      setVaultStatus(true);
      setVaultName('Unavailable');
      renderCardsState('Could Not Load Cards', err.message, 'Retry', () => void fetchCards());
      return;
    }

    setConnectionStatus('disconnected', 'Unexpected response');
    renderCardsState(
      'Unexpected response from desktop app.',
      'Try refreshing or reopening the popup.',
      'Retry',
      () => void fetchCards(),
    );
  } catch (error) {
    setConnectionStatus('disconnected', 'Not connected');
    setVaultStatus(true);
    setVaultName('Unavailable');
    renderCardsState(
      'Desktop App Not Connected',
      error instanceof Error ? error.message : 'Could not reach SecurePass Manager.',
      'Retry',
      () => void fetchCards(),
    );
  }
}

function renderCards(): void {
  cardsContent.innerHTML = '';

  if (cardSummaries.length === 0) {
    renderCardsState(
      'No cards saved',
      'Add a payment card in SecurePass Manager to fill checkout forms.',
    );
    return;
  }

  const hint = document.createElement('div');
  hint.className = 'card-hint';
  hint.textContent = activeTabIsHttps
    ? 'Cards are only filled when you click a button. Never filled automatically.'
    : 'Open an HTTPS checkout page to fill or copy card details.';
  cardsContent.appendChild(hint);

  for (const card of cardSummaries) {
    const row = document.createElement('div');
    row.className = 'card-row';
    row.dataset.itemId = card.itemId;

    const main = document.createElement('div');
    main.className = 'card-main';

    const brand = document.createElement('span');
    brand.className = 'card-brand';
    brand.textContent = (card.brand || 'generic').toUpperCase();

    const info = document.createElement('div');
    info.className = 'card-info';

    const number = document.createElement('div');
    number.className = 'card-number';
    number.textContent = card.last4 ? `•••• ${card.last4}` : '••••';

    const meta = document.createElement('div');
    meta.className = 'card-meta';
    meta.textContent =
      [card.title, card.expiryDisplay].filter(Boolean).join(' · ') ||
      card.cardholderName ||
      '';

    info.appendChild(number);
    info.appendChild(meta);
    main.appendChild(brand);
    main.appendChild(info);

    const actions = document.createElement('div');
    actions.className = 'card-actions';

    const fillBtn = document.createElement('button');
    fillBtn.type = 'button';
    fillBtn.className = 'action-btn primary';
    fillBtn.textContent = 'Fill Card';
    fillBtn.disabled = !activeTabIsHttps;
    fillBtn.title = activeTabIsHttps ? 'Fill the payment form on this page' : 'Open an HTTPS checkout page first';
    fillBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      void fillCardFromPopup(card);
    });

    const copyNumberBtn = document.createElement('button');
    copyNumberBtn.type = 'button';
    copyNumberBtn.className = 'action-btn';
    copyNumberBtn.textContent = 'Copy Number';
    copyNumberBtn.disabled = !activeTabIsHttps;
    copyNumberBtn.title = 'Copy for forms inside cross-origin iframes';
    copyNumberBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      void copyCardField(card, 'number');
    });

    const copyCvvBtn = document.createElement('button');
    copyCvvBtn.type = 'button';
    copyCvvBtn.className = 'action-btn';
    copyCvvBtn.textContent = 'Copy CVV';
    copyCvvBtn.disabled = !activeTabIsHttps;
    copyCvvBtn.title = 'Copy for forms inside cross-origin iframes';
    copyCvvBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      void copyCardField(card, 'cvv');
    });

    actions.appendChild(fillBtn);
    actions.appendChild(copyNumberBtn);
    actions.appendChild(copyCvvBtn);
    row.appendChild(main);
    row.appendChild(actions);
    cardsContent.appendChild(row);
  }
}

async function fillCardFromPopup(card: CardSummaryMetadata): Promise<void> {
  if (!activeTabIsHttps) {
    showToast('Open an HTTPS checkout page to fill a card.');
    return;
  }
  if (activeTabId === null) {
    showToast('No active tab.');
    return;
  }
  try {
    const response = (await chrome.runtime.sendMessage({
      action: 'FILL_CARD',
      itemId: card.itemId,
    })) as FillCardActionResult | undefined;
    if (response?.success) {
      showToast('Card details filled.');
    } else {
      showToast(response?.message || 'Could not fill card details.');
    }
  } catch {
    showToast('Card fill failed. Is the page loaded?');
  }
}

async function copyCardField(
  card: CardSummaryMetadata,
  field: 'number' | 'cvv',
): Promise<void> {
  if (!activeTabIsHttps) {
    showToast('Open an HTTPS checkout page to copy card details.');
    return;
  }

  const request: GetCardDetailsRequest = {
    type: HostRequestType.GET_CARD_DETAILS,
    itemId: card.itemId,
    pageUrl: activeTabUrl,
    requestId: crypto.randomUUID(),
    timestamp: Date.now(),
    protocolVersion: 1,
  };

  try {
    const response = (await chrome.runtime.sendMessage(request)) as ExtensionResponse | undefined;

    if (response?.type === ExtensionResponseType.CARD_DETAILS_RESPONSE) {
      const details = response as CardDetailsResponse;
      let value = field === 'number' ? (details.cardNumber || '') : (details.cvv || '');
      try {
        const label = field === 'number' ? 'Card number' : 'CVV';
        if (!value) {
          showToast(`${label} is empty.`);
          return;
        }
        try {
          await navigator.clipboard.writeText(value);
        } catch {
          showToast('Copy failed. Select the value and copy manually.');
          return;
        }

        let preferences = currentPreferences;
        if (!preferences) {
          try {
            preferences = await getExtensionPreferences();
            currentPreferences = preferences;
          } catch {
            preferences = null;
          }
        }

        if (preferences?.clearClipboardAfterCopy) {
          const seconds = preferences.clipboardClearAfterSeconds;
          scheduleGeneratorClipboardClear(seconds);
          showToast(`${label} copied - will clear in ${seconds}s`);
        } else {
          showToast(`${label} copied.`);
        }
      } finally {
        // SECURITY: Wipe card material before leaving scope.
        value = secureClearString(value);
        details.cardholderName = secureClearString(details.cardholderName);
        details.cardNumber = secureClearString(details.cardNumber);
        details.expMonth = secureClearString(details.expMonth);
        details.expYear = secureClearString(details.expYear);
        details.cvv = secureClearString(details.cvv);
      }
      return;
    }

    if (response?.type === ExtensionResponseType.VAULT_LOCKED) {
      showToast('Vault is locked. Unlock in the desktop app.');
    } else if (response?.type === ExtensionResponseType.HOST_SHUTDOWN) {
      showToast('SecurePass Manager is closed. Open the app and retry.');
    } else if (response?.type === ExtensionResponseType.ERROR) {
      showToast((response as ErrorResponse).message || 'Could not retrieve card details.');
    } else {
      showToast('Could not retrieve card details.');
    }
  } catch {
    showToast('Desktop app not connected. Open SecurePass Manager and retry.');
  }
}

function switchPopupTab(tab: 'passwords' | 'cards'): void {
  if (activePopupTab === tab) return;
  activePopupTab = tab;
  const isCards = tab === 'cards';

  tabPasswords.classList.toggle('active', !isCards);
  tabCards.classList.toggle('active', isCards);
  tabPasswords.setAttribute('aria-selected', String(!isCards));
  tabCards.setAttribute('aria-selected', String(isCards));

  content.style.display = isCards ? 'none' : '';
  cardsContent.style.display = isCards ? '' : 'none';

  if (isCards) {
    searchWrapper.style.display = 'none';
    searchSeparator.style.display = 'none';
    void fetchCards();
  } else {
    void fetchMatchingItems();
  }
}

tabPasswords.addEventListener('click', () => switchPopupTab('passwords'));
tabCards.addEventListener('click', () => switchPopupTab('cards'));

// ---------------------------------------------------------------------------
// Fase 5: popup password/passphrase generator (shared generator module)
// ---------------------------------------------------------------------------

let generatorMode: 'password' | 'passphrase' = 'password';

function refreshGenerator(): void {
  generatorOutput.value = generateCurrentValue();
}

function setGeneratorMode(mode: 'password' | 'passphrase'): void {
  generatorMode = mode;
  const isPassword = mode === 'password';
  genTabPassword.classList.toggle('active', isPassword);
  genTabPassphrase.classList.toggle('active', !isPassword);
  genTabPassword.setAttribute('aria-selected', String(isPassword));
  genTabPassphrase.setAttribute('aria-selected', String(!isPassword));
  genLengthLabel.style.display = isPassword ? '' : 'none';
  genWordsLabel.style.display = isPassword ? 'none' : '';
  refreshGenerator();
}

generatorBtn.addEventListener('click', () => {
  const isHidden = generatorSection.style.display === 'none';
  generatorSection.style.display = isHidden ? '' : 'none';
  if (isHidden && !generatorOutput.value) {
    refreshGenerator();
  }
});

genTabPassword.addEventListener('click', () => setGeneratorMode('password'));
genTabPassphrase.addEventListener('click', () => setGeneratorMode('passphrase'));

genLength.addEventListener('input', () => {
  genLengthValue.textContent = genLength.value;
  refreshGenerator();
});

genWords.addEventListener('input', () => {
  genWordsValue.textContent = genWords.value;
  refreshGenerator();
});

genRegenerateBtn.addEventListener('click', () => {
  refreshGenerator();
});

function scheduleGeneratorClipboardClear(seconds: number): void {
  // Delegate to the background service worker so the clear still happens if
  // the popup closes before the timer expires.
  try {
    void chrome.runtime
      .sendMessage({ action: 'scheduleClipboardClear', seconds })
      .catch(() => {});
  } catch {
    // Ignore messaging failures; local fallback timer still runs.
  }
  setTimeout(() => {
    navigator.clipboard?.writeText('').catch(() => {});
  }, seconds * 1000);
}

genCopyBtn.addEventListener('click', () => {
  const value = generatorOutput.value;
  if (!value) {
    refreshGenerator();
    return;
  }
  navigator.clipboard
    .writeText(value)
    .then(async () => {
      let preferences = currentPreferences;
      if (!preferences) {
        try {
          preferences = await getExtensionPreferences();
          currentPreferences = preferences;
        } catch {
          preferences = null;
        }
      }
      if (preferences?.clearClipboardAfterCopy) {
        const seconds = preferences.clipboardClearAfterSeconds;
        scheduleGeneratorClipboardClear(seconds);
        showToast(`Copied! Will clear in ${seconds}s`);
      } else {
        showToast('Copied!');
      }
    })
    .catch(() => showToast('Copy failed. Select the value and copy manually.'));
});

genFillBtn.addEventListener('click', () => {
  void (async () => {
    const value = generatorOutput.value || generateCurrentValue();
    generatorOutput.value = value;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) {
        showToast('No active tab.');
        return;
      }
      await chrome.tabs.sendMessage(tab.id, {
        action: 'autofill',
        username: '',
        password: value,
        otp: '',
      });
      showToast('Generated credential filled.');
    } catch {
      showToast('Fill failed. Is the page loaded?');
    }
  })();
});

function generateCurrentValue(): string {
  return generatorMode === 'passphrase'
    ? generatePassphrase({ wordCount: Number(genWords.value) }).value
    : generatePassword({ length: Number(genLength.value) });
}

// ---------------------------------------------------------------------------
// Pairing SAS banner (WS handshake waiting for desktop confirmation)
// ---------------------------------------------------------------------------

interface PairingStatePayload {
  pairingId: string;
  sasCode: string;
  expiresAt: number;
  expiresInMs: number;
}

let pairingCountdownTimer: ReturnType<typeof setInterval> | null = null;

function stopPairingCountdown(): void {
  if (pairingCountdownTimer) {
    clearInterval(pairingCountdownTimer);
    pairingCountdownTimer = null;
  }
}

function renderPairingBanner(pairing: PairingStatePayload | null | undefined): void {
  if (!pairingBanner || !pairingCodeEl || !pairingMetaEl) return;

  if (!pairing || typeof pairing.sasCode !== 'string' || pairing.sasCode.length === 0) {
    pairingBanner.style.display = 'none';
    pairingCodeEl.textContent = '------';
    stopPairingCountdown();
    return;
  }

  pairingBanner.style.display = '';
  pairingCodeEl.textContent = pairing.sasCode;

  const updateMeta = (): void => {
    const remainingSeconds = Math.max(0, Math.ceil((pairing.expiresAt - Date.now()) / 1000));
    pairingMetaEl.textContent =
      remainingSeconds > 0
        ? `Waiting for approval in SecurePass Manager - expires in ${remainingSeconds}s`
        : 'Pairing request expired. Reload the extension to try again.';
  };

  stopPairingCountdown();
  updateMeta();
  pairingCountdownTimer = setInterval(updateMeta, 1000);
}

async function initPairingBanner(): Promise<void> {
  try {
    const response = (await chrome.runtime.sendMessage({ action: 'getPairingState' })) as
      | { pairing?: PairingStatePayload | null }
      | undefined;
    renderPairingBanner(response?.pairing ?? null);
  } catch {
    renderPairingBanner(null);
  }

  try {
    chrome.runtime.onMessage.addListener((message: { action?: string; pairing?: PairingStatePayload | null }) => {
      if (message?.action === 'pairingStateChanged') {
        renderPairingBanner(message.pairing ?? null);
      }
      return false;
    });
  } catch {
    // Listener setup failure must not break the popup.
  }
}

fetchMatchingItems();
void initPairingBanner();

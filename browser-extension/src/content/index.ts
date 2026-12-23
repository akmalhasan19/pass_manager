/**
 * Content Script for SecurePass Manager Browser Extension.
 *
 * Runs on every web page to detect login forms and inject autofill UI.
 * Communicates with the background service worker via chrome.runtime messaging.
 *
 * This module is the entry point loaded by Manifest V3 content_scripts.
 * It delegates form detection to form-detector.ts and manages the
 * overlay UI lifecycle.
 *
 * All injected UI (overlay, prompt bar, toast) is rendered inside Shadow DOM
 * containers to ensure CSS and DOM isolation from the host page, preventing:
 * - CSS style leakage from the host page
 * - Style override by malicious page stylesheets
 * - Accidental DOM manipulation by page scripts
 *
 * @module content/index
 */

import {
  HostRequestType,
  ExtensionResponseType,
  type GetMatchingItemsRequest,
  type EncryptedCredentialItem,
  type DecryptedCredentialsResponse,
  type MatchingItemsResponse,
  type CreateItemResponse,
  type ExtensionResponse,
  type ListCardsRequest,
  type GetCardDetailsRequest,
  type CardSummaryMetadata,
  type CardsListResponse,
  type CardDetailsResponse,
} from '../shared/protocol';
import {
  EXTENSION_PREFERENCES_KEY,
  getExtensionPreferences,
  normalizeExtensionPreferences,
  type ExtensionPreferences,
} from '../shared/preferences';
import {
  detectBestLoginForm,
  detectPaymentForm,
  isElementVisible,
  type DetectedLoginForm,
  type DetectedPaymentForm,
} from './form-detector';
import {
  getOrCreateIsolatedContainer,
  removeIsolatedContainer,
  injectShadowStyles,
} from '../shared/dom-isolation';
import {
  escapeHtml,
} from '../shared/sanitize';
import {
  checkMultiDomainMatch,
  type DomainMatchResult,
} from '../shared/anti-phishing';
import { secureClearString } from '../shared/secureMemory';
import { generatePassphrase, generatePassword } from '@app-shared/passwordGenerator';
import {
  NEVER_SAVE_DOMAINS_KEY,
  addNeverSaveDomain,
  getNeverSaveDomains,
  normalizeDomainForBlocklist,
} from '../shared/neverSaveDomains';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Overlay container ID. */
const OVERLAY_ID = 'securepass-autofill-overlay';

/** Prompt bar ID for save-credential prompt. */
const PROMPT_BAR_ID = 'securepass-prompt-bar';

/** Toast ID for transient content-script messages. */
const TOAST_ID = 'securepass-toast';

/** Inline password generator overlay ID (Fase 4). */
const INLINE_GEN_ID = 'securepass-generator-overlay';

/** Inline card picker overlay ID (Fase 3 v0.13.0). */
const CARD_OVERLAY_ID = 'securepass-card-overlay';

/** Shadow DOM container IDs. */
const OVERLAY_CONTAINER = 'overlay';
const PROMPT_CONTAINER = 'prompt';
const INLINE_GEN_CONTAINER = 'generator';
const CARD_OVERLAY_CONTAINER = 'card';

/** Debounce delay for MutationObserver scans (ms). */
const SCAN_DEBOUNCE_MS = 300;

/** Delay before initial scan after DOMContentLoaded (ms). */
const INITIAL_SCAN_DELAY_MS = 500;

/** Storage keys used by the app/extension for language preference. */
const LANGUAGE_STORAGE_KEYS = ['language', 'locale', 'securepassLanguage'];

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let currentOverlay: HTMLElement | null = null;
let currentForm: DetectedLoginForm | null = null;
let scanTimer: ReturnType<typeof setTimeout> | null = null;
let lastScanUrl: string = '';

let pendingSaveCandidate: {
  username: string;
  password: string;
  url: string;
  position: 'top' | 'bottom';
  capturedAt: number;
} | null = null;
/** Track the current save prompt bar element. */
let currentPromptBar: HTMLElement | null = null;
/** Domains where user chose "Never for this site". */
const neverSaveDomains = new Set<string>();

/** Domain match results per item ID (for anti-phishing). */
let domainMatchResults: Map<string, DomainMatchResult> = new Map();

/** Current page domain (extracted for anti-phishing checks). */
let currentPageDomain: string = '';
/** Current prompt language, following app storage when available, then browser language. */
let promptLanguage: PromptLanguage = 'en';
let extensionPreferences: ExtensionPreferences = {
  offerToSavePasswords: true,
  autoFillFormsAutomatically: true,
  clearClipboardAfterCopy: true,
  clipboardClearAfterSeconds: 45,
  defaultItemClickAction: 'autofill',
  autoCopyTotpOnAutofill: true,
  enableExternalFavicons: false,
  offerInlinePasswordGenerator: true,
  offerCardAutofill: true,
  enableContextMenu: true,
};

type InlineGeneratorMode = 'password' | 'passphrase';

let currentInlineGenerator: HTMLElement | null = null;
let inlineGeneratorField: HTMLInputElement | null = null;
let inlineGeneratorForm: DetectedLoginForm | null = null;
let inlineGeneratorMode: InlineGeneratorMode = 'password';
let inlineGeneratorCandidate = '';
let inlineClipboardClearTimer: ReturnType<typeof setTimeout> | null = null;

let currentCardOverlay: HTMLElement | null = null;
let currentCardOverlayField: HTMLInputElement | null = null;
let cardOverlayLoadToken = 0;

type PromptLanguage = 'en' | 'id';

interface PromptCopy {
  saveTitle: string;
  saveSubtitle: (username: string, domain: string) => string;
  saveButton: string;
  updateTitle: (title: string) => string;
  updateButton: string;
  neverButton: string;
  dismissButton: string;
  saved: string;
  saveFailed: string;
  noHostResponse: string;
  locked: string;
}

const PROMPT_COPY: Record<PromptLanguage, PromptCopy> = {
  en: {
    saveTitle: 'Save password to SecurePass?',
    saveSubtitle: (username, domain) => `${username || 'New login'} on ${domain}`,
    saveButton: 'Save to SecurePass',
    updateTitle: (title) => `Update password for ${title}?`,
    updateButton: 'Update Password',
    neverButton: 'Never for this site',
    dismissButton: 'Dismiss',
    saved: 'Credential saved to SecurePass',
    saveFailed: 'Failed to save credential',
    noHostResponse: 'No response from SecurePass',
    locked: 'Vault is locked - cannot save',
  },
  id: {
    saveTitle: 'Simpan password ke SecurePass?',
    saveSubtitle: (username, domain) => `${username || 'Login baru'} di ${domain}`,
    saveButton: 'Simpan ke SecurePass',
    updateTitle: (title) => `Perbarui password untuk ${title}?`,
    updateButton: 'Perbarui Password',
    neverButton: 'Jangan untuk situs ini',
    dismissButton: 'Tutup',
    saved: 'Credential tersimpan di SecurePass',
    saveFailed: 'Gagal menyimpan credential',
    noHostResponse: 'Tidak ada respons dari SecurePass',
    locked: 'Vault terkunci - tidak bisa menyimpan',
  },
};

// ---------------------------------------------------------------------------
// Styles — Rendered inside Shadow DOM to isolate from host page CSS
// ---------------------------------------------------------------------------

const OVERLAY_STYLES = `
  #${OVERLAY_ID} {
    position: fixed;
    z-index: 2147483647;
    background: #ffffff;
    border: 1px solid #d1d5db;
    border-radius: 8px;
    box-shadow: 0 4px 16px rgba(0,0,0,0.18);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 14px;
    min-width: 260px;
    max-width: 380px;
    overflow: hidden;
    animation: sp-slide-in 0.15s ease-out;
  }
  @keyframes sp-slide-in {
    from { opacity: 0; transform: translateY(-4px); }
    to { opacity: 1; transform: translateY(0); }
  }
  #${OVERLAY_ID} * {
    box-sizing: border-box;
  }
  #${OVERLAY_ID} .sp-header {
    padding: 10px 14px;
    font-weight: 600;
    color: #374151;
    border-bottom: 1px solid #e5e7eb;
    display: flex;
    align-items: center;
    gap: 8px;
    user-select: none;
  }
  #${OVERLAY_ID} .sp-header .sp-logo {
    width: 18px;
    height: 18px;
    background: #6366f1;
    border-radius: 4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: white;
    font-size: 11px;
    font-weight: 700;
    flex-shrink: 0;
  }
  #${OVERLAY_ID} .sp-header .sp-close {
    margin-left: auto;
    cursor: pointer;
    color: #9ca3af;
    font-size: 16px;
    line-height: 1;
    padding: 2px 4px;
    border-radius: 4px;
    transition: background-color 0.1s;
  }
  #${OVERLAY_ID} .sp-header .sp-close:hover {
    background: #f3f4f6;
    color: #374151;
  }
  #${OVERLAY_ID} .sp-item {
    padding: 10px 14px;
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 10px;
    transition: background-color 0.1s;
    border-bottom: 1px solid #f3f4f6;
  }
  #${OVERLAY_ID} .sp-item:last-child {
    border-bottom: none;
  }
  #${OVERLAY_ID} .sp-item:hover {
    background: #f0f0ff;
  }
  #${OVERLAY_ID} .sp-item-icon {
    width: 28px;
    height: 28px;
    border-radius: 6px;
    background: #e0e7ff;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 14px;
    flex-shrink: 0;
    color: #4f46e5;
  }
  #${OVERLAY_ID} .sp-item-info {
    flex: 1;
    min-width: 0;
  }
  #${OVERLAY_ID} .sp-item-title {
    font-weight: 500;
    color: #1f2937;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  #${OVERLAY_ID} .sp-item-username {
    font-size: 12px;
    color: #6b7280;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  #${OVERLAY_ID} .sp-item-actions {
    display: flex;
    gap: 4px;
    opacity: 0;
    transition: opacity 0.1s;
  }
  #${OVERLAY_ID} .sp-item:hover .sp-item-actions {
    opacity: 1;
  }
  #${OVERLAY_ID} .sp-action-btn {
    padding: 4px 8px;
    font-size: 11px;
    border: 1px solid #d1d5db;
    border-radius: 4px;
    background: white;
    color: #374151;
    cursor: pointer;
    white-space: nowrap;
  }
  #${OVERLAY_ID} .sp-action-btn:hover {
    background: #f3f4f6;
  }
  #${OVERLAY_ID} .sp-empty {
    padding: 16px 14px;
    text-align: center;
    color: #9ca3af;
    font-size: 13px;
  }
  #${OVERLAY_ID} .sp-lock-msg {
    padding: 16px 14px;
    text-align: center;
    color: #6b7280;
    font-size: 13px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
  }
  #${OVERLAY_ID} .sp-lock-msg .sp-lock-icon {
    font-size: 24px;
    opacity: 0.6;
  }
  #${OVERLAY_ID} .sp-lock-msg button {
    padding: 6px 12px;
    border: 1px solid #d1d5db;
    border-radius: 6px;
    background: white;
    color: #374151;
    cursor: pointer;
    font-size: 12px;
  }
  #${OVERLAY_ID} .sp-lock-msg button:hover {
    background: #f3f4f6;
  }
  /* Phishing warning banner */
  #${OVERLAY_ID} .sp-phishing-warning {
    padding: 8px 14px;
    background: #fef2f2;
    border-bottom: 1px solid #fecaca;
    display: flex;
    align-items: flex-start;
    gap: 8px;
    font-size: 12px;
    line-height: 1.4;
    color: #991b1b;
  }
  #${OVERLAY_ID} .sp-phishing-warning .sp-warning-icon {
    flex-shrink: 0;
    font-size: 14px;
    line-height: 1.4;
  }
  #${OVERLAY_ID} .sp-phishing-warning .sp-warning-text {
    flex: 1;
    min-width: 0;
  }
  #${OVERLAY_ID} .sp-phishing-warning .sp-warning-title {
    font-weight: 600;
    color: #7f1d1d;
  }
  @media (prefers-color-scheme: dark) {
    #${OVERLAY_ID} .sp-phishing-warning {
      background: #450a0a;
      border-color: #7f1d1d;
      color: #fca5a5;
    }
    #${OVERLAY_ID} .sp-phishing-warning .sp-warning-title {
      color: #fecaca;
    }
  }
`;

const INLINE_GENERATOR_STYLES = `
  #${INLINE_GEN_ID} {
    position: fixed;
    z-index: 2147483647;
    background: #ffffff;
    color: #1f2937;
    border: 1px solid #d1d5db;
    border-radius: 8px;
    box-shadow: 0 8px 24px rgba(15,23,42,0.18);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 13px;
    width: 320px;
    padding: 10px 12px;
    box-sizing: border-box;
  }
  #${INLINE_GEN_ID} * {
    box-sizing: border-box;
  }
  #${INLINE_GEN_ID} .sp-gen-header {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 600;
    color: #374151;
    margin-bottom: 8px;
  }
  #${INLINE_GEN_ID} .sp-gen-logo {
    width: 18px;
    height: 18px;
    background: #6366f1;
    border-radius: 4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #ffffff;
    font-size: 10px;
    font-weight: 700;
  }
  #${INLINE_GEN_ID} .sp-gen-close {
    margin-left: auto;
    border: none;
    background: transparent;
    cursor: pointer;
    color: #9ca3af;
    font-size: 16px;
    line-height: 1;
    padding: 2px 4px;
  }
  #${INLINE_GEN_ID} .sp-gen-tabs {
    display: flex;
    gap: 6px;
    margin-bottom: 8px;
  }
  #${INLINE_GEN_ID} .sp-gen-tab {
    flex: 1;
    padding: 5px 8px;
    font-size: 12px;
    border: 1px solid #d1d5db;
    border-radius: 5px;
    background: #ffffff;
    color: #374151;
    cursor: pointer;
  }
  #${INLINE_GEN_ID} .sp-gen-tab.active {
    background: #eef2ff;
    border-color: #6366f1;
    color: #4338ca;
    font-weight: 600;
  }
  #${INLINE_GEN_ID} .sp-gen-output {
    width: 100%;
    padding: 8px 10px;
    border: 1px solid #d1d5db;
    border-radius: 6px;
    background: #f9fafb;
    color: #111827;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 13px;
    margin-bottom: 8px;
  }
  #${INLINE_GEN_ID} .sp-gen-actions {
    display: flex;
    gap: 6px;
  }
  #${INLINE_GEN_ID} .sp-gen-btn {
    flex: 1;
    min-height: 30px;
    padding: 5px 8px;
    font-size: 12px;
    font-weight: 500;
    border-radius: 5px;
    border: 1px solid #d1d5db;
    background: #ffffff;
    color: #374151;
    cursor: pointer;
    white-space: nowrap;
  }
  #${INLINE_GEN_ID} .sp-gen-btn:hover {
    background: #f3f4f6;
  }
  #${INLINE_GEN_ID} .sp-gen-btn-primary {
    background: #2563eb;
    border-color: #2563eb;
    color: #ffffff;
  }
  #${INLINE_GEN_ID} .sp-gen-btn-primary:hover {
    background: #1d4ed8;
  }
  @media (prefers-color-scheme: dark) {
    #${INLINE_GEN_ID} {
      background: #161b22;
      border-color: #30363d;
      color: #c9d1d9;
    }
    #${INLINE_GEN_ID} .sp-gen-header {
      color: #f0f6fc;
    }
    #${INLINE_GEN_ID} .sp-gen-tab,
    #${INLINE_GEN_ID} .sp-gen-btn {
      background: #21262d;
      border-color: #30363d;
      color: #c9d1d9;
    }
    #${INLINE_GEN_ID} .sp-gen-tab.active {
      background: #1e1b4b;
      border-color: #818cf8;
      color: #c7d2fe;
    }
    #${INLINE_GEN_ID} .sp-gen-output {
      background: #0d1117;
      border-color: #30363d;
      color: #f0f6fc;
    }
    #${INLINE_GEN_ID} .sp-gen-btn-primary {
      background: #238636;
      border-color: #238636;
      color: #ffffff;
    }
  }
`;

const CARD_OVERLAY_STYLES = `
  #${CARD_OVERLAY_ID} {
    position: fixed;
    z-index: 2147483647;
    background: #ffffff;
    color: #1f2937;
    border: 1px solid #d1d5db;
    border-radius: 8px;
    box-shadow: 0 8px 24px rgba(15,23,42,0.18);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 13px;
    width: 320px;
    padding: 10px 12px;
    box-sizing: border-box;
  }
  #${CARD_OVERLAY_ID} * {
    box-sizing: border-box;
  }
  #${CARD_OVERLAY_ID} .sp-card-header {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 600;
    color: #374151;
    margin-bottom: 8px;
  }
  #${CARD_OVERLAY_ID} .sp-card-logo {
    width: 18px;
    height: 18px;
    background: #6366f1;
    border-radius: 4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #ffffff;
    font-size: 10px;
    font-weight: 700;
  }
  #${CARD_OVERLAY_ID} .sp-card-close {
    margin-left: auto;
    border: none;
    background: transparent;
    color: #9ca3af;
    cursor: pointer;
    font-size: 16px;
    line-height: 1;
    padding: 2px 4px;
  }
  #${CARD_OVERLAY_ID} .sp-card-close:hover {
    color: #374151;
  }
  #${CARD_OVERLAY_ID} .sp-card-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 240px;
    overflow-y: auto;
  }
  #${CARD_OVERLAY_ID} .sp-card-item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    text-align: left;
    padding: 8px;
    border: 1px solid #e5e7eb;
    border-radius: 6px;
    background: #ffffff;
    cursor: pointer;
    font-family: inherit;
    font-size: 13px;
    color: #1f2937;
  }
  #${CARD_OVERLAY_ID} .sp-card-item:hover {
    background: #f0f0ff;
    border-color: #c7d2fe;
  }
  #${CARD_OVERLAY_ID} .sp-card-brand {
    flex-shrink: 0;
    min-width: 48px;
    text-align: center;
    padding: 3px 6px;
    border-radius: 4px;
    background: #e0e7ff;
    color: #4f46e5;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.03em;
  }
  #${CARD_OVERLAY_ID} .sp-card-info {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }
  #${CARD_OVERLAY_ID} .sp-card-number {
    font-weight: 600;
    color: #111827;
  }
  #${CARD_OVERLAY_ID} .sp-card-meta {
    font-size: 11px;
    color: #6b7280;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  #${CARD_OVERLAY_ID} .sp-card-empty {
    padding: 12px 8px;
    text-align: center;
    color: #6b7280;
  }
  #${CARD_OVERLAY_ID} .sp-card-hint {
    margin-top: 8px;
    font-size: 11px;
    color: #9ca3af;
  }
  @media (prefers-color-scheme: dark) {
    #${CARD_OVERLAY_ID} {
      background: #161b22;
      border-color: #30363d;
      color: #f0f6fc;
    }
    #${CARD_OVERLAY_ID} .sp-card-header {
      color: #c9d1d9;
    }
    #${CARD_OVERLAY_ID} .sp-card-item {
      background: #0d1117;
      border-color: #30363d;
      color: #f0f6fc;
    }
    #${CARD_OVERLAY_ID} .sp-card-item:hover {
      background: #1f2937;
    }
    #${CARD_OVERLAY_ID} .sp-card-number {
      color: #f0f6fc;
    }
    #${CARD_OVERLAY_ID} .sp-card-empty,
    #${CARD_OVERLAY_ID} .sp-card-meta {
      color: #8b949e;
    }
  }
`;

const PROMPT_BAR_STYLES = `
  #${PROMPT_BAR_ID} {
    position: fixed;
    left: 16px;
    right: 16px;
    bottom: 16px;
    max-width: 720px;
    margin: 0 auto;
    z-index: 2147483647;
    background: #ffffff;
    color: #1f2937;
    border: 1px solid #d1d5db;
    border-radius: 8px;
    box-shadow: 0 8px 24px rgba(15,23,42,0.18);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 13px;
    padding: 12px;
    display: flex;
    align-items: center;
    gap: 12px;
    animation: sp-prompt-slide-up 0.2s ease-out;
  }
  #${PROMPT_BAR_ID}[data-position="top"] {
    top: 16px;
    bottom: auto;
    animation: sp-prompt-slide-down 0.2s ease-out;
  }
  @keyframes sp-prompt-slide-up {
    from { transform: translateY(12px); opacity: 0; }
    to { transform: translateY(0); opacity: 1; }
  }
  @keyframes sp-prompt-slide-down {
    from { transform: translateY(-12px); opacity: 0; }
    to { transform: translateY(0); opacity: 1; }
  }
  #${PROMPT_BAR_ID} * {
    box-sizing: border-box;
  }
  #${PROMPT_BAR_ID} .sp-prompt-icon {
    width: 20px;
    height: 20px;
    background: #6366f1;
    border-radius: 4px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: white;
    font-size: 10px;
    font-weight: 700;
    flex-shrink: 0;
  }
  #${PROMPT_BAR_ID} .sp-prompt-text {
    flex: 1;
    min-width: 0;
    color: #374151;
    line-height: 1.4;
  }
  #${PROMPT_BAR_ID} .sp-prompt-text strong {
    display: block;
    font-weight: 600;
    color: #111827;
  }
  #${PROMPT_BAR_ID} .sp-prompt-text span {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: #6b7280;
    font-size: 12px;
    margin-top: 2px;
  }
  #${PROMPT_BAR_ID} .sp-prompt-actions {
    display: flex;
    gap: 8px;
    flex-shrink: 0;
  }
  #${PROMPT_BAR_ID} .sp-prompt-btn {
    min-height: 32px;
    padding: 6px 12px;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    border: 1px solid transparent;
    transition: background-color 0.1s, border-color 0.1s;
    white-space: nowrap;
  }
  #${PROMPT_BAR_ID} .sp-prompt-btn-save {
    background: #2563eb;
    color: white;
    border-color: #2563eb;
  }
  #${PROMPT_BAR_ID} .sp-prompt-btn-save:hover {
    background: #1d4ed8;
  }
  #${PROMPT_BAR_ID} .sp-prompt-btn-never {
    background: transparent;
    color: #374151;
    border-color: #d1d5db;
  }
  #${PROMPT_BAR_ID} .sp-prompt-btn-never:hover {
    background: #f3f4f6;
    color: #374151;
  }
  #${PROMPT_BAR_ID} .sp-prompt-btn-dismiss {
    background: transparent;
    color: #6b7280;
    border-color: transparent;
  }
  #${PROMPT_BAR_ID} .sp-prompt-btn-dismiss:hover {
    background: #f3f4f6;
    color: #374151;
  }
  #${PROMPT_BAR_ID} .sp-prompt-success {
    display: flex;
    align-items: center;
    gap: 8px;
    color: #059669;
    font-weight: 500;
  }
  #${PROMPT_BAR_ID} .sp-prompt-success-icon {
    font-size: 16px;
  }
  @media (max-width: 560px) {
    #${PROMPT_BAR_ID} {
      left: 8px;
      right: 8px;
      bottom: 8px;
      align-items: stretch;
      flex-wrap: wrap;
    }
    #${PROMPT_BAR_ID}[data-position="top"] {
      top: 8px;
    }
    #${PROMPT_BAR_ID} .sp-prompt-actions {
      width: 100%;
      flex-wrap: wrap;
    }
    #${PROMPT_BAR_ID} .sp-prompt-btn {
      flex: 1;
    }
  }
  @media (prefers-color-scheme: dark) {
    #${PROMPT_BAR_ID} {
      background: #161b22;
      color: #f0f6fc;
      border-color: #30363d;
      box-shadow: 0 8px 24px rgba(1,4,9,0.45);
    }
    #${PROMPT_BAR_ID} .sp-prompt-icon {
      background: #3fb950;
      color: #0d1117;
    }
    #${PROMPT_BAR_ID} .sp-prompt-text {
      color: #c9d1d9;
    }
    #${PROMPT_BAR_ID} .sp-prompt-text strong {
      color: #f0f6fc;
    }
    #${PROMPT_BAR_ID} .sp-prompt-text span {
      color: #8b949e;
    }
    #${PROMPT_BAR_ID} .sp-prompt-btn-save {
      background: #238636;
      border-color: #238636;
      color: #ffffff;
    }
    #${PROMPT_BAR_ID} .sp-prompt-btn-save:hover {
      background: #2ea043;
    }
    #${PROMPT_BAR_ID} .sp-prompt-btn-never,
    #${PROMPT_BAR_ID} .sp-prompt-btn-dismiss {
      color: #c9d1d9;
      border-color: #30363d;
    }
    #${PROMPT_BAR_ID} .sp-prompt-btn-never:hover,
    #${PROMPT_BAR_ID} .sp-prompt-btn-dismiss:hover {
      background: #21262d;
      color: #f0f6fc;
    }
  }
`;

// ---------------------------------------------------------------------------
// Overlay management
// ---------------------------------------------------------------------------

/**
 * Show the autofill overlay near a password field.
 * Renders inside a Shadow DOM container to ensure CSS/DOM isolation.
 */
function showOverlay(
  form: DetectedLoginForm,
  items: EncryptedCredentialItem[],
  vaultLocked: boolean = false,
  hasRiskyItem: boolean = false,
): void {
  removeOverlay();

  const shadowRoot = getOrCreateIsolatedContainer(OVERLAY_CONTAINER);
  injectShadowStyles(shadowRoot, OVERLAY_STYLES);

  const overlay = document.createElement('div');
  overlay.id = OVERLAY_ID;

  // Header with close button
  const header = document.createElement('div');
  header.className = 'sp-header';
  header.innerHTML = `
    <span class="sp-logo">SP</span>
    <span>SecurePass Manager</span>
    <span class="sp-close" title="Dismiss">&times;</span>
  `;
  overlay.appendChild(header);

  header.querySelector('.sp-close')?.addEventListener('click', (e) => {
    e.stopPropagation();
    removeOverlay();
  });

  // Phishing warning banner: shown when any item's domain doesn't match
  if (hasRiskyItem) {
    const phishingBanner = document.createElement('div');
    phishingBanner.className = 'sp-phishing-warning';
    phishingBanner.innerHTML = `
      <span class="sp-warning-icon">&#9888;</span>
      <div class="sp-warning-text">
        <div class="sp-warning-title">${escapeHtml('Phishing Warning')}</div>
        <div>${escapeHtml('Some credentials do not match this domain. Verify before filling.')}</div>
      </div>
    `;
    overlay.appendChild(phishingBanner);
  }

  if (vaultLocked) {
    // Vault locked state
    const lockMsg = document.createElement('div');
    lockMsg.className = 'sp-lock-msg';
    lockMsg.innerHTML = `
      <span class="sp-lock-icon">&#128274;</span>
      <span>Vault is locked</span>
      <span style="font-size:12px;color:#9ca3af;">Unlock the desktop app to autofill</span>
    `;
    overlay.appendChild(lockMsg);
  } else if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sp-empty';
    empty.textContent = 'No matching credentials found for this site.';
    overlay.appendChild(empty);
  } else {
    for (const item of items) {
      const itemEl = document.createElement('div');
      itemEl.className = 'sp-item';

      const icon = item.emoji || (item.title ? item.title.charAt(0).toUpperCase() : '&#128274;');
      const hasOtp =
        !!item.otpCode || !!form.otpField || (form.otpInputs?.length ?? 0) > 0;

      const matchResult = domainMatchResults.get(item.id);
      const isRisky = matchResult && !matchResult.isSafe;

      itemEl.innerHTML = `
        <div class="sp-item-icon" style="${isRisky ? 'border:2px solid #dc2626;' : ''}">${escapeHtml(icon)}</div>
        <div class="sp-item-info">
          <div class="sp-item-title">${escapeHtml(item.title || item.url)}</div>
          <div class="sp-item-username">${escapeHtml(item.username)}</div>
        </div>
        ${isRisky ? '<span style="margin-left:auto;color:#dc2626;font-size:16px;flex-shrink:0;" title="' + escapeHtml(matchResult!.description) + '">&#9888;</span>' : ''}
        <div class="sp-item-actions">
          <button class="sp-action-btn" data-action="fill">Fill</button>
          ${hasOtp ? '<button class="sp-action-btn" data-action="fill-otp">OTP</button>' : ''}
          <button class="sp-action-btn" data-action="copy-user">User</button>
          <button class="sp-action-btn" data-action="copy-pass">Pass</button>
        </div>
      `;

      if (isRisky) {
        itemEl.style.borderLeft = '3px solid #dc2626';
      }

      // Click on item row → autofill
      itemEl.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('.sp-action-btn')) return;
        fillForm(form, item);
        removeOverlay();
      });

      // Action buttons
      itemEl.querySelector('[data-action="fill"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        fillForm(form, item);
        removeOverlay();
      });

      itemEl.querySelector('[data-action="fill-otp"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        fillOtpOnly(form, item);
      });

      itemEl.querySelector('[data-action="copy-user"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        copyToClipboard(item.username, 'username');
      });

      itemEl.querySelector('[data-action="copy-pass"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        requestPasswordCopy(item.id);
      });

      overlay.appendChild(itemEl);
    }
  }

  // Position overlay below the active field (password, OTP, or username)
  const anchorField = form.passwordField ?? form.otpField ?? form.usernameField;
  const rect = anchorField
    ? anchorField.element.getBoundingClientRect()
    : new DOMRect(0, 0, 0, 0);
  let top = rect.bottom + 6;
  let left = rect.left;

  // Keep within viewport
  const overlayWidth = 320;
  if (left + overlayWidth > window.innerWidth) {
    left = window.innerWidth - overlayWidth - 16;
  }
  if (top + 200 > window.innerHeight) {
    top = rect.top - 6;
    overlay.style.transform = 'translateY(-100%)';
  }

  overlay.style.top = `${top}px`;
  overlay.style.left = `${Math.max(8, left)}px`;

  shadowRoot.appendChild(overlay);
  currentOverlay = overlay;

  // Close on outside click (with delay to avoid immediate closure)
  setTimeout(() => {
    document.addEventListener('mousedown', handleOutsideClick, { once: true });
  }, 100);
}

function handleOutsideClick(event: MouseEvent): void {
  if (currentOverlay && !currentOverlay.contains(event.target as Node)) {
    removeOverlay();
  }
}

function removeOverlay(): void {
  if (currentOverlay) {
    currentOverlay.remove();
    currentOverlay = null;
  }
  removeIsolatedContainer(OVERLAY_CONTAINER);

  domainMatchResults = new Map();
}

// ---------------------------------------------------------------------------
// Inline password generator overlay (Fase 4)
// ---------------------------------------------------------------------------

function generateInlineCandidate(mode: InlineGeneratorMode): string {
  if (mode === 'passphrase') {
    return generatePassphrase().value;
  }
  return generatePassword();
}

function wipeInlineCandidate(): void {
  inlineGeneratorCandidate = secureClearString(inlineGeneratorCandidate);
}

function handleInlineGeneratorOutsideClick(event: MouseEvent): void {
  if (!currentInlineGenerator) return;
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  if (!path.includes(currentInlineGenerator)) {
    removeInlineGenerator();
  }
}

function removeInlineGenerator(): void {
  wipeInlineCandidate();
  document.removeEventListener('mousedown', handleInlineGeneratorOutsideClick, true);
  if (currentInlineGenerator) {
    currentInlineGenerator.remove();
    currentInlineGenerator = null;
  }
  removeIsolatedContainer(INLINE_GEN_CONTAINER);
  inlineGeneratorField = null;
  inlineGeneratorForm = null;
}

function showInlineGenerator(field: HTMLInputElement, form: DetectedLoginForm): void {
  if (currentInlineGenerator && inlineGeneratorField === field) return;
  removeInlineGenerator();

  inlineGeneratorField = field;
  inlineGeneratorForm = form;
  inlineGeneratorMode = 'password';

  const shadowRoot = getOrCreateIsolatedContainer(INLINE_GEN_CONTAINER);
  injectShadowStyles(shadowRoot, INLINE_GENERATOR_STYLES);

  const overlay = document.createElement('div');
  overlay.id = INLINE_GEN_ID;
  overlay.innerHTML = `
    <div class="sp-gen-header">
      <span class="sp-gen-logo">SP</span>
      <span>SecurePass Generator</span>
      <button class="sp-gen-close" type="button" data-action="close" title="Dismiss">&times;</button>
    </div>
    <div class="sp-gen-tabs">
      <button class="sp-gen-tab active" type="button" data-mode="password">Password</button>
      <button class="sp-gen-tab" type="button" data-mode="passphrase">Passphrase</button>
    </div>
    <input class="sp-gen-output" type="text" readonly aria-label="Generated password" />
    <div class="sp-gen-actions">
      <button class="sp-gen-btn" type="button" data-action="regenerate">Regenerate</button>
      <button class="sp-gen-btn" type="button" data-action="copy">Copy</button>
      <button class="sp-gen-btn sp-gen-btn-primary" type="button" data-action="use">Use Password</button>
    </div>
  `;

  const output = overlay.querySelector('.sp-gen-output') as HTMLInputElement;
  const useBtn = overlay.querySelector('[data-action="use"]') as HTMLButtonElement;

  const renderCandidate = (): void => {
    const next = generateInlineCandidate(inlineGeneratorMode);
    wipeInlineCandidate();
    inlineGeneratorCandidate = next;
    output.value = inlineGeneratorCandidate;
    useBtn.textContent = inlineGeneratorMode === 'passphrase' ? 'Use Passphrase' : 'Use Password';
  };

  overlay.querySelector('[data-action="close"]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    removeInlineGenerator();
  });

  overlay.querySelectorAll('.sp-gen-tab').forEach((tab) => {
    tab.addEventListener('click', (e) => {
      e.stopPropagation();
      const mode = (tab as HTMLElement).dataset.mode;
      if (mode !== 'password' && mode !== 'passphrase') return;
      if (mode === inlineGeneratorMode) return;
      inlineGeneratorMode = mode;
      overlay.querySelectorAll('.sp-gen-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      renderCandidate();
    });
  });

  overlay.querySelector('[data-action="regenerate"]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    renderCandidate();
  });

  overlay.querySelector('[data-action="copy"]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const value = inlineGeneratorCandidate;
    if (!value) return;
    navigator.clipboard
      .writeText(value)
      .then(() => {
        showTemporaryToast('Password copied to clipboard');
        if (extensionPreferences.clearClipboardAfterCopy) {
          if (inlineClipboardClearTimer) clearTimeout(inlineClipboardClearTimer);
          const delayMs = Math.max(5, extensionPreferences.clipboardClearAfterSeconds) * 1000;
          inlineClipboardClearTimer = setTimeout(() => {
            navigator.clipboard?.writeText('').catch(() => {});
          }, delayMs);
        }
      })
      .catch(() => {
        showTemporaryToast('Failed to copy password');
      });
  });

  useBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const candidate = inlineGeneratorCandidate;
    const targetForm = inlineGeneratorForm;
    const newField = targetForm?.passwordField?.element ?? inlineGeneratorField;
    if (candidate && newField) {
      setFieldValue(newField, candidate);
      const confirmField = targetForm?.confirmPasswordField?.element;
      if (confirmField && confirmField !== newField) {
        setFieldValue(confirmField, candidate);
      }
    }
    removeInlineGenerator();
    showTemporaryToast('Password filled');
  });

  // Position the overlay below the active field, clamped to the viewport.
  const rect = field.getBoundingClientRect();
  const overlayWidth = 320;
  let left = rect.left;
  if (left + overlayWidth > window.innerWidth) {
    left = Math.max(8, window.innerWidth - overlayWidth - 16);
  }
  let top = rect.bottom + 6;
  if (top + 180 > window.innerHeight) {
    top = Math.max(8, rect.top - 190);
  }
  overlay.style.top = `${top}px`;
  overlay.style.left = `${Math.max(8, left)}px`;

  shadowRoot.appendChild(overlay);
  currentInlineGenerator = overlay;
  renderCandidate();

  setTimeout(() => {
    document.addEventListener('mousedown', handleInlineGeneratorOutsideClick, true);
  }, 100);
}

function maybeShowInlineGenerator(target: HTMLInputElement): void {
  if (!extensionPreferences.offerInlinePasswordGenerator) return;
  if (target.type !== 'password' || target.value.length > 0) return;

  const form = detectBestLoginForm(document);
  if (!form) return;
  if (form.mode !== 'signup' && form.mode !== 'password-change') return;

  const newField = form.passwordField?.element;
  if (!newField || target !== newField) return;

  showInlineGenerator(newField, form);
}

// ---------------------------------------------------------------------------
// Save credential prompt bar
// ---------------------------------------------------------------------------

function removePromptBar(): void {
  if (currentPromptBar) {
    currentPromptBar.remove();
    currentPromptBar = null;
  }
  removeIsolatedContainer(PROMPT_CONTAINER);
}

/**
 * Show the save-credential prompt bar at the bottom of the viewport.
 * Renders inside a Shadow DOM container to ensure CSS/DOM isolation.
 */
/**
 * Show the save/update credential prompt for a submitted login.
 *
 * Fase 5: before prompting to save, check whether an item for this
 * domain + username already exists. When it does and the password
 * differs, offer an update instead of a duplicate save; when the
 * password is identical, stay silent.
 */
function showSavePrompt(
  username: string,
  password: string,
  formUrl: string,
  position: 'top' | 'bottom' = 'bottom',
): void {
  removePromptBar();

  const domain = extractDomain(formUrl);
  if (neverSaveDomains.has(domain) || !extensionPreferences.offerToSavePasswords) return;

  void checkExistingCredential(username, password, formUrl).then((existing) => {
    if (existing?.kind === 'update') {
      renderUpdatePromptBar(
        username,
        password,
        formUrl,
        position,
        existing.itemId,
        existing.title,
      );
    } else if (existing?.kind === 'same') {
      return;
    } else {
      renderSavePromptBar(username, password, formUrl, position);
    }
  });
}

function renderSavePromptBar(
  username: string,
  password: string,
  formUrl: string,
  position: 'top' | 'bottom' = 'bottom',
): void {
  const domain = extractDomain(formUrl);
  const copy = PROMPT_COPY[promptLanguage];

  const shadowRoot = getOrCreateIsolatedContainer(PROMPT_CONTAINER);
  injectShadowStyles(shadowRoot, PROMPT_BAR_STYLES);

  const bar = document.createElement('div');
  bar.id = PROMPT_BAR_ID;
  bar.dataset.position = position;
  bar.lang = promptLanguage;

  const icon = document.createElement('div');
  icon.className = 'sp-prompt-icon';
  icon.textContent = 'SP';
  bar.appendChild(icon);

  const text = document.createElement('div');
  text.className = 'sp-prompt-text';
  text.innerHTML = `
    <strong>${escapeHtml(copy.saveTitle)}</strong>
    <span>${escapeHtml(copy.saveSubtitle(username, domain))}</span>
  `;
  bar.appendChild(text);

  const actions = document.createElement('div');
  actions.className = 'sp-prompt-actions';

  const saveBtn = document.createElement('button');
  saveBtn.className = 'sp-prompt-btn sp-prompt-btn-save';
  saveBtn.type = 'button';
  saveBtn.textContent = copy.saveButton;
  saveBtn.addEventListener('click', () => {
    sendCreateItem(username, password, formUrl, domain);
    removePromptBar();
  });
  actions.appendChild(saveBtn);

  const neverBtn = document.createElement('button');
  neverBtn.className = 'sp-prompt-btn sp-prompt-btn-never';
  neverBtn.type = 'button';
  neverBtn.textContent = copy.neverButton;
  neverBtn.addEventListener('click', () => {
    neverSaveDomains.add(domain);
    void addNeverSaveDomain(domain);
    removePromptBar();
  });
  actions.appendChild(neverBtn);

  const dismissBtn = document.createElement('button');
  dismissBtn.className = 'sp-prompt-btn sp-prompt-btn-dismiss';
  dismissBtn.type = 'button';
  dismissBtn.textContent = copy.dismissButton;
  dismissBtn.title = copy.dismissButton;
  dismissBtn.addEventListener('click', () => {
    removePromptBar();
  });
  actions.appendChild(dismissBtn);

  bar.appendChild(actions);

  shadowRoot.appendChild(bar);
  currentPromptBar = bar;

  // Auto-dismiss after 15 seconds
  setTimeout(() => {
    if (currentPromptBar === bar) {
      removePromptBar();
    }
  }, 15_000);
}

/**
 * Show a brief success message in the prompt bar after saving.
 */
function showSaveSuccess(): void {
  removePromptBar();
  const copy = PROMPT_COPY[promptLanguage];

  const shadowRoot = getOrCreateIsolatedContainer(PROMPT_CONTAINER);
  injectShadowStyles(shadowRoot, PROMPT_BAR_STYLES);

  const bar = document.createElement('div');
  bar.id = PROMPT_BAR_ID;

  const success = document.createElement('div');
  success.className = 'sp-prompt-success';
  success.innerHTML = `<span class="sp-prompt-success-icon">&#10003;</span> ${escapeHtml(copy.saved)}`;
  bar.appendChild(success);

  shadowRoot.appendChild(bar);
  currentPromptBar = bar;

  setTimeout(() => {
    if (currentPromptBar === bar) {
      removePromptBar();
    }
  }, 3000);
}

function sendCreateItem(
  username: string,
  password: string,
  url: string,
  title: string,
): void {
  const copy = PROMPT_COPY[promptLanguage];
  chrome.runtime.sendMessage(
    {
      type: HostRequestType.CREATE_ITEM,
      title,
      username,
      password,
      url,
      requestId: crypto.randomUUID(),
      timestamp: Date.now(),
      protocolVersion: 1,
    },
    (response: CreateItemResponse | { type: string; message?: string } | undefined) => {
      if (chrome.runtime.lastError) {
        console.error('[SecurePass] CREATE_ITEM error:', chrome.runtime.lastError.message);
        showTemporaryToast(copy.saveFailed);
        return;
      }

      if (!response) {
        showTemporaryToast(copy.noHostResponse);
        return;
      }

      if (response.type === 'CREATE_ITEM_RESPONSE' && (response as CreateItemResponse).success) {
        showSaveSuccess();
      } else if (response.type === 'VAULT_LOCKED') {
        showTemporaryToast(copy.locked);
      } else {
        showTemporaryToast(response.message || copy.saveFailed);
      }
    },
  );
}

/**
 * Show the "Update password for <title>?" prompt bar. Mirrors the save
 * prompt structure; the primary action sends UPDATE_ITEM instead of
 * creating a duplicate credential.
 */
function renderUpdatePromptBar(
  username: string,
  password: string,
  formUrl: string,
  position: 'top' | 'bottom',
  itemId: string,
  itemTitle: string,
): void {
  const domain = extractDomain(formUrl);
  const copy = PROMPT_COPY[promptLanguage];

  const shadowRoot = getOrCreateIsolatedContainer(PROMPT_CONTAINER);
  injectShadowStyles(shadowRoot, PROMPT_BAR_STYLES);

  const bar = document.createElement('div');
  bar.id = PROMPT_BAR_ID;
  bar.dataset.position = position;
  bar.lang = promptLanguage;

  const icon = document.createElement('div');
  icon.className = 'sp-prompt-icon';
  icon.textContent = 'SP';
  bar.appendChild(icon);

  const text = document.createElement('div');
  text.className = 'sp-prompt-text';
  text.innerHTML = `
    <strong>${escapeHtml(copy.updateTitle(itemTitle))}</strong>
    <span>${escapeHtml(copy.saveSubtitle(username, domain))}</span>
  `;
  bar.appendChild(text);

  const actions = document.createElement('div');
  actions.className = 'sp-prompt-actions';

  const updateBtn = document.createElement('button');
  updateBtn.className = 'sp-prompt-btn sp-prompt-btn-save';
  updateBtn.type = 'button';
  updateBtn.textContent = copy.updateButton;
  updateBtn.addEventListener('click', () => {
    sendUpdateItem(itemId, password);
    removePromptBar();
  });
  actions.appendChild(updateBtn);

  const neverBtn = document.createElement('button');
  neverBtn.className = 'sp-prompt-btn sp-prompt-btn-never';
  neverBtn.type = 'button';
  neverBtn.textContent = copy.neverButton;
  neverBtn.addEventListener('click', () => {
    neverSaveDomains.add(domain);
    void addNeverSaveDomain(domain);
    removePromptBar();
  });
  actions.appendChild(neverBtn);

  const dismissBtn = document.createElement('button');
  dismissBtn.className = 'sp-prompt-btn sp-prompt-btn-dismiss';
  dismissBtn.type = 'button';
  dismissBtn.textContent = copy.dismissButton;
  dismissBtn.title = copy.dismissButton;
  dismissBtn.addEventListener('click', () => {
    removePromptBar();
  });
  actions.appendChild(dismissBtn);

  bar.appendChild(actions);

  shadowRoot.appendChild(bar);
  currentPromptBar = bar;

  // Auto-dismiss after 15 seconds
  setTimeout(() => {
    if (currentPromptBar === bar) {
      removePromptBar();
    }
  }, 15_000);
}

function sendRuntimeMessage<T>(message: unknown): Promise<T | undefined> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response: T | undefined) => {
        if (chrome.runtime.lastError) {
          resolve(undefined);
          return;
        }
        resolve(response);
      });
    } catch {
      resolve(undefined);
    }
  });
}

type ExistingCredentialCheck =
  | { kind: 'update'; itemId: string; title: string }
  | { kind: 'same' }
  | null;

/**
 * Compare a submitted login against vault items for this domain.
 * Returns 'update' when the same username exists with a different
 * password, 'same' when identical, and null when no comparable item
 * exists (caller falls back to the normal save prompt).
 */
async function checkExistingCredential(
  username: string,
  password: string,
  formUrl: string,
): Promise<ExistingCredentialCheck> {
  try {
    const matching = await sendRuntimeMessage<ExtensionResponse>({
      type: HostRequestType.GET_MATCHING_ITEMS,
      url: formUrl,
      requestId: crypto.randomUUID(),
      timestamp: Date.now(),
      protocolVersion: 1,
    });

    if (!matching || matching.type !== ExtensionResponseType.MATCHING_ITEMS_RESPONSE) {
      return null;
    }

    const items = (matching as MatchingItemsResponse).items ?? [];
    const normalizedUsername = username.trim().toLowerCase();
    const candidate = items.find(
      (item) => (item.username ?? '').trim().toLowerCase() === normalizedUsername,
    );
    if (!candidate) {
      return null;
    }

    const credentials = await sendRuntimeMessage<ExtensionResponse>({
      type: HostRequestType.GET_CREDENTIALS,
      itemId: candidate.id,
      includeOtp: false,
      requestId: crypto.randomUUID(),
      timestamp: Date.now(),
      protocolVersion: 1,
    });

    const existingPassword =
      credentials && credentials.type === ExtensionResponseType.CREDENTIALS_RESPONSE
        ? (credentials as DecryptedCredentialsResponse).item?.password
        : undefined;

    if (typeof existingPassword !== 'string' || existingPassword.length === 0) {
      return null;
    }

    if (existingPassword === password) {
      return { kind: 'same' };
    }

    return {
      kind: 'update',
      itemId: candidate.id,
      title: candidate.title || extractDomain(formUrl),
    };
  } catch {
    return null;
  }
}

function sendUpdateItem(itemId: string, password: string): void {
  const copy = PROMPT_COPY[promptLanguage];
  chrome.runtime.sendMessage(
    {
      type: HostRequestType.UPDATE_ITEM,
      itemId,
      password,
      requestId: crypto.randomUUID(),
      timestamp: Date.now(),
      protocolVersion: 1,
    },
    (response: { type: string; success?: boolean; message?: string } | undefined) => {
      if (chrome.runtime.lastError) {
        console.error('[SecurePass] UPDATE_ITEM error:', chrome.runtime.lastError.message);
        showTemporaryToast(copy.saveFailed);
        return;
      }

      if (!response) {
        showTemporaryToast(copy.noHostResponse);
        return;
      }

      if (response.type === 'UPDATE_ITEM_RESPONSE' && response.success) {
        showSaveSuccess();
      } else if (response.type === 'VAULT_LOCKED') {
        showTemporaryToast(copy.locked);
      } else {
        showTemporaryToast(response.message || copy.saveFailed);
      }
    },
  );
}

/**
 * Extract the registrable domain from a URL for "never save" tracking.
 */
function extractDomain(urlString: string): string {
  try {
    const url = new URL(urlString);
    return url.hostname;
  } catch {
    return urlString;
  }
}

function getPromptPosition(anchor?: HTMLElement | null): 'top' | 'bottom' {
  if (!anchor) return 'bottom';
  const rect = anchor.getBoundingClientRect();
  return rect.top > window.innerHeight / 2 ? 'top' : 'bottom';
}

function normalizePromptLanguage(value: unknown): PromptLanguage | null {
  if (typeof value !== 'string') return null;
  const normalized = value.toLowerCase();
  if (normalized.startsWith('id')) return 'id';
  if (normalized.startsWith('en')) return 'en';
  return null;
}

function loadPromptLanguage(): void {
  chrome.storage.local.get(LANGUAGE_STORAGE_KEYS, (data) => {
    for (const key of LANGUAGE_STORAGE_KEYS) {
      const stored = normalizePromptLanguage(data[key]);
      if (stored) {
        promptLanguage = stored;
        return;
      }
    }

    promptLanguage = normalizePromptLanguage(navigator.language) ?? 'en';
  });
}

async function loadExtensionPreferences(): Promise<void> {
  extensionPreferences = await getExtensionPreferences();
}

function setupPreferenceListener(): void {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;

    const preferenceChange = changes[EXTENSION_PREFERENCES_KEY];
    if (preferenceChange?.newValue) {
      extensionPreferences = normalizeExtensionPreferences(preferenceChange.newValue);
      if (!extensionPreferences.offerCardAutofill) {
        removeCardOverlay();
      }
    }

    // Live sync with the Settings page blocklist manager.
    if (changes[NEVER_SAVE_DOMAINS_KEY]) {
      neverSaveDomains.clear();
      const stored = changes[NEVER_SAVE_DOMAINS_KEY].newValue;
      if (Array.isArray(stored)) {
        for (const domain of stored) {
          if (typeof domain !== 'string') continue;
          const normalized = normalizeDomainForBlocklist(domain);
          if (normalized) neverSaveDomains.add(normalized);
        }
      }
    }

    for (const key of LANGUAGE_STORAGE_KEYS) {
      const changed = changes[key];
      const nextLanguage = normalizePromptLanguage(changed?.newValue);
      if (nextLanguage) {
        promptLanguage = nextLanguage;
        return;
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Credential filling
// ---------------------------------------------------------------------------

function fillForm(form: DetectedLoginForm, item: EncryptedCredentialItem): void {
  // Anti-phishing: warn if domain doesn't match before filling
  const matchResult = domainMatchResults.get(item.id);
  if (matchResult && !matchResult.isSafe) {
    showTemporaryToast(`⚠ Warning: ${matchResult.description}. Fill at your own risk.`);
  }

  if (form.usernameField && item.username) {
    setFieldValue(form.usernameField.element, item.username);
  }

  const hasOtpField = !!form.otpField || (form.otpInputs?.length ?? 0) > 0;
  const includeOtp = hasOtpField;

  chrome.runtime.sendMessage(
    {
      type: HostRequestType.GET_CREDENTIALS,
      itemId: item.id,
      includeOtp,
      requestId: crypto.randomUUID(),
      timestamp: Date.now(),
      protocolVersion: 1,
    },
    (response: DecryptedCredentialsResponse) => {
      if (chrome.runtime.lastError) {
        console.error('[SecurePass] GET_CREDENTIALS error:', chrome.runtime.lastError.message);
        return;
      }

      if (!response || response.type !== 'CREDENTIALS_RESPONSE') return;

      const decryptedItem = response.item;
      if (!decryptedItem) return;

      let passwordFilled = false;
      if (form.passwordField && decryptedItem.password) {
        setFieldValue(form.passwordField.element, decryptedItem.password);
        passwordFilled = true;
        // Clear password from memory after use
        decryptedItem.password = secureClearString(decryptedItem.password);
      }

      if (hasOtpField && decryptedItem.otpCode) {
        fillOtpCode(form, decryptedItem.otpCode);
        // Clear OTP code from memory after use
        decryptedItem.otpCode = secureClearString(decryptedItem.otpCode);
        if (decryptedItem.otpRemainingSeconds) {
          showTemporaryToast(`OTP filled — rotates in ${decryptedItem.otpRemainingSeconds}s`);
        }
      } else if (
        passwordFilled &&
        !hasOtpField &&
        extensionPreferences.autoCopyTotpOnAutofill
      ) {
        // Multi-step login: copy the TOTP code through the main process so
        // the code never touches the page DOM.
        requestAutoCopyTotp(item.id);
      }

      chrome.runtime.sendMessage({ action: 'autofillSuccess' }).catch(() => {});
    },
  );
}

function fillOtpCode(form: DetectedLoginForm, code: string): void {
  const inputs =
    form.otpInputs && form.otpInputs.length > 0
      ? form.otpInputs
      : form.otpField
        ? [form.otpField.element]
        : [];
  if (inputs.length === 0) return;

  if (inputs.length === 1) {
    setFieldValue(inputs[0], code);
    return;
  }

  const chars = Array.from(code);
  inputs.forEach((input, index) => {
    setFieldValue(input, chars[index] ?? '');
  });
}

function requestAutoCopyTotp(itemId: string): void {
  chrome.runtime.sendMessage(
    {
      type: HostRequestType.COPY_TO_CLIPBOARD,
      itemId,
      field: 'otp',
      clearAfterSeconds: extensionPreferences.clipboardClearAfterSeconds,
      requestId: crypto.randomUUID(),
      timestamp: Date.now(),
      protocolVersion: 1,
    },
    (response: ExtensionResponse | undefined) => {
      if (chrome.runtime.lastError) return;
      if (response?.type === ExtensionResponseType.CLIPBOARD_CONFIRMATION) {
        showTemporaryToast('TOTP copied — paste on next 2FA step');
      }
    },
  );
}

function fillOtpOnly(form: DetectedLoginForm, item: EncryptedCredentialItem): void {
  if (!form.otpField && (form.otpInputs?.length ?? 0) === 0) return;

  chrome.runtime.sendMessage(
    {
      type: HostRequestType.GET_CREDENTIALS,
      itemId: item.id,
      includeOtp: true,
      requestId: crypto.randomUUID(),
      timestamp: Date.now(),
      protocolVersion: 1,
    },
    (response: DecryptedCredentialsResponse) => {
      if (chrome.runtime.lastError) return;
      if (response?.type !== 'CREDENTIALS_RESPONSE') return;

      const decryptedItem = response.item;
      if (decryptedItem?.otpCode) {
        fillOtpCode(form, decryptedItem.otpCode);
        // Clear OTP code from memory after use
        decryptedItem.otpCode = secureClearString(decryptedItem.otpCode);
        showTemporaryToast(
          decryptedItem.otpRemainingSeconds
            ? `OTP filled — rotates in ${decryptedItem.otpRemainingSeconds}s`
            : 'OTP code filled',
        );
      } else {
        showTemporaryToast('No OTP code available');
      }
    },
  );
}

function setFieldValue(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype =
    field instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const nativeInputValueSetter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;

  if (nativeInputValueSetter) {
    nativeInputValueSetter.call(field, value);
  } else {
    field.value = value;
  }

  field.dispatchEvent(new Event('focus', { bubbles: true }));
  field.dispatchEvent(new Event('focusin', { bubbles: true }));
  field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  field.dispatchEvent(new Event('change', { bubbles: true }));
  field.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Unidentified' }));
  field.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Unidentified' }));
}

// ---------------------------------------------------------------------------
// Credit card autofill (Fase 3 v0.13.0)
// ---------------------------------------------------------------------------

const CARD_MONTH_NAMES = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

const CARD_MONTH_ABBR = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
];

function dispatchCommittedFieldEvents(field: HTMLInputElement | HTMLSelectElement): void {
  field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  field.dispatchEvent(new Event('change', { bubbles: true }));
  field.dispatchEvent(new Event('blur', { bubbles: true }));
}

/**
 * Fill a card <input> and commit it with a blur event (checkout forms often
 * format/validate card fields on blur). Login autofill keeps its own
 * setFieldValue behavior without blur.
 */
function fillCardInputField(field: HTMLInputElement, value: string): void {
  setFieldValue(field, value);
  field.dispatchEvent(new Event('blur', { bubbles: true }));
}

function findSelectOptionIndex(
  select: HTMLSelectElement,
  matcher: (value: string, text: string) => boolean,
): number {
  const options = Array.from(select.options);
  for (let i = 0; i < options.length; i++) {
    const option = options[i];
    if (!option || option.disabled) continue;
    const value = option.value.trim();
    const text = (option.textContent || '').trim();
    if (matcher(value, text)) return i;
  }
  return -1;
}

function setSelectValue(select: HTMLSelectElement, index: number): void {
  const option = select.options[index];
  if (!option) return;
  select.selectedIndex = index;
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLSelectElement.prototype,
    'value',
  )?.set;
  if (nativeSetter) {
    nativeSetter.call(select, option.value);
  } else {
    select.value = option.value;
  }
  dispatchCommittedFieldEvents(select);
}

function fillExpiryMonthField(
  field: HTMLInputElement | HTMLSelectElement,
  expMonth: string,
): void {
  const month = Number(expMonth);
  if (!Number.isInteger(month) || month < 1 || month > 12) return;
  const mm = String(month).padStart(2, '0');

  if (!(field instanceof HTMLSelectElement)) {
    fillCardInputField(field, mm);
    return;
  }

  const shortName = CARD_MONTH_ABBR[month - 1]!;
  const fullName = CARD_MONTH_NAMES[month - 1]!;
  const index = findSelectOptionIndex(field, (value, text) => {
    const textLower = text.toLowerCase();
    const textCompact = textLower.replace(/[^a-z0-9]/g, '');
    if (value === mm) return true;
    if (value !== '' && !Number.isNaN(Number(value)) && Number(value) === month) return true;
    return (
      textLower === shortName ||
      textLower === fullName ||
      textCompact.startsWith(shortName)
    );
  });
  if (index >= 0) setSelectValue(field, index);
}

function fillExpiryYearField(field: HTMLInputElement | HTMLSelectElement, expYear: string): void {
  const year = Number(expYear);
  if (!Number.isInteger(year) || year < 2000 || year > 2099) return;
  const yyyy = String(year);
  const yy = yyyy.slice(-2);
  const shortYear = year % 100;

  if (!(field instanceof HTMLSelectElement)) {
    fillCardInputField(field, yyyy);
    return;
  }

  const index = findSelectOptionIndex(field, (value, text) => {
    const valueNum = Number(value);
    const textTrim = text.trim();
    if (value === yyyy || value === yy) return true;
    if (value !== '' && !Number.isNaN(valueNum)) {
      if (valueNum === year) return true;
      if (value.length === 2 && valueNum === shortYear) return true;
    }
    return textTrim === yyyy || textTrim === yy;
  });
  if (index >= 0) setSelectValue(field, index);
}

/**
 * Fill a detected payment form with card details.
 *
 * Uses the native input value setter + `input`/`change`/`blur` events, and
 * handles split expiry month/year `<select>` and `<input>` fields.
 * SECURITY: Wipes cardNumber and CVV plaintext references in `finally`.
 */
export function fillPaymentForm(
  form: DetectedPaymentForm,
  cardDetails: Pick<
    CardDetailsResponse,
    'cardholderName' | 'cardNumber' | 'expMonth' | 'expYear' | 'cvv'
  >,
): void {
  let cardNumber = cardDetails.cardNumber ?? '';
  let cvv = cardDetails.cvv ?? '';
  const cardholderName = cardDetails.cardholderName ?? '';
  const expMonth = cardDetails.expMonth ?? '';
  const expYear = cardDetails.expYear ?? '';

  try {
    if (form.cardNumberField && cardNumber) {
      fillCardInputField(form.cardNumberField.element, cardNumber);
    }
    if (form.cardholderField && cardholderName) {
      fillCardInputField(form.cardholderField.element, cardholderName);
    }
    if (form.cvvField && cvv) {
      fillCardInputField(form.cvvField.element, cvv);
    }

    if (form.expiryMonthField || form.expiryYearField) {
      if (form.expiryMonthField && expMonth) {
        fillExpiryMonthField(form.expiryMonthField, expMonth);
      }
      if (form.expiryYearField && expYear) {
        fillExpiryYearField(form.expiryYearField, expYear);
      }
    } else if (form.expiryField && (expMonth || expYear)) {
      const combined =
        expMonth && expYear ? `${expMonth}/${expYear.slice(-2)}` : expMonth || expYear;
      if (combined) fillCardInputField(form.expiryField.element, combined);
    }
  } finally {
    // SECURITY: Wipe sensitive card material before leaving scope.
    cardNumber = secureClearString(cardNumber);
    cvv = secureClearString(cvv);
    cardDetails.cardNumber = secureClearString(cardDetails.cardNumber);
    cardDetails.cvv = secureClearString(cardDetails.cvv);
  }
}

interface CardOverlayListResult {
  cards: CardSummaryMetadata[];
  vaultLocked: boolean;
  error?: string;
}

function requestCardSummaries(): Promise<CardOverlayListResult> {
  return new Promise((resolve) => {
    const request: ListCardsRequest = {
      type: HostRequestType.LIST_CARDS,
      requestId: crypto.randomUUID(),
      timestamp: Date.now(),
      protocolVersion: 1,
    };
    try {
      chrome.runtime.sendMessage(request, (response: ExtensionResponse | undefined) => {
        if (chrome.runtime.lastError) {
          resolve({ cards: [], vaultLocked: false, error: 'unavailable' });
          return;
        }
        if (response?.type === ExtensionResponseType.CARDS_LIST_RESPONSE) {
          const list = response as CardsListResponse;
          resolve({
            cards: Array.isArray(list.cards) ? list.cards : [],
            vaultLocked: false,
          });
        } else if (response?.type === ExtensionResponseType.VAULT_LOCKED) {
          resolve({ cards: [], vaultLocked: true });
        } else {
          resolve({ cards: [], vaultLocked: false, error: 'unavailable' });
        }
      });
    } catch {
      resolve({ cards: [], vaultLocked: false, error: 'unavailable' });
    }
  });
}

function requestCardDetails(itemId: string): Promise<CardDetailsResponse | null> {
  return new Promise((resolve) => {
    const request: GetCardDetailsRequest = {
      type: HostRequestType.GET_CARD_DETAILS,
      itemId,
      pageUrl: window.location.href,
      requestId: crypto.randomUUID(),
      timestamp: Date.now(),
      protocolVersion: 1,
    };
    try {
      chrome.runtime.sendMessage(request, (response: ExtensionResponse | undefined) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        if (response?.type === ExtensionResponseType.CARD_DETAILS_RESPONSE) {
          resolve(response as CardDetailsResponse);
        } else {
          resolve(null);
        }
      });
    } catch {
      resolve(null);
    }
  });
}

function fillPaymentDetailsAndWipe(
  form: DetectedPaymentForm,
  details: Pick<
    CardDetailsResponse,
    'cardholderName' | 'cardNumber' | 'expMonth' | 'expYear' | 'cvv'
  >,
): void {
  try {
    fillPaymentForm(form, details);
  } finally {
    details.cardholderName = secureClearString(details.cardholderName);
    details.cardNumber = secureClearString(details.cardNumber);
    details.cvv = secureClearString(details.cvv);
  }
}

function handleCardOverlayOutsideClick(event: MouseEvent): void {
  if (!currentCardOverlay) return;
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  if (!path.includes(currentCardOverlay)) {
    removeCardOverlay();
  }
}

function removeCardOverlay(): void {
  cardOverlayLoadToken++;
  document.removeEventListener('mousedown', handleCardOverlayOutsideClick, true);
  if (currentCardOverlay) {
    currentCardOverlay.remove();
    currentCardOverlay = null;
  }
  removeIsolatedContainer(CARD_OVERLAY_CONTAINER);
  currentCardOverlayField = null;
}

function canOfferCardAutofill(): boolean {
  if (!extensionPreferences.offerCardAutofill) return false;
  if (window.location.protocol !== 'https:') return false;
  if (window.location.href.length > 2048) return false;
  return true;
}

async function handleCardSelection(
  itemId: string,
  form: DetectedPaymentForm,
  field: HTMLInputElement,
  overlay: HTMLElement,
): Promise<void> {
  const details = await requestCardDetails(itemId);
  if (!details) {
    showTemporaryToast('Could not load card details');
    return;
  }
  try {
    if (currentCardOverlay !== overlay) return;
    const targetForm = detectPaymentForm(field.closest('form') ?? document) ?? form;
    fillPaymentDetailsAndWipe(targetForm, details);
    removeCardOverlay();
    showTemporaryToast('Card details filled');
    try {
      void chrome.runtime.sendMessage({ action: 'autofillSuccess' });
    } catch {
      // Best-effort icon pulse.
    }
  } finally {
    details.cardholderName = secureClearString(details.cardholderName);
    details.cardNumber = secureClearString(details.cardNumber);
    details.expMonth = secureClearString(details.expMonth);
    details.expYear = secureClearString(details.expYear);
    details.cvv = secureClearString(details.cvv);
  }
}

function renderCardOverlayList(
  overlay: HTMLElement,
  result: CardOverlayListResult,
  form: DetectedPaymentForm,
  field: HTMLInputElement,
  token: number,
): void {
  const listEl = overlay.querySelector('.sp-card-list');
  if (!listEl) return;
  listEl.textContent = '';

  const renderEmpty = (text: string): void => {
    const empty = document.createElement('div');
    empty.className = 'sp-card-empty';
    empty.textContent = text;
    listEl.appendChild(empty);
  };

  if (result.vaultLocked) {
    renderEmpty('Unlock SecurePass to use saved cards');
    return;
  }
  if (result.cards.length === 0) {
    renderEmpty(result.error ? 'Cards unavailable' : 'No cards saved in your vault');
    return;
  }

  for (const card of result.cards) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'sp-card-item';
    button.dataset.itemId = card.itemId;

    const brand = document.createElement('span');
    brand.className = 'sp-card-brand';
    brand.textContent = (card.brand || 'card').toUpperCase();

    const info = document.createElement('span');
    info.className = 'sp-card-info';

    const number = document.createElement('span');
    number.className = 'sp-card-number';
    number.textContent = card.last4 ? `•••• ${card.last4}` : '••••';

    const meta = document.createElement('span');
    meta.className = 'sp-card-meta';
    meta.textContent =
      [card.title, card.expiryDisplay].filter(Boolean).join(' · ') ||
      card.cardholderName ||
      '';

    info.appendChild(number);
    info.appendChild(meta);
    button.appendChild(brand);
    button.appendChild(info);

    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (token !== cardOverlayLoadToken) return;
      void handleCardSelection(card.itemId, form, field, overlay);
    });

    listEl.appendChild(button);
  }
}

async function showCardOverlay(
  field: HTMLInputElement,
  form: DetectedPaymentForm,
): Promise<void> {
  if (!canOfferCardAutofill()) return;
  if (currentCardOverlay && currentCardOverlayField === field) return;
  removeCardOverlay();
  currentCardOverlayField = field;
  const token = ++cardOverlayLoadToken;

  const shadowRoot = getOrCreateIsolatedContainer(CARD_OVERLAY_CONTAINER);
  injectShadowStyles(shadowRoot, CARD_OVERLAY_STYLES);

  const overlay = document.createElement('div');
  overlay.id = CARD_OVERLAY_ID;
  overlay.innerHTML = `
    <div class="sp-card-header">
      <span class="sp-card-logo">SP</span>
      <span>SecurePass Cards</span>
      <button class="sp-card-close" type="button" data-action="close" title="Dismiss">&times;</button>
    </div>
    <div class="sp-card-list"><div class="sp-card-empty">Loading cards...</div></div>
    <div class="sp-card-hint">Click a card to fill this payment form</div>
  `;

  overlay.querySelector('[data-action="close"]')?.addEventListener('click', (event) => {
    event.stopPropagation();
    removeCardOverlay();
  });

  const rect = field.getBoundingClientRect();
  const overlayWidth = 320;
  let left = rect.left;
  if (left + overlayWidth > window.innerWidth) {
    left = Math.max(8, window.innerWidth - overlayWidth - 16);
  }
  let top = rect.bottom + 6;
  if (top + 200 > window.innerHeight) {
    top = Math.max(8, rect.top - 210);
  }
  overlay.style.top = `${top}px`;
  overlay.style.left = `${Math.max(8, left)}px`;

  shadowRoot.appendChild(overlay);
  currentCardOverlay = overlay;

  setTimeout(() => {
    if (currentCardOverlay === overlay) {
      document.addEventListener('mousedown', handleCardOverlayOutsideClick, true);
    }
  }, 100);

  const result = await requestCardSummaries();
  if (token !== cardOverlayLoadToken || currentCardOverlay !== overlay) return;
  renderCardOverlayList(overlay, result, form, field, token);
}

// ---------------------------------------------------------------------------
// Clipboard operations
// ---------------------------------------------------------------------------

function copyToClipboard(text: string, field: string): void {
  navigator.clipboard.writeText(text).then(() => {
    showTemporaryToast(`${field} copied to clipboard`);
  }).catch(() => {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    textarea.remove();
    showTemporaryToast(`${field} copied to clipboard`);
  });
}

function requestPasswordCopy(itemId: string): void {
  chrome.runtime.sendMessage(
    {
      type: HostRequestType.GET_CREDENTIALS,
      itemId,
      includeOtp: false,
      requestId: crypto.randomUUID(),
      timestamp: Date.now(),
      protocolVersion: 1,
    },
    (response: DecryptedCredentialsResponse) => {
      if (chrome.runtime.lastError) return;
      if (response?.type === 'CREDENTIALS_RESPONSE' && response.item?.password) {
        copyToClipboard(response.item.password, 'Password');
        // Clear password from memory after copying to clipboard
        response.item.password = secureClearString(response.item.password);
      }
    },
  );
}

// ---------------------------------------------------------------------------
// Toast notifications
// ---------------------------------------------------------------------------

function showTemporaryToast(message: string): void {
  const existing = document.getElementById(TOAST_ID);
  if (existing) existing.remove();

  const toast = document.createElement('div');
  toast.id = TOAST_ID;
  toast.textContent = message;
  Object.assign(toast.style, {
    position: 'fixed',
    bottom: '20px',
    left: '50%',
    transform: 'translateX(-50%)',
    background: '#1f2937',
    color: 'white',
    padding: '8px 16px',
    borderRadius: '6px',
    fontSize: '13px',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    zIndex: '2147483647',
    boxShadow: '0 2px 8px rgba(0,0,0,0.2)',
    transition: 'opacity 0.3s',
    opacity: '1',
  });

  document.body.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    setTimeout(() => toast.remove(), 300);
  }, 2000);
}

// ---------------------------------------------------------------------------
// Communication with background
// ---------------------------------------------------------------------------

async function requestMatchingItems(
  url: string,
): Promise<{ items: EncryptedCredentialItem[]; vaultLocked: boolean }> {
  return new Promise((resolve) => {
    const request: GetMatchingItemsRequest = {
      type: HostRequestType.GET_MATCHING_ITEMS,
      url,
      requestId: crypto.randomUUID(),
      timestamp: Date.now(),
      protocolVersion: 1,
    };

    chrome.runtime.sendMessage(request, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ items: [], vaultLocked: false });
        return;
      }

      if (response?.type === 'MATCHING_ITEMS_RESPONSE') {
        resolve({ items: response.items || [], vaultLocked: false });
      } else if (response?.type === 'VAULT_LOCKED') {
        resolve({ items: [], vaultLocked: true });
      } else {
        resolve({ items: [], vaultLocked: false });
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Core: detect -> query -> show overlay (all via isolated Shadow DOM)
// ---------------------------------------------------------------------------

async function handleDetectedForm(form: DetectedLoginForm): Promise<void> {
  if (currentOverlay && currentForm === form) return;

  const url = window.location.href;

  if (url === lastScanUrl && currentOverlay) return;

  lastScanUrl = url;
  const { items, vaultLocked } = await requestMatchingItems(url);

  // Compute anti-phishing domain match results
  try {
    currentPageDomain = new URL(url).hostname;
  } catch {
    currentPageDomain = '';
  }
  domainMatchResults = new Map();
  let hasRiskyItem = false;
  for (const item of items) {
    const storedUrls = [item.url, ...(item.additionalUrls ?? [])].filter(Boolean);
    const result = checkMultiDomainMatch(currentPageDomain, storedUrls);
    domainMatchResults.set(item.id, result);
    if (!result.isSafe) hasRiskyItem = true;
  }

  currentForm = form;
  showOverlay(form, items, vaultLocked, hasRiskyItem);
}

function scanForForms(): void {
  if (!extensionPreferences.autoFillFormsAutomatically) return;

  const form = detectBestLoginForm(document);

  if (!form) return;

  const activeField = form.passwordField ?? form.otpField ?? form.usernameField;
  if (!activeField) return;

  const isActive = document.activeElement === activeField.element;
  const isVisible = isElementVisible(activeField.element);

  if (isActive || isVisible) {
    handleDetectedForm(form);
  }
}

function debouncedScan(): void {
  if (scanTimer) clearTimeout(scanTimer);
  scanTimer = setTimeout(scanForForms, SCAN_DEBOUNCE_MS);
}

// ---------------------------------------------------------------------------
// DOM observation
// ---------------------------------------------------------------------------

function setupMutationObserver(): void {
  const observer = new MutationObserver((mutations) => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    let shouldScan = false;

    for (const mutation of mutations) {
      if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
        for (const node of Array.from(mutation.addedNodes)) {
          if (node instanceof Element) {
            if (node.tagName === 'INPUT' || node.querySelector?.('input')) {
              shouldScan = true;
              break;
            }
          }
        }
      }
      if (shouldScan) break;
    }

    if (shouldScan) {
      debouncedScan();
    }
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
}

// ---------------------------------------------------------------------------
// Iframe handling
// ---------------------------------------------------------------------------

function isLoginIframe(): boolean {
  const hostname = window.location.hostname.toLowerCase();

  const loginIframeHosts = [
    'accounts.google.com',
    'login.microsoftonline.com',
    'facebook.com',
    'appleid.apple.com',
    'github.com',
    'login.yahoo.com',
    'oauth',
    'sso.',
    'id.',
    'signin.',
    'auth.',
  ];

  return loginIframeHosts.some((pattern) => hostname.includes(pattern));
}

// ---------------------------------------------------------------------------
// Event listeners
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Context menu target tracking (Fase 3 v0.14.0)
// ---------------------------------------------------------------------------

type ContextMenuFieldTarget = HTMLInputElement | HTMLTextAreaElement;

const CONTEXT_MENU_TARGET_TTL_MS = 30_000;

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'date',
  'datetime-local',
  'file',
  'hidden',
  'image',
  'month',
  'radio',
  'range',
  'reset',
  'submit',
  'time',
  'week',
]);

let contextMenuTargetRef: WeakRef<ContextMenuFieldTarget> | null = null;
let contextMenuTargetCapturedAt = 0;
let contextMenuTargetExpiryTimer: ReturnType<typeof setTimeout> | null = null;

function resetContextMenuTarget(): void {
  if (contextMenuTargetExpiryTimer !== null) {
    clearTimeout(contextMenuTargetExpiryTimer);
    contextMenuTargetExpiryTimer = null;
  }
  contextMenuTargetRef = null;
  contextMenuTargetCapturedAt = 0;
}

function isEditableContextTarget(candidate: unknown): candidate is ContextMenuFieldTarget {
  if (candidate instanceof HTMLInputElement) {
    if (candidate.disabled || candidate.readOnly) return false;
    const type = (candidate.type || 'text').toLowerCase();
    if (NON_TEXT_INPUT_TYPES.has(type)) return false;
    return isElementVisible(candidate);
  }
  if (candidate instanceof HTMLTextAreaElement) {
    if (candidate.disabled || candidate.readOnly) return false;
    return isElementVisible(candidate);
  }
  return false;
}

function captureContextMenuTarget(target: ContextMenuFieldTarget): void {
  resetContextMenuTarget();
  contextMenuTargetRef = new WeakRef(target);
  contextMenuTargetCapturedAt = Date.now();
  contextMenuTargetExpiryTimer = setTimeout(() => {
    resetContextMenuTarget();
  }, CONTEXT_MENU_TARGET_TTL_MS);
  // Avoid keeping Node-based test runners alive for the TTL timer.
  const maybeTimer = contextMenuTargetExpiryTimer as unknown as
    | { unref?: () => void }
    | null;
  maybeTimer?.unref?.();
}

function getContextMenuTarget(): ContextMenuFieldTarget | null {
  if (!contextMenuTargetRef) return null;
  if (Date.now() - contextMenuTargetCapturedAt > CONTEXT_MENU_TARGET_TTL_MS) {
    resetContextMenuTarget();
    return null;
  }
  const target = contextMenuTargetRef.deref();
  if (!target || !target.isConnected || target.disabled || target.readOnly) {
    resetContextMenuTarget();
    return null;
  }
  return target;
}

function setupContextMenuTargetTracking(): void {
  document.addEventListener(
    'contextmenu',
    (event) => {
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      const candidate = path.length > 0 ? path[0] : event.target;
      if (!isEditableContextTarget(candidate)) {
        resetContextMenuTarget();
        return;
      }
      // Never store the field value — only a weak reference to the element.
      captureContextMenuTarget(candidate);
    },
    true,
  );
}

function isContextTargetInLoginForm(
  target: ContextMenuFieldTarget,
  form: DetectedLoginForm,
): boolean {
  const fields: Array<HTMLInputElement | null | undefined> = [
    form.usernameField?.element,
    form.passwordField?.element,
    form.otpField?.element,
    form.currentPasswordField?.element,
    form.confirmPasswordField?.element,
    ...(form.otpInputs ?? []),
  ];
  if (fields.some((field) => field === target)) return true;
  if (form.formElement) {
    return form.formElement.contains(target);
  }
  return false;
}

function isCardNumberFallbackTarget(
  target: ContextMenuFieldTarget,
): target is HTMLInputElement {
  if (!(target instanceof HTMLInputElement)) return false;
  if (target.disabled || target.readOnly) return false;
  const type = (target.type || 'text').toLowerCase();
  if (type !== 'text' && type !== 'tel' && type !== 'number') return false;
  const tokens = (target.getAttribute('autocomplete') || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const disallowedTokens = new Set([
    'cc-csc',
    'cc-name',
    'cc-exp',
    'cc-exp-month',
    'cc-exp-year',
    'email',
    'username',
    'current-password',
    'new-password',
    'one-time-code',
  ]);
  return !tokens.some((token) => disallowedTokens.has(token));
}

interface BackgroundActionMessage {
  action?: 'showToast' | 'autofill' | 'clearClipboard' | 'fillCard';
  type?: 'CONTEXT_FILL_VALUE' | 'CONTEXT_FILL_LOGIN' | 'CONTEXT_FILL_CARD';
  message?: string;
  value?: string;
  isPassword?: boolean;
  itemId?: string;
  username?: string;
  password?: string;
  otp?: string;
  cardholderName?: string;
  cardNumber?: string;
  expMonth?: string;
  expYear?: string;
  cvv?: string;
}

function handleContextFillValueMessage(
  message: BackgroundActionMessage,
  sendResponse: (response: unknown) => void,
): void {
  let value = typeof message.value === 'string' ? message.value : '';
  try {
    const target = getContextMenuTarget();
    if (!target || !value) {
      showTemporaryToast('Click inside a text field and try again.');
      sendResponse({ success: false, reason: 'no_target' });
      return;
    }
    setFieldValue(target, value);
    sendResponse({ success: true });
  } catch {
    showTemporaryToast('Could not fill this field. Click inside it and try again.');
    sendResponse({ success: false, reason: 'fill_failed' });
  } finally {
    resetContextMenuTarget();
    value = secureClearString(value);
    if (typeof message.value === 'string') {
      message.value = secureClearString(message.value);
    }
  }
}

function handleContextFillLoginMessage(
  message: BackgroundActionMessage,
  sendResponse: (response: unknown) => void,
): void {
  let username = typeof message.username === 'string' ? message.username : '';
  let password = typeof message.password === 'string' ? message.password : '';
  let otp = typeof message.otp === 'string' ? message.otp : '';
  const itemId = typeof message.itemId === 'string' ? message.itemId : '';

  try {
    const target = getContextMenuTarget();
    if (!target) {
      showTemporaryToast('Click inside a field and try again.');
      sendResponse({ success: false, reason: 'no_target' });
      return;
    }

    const detectedForm = detectBestLoginForm(document);
    if (detectedForm && isContextTargetInLoginForm(target, detectedForm)) {
      let filledAny = false;
      let passwordFilled = false;
      if (detectedForm.usernameField && username) {
        setFieldValue(detectedForm.usernameField.element, username);
        filledAny = true;
      }
      if (detectedForm.passwordField && password) {
        setFieldValue(detectedForm.passwordField.element, password);
        passwordFilled = true;
        filledAny = true;
      }
      const hasOtpField =
        !!detectedForm.otpField || (detectedForm.otpInputs?.length ?? 0) > 0;
      if (hasOtpField && otp) {
        fillOtpCode(detectedForm, otp);
        filledAny = true;
      } else if (
        passwordFilled &&
        !hasOtpField &&
        extensionPreferences.autoCopyTotpOnAutofill &&
        itemId
      ) {
        requestAutoCopyTotp(itemId);
      }

      if (!filledAny) {
        showTemporaryToast('No saved credentials available for this login.');
        sendResponse({ success: false, reason: 'no_secret' });
        return;
      }
      sendResponse({ success: true });
      return;
    }

    // Fallback for forms the heuristics did not recognize: fill the field
    // that was right-clicked according to its input type.
    const isPasswordTarget =
      target instanceof HTMLInputElement && target.type === 'password';
    if (isPasswordTarget) {
      if (!password) {
        showTemporaryToast('No saved password available for this login.');
        sendResponse({ success: false, reason: 'no_secret' });
        return;
      }
      setFieldValue(target, password);
      sendResponse({ success: true });
      return;
    }

    if (!username) {
      showTemporaryToast('No saved username available for this login.');
      sendResponse({ success: false, reason: 'no_secret' });
      return;
    }
    setFieldValue(target, username);
    showTemporaryToast(
      'Username filled — right-click the password field to fill the password.',
    );
    sendResponse({ success: true });
  } catch {
    showTemporaryToast('Could not fill this page. Click inside a field and try again.');
    sendResponse({ success: false, reason: 'fill_failed' });
  } finally {
    resetContextMenuTarget();
    username = secureClearString(username);
    password = secureClearString(password);
    otp = secureClearString(otp);
    if (typeof message.password === 'string') {
      message.password = secureClearString(message.password);
    }
    if (typeof message.otp === 'string') {
      message.otp = secureClearString(message.otp);
    }
  }
}

function handleContextFillCardMessage(
  message: BackgroundActionMessage,
  sendResponse: (response: unknown) => void,
): void {
  const cardDetails = {
    cardholderName:
      typeof message.cardholderName === 'string' ? message.cardholderName : '',
    cardNumber: typeof message.cardNumber === 'string' ? message.cardNumber : '',
    expMonth: typeof message.expMonth === 'string' ? message.expMonth : '',
    expYear: typeof message.expYear === 'string' ? message.expYear : '',
    cvv: typeof message.cvv === 'string' ? message.cvv : '',
  };

  try {
    if (window.location.protocol !== 'https:') {
      showTemporaryToast('Card filling is only available on HTTPS checkout pages.');
      sendResponse({ success: false, reason: 'insecure_page' });
      return;
    }

    const paymentForm = detectPaymentForm(document);
    if (paymentForm) {
      fillPaymentForm(paymentForm, cardDetails);
      removeCardOverlay();
      sendResponse({ success: true });
      return;
    }

    const target = getContextMenuTarget();
    if (!target || !isCardNumberFallbackTarget(target)) {
      showTemporaryToast(
        'Click inside a card number field on an HTTPS checkout page and try again.',
      );
      sendResponse({ success: false, reason: 'no_target' });
      return;
    }
    if (!cardDetails.cardNumber) {
      showTemporaryToast('No saved card details available.');
      sendResponse({ success: false, reason: 'no_secret' });
      return;
    }
    fillCardInputField(target, cardDetails.cardNumber);
    showTemporaryToast('Card number filled');
    sendResponse({ success: true });
  } catch {
    showTemporaryToast('Could not fill this page. Click inside a card field and try again.');
    sendResponse({ success: false, reason: 'fill_failed' });
  } finally {
    resetContextMenuTarget();
    // SECURITY: Wipe sensitive card material before leaving scope.
    cardDetails.cardholderName = secureClearString(cardDetails.cardholderName);
    cardDetails.cardNumber = secureClearString(cardDetails.cardNumber);
    cardDetails.expMonth = secureClearString(cardDetails.expMonth);
    cardDetails.expYear = secureClearString(cardDetails.expYear);
    cardDetails.cvv = secureClearString(cardDetails.cvv);
    if (typeof message.cardholderName === 'string') {
      message.cardholderName = secureClearString(message.cardholderName);
    }
    if (typeof message.cardNumber === 'string') {
      message.cardNumber = secureClearString(message.cardNumber);
    }
    if (typeof message.expMonth === 'string') {
      message.expMonth = secureClearString(message.expMonth);
    }
    if (typeof message.expYear === 'string') {
      message.expYear = secureClearString(message.expYear);
    }
    if (typeof message.cvv === 'string') {
      message.cvv = secureClearString(message.cvv);
    }
  }
}

function setupRuntimeMessageListener(): void {
  chrome.runtime.onMessage?.addListener?.((rawMessage: unknown, _sender, sendResponse) => {
    if (!rawMessage || typeof rawMessage !== 'object') return false;
    const message = rawMessage as BackgroundActionMessage;

    if (message.action === 'showToast') {
      if (typeof message.message === 'string' && message.message.length > 0) {
        showTemporaryToast(message.message);
      }
      sendResponse({ success: true });
      return false;
    }

    if (message.action === 'autofill') {
      let password = typeof message.password === 'string' ? message.password : '';
      let otp = typeof message.otp === 'string' ? message.otp : '';
      const username = typeof message.username === 'string' ? message.username : '';
      try {
        const form = detectBestLoginForm(document);
        if (form) {
          if (form.usernameField && username) {
            setFieldValue(form.usernameField.element, username);
          }
          if (form.passwordField && password) {
            setFieldValue(form.passwordField.element, password);
          }
          const hasOtpField = !!form.otpField || (form.otpInputs?.length ?? 0) > 0;
          if (hasOtpField && otp) {
            fillOtpCode(form, otp);
          }
        }
      } finally {
        // SECURITY: Wipe sensitive material before leaving scope
        password = secureClearString(password);
        otp = secureClearString(otp);
      }
      sendResponse({ success: true });
      return false;
    }

    if (message.action === 'fillCard') {
      const cardDetails = {
        cardholderName:
          typeof message.cardholderName === 'string' ? message.cardholderName : '',
        cardNumber: typeof message.cardNumber === 'string' ? message.cardNumber : '',
        expMonth: typeof message.expMonth === 'string' ? message.expMonth : '',
        expYear: typeof message.expYear === 'string' ? message.expYear : '',
        cvv: typeof message.cvv === 'string' ? message.cvv : '',
      };
      try {
        const form = detectPaymentForm(document);
        if (!form) {
          sendResponse({ success: false, reason: 'no_form' });
          return false;
        }
        fillPaymentForm(form, cardDetails);
        removeCardOverlay();
        sendResponse({ success: true });
      } finally {
        // SECURITY: Wipe sensitive card material before leaving scope.
        cardDetails.cardholderName = secureClearString(cardDetails.cardholderName);
        cardDetails.cardNumber = secureClearString(cardDetails.cardNumber);
        cardDetails.expMonth = secureClearString(cardDetails.expMonth);
        cardDetails.expYear = secureClearString(cardDetails.expYear);
        cardDetails.cvv = secureClearString(cardDetails.cvv);
      }
      return false;
    }

    if (message.action === 'clearClipboard') {
      navigator.clipboard?.writeText('').catch(() => {});
      sendResponse({ success: true });
      return false;
    }

    if (message.type === 'CONTEXT_FILL_VALUE') {
      handleContextFillValueMessage(message, sendResponse);
      return false;
    }

    if (message.type === 'CONTEXT_FILL_LOGIN') {
      handleContextFillLoginMessage(message, sendResponse);
      return false;
    }

    if (message.type === 'CONTEXT_FILL_CARD') {
      handleContextFillCardMessage(message, sendResponse);
      return false;
    }

    return false;
  });
}

function maybeShowCardOverlayOnFocus(target: HTMLInputElement): void {
  if (!canOfferCardAutofill()) return;
  const scope = target.closest('form') ?? document;
  const paymentForm = detectPaymentForm(scope);
  if (!paymentForm || paymentForm.cardNumberField?.element !== target) return;
  void showCardOverlay(target, paymentForm);
}

function setupEventListeners(): void {
  setupContextMenuTargetTracking();

  document.addEventListener('focusin', (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.type === 'password') {
      maybeShowInlineGenerator(target);
      setTimeout(scanForForms, 50);
    }
    if (target instanceof HTMLInputElement) {
      maybeShowCardOverlayOnFocus(target);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && currentInlineGenerator) {
      removeInlineGenerator();
    }
    if (event.key === 'Escape' && currentCardOverlay) {
      removeCardOverlay();
    }
    if (
      event.target instanceof HTMLInputElement &&
      event.target.type === 'password' &&
      currentOverlay
    ) {
      removeOverlay();
    }
  });

  document.addEventListener('submit', handleFormSubmit, { capture: true });

  let passwordInteracted = false;
  document.addEventListener('focusin', (event) => {
    if (event.target instanceof HTMLInputElement && event.target.type === 'password') {
      passwordInteracted = true;
    }
  });
  document.addEventListener('input', (event) => {
    if (event.target instanceof HTMLInputElement && event.target.type === 'password') {
      passwordInteracted = true;
      capturePendingSaveCandidate(event.target);
    }
  });

  let lastUrl = window.location.href;
  const urlObserver = new MutationObserver(() => {
    // Guard against callbacks firing after the document context is torn down.
    if (typeof window === 'undefined' || typeof window.location === 'undefined') return;
    const currentUrl = window.location.href;
    if (currentUrl !== lastUrl) {
      lastUrl = currentUrl;
      lastScanUrl = '';
      removeOverlay();
      removeCardOverlay();

      if (passwordInteracted) {
        passwordInteracted = false;
        detectAndShowSavePrompt(currentUrl);
      }

      debouncedScan();
    }
  });

  urlObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  window.addEventListener('popstate', () => {
    lastScanUrl = '';
    removeOverlay();
    removeCardOverlay();
    debouncedScan();
  });
}

// ---------------------------------------------------------------------------
// Form submission detection
// ---------------------------------------------------------------------------

function capturePendingSaveCandidate(passwordInput: HTMLInputElement): void {
  if (!passwordInput.value) return;

  const form = passwordInput.closest('form');
  const usernameInput = form
    ? findUsernameInForm(form, passwordInput)
    : findUsernameNearPassword(passwordInput);

  pendingSaveCandidate = {
    username: usernameInput?.value?.trim() || '',
    password: passwordInput.value,
    url: window.location.href,
    position: getPromptPosition(passwordInput),
    capturedAt: Date.now(),
  };
}

function pickPrimaryPasswordInput(form: HTMLFormElement): HTMLInputElement | null {
  const passwordInputs = Array.from(form.querySelectorAll('input[type="password"]')).filter(
    (input): input is HTMLInputElement =>
      input instanceof HTMLInputElement && !input.disabled && !input.hidden,
  );
  if (passwordInputs.length === 0) return null;

  const newPassword = passwordInputs.find(
    (input) =>
      (input.autocomplete || input.getAttribute('autocomplete') || '').toLowerCase() ===
      'new-password',
  );
  if (newPassword) return newPassword;

  if (passwordInputs.length >= 3) return passwordInputs[1];

  if (passwordInputs.length === 2) {
    const first = passwordInputs[0];
    const autocomplete = (
      first.autocomplete ||
      first.getAttribute('autocomplete') ||
      ''
    ).toLowerCase();
    const descriptor = [first.name, first.id, first.placeholder].join(' ').toLowerCase();
    const firstLooksCurrent =
      autocomplete === 'current-password' || /current|old|lama/.test(descriptor);
    return firstLooksCurrent ? passwordInputs[1] : first;
  }

  return passwordInputs[0];
}

function handleFormSubmit(event: Event): void {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;

  const passwordInput = pickPrimaryPasswordInput(form);
  if (!passwordInput) return;

  const usernameInput = findUsernameInForm(form, passwordInput);

  const username = usernameInput?.value?.trim() || '';
  const password = passwordInput.value;

  if (!password) return;

  const domain = extractDomain(window.location.href);
  if (neverSaveDomains.has(domain) || !extensionPreferences.offerToSavePasswords) return;
  const promptPosition = getPromptPosition(passwordInput);

  pendingSaveCandidate = {
    username,
    password,
    url: window.location.href,
    position: promptPosition,
    capturedAt: Date.now(),
  };

  setTimeout(() => {
    requestMatchingItems(window.location.href)
      .then(({ vaultLocked }) => {
        // Fase 5: reaching showSavePrompt with existing items is fine —
        // it compares passwords and offers an update (or stays silent
        // when identical) instead of a duplicate save.
        if (vaultLocked || neverSaveDomains.has(domain)) return;
        showSavePrompt(username, password, window.location.href, promptPosition);
      })
      .catch(() => {
        if (!neverSaveDomains.has(domain)) {
          showSavePrompt(username, password, window.location.href, promptPosition);
        }
      });
  }, 100);
}

function findUsernameInForm(
  form: HTMLFormElement,
  passwordInput: HTMLInputElement,
): HTMLInputElement | null {
  const candidates = form.querySelectorAll('input');
  for (const input of Array.from(candidates)) {
    if (input === passwordInput) continue;
    if (input.type === 'hidden' || input.type === 'submit' || input.type === 'checkbox') continue;

    const autocomplete = (input.autocomplete || input.getAttribute('autocomplete') || '').toLowerCase();
    if (autocomplete === 'username' || autocomplete === 'email') {
      return input;
    }
    if (input.type === 'email') {
      return input;
    }
  }

  const allInputs = Array.from(candidates).filter(
    (input) =>
      input !== passwordInput &&
      (input.type === 'text' || input.type === 'tel' || input.type === '') &&
      !input.hidden,
  );

  if (allInputs.length === 1) return allInputs[0];

  let best: HTMLInputElement | null = null;
  let bestDistance = Infinity;

  for (const input of allInputs) {
    const pos = passwordInput.compareDocumentPosition(input);
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) {
      const distance = Math.abs(
        passwordInput.getBoundingClientRect().top - input.getBoundingClientRect().top,
      );
      if (distance < bestDistance) {
        bestDistance = distance;
        best = input;
      }
    }
  }

  return best || allInputs[0] || null;
}

function findUsernameNearPassword(passwordInput: HTMLInputElement): HTMLInputElement | null {
  const parent = passwordInput.parentElement;
  const root = parent?.closest('main, section, article, div') || document;
  const candidates = Array.from(root.querySelectorAll('input')).filter(
    (input): input is HTMLInputElement =>
      input instanceof HTMLInputElement &&
      input !== passwordInput &&
      !input.disabled &&
      !input.hidden &&
      ['email', 'text', 'tel', ''].includes(input.type),
  );

  if (candidates.length === 0) return null;

  let best: HTMLInputElement | null = null;
  let bestDistance = Infinity;
  const passwordRect = passwordInput.getBoundingClientRect();

  for (const input of candidates) {
    const rect = input.getBoundingClientRect();
    const distance = Math.abs(passwordRect.top - rect.top) + Math.abs(passwordRect.left - rect.left);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = input;
    }
  }

  return best;
}

function detectAndShowSavePrompt(newUrl: string): void {
  if (!pendingSaveCandidate) return;

  const candidate = pendingSaveCandidate;
  pendingSaveCandidate = null;

  if (Date.now() - candidate.capturedAt > 60_000) {
    // Expired — securely clear the captured password
    secureClearString(candidate.password);
    return;
  }

  const domain = extractDomain(candidate.url);
  if (neverSaveDomains.has(domain) || !extensionPreferences.offerToSavePasswords) {
    secureClearString(candidate.password);
    return;
  }

  requestMatchingItems(newUrl)
    .then(({ items, vaultLocked }) => {
      if (vaultLocked || items.length > 0 || neverSaveDomains.has(domain)) {
        secureClearString(candidate.password);
        return;
      }
      showSavePrompt(candidate.username, candidate.password, candidate.url, candidate.position);
    })
    .catch(() => {
      if (!neverSaveDomains.has(domain)) {
        showSavePrompt(candidate.username, candidate.password, candidate.url, candidate.position);
      }
      secureClearString(candidate.password);
    });
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

async function initialize(): Promise<void> {
  await loadExtensionPreferences();
  loadPromptLanguage();
  setupPreferenceListener();
  setupRuntimeMessageListener();

  getNeverSaveDomains()
    .then((stored) => {
      for (const domain of stored) {
        neverSaveDomains.add(domain);
      }
    })
    .catch(() => {
      // Best-effort: empty blocklist on storage failure.
    });

  setupMutationObserver();
  setupEventListeners();

  const initialDelay = isLoginIframe() ? 200 : INITIAL_SCAN_DELAY_MS;
  setTimeout(scanForForms, initialDelay);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initialize);
} else {
  initialize();
}
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  PROTOCOL_VERSION,
  HostRequestType,
  ExtensionResponseType,
  ErrorCode,
} from '../src/shared/protocol';

/**
 * Fase 1 / Task 1.2.1–1.2.4 (v0.18.0) — popup custom fields parity:
 * - metadata-only lazy panel, cached in RAM
 * - badge + Fields action only when customFieldCount > 0
 * - escaped labels, no secret values in DOM
 * - concealed copy delegated to host with `field: 'custom_field'`
 * - protocol stays v1 additive-only
 */

const sendMessageMock = vi.fn();
const tabsSendMessageMock = vi.fn().mockResolvedValue(undefined);
const clipboardWriteMock = vi.fn().mockResolvedValue(undefined);

const ITEM_WITH_FIELDS = 'item-with-fields';
const ITEM_WITHOUT_FIELDS = 'item-without-fields';

const MALICIOUS_LABEL = '<img src=x onerror=alert(1)>Label';

function baseResponse(type: string): Record<string, unknown> {
  return {
    type,
    requestId: 'test-request',
    timestamp: Date.now(),
    protocolVersion: 1,
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
}

let copyResponseOverride: Record<string, unknown> | null = null;

beforeAll(async () => {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    tabs: {
      query: vi.fn().mockResolvedValue([{ id: 7, url: 'https://example.com/login' }]),
      sendMessage: tabsSendMessageMock,
      create: vi.fn(),
    },
    runtime: {
      sendMessage: sendMessageMock,
      getURL: (path: string) => path,
      lastError: undefined,
      onMessage: { addListener: vi.fn() },
    },
    storage: {
      local: {
        get: (...args: unknown[]) => {
          const callback = args[args.length - 1];
          if (typeof callback === 'function') {
            (callback as (data: Record<string, unknown>) => void)({});
          }
          return Promise.resolve({});
        },
        set: vi.fn().mockResolvedValue(undefined),
        onChanged: { addListener: vi.fn() },
      },
    },
  };

  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardWriteMock },
  });

  if (typeof CSS === 'undefined' || typeof CSS.escape !== 'function') {
    (globalThis as unknown as { CSS: { escape: (value: string) => string } }).CSS = {
      escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, '\\$&'),
    };
  }

  sendMessageMock.mockImplementation(async (message: Record<string, unknown>) => {
    if (message.action === 'getPairingState') return undefined;

    switch (message.type) {
      case HostRequestType.GET_MATCHING_ITEMS:
        return {
          ...baseResponse('MATCHING_ITEMS_RESPONSE'),
          matchedDomain: 'example.com',
          totalCount: 2,
          items: [
            {
              id: ITEM_WITH_FIELDS,
              title: 'API Key Item',
              username: 'api@example.com',
              passwordEncrypted: 'ciphertext-placeholder',
              url: 'https://example.com/login',
              isFavorite: false,
              emoji: null,
              otpCode: null,
              otpRemainingSeconds: null,
              customFieldCount: 2,
            },
            {
              id: ITEM_WITHOUT_FIELDS,
              title: 'Plain Login',
              username: 'plain@example.com',
              passwordEncrypted: 'ciphertext-placeholder',
              url: 'https://example.com/login',
              isFavorite: false,
              emoji: null,
              otpCode: null,
              otpRemainingSeconds: null,
              customFieldCount: 0,
            },
          ],
        };
      case HostRequestType.GET_ITEM_CUSTOM_FIELDS:
        return {
          ...baseResponse('ITEM_CUSTOM_FIELDS_RESPONSE'),
          itemId: message.itemId,
          fields: [
            { id: 'cf-hidden-1', label: 'API Secret', fieldType: 'hidden' },
            { id: 'cf-text-2', label: MALICIOUS_LABEL, fieldType: 'text' },
          ],
        };
      case HostRequestType.COPY_TO_CLIPBOARD:
        if (copyResponseOverride) return copyResponseOverride;
        return {
          ...baseResponse('CLIPBOARD_CONFIRMATION'),
          field: message.field,
          clearAfterSeconds: 45,
        };
      default:
        return undefined;
    }
  });

  const html = readFileSync(resolve(__dirname, '../src/popup/index.html'), 'utf-8');
  const bodyMatch = html.match(/<body>([\s\S]*)<\/body>/);
  const bodyHtml = (bodyMatch?.[1] ?? '').replace(/<script[\s\S]*?<\/script>/g, '');
  document.body.innerHTML = bodyHtml;

  await import('../src/popup/index');
});

function customFieldRequests(): Array<Record<string, unknown>> {
  return sendMessageMock.mock.calls
    .map(([message]) => message as Record<string, unknown>)
    .filter((message) => message.type === HostRequestType.GET_ITEM_CUSTOM_FIELDS);
}

function copyRequests(): Array<Record<string, unknown>> {
  return sendMessageMock.mock.calls
    .map(([message]) => message as Record<string, unknown>)
    .filter((message) => message.type === HostRequestType.COPY_TO_CLIPBOARD);
}

describe('popup custom fields (v0.18.0 Fase 1)', () => {
  it('keeps Native Messaging protocol v1 additive-only', () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(HostRequestType.GET_ITEM_CUSTOM_FIELDS).toBe('GET_ITEM_CUSTOM_FIELDS');
    expect(ExtensionResponseType.ITEM_CUSTOM_FIELDS_RESPONSE).toBe('ITEM_CUSTOM_FIELDS_RESPONSE');
    expect(ErrorCode.CUSTOM_FIELD_NOT_FOUND).toBe('CUSTOM_FIELD_NOT_FOUND');
  });

  it('shows the custom field badge and Fields toggle only when customFieldCount > 0', async () => {
    await waitFor(() => document.querySelectorAll('.credential-item').length === 2);

    const withFieldsRow = document.querySelector(
      `.credential-item[data-id="${ITEM_WITH_FIELDS}"]`,
    )!;
    expect(withFieldsRow.querySelector('.custom-field-badge')?.textContent).toBe('🧩 2');

    const withoutFieldsRow = document.querySelector(
      `.credential-item[data-id="${ITEM_WITHOUT_FIELDS}"]`,
    )!;
    expect(withoutFieldsRow.querySelector('.custom-field-badge')).toBeNull();

    expect(
      document.querySelector(
        `.credential-actions-row[data-for-id="${ITEM_WITH_FIELDS}"] [data-action="toggle-fields"]`,
      ),
    ).not.toBeNull();
    expect(
      document.querySelector(
        `.credential-actions-row[data-for-id="${ITEM_WITHOUT_FIELDS}"] [data-action="toggle-fields"]`,
      ),
    ).toBeNull();
  });

  it('lazy-loads metadata-only fields on first toggle, caches in RAM, and escapes labels', async () => {
    expect(customFieldRequests()).toHaveLength(0);

    // Expand the item, then open the fields panel.
    (document.querySelector(`.credential-item[data-id="${ITEM_WITH_FIELDS}"]`) as HTMLElement).click();
    const actionsRow = document.querySelector(
      `.credential-actions-row[data-for-id="${ITEM_WITH_FIELDS}"]`,
    ) as HTMLElement;
    expect(actionsRow.style.display).toBe('');

    const toggleBtn = actionsRow.querySelector('[data-action="toggle-fields"]') as HTMLButtonElement;
    toggleBtn.click();

    const panel = actionsRow.querySelector('.custom-fields-panel') as HTMLElement;
    await waitFor(() => panel.querySelectorAll('.custom-field-row').length === 2);

    const requests = customFieldRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.itemId).toBe(ITEM_WITH_FIELDS);
    expect(requests[0]!.protocolVersion).toBe(1);
    expect(typeof requests[0]!.requestId).toBe('string');
    expect(typeof requests[0]!.timestamp).toBe('number');

    const rows = Array.from(panel.querySelectorAll('.custom-field-row'));
    const labels = rows.map((row) => row.querySelector('.custom-field-label')?.textContent);
    const types = rows.map((row) => row.querySelector('.custom-field-type')?.textContent);
    expect(labels).toEqual(['API Secret', MALICIOUS_LABEL]);
    expect(types).toEqual(['Hidden', 'Text']);

    // Escaped label: raw markup must not become a DOM element.
    expect(panel.querySelector('img')).toBeNull();
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect(rows[1]!.querySelector('.custom-field-label')!.textContent).toBe(MALICIOUS_LABEL);

    // Secret values are never part of the popup data path/DOM.
    expect(panel.textContent).not.toContain('sk-');
    expect(panel.textContent).not.toContain('ciphertext-placeholder');

    // Collapse and re-open: no second network request (RAM cache).
    toggleBtn.click();
    expect(panel.style.display).toBe('none');
    toggleBtn.click();
    expect(panel.style.display).toBe('');
    expect(customFieldRequests()).toHaveLength(1);
  });

  it('delegates custom field copy to the host with customFieldId and shows the confirmation toast', async () => {
    const panel = document.querySelector(
      `.credential-actions-row[data-for-id="${ITEM_WITH_FIELDS}"] .custom-fields-panel`,
    ) as HTMLElement;
    const copyBtn = panel.querySelector(
      '.custom-field-copy[data-custom-field-id="cf-hidden-1"]',
    ) as HTMLButtonElement;

    copyBtn.click();

    await waitFor(() => copyRequests().length >= 1);
    const request = copyRequests()[0]!;
    expect(request.type).toBe(HostRequestType.COPY_TO_CLIPBOARD);
    expect(request.itemId).toBe(ITEM_WITH_FIELDS);
    expect(request.field).toBe('custom_field');
    expect(request.customFieldId).toBe('cf-hidden-1');
    expect(request.clearAfterSeconds).toBe(45);
    expect(request.protocolVersion).toBe(1);
    expect(typeof request.requestId).toBe('string');
    expect(typeof request.timestamp).toBe('number');
    expect(request).not.toHaveProperty('value');
    expect(request).not.toHaveProperty('customFieldLabel');

    const toast = document.getElementById('toast')!;
    await waitFor(() => toast.textContent === 'API Secret copied - will clear in 45s');
    expect(toast.classList.contains('visible')).toBe(true);
  });

  it('shows a dedicated toast when the host reports CUSTOM_FIELD_NOT_FOUND', async () => {
    copyResponseOverride = {
      ...baseResponse('ERROR'),
      code: ErrorCode.CUSTOM_FIELD_NOT_FOUND,
      message: 'Custom field not found for this item.',
    };
    const panel = document.querySelector(
      `.credential-actions-row[data-for-id="${ITEM_WITH_FIELDS}"] .custom-fields-panel`,
    ) as HTMLElement;
    const copyBtn = panel.querySelector(
      '.custom-field-copy[data-custom-field-id="cf-text-2"]',
    ) as HTMLButtonElement;

    copyBtn.click();

    const toast = document.getElementById('toast')!;
    await waitFor(() => toast.textContent === 'Custom field not found for this item.');
    copyResponseOverride = null;
  });
});

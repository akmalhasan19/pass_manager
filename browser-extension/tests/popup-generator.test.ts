// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Fase 5 / Sub-Task 5.4.2 — popup Generator tab and vault search.
 * Loads the real popup HTML + module with chrome APIs mocked.
 */

const sendMessageMock = vi.fn();
const tabsSendMessageMock = vi.fn().mockResolvedValue(undefined);
const clipboardWriteMock = vi.fn().mockResolvedValue(undefined);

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

beforeAll(async () => {
  // Chrome extension APIs used by the popup module.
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

  sendMessageMock.mockImplementation(async (message: { type: string }) => {
    if (message.type === 'GET_MATCHING_ITEMS') {
      return {
        ...baseResponse('NO_MATCH_FOUND'),
        searchedDomain: 'example.com',
        searchedUrl: 'https://example.com/login',
      };
    }
    if (message.type === 'SEARCH_ITEMS') {
      return {
        ...baseResponse('SEARCH_ITEMS_RESPONSE'),
        items: [
          {
            id: 'other-1',
            title: 'GitHub',
            username: 'dev@example.com',
            url: 'https://github.com',
            emoji: null,
            isFavorite: false,
            hasOtp: false,
          },
        ],
        totalCount: 1,
      };
    }
    return undefined;
  });

  // Real popup markup (script tag stripped; module is imported below).
  const html = readFileSync(resolve(__dirname, '../src/popup/index.html'), 'utf-8');
  const bodyMatch = html.match(/<body>([\s\S]*)<\/body>/);
  const bodyHtml = (bodyMatch?.[1] ?? '').replace(/<script[\s\S]*?<\/script>/g, '');
  document.body.innerHTML = bodyHtml;

  await import('../src/popup/index');
});

describe('popup generator & vault search (Fase 5)', () => {
  it('keeps the search box visible when no domain matches are found', async () => {
    await waitFor(() => document.getElementById('searchWrapper')?.style.display !== 'none');
    expect(document.getElementById('searchWrapper')?.style.display).toBe('');
    expect(document.getElementById('searchInput')).not.toBeNull();
  });

  it('generates a password by default when the Generator tab opens', async () => {
    document.getElementById('generatorBtn')!.dispatchEvent(new Event('click'));

    await waitFor(
      () => (document.getElementById('generatorOutput') as HTMLInputElement).value.length === 20,
    );
    const output = (document.getElementById('generatorOutput') as HTMLInputElement).value;
    expect(output).toMatch(/^\S{20}$/);
    expect(document.getElementById('generatorSection')!.style.display).not.toBe('none');
  });

  it('regenerate produces a new password value', async () => {
    const output = document.getElementById('generatorOutput') as HTMLInputElement;
    const before = output.value;
    document.getElementById('genRegenerateBtn')!.dispatchEvent(new Event('click'));
    expect(output.value).not.toBe(before);
    expect(output.value).toHaveLength(20);
  });

  it('passphrase tab generates a capitalized Diceware passphrase', async () => {
    document.getElementById('genTabPassphrase')!.dispatchEvent(new Event('click'));

    const output = (document.getElementById('generatorOutput') as HTMLInputElement).value;
    expect(output).toMatch(/^[A-Z][a-z]+(-[a-z]+)*\d{0,2}(-[A-Z][a-z]+(-[a-z]+)*\d{0,2})*$/);
    expect(document.getElementById('genWordsLabel')!.style.display).not.toBe('none');
    expect(document.getElementById('genLengthLabel')!.style.display).toBe('none');
  });

  it('fill sends the generated value to the active tab', async () => {
    document.getElementById('genTabPassword')!.dispatchEvent(new Event('click'));
    const output = document.getElementById('generatorOutput') as HTMLInputElement;
    const expected = output.value;

    document.getElementById('genFillBtn')!.dispatchEvent(new Event('click'));

    await waitFor(() => tabsSendMessageMock.mock.calls.length > 0);
    const [tabId, payload] = tabsSendMessageMock.mock.calls[0] as [
      number,
      { action: string; password: string },
    ];
    expect(tabId).toBe(7);
    expect(payload.action).toBe('autofill');
    expect(payload.password).toBe(expected);
  });

  it('typing a query debounces into SEARCH_ITEMS and renders Other Vault Items', async () => {
    const searchInput = document.getElementById('searchInput') as HTMLInputElement;
    searchInput.value = 'git';
    searchInput.dispatchEvent(new Event('input'));

    await waitFor(() => document.getElementById('vaultSearchResults') !== null);
    const section = document.getElementById('vaultSearchResults')!;
    expect(section.textContent).toContain('Other Vault Items');
    expect(section.textContent).toContain('GitHub');

    const searchCalls = sendMessageMock.mock.calls.filter(
      ([message]) => (message as { type: string }).type === 'SEARCH_ITEMS',
    );
    expect(searchCalls.length).toBeGreaterThanOrEqual(1);
  });
});

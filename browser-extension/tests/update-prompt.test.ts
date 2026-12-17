// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll } from 'vitest';

/**
 * Fase 5 / Sub-Task 5.4.2 — content-script update-prompt detection.
 * Submitting a login whose username exists in the vault with a
 * different password shows "Update password for <title>?" and sends
 * UPDATE_ITEM; an identical password stays silent.
 */

const runtimeSendMessage = vi.fn();
let existingPassword = 'OldPass!1';

const MATCHING_ITEM = {
  id: 'item-1',
  title: 'GitHub',
  username: 'dev@example.com',
  url: 'https://github.com',
  passwordEncrypted: 'ciphertext-not-used',
  isFavorite: false,
  emoji: null,
  otpCode: null,
  otpRemainingSeconds: null,
};

async function waitFor(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
}

function promptShadowText(): string {
  const containers = Array.from(document.querySelectorAll('*')).filter(
    (el) => el.shadowRoot !== null,
  );
  return containers.map((el) => el.shadowRoot?.textContent ?? '').join('\n');
}

function buildLoginForm(): HTMLFormElement {
  const form = document.createElement('form');
  form.innerHTML = `
    <input type="email" name="username" autocomplete="username" value="dev@example.com" />
    <input type="password" name="password" autocomplete="current-password" value="NewPass!2" />
    <button type="submit">Sign in</button>
  `;
  document.body.appendChild(form);
  return form;
}

beforeAll(async () => {
  // Prompt bars render into closed shadow roots; force open mode in the
  // test environment so assertions (and button clicks) can inspect them.
  const originalAttachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function attachShadow(
    this: Element,
    init: ShadowRootInit,
  ): ShadowRoot {
    return originalAttachShadow.call(this, { ...init, mode: 'open' });
  };

  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      sendMessage: runtimeSendMessage,
      lastError: undefined,
      getURL: (path: string) => path,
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
        set: vi.fn(),
      },
      onChanged: { addListener: vi.fn() },
    },
    tabs: {
      query: vi.fn().mockResolvedValue([{ id: 7, url: 'https://github.com/login' }]),
      sendMessage: vi.fn(),
    },
  };

  // Callback-style runtime messaging, routed by request type.
  runtimeSendMessage.mockImplementation(
    (message: { type: string }, callback?: (response: unknown) => void) => {
      const respond = (response: unknown) => {
        if (typeof callback === 'function') callback(response);
      };
      const base = {
        requestId: 'test-request',
        timestamp: Date.now(),
        protocolVersion: 1,
      };
      switch (message.type) {
        case 'GET_MATCHING_ITEMS':
          respond({
            ...base,
            type: 'MATCHING_ITEMS_RESPONSE',
            items: [MATCHING_ITEM],
            matchedDomain: 'github.com',
            totalCount: 1,
          });
          break;
        case 'GET_CREDENTIALS':
          respond({
            ...base,
            type: 'CREDENTIALS_RESPONSE',
            item: { ...MATCHING_ITEM, password: existingPassword },
          });
          break;
        case 'UPDATE_ITEM':
          respond({
            ...base,
            type: 'UPDATE_ITEM_RESPONSE',
            success: true,
            itemId: 'item-1',
            message: 'Password updated.',
          });
          break;
        default:
          respond(undefined);
      }
      return undefined;
    },
  );

  await import('../src/content/index');

  // initialize() is async (preferences load, then listener registration);
  // give it time to attach the document submit listener.
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
});

describe('content script update prompt (Fase 5)', () => {
  it('offers an update when the submitted password differs from the stored one', async () => {
    existingPassword = 'OldPass!1';
    runtimeSendMessage.mockClear();
    const form = buildLoginForm();

    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await waitFor(() => promptShadowText().includes('Update password for GitHub?'));

    // Clicking "Update Password" sends UPDATE_ITEM for the existing item.
    const containers = Array.from(document.querySelectorAll('*')).filter(
      (el) => el.shadowRoot !== null,
    );
    let updateButton: HTMLButtonElement | null = null;
    for (const container of containers) {
      const buttons = container.shadowRoot?.querySelectorAll('button') ?? [];
      for (const button of Array.from(buttons)) {
        if (button.textContent?.includes('Update Password')) {
          updateButton = button as HTMLButtonElement;
        }
      }
    }
    expect(updateButton).not.toBeNull();
    updateButton!.dispatchEvent(new Event('click'));

    await waitFor(() =>
      runtimeSendMessage.mock.calls.some(
        ([message]) => (message as { type: string }).type === 'UPDATE_ITEM',
      ),
    );
    const updateCall = runtimeSendMessage.mock.calls.find(
      ([message]) => (message as { type: string }).type === 'UPDATE_ITEM',
    )?.[0] as { itemId: string; password: string };
    expect(updateCall.itemId).toBe('item-1');
    expect(updateCall.password).toBe('NewPass!2');

    form.remove();
  });

  it('stays silent when the submitted password is already the stored one', async () => {
    existingPassword = 'NewPass!2';
    const form = buildLoginForm();

    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    // Give the async check time to run, then assert no update prompt.
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 600));
    expect(promptShadowText()).not.toContain('Update password for');

    form.remove();
  });
});

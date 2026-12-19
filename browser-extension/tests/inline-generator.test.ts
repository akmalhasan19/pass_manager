// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll } from 'vitest';

/**
 * v0.12.0 / Fase 4 — Inline password generator on sign-up & password-change
 * forms. Renders inside an isolated Shadow DOM overlay, fills both new and
 * confirm password fields synchronously, and respects the
 * offerInlinePasswordGenerator preference.
 */

const runtimeSendMessage = vi.fn();
let storageOnChangedListener: ((changes: Record<string, unknown>, area: string) => void) | null = null;

async function waitFor(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
}

function findGeneratorOverlay(): HTMLElement | null {
  const containers = Array.from(document.querySelectorAll('*')).filter(
    (el) => el.shadowRoot !== null,
  );
  for (const container of containers) {
    const overlay = container.shadowRoot?.querySelector('#securepass-generator-overlay');
    if (overlay) return overlay as HTMLElement;
  }
  return null;
}

function buildSignupForm(): HTMLFormElement {
  const form = document.createElement('form');
  form.innerHTML = `
    <input type="email" name="email" autocomplete="email" />
    <input type="password" name="password" autocomplete="new-password" />
    <input type="password" name="confirm_password" autocomplete="new-password" />
    <button type="submit">Create account</button>
  `;
  document.body.appendChild(form);
  return form;
}

function focusField(field: HTMLInputElement): void {
  field.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
}

beforeAll(async () => {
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
          const data: Record<string, unknown> = {};
          if (typeof callback === 'function') {
            (callback as (value: Record<string, unknown>) => void)(data);
          }
          return Promise.resolve(data);
        },
        set: vi.fn().mockResolvedValue(undefined),
      },
      onChanged: {
        addListener: vi.fn((listener: (changes: Record<string, unknown>, area: string) => void) => {
          storageOnChangedListener = listener;
        }),
      },
    },
  };

  runtimeSendMessage.mockImplementation(
    (message: { type?: string }, callback?: (response: unknown) => void) => {
      const respond = (response: unknown) => {
        if (typeof callback === 'function') callback(response);
      };
      if (message.type === 'GET_MATCHING_ITEMS') {
        respond({
          type: 'MATCHING_ITEMS_RESPONSE',
          items: [],
          matchedDomain: 'example.com',
          totalCount: 0,
          requestId: 'test-request',
          timestamp: Date.now(),
          protocolVersion: 1,
        });
      } else if (typeof callback === 'function') {
        respond(undefined);
      }
      return Promise.resolve(undefined);
    },
  );

  await import('../src/content/index');
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 400));
});

describe('inline password generator (Fase 4)', () => {
  it('shows the Shadow DOM overlay when focusing an empty new-password field', () => {
    const form = buildSignupForm();
    const newField = form.querySelector('input[name="password"]') as HTMLInputElement;

    focusField(newField);

    const overlay = findGeneratorOverlay();
    expect(overlay).not.toBeNull();
    expect(overlay!.textContent).toContain('SecurePass Generator');
    const output = overlay!.querySelector('.sp-gen-output') as HTMLInputElement;
    expect(output.value).toHaveLength(20);

    form.remove();
  });

  it('fills new and confirm password fields with the same generated password', async () => {
    const form = buildSignupForm();
    const newField = form.querySelector('input[name="password"]') as HTMLInputElement;
    const confirmField = form.querySelector(
      'input[name="confirm_password"]',
    ) as HTMLInputElement;

    focusField(newField);
    const overlay = findGeneratorOverlay();
    expect(overlay).not.toBeNull();
    const candidate = (overlay!.querySelector('.sp-gen-output') as HTMLInputElement).value;

    const useBtn = overlay!.querySelector('[data-action="use"]') as HTMLButtonElement;
    useBtn.dispatchEvent(new Event('click', { bubbles: true }));

    expect(newField.value).toBe(candidate);
    expect(confirmField.value).toBe(candidate);

    // Overlay (and the candidate reference inside it) is removed after use.
    expect(findGeneratorOverlay()).toBeNull();
    expect(document.body.innerHTML).not.toContain(candidate);

    await waitFor(() => findGeneratorOverlay() === null);
    form.remove();
  });

  it('supports password/passphrase toggle and regenerates a new candidate', () => {
    const form = buildSignupForm();
    const newField = form.querySelector('input[name="password"]') as HTMLInputElement;

    focusField(newField);
    const overlay = findGeneratorOverlay()!;
    const output = overlay.querySelector('.sp-gen-output') as HTMLInputElement;
    const first = output.value;

    overlay
      .querySelector('[data-mode="passphrase"]')!
      .dispatchEvent(new Event('click', { bubbles: true }));
    expect(output.value).not.toBe(first);
    expect(output.value).toContain('-');

    const passphrase = output.value;
    overlay
      .querySelector('[data-action="regenerate"]')!
      .dispatchEvent(new Event('click', { bubbles: true }));
    expect(output.value).not.toBe(passphrase);

    overlay
      .querySelector('[data-action="close"]')!
      .dispatchEvent(new Event('click', { bubbles: true }));
    expect(findGeneratorOverlay()).toBeNull();

    form.remove();
  });

  it('disables the overlay when offerInlinePasswordGenerator is false', () => {
    storageOnChangedListener?.(
      {
        extensionPreferences: {
          newValue: { offerInlinePasswordGenerator: false },
        },
      },
      'local',
    );

    const form = buildSignupForm();
    const newField = form.querySelector('input[name="password"]') as HTMLInputElement;
    focusField(newField);

    expect(findGeneratorOverlay()).toBeNull();
    form.remove();
  });
});

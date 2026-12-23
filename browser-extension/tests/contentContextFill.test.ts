// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://github.com/login"}
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

/**
 * Fase 3 / Task 3.4 — content-script context menu target tracking and
 * CONTEXT_FILL_* runtime handlers (WeakRef target, Shadow DOM support,
 * 30s TTL, login/card fallbacks, and secret wiping).
 */

vi.mock('../src/shared/secureMemory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/secureMemory')>();
  return {
    ...actual,
    secureClearString: vi.fn(actual.secureClearString),
  };
});

import { secureClearString } from '../src/shared/secureMemory';

const runtimeSendMessage = vi.fn();

type RuntimeListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response: unknown) => void,
) => boolean | void;

let runtimeOnMessageListener: RuntimeListener | null = null;

function sendRuntimeMessage(message: Record<string, unknown>): unknown {
  expect(runtimeOnMessageListener).not.toBeNull();
  const sendResponse = vi.fn();
  runtimeOnMessageListener!(message, {}, sendResponse);
  return sendResponse.mock.calls[0]?.[0];
}

function rightClick(element: HTMLElement): void {
  element.dispatchEvent(
    new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      composed: true,
    }),
  );
}

function clearedStrings(): Array<string | null | undefined> {
  return vi.mocked(secureClearString).mock.calls.map((call) => call[0]);
}

beforeAll(async () => {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      sendMessage: runtimeSendMessage,
      lastError: undefined,
      getURL: (path: string) => path,
      onMessage: {
        addListener: vi.fn((listener: RuntimeListener) => {
          runtimeOnMessageListener = listener;
        }),
      },
    },
    storage: {
      local: {
        get: (...args: unknown[]) => {
          const callback = args[args.length - 1];
          if (typeof callback === 'function') {
            (callback as (value: Record<string, unknown>) => void)({});
          }
          return Promise.resolve({});
        },
        set: vi.fn().mockResolvedValue(undefined),
      },
      onChanged: { addListener: vi.fn() },
    },
    tabs: {
      query: vi.fn().mockResolvedValue([{ id: 7, url: 'https://github.com/login' }]),
      sendMessage: vi.fn(),
    },
  };

  runtimeSendMessage.mockResolvedValue(undefined);

  await import('../src/content/index');
  // initialize() is async (preferences load, then listener registration).
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
});

beforeEach(() => {
  vi.mocked(secureClearString).mockClear();
  runtimeSendMessage.mockClear();
  document.getElementById('securepass-toast')?.remove();
});

describe('content script context menu fill (Fase 3)', () => {
  it('fills the right-clicked editable input via WeakRef and resets the target', () => {
    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);

    rightClick(input);
    const first = sendRuntimeMessage({
      type: 'CONTEXT_FILL_VALUE',
      value: 'G3n-Er@ted!Pass',
      isPassword: true,
    });

    expect(first).toEqual({ success: true });
    expect(input.value).toBe('G3n-Er@ted!Pass');
    expect(clearedStrings()).toContain('G3n-Er@ted!Pass');

    const second = sendRuntimeMessage({
      type: 'CONTEXT_FILL_VALUE',
      value: 'SecondSecret!1',
      isPassword: true,
    });
    expect(second).toEqual({ success: false, reason: 'no_target' });
    expect(input.value).toBe('G3n-Er@ted!Pass');

    input.remove();
  });

  it('supports textarea and open Shadow DOM targets, ignoring disabled/readOnly inputs', () => {
    const textarea = document.createElement('textarea');
    document.body.appendChild(textarea);
    rightClick(textarea);
    expect(
      sendRuntimeMessage({ type: 'CONTEXT_FILL_VALUE', value: 'AreaSecret!1', isPassword: false }),
    ).toEqual({ success: true });
    expect(textarea.value).toBe('AreaSecret!1');
    textarea.remove();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowInput = document.createElement('input');
    shadowInput.type = 'text';
    shadow.appendChild(shadowInput);
    rightClick(shadowInput);
    expect(
      sendRuntimeMessage({ type: 'CONTEXT_FILL_VALUE', value: 'ShadowSecret!1', isPassword: false }),
    ).toEqual({ success: true });
    expect(shadowInput.value).toBe('ShadowSecret!1');
    host.remove();

    const readOnly = document.createElement('input');
    readOnly.type = 'text';
    readOnly.readOnly = true;
    document.body.appendChild(readOnly);
    rightClick(readOnly);
    expect(
      sendRuntimeMessage({ type: 'CONTEXT_FILL_VALUE', value: 'Nope!1', isPassword: false }),
    ).toEqual({ success: false, reason: 'no_target' });
    expect(readOnly.value).toBe('');
    readOnly.remove();

    const disabled = document.createElement('input');
    disabled.type = 'text';
    disabled.disabled = true;
    document.body.appendChild(disabled);
    rightClick(disabled);
    expect(
      sendRuntimeMessage({ type: 'CONTEXT_FILL_VALUE', value: 'Nope!2', isPassword: false }),
    ).toEqual({ success: false, reason: 'no_target' });
    expect(disabled.value).toBe('');
    disabled.remove();
  });

  it('expires the tracked target after the 30 second TTL', () => {
    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);

    vi.useFakeTimers();
    try {
      rightClick(input);
      vi.advanceTimersByTime(30_001);
      expect(
        sendRuntimeMessage({ type: 'CONTEXT_FILL_VALUE', value: 'TooLate!1', isPassword: true }),
      ).toEqual({ success: false, reason: 'no_target' });
      expect(input.value).toBe('');
    } finally {
      vi.useRealTimers();
      input.remove();
    }
  });

  it('fills username and password inside a detected login form', () => {
    const form = document.createElement('form');
    form.innerHTML = `
      <input type="email" name="username" autocomplete="username" />
      <input type="password" name="password" autocomplete="current-password" />
      <button type="submit">Sign in</button>
    `;
    document.body.appendChild(form);
    const username = form.querySelector('input[name="username"]') as HTMLInputElement;
    const password = form.querySelector('input[name="password"]') as HTMLInputElement;

    rightClick(password);
    const response = sendRuntimeMessage({
      type: 'CONTEXT_FILL_LOGIN',
      itemId: 'item-1',
      username: 'alice@example.com',
      password: 'LoginSecret!1',
      otp: '',
    });

    expect(response).toEqual({ success: true });
    expect(username.value).toBe('alice@example.com');
    expect(password.value).toBe('LoginSecret!1');
    expect(clearedStrings()).toContain('LoginSecret!1');

    form.remove();
  });

  it('falls back to filling only the right-clicked username field and shows a help toast', () => {
    const input = document.createElement('input');
    input.type = 'text';
    input.name = 'nickname';
    document.body.appendChild(input);

    rightClick(input);
    const response = sendRuntimeMessage({
      type: 'CONTEXT_FILL_LOGIN',
      itemId: 'item-1',
      username: 'alice@example.com',
      password: 'LoginSecret!2',
      otp: '',
    });

    expect(response).toEqual({ success: true });
    expect(input.value).toBe('alice@example.com');
    expect(document.getElementById('securepass-toast')?.textContent).toMatch(
      /Username filled/,
    );
    expect(clearedStrings()).toContain('LoginSecret!2');

    input.remove();
  });

  it('fills a detected HTTPS payment form including split month/year selects', () => {
    const form = document.createElement('form');
    form.innerHTML = `
      <input type="text" name="cardholder" autocomplete="cc-name" />
      <input type="text" name="cardnumber" autocomplete="cc-number" />
      <select name="exp_month" autocomplete="cc-exp-month">
        <option value="">Month</option>
        <option value="08">08</option>
        <option value="12">12</option>
      </select>
      <select name="exp_year" autocomplete="cc-exp-year">
        <option value="">Year</option>
        <option value="2028">2028</option>
        <option value="2029">2029</option>
      </select>
      <input type="text" name="cvv" autocomplete="cc-csc" />
    `;
    document.body.appendChild(form);
    const cardholder = form.querySelector('input[name="cardholder"]') as HTMLInputElement;
    const cardNumber = form.querySelector('input[name="cardnumber"]') as HTMLInputElement;
    const month = form.querySelector('select[name="exp_month"]') as HTMLSelectElement;
    const year = form.querySelector('select[name="exp_year"]') as HTMLSelectElement;
    const cvv = form.querySelector('input[name="cvv"]') as HTMLInputElement;

    rightClick(cardNumber);
    const response = sendRuntimeMessage({
      type: 'CONTEXT_FILL_CARD',
      cardholderName: 'Jane Doe',
      cardNumber: '4242424242424242',
      expMonth: '08',
      expYear: '2028',
      cvv: '731',
    });

    expect(response).toEqual({ success: true });
    expect(cardholder.value).toBe('Jane Doe');
    expect(cardNumber.value).toBe('4242424242424242');
    expect(month.value).toBe('08');
    expect(year.value).toBe('2028');
    expect(cvv.value).toBe('731');
    expect(clearedStrings()).toContain('4242424242424242');
    expect(clearedStrings()).toContain('731');

    form.remove();
  });

  it('falls back to filling the card number into a relevant target and rejects password fields', () => {
    const textInput = document.createElement('input');
    textInput.type = 'text';
    textInput.name = 'mystery-field';
    document.body.appendChild(textInput);

    rightClick(textInput);
    const textResponse = sendRuntimeMessage({
      type: 'CONTEXT_FILL_CARD',
      cardholderName: 'Jane Doe',
      cardNumber: '4242424242424242',
      expMonth: '08',
      expYear: '2028',
      cvv: '731',
    });
    expect(textResponse).toEqual({ success: true });
    expect(textInput.value).toBe('4242424242424242');
    expect(clearedStrings()).toContain('4242424242424242');
    textInput.remove();

    const passwordInput = document.createElement('input');
    passwordInput.type = 'password';
    passwordInput.name = 'mystery-password';
    document.body.appendChild(passwordInput);

    rightClick(passwordInput);
    const passwordResponse = sendRuntimeMessage({
      type: 'CONTEXT_FILL_CARD',
      cardholderName: 'Jane Doe',
      cardNumber: '4242424242424242',
      expMonth: '08',
      expYear: '2028',
      cvv: '731',
    });
    expect(passwordResponse).toEqual({ success: false, reason: 'no_target' });
    expect(passwordInput.value).toBe('');
    passwordInput.remove();
  });
});

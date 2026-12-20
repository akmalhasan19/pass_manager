// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://shop.example/checkout"}
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { detectPaymentForm } from '../src/content/form-detector';

/**
 * Fase 3 / Task 3.5.3 — Safe on-click card autofill.
 * Cards are NEVER auto-filled on load, the inline Shadow DOM picker only
 * appears on focus and only fetches details on click, <input> and <select>
 * expiry fields are filled with native setters + events, and card material
 * is wiped through secureClearString.
 */

vi.mock('../src/shared/secureMemory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/secureMemory')>();
  return {
    ...actual,
    secureClearString: vi.fn(actual.secureClearString),
    secureClear: vi.fn(actual.secureClear),
  };
});

import { secureClearString } from '../src/shared/secureMemory';

const runtimeSendMessage = vi.fn();
let storageOnChangedListener: ((changes: Record<string, unknown>, area: string) => void) | null = null;
let runtimeOnMessageListener:
  | ((
      message: unknown,
      sender: unknown,
      sendResponse: (response: unknown) => void,
    ) => boolean | void)
  | null = null;

const FULL_NUMBER = '4242424242424242';
const CVV = '731';

type FillPaymentFormFn = typeof import('../src/content/index')['fillPaymentForm'];
let fillPaymentForm: FillPaymentFormFn;

async function waitFor(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
}

function findCardOverlay(): HTMLElement | null {
  const containers = Array.from(document.querySelectorAll('*')).filter(
    (el) => el.shadowRoot !== null,
  );
  for (const container of containers) {
    const overlay = container.shadowRoot?.querySelector('#securepass-card-overlay');
    if (overlay) return overlay as HTMLElement;
  }
  return null;
}

function focusField(field: HTMLElement): void {
  field.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
}

function buildInitialPaymentForm(): HTMLFormElement {
  const form = document.createElement('form');
  form.innerHTML = `
    <input type="text" name="cardholder" autocomplete="cc-name" />
    <input type="text" name="cardnumber" autocomplete="cc-number" />
    <input type="text" name="expiry" autocomplete="cc-exp" />
    <input type="text" name="cvv" autocomplete="cc-csc" />
    <button type="submit">Pay</button>
  `;
  document.body.appendChild(form);
  return form;
}

let initialForm: HTMLFormElement;

beforeAll(async () => {
  const originalAttachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function attachShadow(
    this: Element,
    init: ShadowRootInit,
  ): ShadowRoot {
    return originalAttachShadow.call(this, { ...init, mode: 'open' });
  };

  // Present before the content script initializes to verify no auto-fill on load.
  initialForm = buildInitialPaymentForm();

  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      sendMessage: runtimeSendMessage,
      lastError: undefined,
      getURL: (path: string) => path,
      onMessage: {
        addListener: vi.fn(
          (
            listener: (
              message: unknown,
              sender: unknown,
              sendResponse: (response: unknown) => void,
            ) => boolean | void,
          ) => {
            runtimeOnMessageListener = listener;
          },
        ),
      },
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
    (message: { type?: string; action?: string }, callback?: (response: unknown) => void) => {
      const respond = (response: unknown) => {
        if (typeof callback === 'function') callback(response);
      };
      if (message.type === 'GET_MATCHING_ITEMS') {
        respond({
          type: 'MATCHING_ITEMS_RESPONSE',
          items: [],
          matchedDomain: 'shop.example',
          totalCount: 0,
          requestId: 'test-request',
          timestamp: Date.now(),
          protocolVersion: 1,
        });
      } else if (message.type === 'LIST_CARDS') {
        respond({
          type: 'CARDS_LIST_RESPONSE',
          cards: [
            {
              itemId: 'card-1',
              title: 'Personal Visa',
              cardholderName: 'Jane Doe',
              brand: 'visa',
              last4: '4242',
              expiryDisplay: '08/28',
              isFavorite: true,
            },
          ],
          requestId: 'list-cards',
          timestamp: Date.now(),
          protocolVersion: 1,
        });
      } else if (message.type === 'GET_CARD_DETAILS') {
        respond({
          type: 'CARD_DETAILS_RESPONSE',
          itemId: 'card-1',
          cardholderName: 'Jane Doe',
          cardNumber: FULL_NUMBER,
          expMonth: '08',
          expYear: '2028',
          cvv: CVV,
          brand: 'visa',
          expiryDisplay: '08/28',
          requestId: 'card-details',
          timestamp: Date.now(),
          protocolVersion: 1,
        });
      } else if (typeof callback === 'function') {
        respond(undefined);
      }
      return Promise.resolve(undefined);
    },
  );

  const contentModule = await import('../src/content/index');
  fillPaymentForm = contentModule.fillPaymentForm;

  // Wait past the content script's initial scan delay (500ms).
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 700));
});

describe('card autofill (Fase 3)', () => {
  it('never auto-fills cards on page load and does not request card data', () => {
    const cardNumber = initialForm.querySelector('input[name="cardnumber"]') as HTMLInputElement;
    const cardholder = initialForm.querySelector('input[name="cardholder"]') as HTMLInputElement;
    const expiry = initialForm.querySelector('input[name="expiry"]') as HTMLInputElement;
    const cvv = initialForm.querySelector('input[name="cvv"]') as HTMLInputElement;

    expect(cardNumber.value).toBe('');
    expect(cardholder.value).toBe('');
    expect(expiry.value).toBe('');
    expect(cvv.value).toBe('');

    const requestTypes = runtimeSendMessage.mock.calls.map(
      (call) => (call[0] as { type?: string } | undefined)?.type,
    );
    expect(requestTypes).not.toContain('GET_CARD_DETAILS');
    expect(requestTypes).not.toContain('LIST_CARDS');
    expect(findCardOverlay()).toBeNull();

    initialForm.remove();
  });

  it('shows the Shadow DOM overlay on cc-number focus and fills only after clicking a card', async () => {
    runtimeSendMessage.mockClear();
    vi.mocked(secureClearString).mockClear();

    const form = document.createElement('form');
    form.innerHTML = `
      <input type="text" name="cardholder" autocomplete="cc-name" />
      <input type="text" name="cardnumber" autocomplete="cc-number" />
      <input type="text" name="expiry" autocomplete="cc-exp" />
      <input type="text" name="cvv" autocomplete="cc-csc" />
    `;
    document.body.appendChild(form);

    const cardNumber = form.querySelector('input[name="cardnumber"]') as HTMLInputElement;
    const cardholder = form.querySelector('input[name="cardholder"]') as HTMLInputElement;
    const expiry = form.querySelector('input[name="expiry"]') as HTMLInputElement;
    const cvv = form.querySelector('input[name="cvv"]') as HTMLInputElement;

    focusField(cardNumber);
    await waitFor(() => findCardOverlay()?.querySelector('.sp-card-item') != null);

    const overlay = findCardOverlay()!;
    expect(overlay.textContent).toContain('•••• 4242');
    expect(overlay.textContent).toContain('08/28');

    const typesBeforeClick = runtimeSendMessage.mock.calls.map(
      (call) => (call[0] as { type?: string } | undefined)?.type,
    );
    expect(typesBeforeClick).toContain('LIST_CARDS');
    expect(typesBeforeClick).not.toContain('GET_CARD_DETAILS');
    expect(cardNumber.value).toBe('');

    (overlay.querySelector('.sp-card-item') as HTMLButtonElement).dispatchEvent(
      new Event('click', { bubbles: true }),
    );

    await waitFor(() => cardNumber.value === FULL_NUMBER && cvv.value === CVV);
    expect(cardholder.value).toBe('Jane Doe');
    expect(expiry.value).toBe('08/28');
    expect(findCardOverlay()).toBeNull();

    const clearedStrings = vi.mocked(secureClearString).mock.calls.map((call) => call[0]);
    expect(clearedStrings).toContain(FULL_NUMBER);
    expect(clearedStrings).toContain(CVV);

    form.remove();
  });

  it('handles fillCard runtime action with split select fields ("8"/"Aug" and "28"/"2028")', async () => {
    vi.mocked(secureClearString).mockClear();

    const form = document.createElement('form');
    form.innerHTML = `
      <input type="text" name="cardnumber" autocomplete="cc-number" />
      <input type="text" name="cvv" autocomplete="cc-csc" />
      <select name="exp_month">
        <option value="">Month</option>
        <option value="8">Aug</option>
        <option value="9">Sep</option>
      </select>
      <select name="exp_year">
        <option value="">Year</option>
        <option value="28">2028</option>
        <option value="29">2029</option>
      </select>
    `;
    document.body.appendChild(form);

    const cardNumber = form.querySelector('input[name="cardnumber"]') as HTMLInputElement;
    const cvv = form.querySelector('input[name="cvv"]') as HTMLInputElement;
    const month = form.querySelector('select[name="exp_month"]') as HTMLSelectElement;
    const year = form.querySelector('select[name="exp_year"]') as HTMLSelectElement;

    expect(runtimeOnMessageListener).not.toBeNull();
    const sendResponse = vi.fn();
    runtimeOnMessageListener!(
      {
        action: 'fillCard',
        cardholderName: 'Jane Doe',
        cardNumber: FULL_NUMBER,
        expMonth: '08',
        expYear: '2028',
        cvv: CVV,
      },
      {},
      sendResponse,
    );

    expect(sendResponse).toHaveBeenCalledWith({ success: true });
    expect(cardNumber.value).toBe(FULL_NUMBER);
    expect(cvv.value).toBe(CVV);
    expect(month.value).toBe('8');
    expect(year.value).toBe('28');

    const clearedStrings = vi.mocked(secureClearString).mock.calls.map((call) => call[0]);
    expect(clearedStrings).toContain(FULL_NUMBER);
    expect(clearedStrings).toContain(CVV);

    form.remove();
  });

  it('fills inputs and numeric selects ("08"/"2028"), dispatches events, and wipes details', () => {
    vi.mocked(secureClearString).mockClear();

    const form = document.createElement('form');
    form.innerHTML = `
      <input type="text" name="cardholder" autocomplete="cc-name" />
      <input type="text" name="cardnumber" autocomplete="cc-number" />
      <select name="exp_month">
        <option value="">Month</option>
        <option value="01">01</option>
        <option value="08">08</option>
        <option value="12">12</option>
      </select>
      <select name="exp_year">
        <option value="">Year</option>
        <option value="2028">2028</option>
        <option value="2029">2029</option>
      </select>
      <input type="text" name="cvv" autocomplete="cc-csc" />
    `;
    document.body.appendChild(form);

    const cardNumber = form.querySelector('input[name="cardnumber"]') as HTMLInputElement;
    const cardholder = form.querySelector('input[name="cardholder"]') as HTMLInputElement;
    const cvv = form.querySelector('input[name="cvv"]') as HTMLInputElement;
    const month = form.querySelector('select[name="exp_month"]') as HTMLSelectElement;
    const year = form.querySelector('select[name="exp_year"]') as HTMLSelectElement;

    const events: string[] = [];
    for (const [label, el] of [
      ['number', cardNumber],
      ['month', month],
      ['year', year],
    ] as const) {
      for (const eventName of ['input', 'change', 'blur']) {
        el.addEventListener(eventName, () => events.push(`${label}:${eventName}`));
      }
    }

    const detected = detectPaymentForm(document);
    expect(detected).not.toBeNull();

    const details = {
      cardholderName: 'Jane Doe',
      cardNumber: FULL_NUMBER,
      expMonth: '08',
      expYear: '2028',
      cvv: CVV,
    };
    fillPaymentForm(detected!, details);

    expect(cardholder.value).toBe('Jane Doe');
    expect(cardNumber.value).toBe(FULL_NUMBER);
    expect(cvv.value).toBe(CVV);
    expect(month.value).toBe('08');
    expect(year.value).toBe('2028');

    expect(events).toContain('number:input');
    expect(events).toContain('number:change');
    expect(events).toContain('number:blur');
    expect(events).toContain('month:input');
    expect(events).toContain('month:change');
    expect(events).toContain('year:change');

    // Details are wiped in the finally block.
    expect(details.cardNumber).toBe('');
    expect(details.cvv).toBe('');
    const clearedStrings = vi.mocked(secureClearString).mock.calls.map((call) => call[0]);
    expect(clearedStrings).toContain(FULL_NUMBER);
    expect(clearedStrings).toContain(CVV);

    form.remove();
  });
});

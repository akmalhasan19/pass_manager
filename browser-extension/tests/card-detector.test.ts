// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import {
  detectPaymentForm,
  detectBestLoginForm,
} from '../src/content/form-detector';

/**
 * Fase 3 / Task 3.5.2 — Payment form detector.
 * Covers autocomplete cc-* detection, fallback heuristics, split <select>
 * expiry fields, and zero regression on login form detection.
 */

afterEach(() => {
  document.body.innerHTML = '';
});

describe('detectPaymentForm (Fase 3)', () => {
  it('detects card fields via autocomplete=cc-* attributes', () => {
    const form = document.createElement('form');
    form.innerHTML = `
      <input type="text" name="name" autocomplete="cc-name" />
      <input type="text" name="number" autocomplete="cc-number" />
      <input type="text" name="exp" autocomplete="cc-exp" />
      <input type="text" name="csc" autocomplete="cc-csc" />
    `;
    document.body.appendChild(form);

    const detected = detectPaymentForm(document);
    expect(detected).not.toBeNull();
    expect(detected!.cardholderField?.element.getAttribute('autocomplete')).toBe('cc-name');
    expect(detected!.cardNumberField?.element.getAttribute('autocomplete')).toBe('cc-number');
    expect(detected!.expiryField?.element.getAttribute('autocomplete')).toBe('cc-exp');
    expect(detected!.cvvField?.element.getAttribute('autocomplete')).toBe('cc-csc');
    expect(detected!.formElement).toBe(form);
    expect(detected!.overallConfidence).toBeGreaterThan(0.9);
  });

  it('detects split expiry month/year inputs via autocomplete cc-exp-month/cc-exp-year', () => {
    const form = document.createElement('form');
    form.innerHTML = `
      <input type="text" autocomplete="cc-number" />
      <input type="text" autocomplete="cc-exp-month" />
      <input type="text" autocomplete="cc-exp-year" />
    `;
    document.body.appendChild(form);

    const detected = detectPaymentForm(document)!;
    expect(detected.expiryMonthField).toBeInstanceOf(HTMLInputElement);
    expect(detected.expiryYearField).toBeInstanceOf(HTMLInputElement);
    expect(detected.expiryField).toBeNull();
  });

  it('detects <select> expiry month/year fields by name and option shapes', () => {
    const form = document.createElement('form');
    form.innerHTML = `
      <input type="text" name="cardnumber" />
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
      <input type="text" name="cvv" />
    `;
    document.body.appendChild(form);

    const detected = detectPaymentForm(document)!;
    expect(detected.cardNumberField?.element).toBe(form.querySelector('input[name="cardnumber"]'));
    expect(detected.expiryMonthField).toBeInstanceOf(HTMLSelectElement);
    expect(detected.expiryYearField).toBeInstanceOf(HTMLSelectElement);
    expect(detected.cvvField?.element).toBe(form.querySelector('input[name="cvv"]'));
  });

  it('falls back to name, id, placeholder, and label keywords without autocomplete', () => {
    const form = document.createElement('form');
    form.innerHTML = `
      <label for="cc-name-field">Nama Pemegang Kartu</label>
      <input type="text" id="cc-name-field" />
      <label for="cc-num-field">Nomor Kartu</label>
      <input type="text" id="cc-num-field" />
      <input type="text" placeholder="MM/YY" name="exp" />
      <input type="text" placeholder="Kode Keamanan" name="security" />
    `;
    document.body.appendChild(form);

    const detected = detectPaymentForm(document)!;
    expect(detected.cardholderField?.element.getAttribute('id')).toBe('cc-name-field');
    expect(detected.cardNumberField?.element.getAttribute('id')).toBe('cc-num-field');
    expect(detected.expiryField?.element.getAttribute('name')).toBe('exp');
    expect(detected.cvvField?.element.getAttribute('name')).toBe('security');
  });

  it('does not treat a login form as a payment form', () => {
    const form = document.createElement('form');
    form.innerHTML = `
      <label for="login-email">Email</label>
      <input type="email" id="login-email" name="email" autocomplete="username" />
      <label for="login-pass">Password</label>
      <input type="password" id="login-pass" name="password" autocomplete="current-password" />
      <button type="submit">Sign In</button>
    `;
    document.body.appendChild(form);

    expect(detectPaymentForm(document)).toBeNull();

    const login = detectBestLoginForm(document);
    expect(login).not.toBeNull();
    expect(login!.passwordField?.element.getAttribute('id')).toBe('login-pass');
  });

  it('keeps login detection unaffected when a card field is also present', () => {
    const loginForm = document.createElement('form');
    loginForm.innerHTML = `
      <input type="email" name="email" autocomplete="username" />
      <input type="password" name="password" autocomplete="current-password" />
    `;
    const paymentForm = document.createElement('form');
    paymentForm.innerHTML = `
      <input type="text" name="ccname" autocomplete="cc-name" />
      <input type="text" name="ccnumber" autocomplete="cc-number" />
      <input type="text" name="cvc" autocomplete="cc-csc" />
    `;
    document.body.appendChild(loginForm);
    document.body.appendChild(paymentForm);

    const login = detectBestLoginForm(document);
    expect(login).not.toBeNull();
    expect(login!.passwordField?.element.getAttribute('name')).toBe('password');

    const payment = detectPaymentForm(document);
    expect(payment).not.toBeNull();
    expect(payment!.cardNumberField?.element.getAttribute('name')).toBe('ccnumber');
    expect(payment!.formElement).toBe(paymentForm);
  });

  it('ignores password fields and returns null for unrelated forms', () => {
    const form = document.createElement('form');
    form.innerHTML = `
      <input type="hidden" name="cardnumber" />
      <input type="password" name="password" />
      <input type="number" name="quantity" />
    `;
    document.body.appendChild(form);

    expect(detectPaymentForm(document)).toBeNull();
  });
});

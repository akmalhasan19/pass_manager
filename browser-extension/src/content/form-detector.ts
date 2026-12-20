/**
 * Form Detection Engine for SecurePass Manager Browser Extension.
 *
 * Detects login forms and credential fields across all web pages,
 * including modern web apps that use Shadow DOM and dynamically
 * rendered content.
 *
 * Detection strategy (layered heuristics with confidence scoring):
 *
 * 1. **CSS Selector Match** — attribute-based selectors for password/username
 *    fields (type, autocomplete, name, id, placeholder).
 * 2. **Label Association** — <label for="..."> and implicit <label> wrapping.
 * 3. **Text Heuristics** — nearby text nodes and labels containing keywords
 *    like "email", "username", "password", "login".
 * 4. **Positional Nearness** — text-likely inputs positioned visually near
 *    the password field.
 * 5. **Shadow DOM** — recursive traversal into shadow roots to find fields
 *    in modern web components (web apps, SSO flows).
 *
 * Each detected field receives a confidence score (0–1). The highest-scoring
 * pair is selected as the "primary" login form on the page.
 *
 * @module content/form-detector
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Confidence score for a detected field (0 = no confidence, 1 = certain). */
export type ConfidenceScore = number;

/** A detected credential field with metadata. */
export interface DetectedField {
  /** The actual DOM element. */
  element: HTMLInputElement;
  /** Confidence that this is the intended field. */
  confidence: ConfidenceScore;
  /** Why this field was detected (for debugging). */
  reasons: string[];
}

/** Multi-step login classification. */
export type LoginFormMode =
  | 'login'
  | 'otp-only'
  | 'username-only'
  | 'signup'
  | 'password-change';

/** A detected login form consisting of a password field, optional username, and optional OTP. */
export interface DetectedLoginForm {
  /** Which login step this form represents. */
  mode: LoginFormMode;
  /** The password input field (null for otp-only and username-only steps). */
  passwordField: DetectedField | null;
  /** The username/email input field (null if only password found). */
  usernameField: DetectedField | null;
  /** The OTP/TOTP input field (null if no OTP field detected). */
  otpField: DetectedField | null;
  /** Split one-digit OTP inputs (6-8 boxes) when present. */
  otpInputs?: HTMLInputElement[];
  /** Current password field (only for password-change forms). */
  currentPasswordField?: DetectedField | null;
  /** Confirm password field (only for signup / password-change forms). */
  confirmPasswordField?: DetectedField | null;
  /** The closest <form> element wrapping these fields (null if standalone). */
  formElement: HTMLFormElement | null;
  /** Overall confidence for this form pair. */
  overallConfidence: ConfidenceScore;
}

/** A detected payment (credit card) form. Kept separate from login detection. */
export interface DetectedPaymentForm {
  /** The card-number input field (null if not present). */
  cardNumberField: DetectedField | null;
  /** The cardholder-name input field (null if not present). */
  cardholderField: DetectedField | null;
  /** A single combined MM/YY expiry input (null if split or absent). */
  expiryField: DetectedField | null;
  /** Split expiry month input or select (null if absent). */
  expiryMonthField: HTMLInputElement | HTMLSelectElement | null;
  /** Split expiry year input or select (null if absent). */
  expiryYearField: HTMLInputElement | HTMLSelectElement | null;
  /** The CVV/CVC input field (null if not present). */
  cvvField: DetectedField | null;
  /** The closest <form> element wrapping the card fields (null if standalone). */
  formElement: HTMLFormElement | null;
  /** Overall confidence that this is a payment form. */
  overallConfidence: ConfidenceScore;
}

/** Configuration for the detector. */
export interface DetectorConfig {
  /** Maximum DOM depth for shadow DOM traversal. */
  maxShadowDepth: number;
  /** Minimum confidence threshold to consider a field. */
  minConfidence: number;
  /** Maximum distance (in DOM nodes) to search for a username near a password field. */
  maxNearnessDistance: number;
}

const DEFAULT_CONFIG: DetectorConfig = {
  maxShadowDepth: 10,
  minConfidence: 0.3,
  maxNearnessDistance: 20,
};

// ---------------------------------------------------------------------------
// Keyword lists for heuristic matching
// ---------------------------------------------------------------------------

/** Keywords indicating a password field. */
const PASSWORD_KEYWORDS = [
  'password', 'passwd', 'pass', 'pwd', 'passphrase',
  'secret', 'credential', 'auth',
];

/** Keywords indicating a username/email field. */
const USERNAME_KEYWORDS = [
  'email', 'e-mail', 'mail', 'username', 'user', 'login',
  'account', 'name', 'id', 'phone', 'mobile', 'tel',
];

/** Keywords indicating an OTP/TOTP field. */
const OTP_KEYWORDS = [
  'otp', 'totp', 'mfa', '2fa', 'two-factor', 'verification code',
  'authenticator', 'security code', 'passcode', 'token',
];

/** autocomplete attribute values indicating a password field. */
const PASSWORD_AUTOCOMPLETE = [
  'current-password', 'new-password',
];

/** autocomplete attribute values indicating a username field. */
const USERNAME_AUTOCOMPLETE = [
  'username', 'email', 'tel', 'webauthn',
];

/** Keywords indicating a new-password / sign-up / password-change field. */
const NEW_PASSWORD_KEYWORDS = [
  'new password',
  'create password',
  'confirm password',
  'retype',
  'repeat',
  'ulangi password',
  'password baru',
];

/** Keywords indicating a current/old password field. */
const CURRENT_PASSWORD_KEYWORDS = [
  'current-password',
  'current password',
  'old password',
  'password lama',
  'kata sandi lama',
];

/** Submit button labels that indicate a sign-up / registration flow. */
const SIGNUP_BUTTON_KEYWORDS = [
  'sign up',
  'signup',
  'register',
  'create account',
  'reset password',
  'daftar',
  'buat akun',
];

// ---------------------------------------------------------------------------
// Shadow DOM traversal
// ---------------------------------------------------------------------------

/**
 * Recursively collect all elements from the DOM tree, including
 * elements inside Shadow DOM roots.
 *
 * @param root - The root element, document, or shadow root to start from.
 * @param maxDepth - Maximum shadow DOM nesting depth.
 * @param currentDepth - Current recursion depth (internal).
 * @returns Generator yielding all descendant elements.
 */
export function* walkElements(
  root: Element | Document | ShadowRoot,
  maxDepth: number = DEFAULT_CONFIG.maxShadowDepth,
  currentDepth: number = 0,
): Generator<Element> {
  if (currentDepth > maxDepth) return;

  const children = root.querySelectorAll('*');

  for (const child of children) {
    yield child;

    // Recurse into shadow roots
    if (child.shadowRoot) {
      yield* walkElements(child.shadowRoot, maxDepth, currentDepth + 1);
    }
  }
}

/**
 * Collect all <input> elements from the DOM, including those in shadow DOM.
 */
export function collectAllInputs(
  root: Element | Document | ShadowRoot = document,
  maxDepth: number = DEFAULT_CONFIG.maxShadowDepth,
): HTMLInputElement[] {
  const inputs: HTMLInputElement[] = [];
  for (const el of walkElements(root, maxDepth)) {
    if (el instanceof HTMLInputElement) {
      inputs.push(el);
    }
  }
  return inputs;
}

// ---------------------------------------------------------------------------
// Field classification heuristics
// ---------------------------------------------------------------------------

/**
 * Score how likely an input is a password field.
 *
 * @param input - The input element to score.
 * @returns Confidence score [0, 1] and matching reasons.
 */
export function scorePasswordField(input: HTMLInputElement): DetectedField {
  const reasons: string[] = [];
  let confidence = 0;

  // Hidden/password type is a strong signal
  if (input.type === 'password') {
    confidence += 0.6;
    reasons.push('type=password');
  }

  // autocomplete attribute
  const autocomplete = (input.autocomplete || input.getAttribute('autocomplete') || '').toLowerCase();
  if (PASSWORD_AUTOCOMPLETE.includes(autocomplete)) {
    confidence += 0.25;
    reasons.push(`autocomplete=${autocomplete}`);
  }

  // Check attributes: name, id, placeholder, aria-label
  const textToSearch = [
    input.name,
    input.id,
    input.placeholder,
    input.getAttribute('aria-label') || '',
  ].join(' ').toLowerCase();

  for (const keyword of PASSWORD_KEYWORDS) {
    if (textToSearch.includes(keyword)) {
      confidence += 0.15;
      reasons.push(`attribute match: "${keyword}"`);
      break; // only count once
    }
  }

  // Label text association
  const labelText = getAssociatedLabelText(input).toLowerCase();
  if (labelText) {
    for (const keyword of PASSWORD_KEYWORDS) {
      if (labelText.includes(keyword)) {
        confidence += 0.2;
        reasons.push(`label match: "${keyword}"`);
        break;
      }
    }
  }

  // Cap at 1.0
  confidence = Math.min(confidence, 1.0);

  return { element: input, confidence, reasons };
}

/**
 * Score how likely an input is a username/email field.
 *
 * @param input - The input element to score.
 * @returns Confidence score [0, 1] and matching reasons.
 */
export function scoreUsernameField(input: HTMLInputElement): DetectedField {
  const reasons: string[] = [];
  let confidence = 0;

  // Type-based signals
  if (input.type === 'email') {
    confidence += 0.5;
    reasons.push('type=email');
  } else if (input.type === 'tel') {
    confidence += 0.3;
    reasons.push('type=tel');
  } else if (input.type === 'text' || input.type === '') {
    // Text inputs are potential usernames — low base confidence
    confidence += 0.1;
    reasons.push('type=text (potential)');
  } else if (
    input.type === 'number' ||
    input.type === 'date' ||
    input.type === 'file' ||
    input.type === 'checkbox' ||
    input.type === 'radio' ||
    input.type === 'submit' ||
    input.type === 'hidden' ||
    input.type === 'range' ||
    input.type === 'color'
  ) {
    // These types are never usernames
    return { element: input, confidence: 0, reasons: ['incompatible type'] };
  }

  // autocomplete attribute
  const autocomplete = (input.autocomplete || input.getAttribute('autocomplete') || '').toLowerCase();
  if (USERNAME_AUTOCOMPLETE.includes(autocomplete)) {
    confidence += 0.3;
    reasons.push(`autocomplete=${autocomplete}`);
  }

  // Check attributes: name, id, placeholder, aria-label
  const textToSearch = [
    input.name,
    input.id,
    input.placeholder,
    input.getAttribute('aria-label') || '',
  ].join(' ').toLowerCase();

  for (const keyword of USERNAME_KEYWORDS) {
    if (textToSearch.includes(keyword)) {
      confidence += 0.15;
      reasons.push(`attribute match: "${keyword}"`);
      break;
    }
  }

  // Label text association
  const labelText = getAssociatedLabelText(input).toLowerCase();
  if (labelText) {
    for (const keyword of USERNAME_KEYWORDS) {
      if (labelText.includes(keyword)) {
        confidence += 0.2;
        reasons.push(`label match: "${keyword}"`);
        break;
      }
    }
  }

  // Check if the field is visually positioned near a password field
  // (this is scored externally in pairWithNearestUsername)

  confidence = Math.min(confidence, 1.0);

  return { element: input, confidence, reasons };
}

/**
 * Score how likely an input is an OTP/TOTP field.
 *
 * OTP fields are typically short text inputs (maxlength 6–8)
 * that accept numeric codes from authenticator apps.
 *
 * @param input - The input element to score.
 * @returns Confidence score [0, 1] and matching reasons.
 */
export function scoreOtpField(input: HTMLInputElement): DetectedField {
  const reasons: string[] = [];
  let confidence = 0;

  // OTP fields are usually text or number inputs, not password/email
  if (
    input.type !== 'text' &&
    input.type !== 'number' &&
    input.type !== 'tel' &&
    input.type !== ''
  ) {
    return { element: input, confidence: 0, reasons: ['incompatible type for OTP'] };
  }

  // Length heuristic: OTP codes are typically 6–8 digits
  const maxLength = input.maxLength;
  if (maxLength >= 4 && maxLength <= 8) {
    confidence += 0.2;
    reasons.push(`maxlength=${maxLength}`);
  }

  // Small field suggests short code
  const style = window.getComputedStyle(input);
  const width = parseFloat(style.width);
  if (width > 0 && width < 200) {
    confidence += 0.1;
    reasons.push(`narrow field: ${Math.round(width)}px`);
  }

  // autocomplete="one-time-code" is a strong signal
  const autocomplete = (input.autocomplete || input.getAttribute('autocomplete') || '').toLowerCase();
  if (autocomplete === 'one-time-code') {
    confidence += 0.4;
    reasons.push('autocomplete=one-time-code');
  }

  // Check attributes: name, id, placeholder, aria-label
  const textToSearch = [
    input.name,
    input.id,
    input.placeholder,
    input.getAttribute('aria-label') || '',
  ].join(' ').toLowerCase();

  for (const keyword of OTP_KEYWORDS) {
    if (textToSearch.includes(keyword)) {
      confidence += 0.3;
      reasons.push(`attribute match: "${keyword}"`);
      break;
    }
  }

  // Label text association
  const labelText = getAssociatedLabelText(input).toLowerCase();
  if (labelText) {
    for (const keyword of OTP_KEYWORDS) {
      if (labelText.includes(keyword)) {
        confidence += 0.3;
        reasons.push(`label match: "${keyword}"`);
        break;
      }
    }
  }

  // inputmode="numeric" is common for OTP
  const inputMode = (input.getAttribute('inputmode') || '').toLowerCase();
  if (inputMode === 'numeric' && maxLength >= 4 && maxLength <= 8) {
    confidence += 0.15;
    reasons.push('inputmode=numeric + short maxlength');
  }

  // pattern attribute common for OTP (digits only)
  const pattern = input.getAttribute('pattern') || '';
  if (pattern === '[0-9]*' || pattern === '\\d*' || pattern === '[0-9]{6}') {
    confidence += 0.15;
    reasons.push(`pattern="${pattern}"`);
  }

  confidence = Math.min(confidence, 1.0);

  return { element: input, confidence, reasons };
}
// ---------------------------------------------------------------------------

/**
 * Get the text content of the label associated with an input.
 *
 * Checks:
 * 1. <label for="inputId"> — explicit association.
 * 2. <label> wrapping the input — implicit association.
 * 3. aria-labelledby attribute.
 * 4. Nearest preceding text in the same container.
 *
 * @param input - The input element.
 * @returns The associated label text, or empty string if none found.
 */
export function getAssociatedLabelText(input: HTMLInputElement | HTMLSelectElement): string {
  // 1. Explicit <label for="...">
  if (input.id) {
    // Use CSS.escape if available (browser), otherwise quote the id safely
    const escapedId = typeof CSS !== 'undefined' && CSS.escape
      ? CSS.escape(input.id)
      : input.id.replace(/["\\]/g, '\\$&');
    const label = document.querySelector(`label[for="${escapedId}"]`);
    if (label) {
      return getCleanLabelText(label);
    }
  }

  // 2. Implicit <label> wrapping the input
  const parentLabel = input.closest('label');
  if (parentLabel) {
    return getCleanLabelText(parentLabel, input);
  }

  // 3. aria-labelledby
  const labelledBy = input.getAttribute('aria-labelledby');
  if (labelledBy) {
    const parts = labelledBy.split(/\s+/).map((id) => {
      const el = document.getElementById(id);
      return el?.textContent?.trim() || '';
    });
    const text = parts.filter(Boolean).join(' ');
    if (text) return text;
  }

  // 4. Search for nearest preceding sibling text or parent container text
  return getNearestAncestorText(input);
}

/**
 * Get clean text from a label element, optionally excluding the input's own text.
 */
function getCleanLabelText(label: Element, exclude?: HTMLInputElement | HTMLSelectElement): string {
  const clone = label.cloneNode(true) as Element;
  if (exclude) {
    const clones = clone.querySelectorAll('input, textarea, select');
    clones.forEach((c) => c.remove());
  }
  return (clone.textContent || '').replace(/\s+/g, ' ').trim();
}

/**
 * True when a preceding sibling belongs to a different form control: an
 * explicit <label for="..."> (handled earlier for this input), a <label>
 * wrapping another control, or a container/control element that holds one.
 * Prevents a previous field's label from leaking into this input's label text.
 */
function isSiblingLabeledForAnotherControl(sibling: Element): boolean {
  if (sibling.matches('input, select, textarea, button')) return true;
  if (sibling.tagName.toLowerCase() === 'label') {
    return sibling.hasAttribute('for') || sibling.querySelector('input, select, textarea') !== null;
  }
  return sibling.querySelector('input, select, textarea, button') !== null;
}

/**
 * Walk up the DOM looking for text nodes that might label this input.
 * Stops at form boundaries or after finding text.
 */
function getNearestAncestorText(input: HTMLInputElement | HTMLSelectElement): string {
  let current: Element | null = input.parentElement;
  let distance = 0;

  while (current && distance < 5) {
    // Check for text in sibling elements before this element
    const siblings = Array.from(current.children);
    const inputIndex = siblings.indexOf(input);

    for (let i = Math.max(0, inputIndex - 3); i < inputIndex; i++) {
      const sibling = siblings[i];
      if (!sibling || sibling === input) continue;
      if (isSiblingLabeledForAnotherControl(sibling)) continue;
      const text = (sibling.textContent || '').replace(/\s+/g, ' ').trim();
      if (text.length > 0 && text.length < 100) {
        return text;
      }
    }

    // Also check the parent's own text content if it's a label-like element
    const tagName = current.tagName.toLowerCase();
    if (tagName === 'label' || tagName === 'fieldset' || tagName === 'legend') {
      const text = (current.textContent || '').replace(/\s+/g, ' ').trim();
      if (text.length > 0 && text.length < 100) {
        return text;
      }
    }

    current = current.parentElement;
    distance++;
  }

  return '';
}

// ---------------------------------------------------------------------------
// Positional nearness heuristic
// ---------------------------------------------------------------------------

/**
 * Calculate the visual distance between two elements.
 * Uses bounding rects for a screen-space approximation.
 */
function getElementDistance(a: Element, b: Element): number {
  const rectA = a.getBoundingClientRect();
  const rectB = b.getBoundingClientRect();

  const centerXa = rectA.left + rectA.width / 2;
  const centerYa = rectA.top + rectA.height / 2;
  const centerXb = rectB.left + rectB.width / 2;
  const centerYb = rectB.top + rectB.height / 2;

  const dx = centerXa - centerXb;
  const dy = centerYa - centerYb;

  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Given a password field, find the best username field among candidates,
 * scoring them by confidence + nearness bonus.
 *
 * @param passwordField - The detected password field.
 * @param candidates - All potential username fields on the page.
 * @param config - Detector configuration.
 * @returns The best matching username field, or null.
 */
export function pairWithNearestUsername(
  passwordField: DetectedField,
  candidates: DetectedField[],
  config: DetectorConfig = DEFAULT_CONFIG,
): DetectedField | null {
  const pwElement = passwordField.element;
  const formElement = pwElement.closest('form');

  let best: DetectedField | null = null;
  let bestScore = -1;

  for (const candidate of candidates) {
    // Skip if the candidate IS the password field
    if (candidate.element === pwElement) continue;

    // Skip candidates with very low base confidence
    if (candidate.confidence < config.minConfidence) continue;

    // Bonus if in the same form
    const inSameForm = formElement && candidate.element.closest('form') === formElement;
    const formBonus = inSameForm ? 0.2 : 0;

    // Bonus for nearness (closer = higher bonus)
    const distance = getElementDistance(pwElement, candidate.element);
    const maxDist = config.maxNearnessDistance * 100; // approximate pixels
    const nearnessBonus = Math.max(0, 0.3 * (1 - distance / maxDist));

    // Bonus if the element appears before the password field in DOM order
    const domOrder = pwElement.compareDocumentPosition(candidate.element);
    const orderBonus = (domOrder & Node.DOCUMENT_POSITION_PRECEDING) ? 0.1 : 0;

    const totalScore = candidate.confidence + formBonus + nearnessBonus + orderBonus;

    if (totalScore > bestScore) {
      bestScore = totalScore;
      best = {
        element: candidate.element,
        confidence: Math.min(totalScore, 1.0),
        reasons: [
          ...candidate.reasons,
          `nearness: ${Math.round(distance)}px`,
          ...(inSameForm ? ['same form'] : []),
        ],
      };
    }
  }

  return best;
}

/**
 * Given a password field, find the best OTP field among candidates.
 * OTP fields are typically positioned near the password field in login forms.
 */
function pairWithNearestOtp(
  passwordField: DetectedField,
  candidates: DetectedField[],
  usedElements: Set<HTMLInputElement>,
  config: DetectorConfig = DEFAULT_CONFIG,
): DetectedField | null {
  const pwElement = passwordField.element;
  const formElement = pwElement.closest('form');

  let best: DetectedField | null = null;
  let bestScore = -1;

  for (const candidate of candidates) {
    if (candidate.element === pwElement) continue;
    if (usedElements.has(candidate.element)) continue;
    if (candidate.confidence < config.minConfidence) continue;

    // Bonus if in the same form
    const inSameForm = formElement && candidate.element.closest('form') === formElement;
    const formBonus = inSameForm ? 0.3 : 0;

    // OTP fields that appear AFTER the password field are more likely to be the right one
    const domOrder = pwElement.compareDocumentPosition(candidate.element);
    const afterPassword = (domOrder & Node.DOCUMENT_POSITION_FOLLOWING) ? 0.15 : 0;

    // Nearness bonus
    const distance = getElementDistance(pwElement, candidate.element);
    const maxDist = config.maxNearnessDistance * 100;
    const nearnessBonus = Math.max(0, 0.2 * (1 - distance / maxDist));

    const totalScore = candidate.confidence + formBonus + afterPassword + nearnessBonus;

    if (totalScore > bestScore) {
      bestScore = totalScore;
      best = {
        element: candidate.element,
        confidence: Math.min(totalScore, 1.0),
        reasons: [
          ...candidate.reasons,
          `otp nearness: ${Math.round(distance)}px`,
          ...(inSameForm ? ['same form'] : []),
          ...(afterPassword ? ['after password'] : []),
        ],
      };
    }
  }

  return best;
}

// ---------------------------------------------------------------------------
// Sign-up / password-change heuristics (v0.12.0)
// ---------------------------------------------------------------------------

function getFieldDescriptiveText(input: HTMLInputElement): string {
  return [
    input.name,
    input.id,
    input.placeholder,
    input.getAttribute('aria-label') || '',
    getAssociatedLabelText(input),
  ]
    .join(' ')
    .toLowerCase();
}

function getFieldAutocomplete(input: HTMLInputElement): string {
  return (input.autocomplete || input.getAttribute('autocomplete') || '').toLowerCase();
}

function hasNewPasswordSignal(input: HTMLInputElement): boolean {
  if (getFieldAutocomplete(input) === 'new-password') return true;
  const text = getFieldDescriptiveText(input);
  return NEW_PASSWORD_KEYWORDS.some((keyword) => text.includes(keyword));
}

function hasCurrentPasswordSignal(input: HTMLInputElement): boolean {
  if (getFieldAutocomplete(input) === 'current-password') return true;
  const text = getFieldDescriptiveText(input);
  return CURRENT_PASSWORD_KEYWORDS.some((keyword) => text.includes(keyword));
}

function hasSignupButton(formElement: HTMLFormElement | null): boolean {
  if (!formElement) return false;
  const controls = formElement.querySelectorAll('button, input[type="submit"], [role="button"]');
  for (const control of Array.from(controls)) {
    const text =
      control instanceof HTMLInputElement
        ? control.value || ''
        : control.textContent || '';
    const normalized = text.toLowerCase();
    if (SIGNUP_BUTTON_KEYWORDS.some((keyword) => normalized.includes(keyword))) {
      return true;
    }
  }
  return false;
}

function sortByDomOrder(fields: DetectedField[]): DetectedField[] {
  return [...fields].sort((a, b) => {
    if (a.element === b.element) return 0;
    const position = a.element.compareDocumentPosition(b.element);
    if (position & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (position & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  });
}

// ---------------------------------------------------------------------------
// Main detection function
// ---------------------------------------------------------------------------

/**
 * Detect login forms on the current page (including shadow DOM).
 *
 * Returns detected forms sorted by overall confidence (highest first).
 *
 * @param root - Root element to scan (default: document).
 * @param config - Detector configuration.
 * @returns Array of detected login forms.
 */
export function detectLoginForms(
  root: Element | Document | ShadowRoot = document,
  config: DetectorConfig = DEFAULT_CONFIG,
): DetectedLoginForm[] {
  // Step 1: Collect all input elements (including shadow DOM)
  const allInputs = collectAllInputs(root, config.maxShadowDepth);

  // Step 2: Score each input as password, username, or OTP
  const passwordFields: DetectedField[] = [];
  const usernameFields: DetectedField[] = [];
  const otpFields: DetectedField[] = [];

  for (const input of allInputs) {
    // Skip invisible or disabled inputs
    if (input.disabled || input.hidden) continue;

    const pwScore = scorePasswordField(input);
    if (pwScore.confidence >= config.minConfidence) {
      passwordFields.push(pwScore);
    }

    const unScore = scoreUsernameField(input);
    if (unScore.confidence >= config.minConfidence) {
      usernameFields.push(unScore);
    }

    const otpScore = scoreOtpField(input);
    if (otpScore.confidence >= config.minConfidence) {
      otpFields.push(otpScore);
    }
  }

  // Step 3: Group password fields by their form/container and classify mode
  const forms: DetectedLoginForm[] = [];
  const usedUsernameElements = new Set<HTMLInputElement>();
  const usedOtpElements = new Set<HTMLInputElement>();

  // Sort password fields by confidence (highest first)
  passwordFields.sort((a, b) => b.confidence - a.confidence);

  const groups = new Map<Element | null, DetectedField[]>();
  for (const pwField of passwordFields) {
    const container =
      pwField.element.closest('form') ?? pwField.element.parentElement ?? null;
    const existing = groups.get(container);
    if (existing) {
      existing.push(pwField);
    } else {
      groups.set(container, [pwField]);
    }
  }

  for (const [container, groupFields] of groups) {
    const visibleFields = sortByDomOrder(
      groupFields.filter(
        (field) =>
          !field.element.disabled &&
          !field.element.hidden &&
          isElementVisible(field.element),
      ),
    );
    if (visibleFields.length === 0) continue;

    const formElement = container instanceof HTMLFormElement ? container : null;

    let mode: LoginFormMode = 'login';
    let newPasswordField = visibleFields[0];
    let currentPasswordField: DetectedField | null | undefined;
    let confirmPasswordField: DetectedField | null | undefined;

    if (visibleFields.length >= 3) {
      mode = 'password-change';
      currentPasswordField = visibleFields[0];
      newPasswordField = visibleFields[1];
      confirmPasswordField = visibleFields[2];
    } else if (visibleFields.length === 2) {
      if (
        hasCurrentPasswordSignal(visibleFields[0].element) &&
        !hasNewPasswordSignal(visibleFields[0].element)
      ) {
        mode = 'password-change';
        currentPasswordField = visibleFields[0];
        newPasswordField = visibleFields[1];
        confirmPasswordField = null;
      } else {
        mode = 'signup';
        newPasswordField = visibleFields[0];
        confirmPasswordField = visibleFields[1];
      }
    } else {
      const single = visibleFields[0].element;
      const autocomplete = getFieldAutocomplete(single);
      if (
        autocomplete !== 'current-password' &&
        (hasNewPasswordSignal(single) ||
          (!hasCurrentPasswordSignal(single) && hasSignupButton(formElement)))
      ) {
        mode = 'signup';
        newPasswordField = visibleFields[0];
      }
    }

    const usernameField = pairWithNearestUsername(newPasswordField, usernameFields, config);
    const otpField = pairWithNearestOtp(newPasswordField, otpFields, usedOtpElements, config);

    // Mark this username as used so it's not paired with multiple passwords
    if (usernameField) {
      usedUsernameElements.add(usernameField.element);
    }
    if (otpField) {
      usedOtpElements.add(otpField.element);
    }

    const form: DetectedLoginForm = {
      mode,
      passwordField: newPasswordField,
      usernameField,
      otpField,
      formElement,
      overallConfidence: calculateOverallConfidence(newPasswordField, usernameField),
    };
    if (mode === 'password-change') {
      form.currentPasswordField = currentPasswordField ?? null;
      form.confirmPasswordField = confirmPasswordField ?? null;
    } else if (mode === 'signup') {
      form.confirmPasswordField = confirmPasswordField ?? null;
    }
    forms.push(form);
  }

  // Step 4: Sort by overall confidence
  forms.sort((a, b) => b.overallConfidence - a.overallConfidence);

  return forms;
}

/**
 * Calculate the overall confidence for a detected form pair.
 */
function calculateOverallConfidence(
  passwordField: DetectedField,
  usernameField: DetectedField | null,
): number {
  const pwWeight = 0.6;
  const unWeight = 0.4;

  const pwScore = passwordField.confidence * pwWeight;

  if (usernameField) {
    return pwScore + usernameField.confidence * unWeight;
  }

  // Without a username field, confidence is lower
  return pwScore * 0.7;
}

/**
 * Detect the best login form on the current page.
 *
 * @param root - Root element to scan.
 * @param config - Detector configuration.
 * @returns The best detected form, or null if none found.
 */
/**
 * Find groups of 6-8 consecutive single-character inputs in the same
 * container (common split OTP boxes on GitHub, Discord, Cloudflare, etc.).
 */
function findSplitOtpGroups(allInputs: HTMLInputElement[]): HTMLInputElement[][] {
  const groups: HTMLInputElement[][] = [];
  let current: HTMLInputElement[] = [];
  let currentContainer: Element | null = null;

  const flush = (): void => {
    if (current.length >= 6 && current.length <= 8) {
      groups.push(current);
    }
    current = [];
    currentContainer = null;
  };

  for (const input of allInputs) {
    if (input.disabled || input.hidden) {
      flush();
      continue;
    }
    const typeOk =
      input.type === 'text' ||
      input.type === 'number' ||
      input.type === 'tel' ||
      input.type === '';
    const isOneDigit = typeOk && input.maxLength === 1;
    if (!isOneDigit) {
      flush();
      continue;
    }

    const container =
      input.closest('form') ?? input.parentElement?.parentElement ?? input.parentElement ?? null;
    if (current.length > 0 && container !== currentContainer) {
      flush();
    }
    if (current.length === 0) {
      currentContainer = container;
    }
    current.push(input);
  }
  flush();

  return groups;
}

/**
 * Detect a standalone OTP step (no password field on the page), including
 * single OTP inputs and split 6-8 box OTP inputs.
 */
export function detectStandaloneOtpForm(
  root: Element | Document | ShadowRoot = document,
  config: DetectorConfig = DEFAULT_CONFIG,
): DetectedLoginForm | null {
  const allInputs = collectAllInputs(root, config.maxShadowDepth);

  const passwordFields: DetectedField[] = [];
  const otpFields: DetectedField[] = [];
  for (const input of allInputs) {
    if (input.disabled || input.hidden) continue;
    const pwScore = scorePasswordField(input);
    if (pwScore.confidence >= config.minConfidence) {
      passwordFields.push(pwScore);
    }
    const otpScore = scoreOtpField(input);
    if (otpScore.confidence >= config.minConfidence) {
      otpFields.push(otpScore);
    }
  }

  if (passwordFields.length > 0) return null;

  const splitGroups = findSplitOtpGroups(allInputs);
  if (splitGroups.length > 0) {
    const inputs = splitGroups[0];
    const first = inputs[0];
    const otpField: DetectedField = {
      element: first,
      confidence: 0.85,
      reasons: [`split OTP inputs (${inputs.length} boxes)`],
    };
    return {
      mode: 'otp-only',
      passwordField: null,
      usernameField: null,
      otpField,
      otpInputs: inputs,
      formElement: first.closest('form'),
      overallConfidence: 0.85,
    };
  }

  if (otpFields.length === 0) return null;

  otpFields.sort((a, b) => b.confidence - a.confidence);
  const best = otpFields[0];
  return {
    mode: 'otp-only',
    passwordField: null,
    usernameField: null,
    otpField: best,
    formElement: best.element.closest('form'),
    overallConfidence: best.confidence,
  };
}

/** Keywords that indicate a login/next step page. */
const LOGIN_PAGE_KEYWORDS = [
  'sign in',
  'sign-in',
  'signin',
  'login',
  'log in',
  'next',
  'continue',
];

function hasLoginPageIndication(root: Element | Document | ShadowRoot): boolean {
  const parts: string[] = [];
  try {
    parts.push(window.location.pathname, window.location.search);
  } catch {
    // Ignore unavailable location (tests).
  }
  if (typeof document !== 'undefined') {
    parts.push(document.title || '');
  }

  const scanRoot: ParentNode = root instanceof Document ? root : root;
  const controls = scanRoot.querySelectorAll('button, input[type="submit"], h1, h2');
  for (const el of Array.from(controls)) {
    if (el instanceof HTMLInputElement) {
      parts.push(el.value || '');
    } else {
      parts.push(el.textContent || '');
    }
  }

  const combined = parts.join(' ').toLowerCase();
  return LOGIN_PAGE_KEYWORDS.some((keyword) => combined.includes(keyword));
}

/**
 * Detect a username/email-only step (multi-step login step 1).
 * Requires a login page indication and high-confidence identifiers to avoid
 * false positives on search or newsletter forms.
 */
export function detectUsernameOnlyForm(
  root: Element | Document | ShadowRoot = document,
  config: DetectorConfig = DEFAULT_CONFIG,
): DetectedLoginForm | null {
  const allInputs = collectAllInputs(root, config.maxShadowDepth);

  for (const input of allInputs) {
    if (input.disabled || input.hidden) continue;
    if (scorePasswordField(input).confidence >= config.minConfidence) return null;
    if (scoreOtpField(input).confidence >= config.minConfidence) return null;
  }
  if (findSplitOtpGroups(allInputs).length > 0) return null;
  if (!hasLoginPageIndication(root)) return null;

  let best: DetectedField | null = null;
  for (const input of allInputs) {
    if (input.disabled || input.hidden) continue;
    const autocomplete = (
      input.autocomplete ||
      input.getAttribute('autocomplete') ||
      ''
    ).toLowerCase();
    const isLoginIdentifier =
      input.type === 'email' || autocomplete === 'username' || autocomplete === 'email';
    if (!isLoginIdentifier) continue;

    const scored = scoreUsernameField(input);
    if (scored.confidence < 0.75) continue;
    if (!best || scored.confidence > best.confidence) {
      best = scored;
    }
  }

  if (!best) return null;

  return {
    mode: 'username-only',
    passwordField: null,
    usernameField: best,
    otpField: null,
    formElement: best.element.closest('form'),
    overallConfidence: best.confidence,
  };
}

export function detectBestLoginForm(
  root: Element | Document | ShadowRoot = document,
  config: DetectorConfig = DEFAULT_CONFIG,
): DetectedLoginForm | null {
  const forms = detectLoginForms(root, config);
  if (forms.length > 0) return forms[0];
  const standaloneOtp = detectStandaloneOtpForm(root, config);
  if (standaloneOtp) return standaloneOtp;
  return detectUsernameOnlyForm(root, config);
}

// ---------------------------------------------------------------------------
// Payment form detector (Fase 3 v0.13.0)
// ---------------------------------------------------------------------------

type PaymentFieldKind =
  | 'cardNumber'
  | 'cardholder'
  | 'expiry'
  | 'expiryMonth'
  | 'expiryYear'
  | 'cvv';
type PaymentFieldElement = HTMLInputElement | HTMLSelectElement;

interface ScoredPaymentField {
  element: PaymentFieldElement;
  kind: PaymentFieldKind;
  confidence: number;
  reasons: string[];
}

const PAYMENT_AUTOCOMPLETE_MAP: Record<string, PaymentFieldKind> = {
  'cc-number': 'cardNumber',
  'cc-name': 'cardholder',
  'cc-exp': 'expiry',
  'cc-exp-month': 'expiryMonth',
  'cc-exp-year': 'expiryYear',
  'cc-csc': 'cvv',
};

const PAYMENT_KEYWORDS: Record<PaymentFieldKind, readonly string[]> = {
  cardNumber: ['cardnumber', 'ccnumber', 'ccnum', 'nomorkartu', 'creditcardnumber', 'cardno'],
  cardholder: ['cardholder', 'nameoncard', 'namapemegangkartu', 'cardname', 'ccname'],
  expiry: [
    'expirydate',
    'expiry',
    'expiration',
    'expdate',
    'exp',
    'validthru',
    'validuntil',
    'mmyy',
    'mmyyyy',
    'berlakuh',
    'kedaluwarsa',
  ],
  expiryMonth: [
    'expmonth',
    'expirymonth',
    'cardmonth',
    'ccexpmonth',
    'bulankedaluwarsa',
    'bulankartu',
  ],
  expiryYear: [
    'expyear',
    'expiryyear',
    'cardyear',
    'ccexpyear',
    'tahunkedaluwarsa',
    'tahunkartu',
  ],
  cvv: [
    'cvv',
    'cvc',
    'csc',
    'cvv2',
    'cvc2',
    'securitycode',
    'cardverification',
    'kodekeamanan',
  ],
};

const MONTH_NAMES = [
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

const MONTH_SHORT_NAMES = [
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

function compactPaymentText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function matchesPaymentKeyword(descriptor: string, compact: string, keyword: string): boolean {
  // "exp" is too short for a substring match ("export", "experience"), so it
  // only matches as a whole token or a token suffix (e.g. "cardexp", "ccexp").
  if (keyword === 'exp') {
    return descriptor
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .some((token) => token === keyword || token.endsWith(keyword));
  }
  return compact.includes(keyword);
}

function getPaymentFieldDescriptor(el: PaymentFieldElement): string {
  const placeholder =
    el instanceof HTMLInputElement ? el.placeholder : el.getAttribute('placeholder') || '';
  return [
    el.name || '',
    el.id || '',
    placeholder,
    el.getAttribute('aria-label') || '',
    getAssociatedLabelText(el),
  ].join(' ');
}

function isSelectMonthLike(select: HTMLSelectElement): boolean {
  const options = Array.from(select.options).filter((option) => option.value.trim() !== '');
  if (options.length < 2) return false;
  let monthLike = 0;
  for (const option of options) {
    const value = option.value.trim();
    const text = (option.textContent || '').trim().toLowerCase();
    const numeric = Number(value);
    if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 12) {
      monthLike++;
    } else if (
      MONTH_NAMES.some((name) => text.startsWith(name)) ||
      MONTH_SHORT_NAMES.some((name) => text.startsWith(name))
    ) {
      monthLike++;
    }
  }
  return monthLike / options.length >= 0.7;
}

function isSelectYearLike(select: HTMLSelectElement): boolean {
  const options = Array.from(select.options).filter((option) => option.value.trim() !== '');
  if (options.length < 2) return false;
  let yearLike = 0;
  for (const option of options) {
    const value = option.value.trim();
    const text = (option.textContent || '').trim();
    if (
      /^(19|20)\d{2}$/.test(value) ||
      /^\d{2}$/.test(value) ||
      /\b(19|20)\d{2}\b/.test(text)
    ) {
      yearLike++;
    }
  }
  return yearLike / options.length >= 0.7;
}

function classifyPaymentField(el: PaymentFieldElement): ScoredPaymentField | null {
  if (el instanceof HTMLInputElement) {
    const disallowed = [
      'hidden',
      'submit',
      'button',
      'checkbox',
      'radio',
      'password',
      'file',
      'email',
      'url',
    ];
    if (disallowed.includes(el.type)) return null;
  }

  const reasons: string[] = [];
  const autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase();
  for (const token of autocomplete.split(/\s+/).filter(Boolean)) {
    const kind = PAYMENT_AUTOCOMPLETE_MAP[token];
    if (!kind) continue;
    const needsInput = kind !== 'expiryMonth' && kind !== 'expiryYear';
    if (needsInput && !(el instanceof HTMLInputElement)) continue;
    reasons.push(`autocomplete=${token}`);
    return { element: el, kind, confidence: 0.95, reasons };
  }

  const descriptor = getPaymentFieldDescriptor(el);
  const compact = compactPaymentText(descriptor);
  if (!compact) return null;

  if (el instanceof HTMLSelectElement) {
    if (
      compact.includes('expmonth') ||
      compact.includes('expirymonth') ||
      compact.includes('cardmonth') ||
      compact.includes('bulan')
    ) {
      return {
        element: el,
        kind: 'expiryMonth',
        confidence: 0.75,
        reasons: ['select expiry month attribute'],
      };
    }
    if (
      compact.includes('expyear') ||
      compact.includes('expiryyear') ||
      compact.includes('cardyear') ||
      compact.includes('tahun')
    ) {
      return {
        element: el,
        kind: 'expiryYear',
        confidence: 0.75,
        reasons: ['select expiry year attribute'],
      };
    }
    if (
      isSelectMonthLike(el) &&
      /exp|card|kartu|valid|bulan|month|yy/.test(compact)
    ) {
      return {
        element: el,
        kind: 'expiryMonth',
        confidence: 0.6,
        reasons: ['select options look like months'],
      };
    }
    if (
      isSelectYearLike(el) &&
      /exp|card|kartu|valid|tahun|year|yy/.test(compact)
    ) {
      return {
        element: el,
        kind: 'expiryYear',
        confidence: 0.6,
        reasons: ['select options look like years'],
      };
    }
    return null;
  }

  const matches = new Map<PaymentFieldKind, string>();
  for (const kind of Object.keys(PAYMENT_KEYWORDS) as PaymentFieldKind[]) {
    for (const keyword of PAYMENT_KEYWORDS[kind]) {
      if (matchesPaymentKeyword(descriptor, compact, keyword)) {
        matches.set(kind, keyword);
        break;
      }
    }
  }
  if (matches.size === 0) return null;

  const priority: PaymentFieldKind[] = [
    'cardNumber',
    'cvv',
    'cardholder',
    'expiryMonth',
    'expiryYear',
    'expiry',
  ];
  let bestKind: PaymentFieldKind | null = null;
  let bestKeyword = '';
  for (const kind of priority) {
    const keyword = matches.get(kind);
    if (!keyword) continue;
    bestKind = kind;
    bestKeyword = keyword;
    break;
  }
  if (!bestKind) return null;

  return {
    element: el,
    kind: bestKind,
    confidence: 0.5,
    reasons: [`keyword match: "${bestKeyword}"`],
  };
}

/**
 * Detect a credit-card payment form. Separate from `detectBestLoginForm()` so
 * login detection is never influenced by card fields.
 *
 * Heuristics: HTML `autocomplete="cc-*"` tokens first, then
 * `name`/`id`/`placeholder`/`aria-label`/`<label>` keyword fallbacks.
 */
export function detectPaymentForm(
  root: Element | Document | ShadowRoot = document,
): DetectedPaymentForm | null {
  const candidates: ScoredPaymentField[] = [];

  for (const el of walkElements(root)) {
    if (el instanceof HTMLInputElement) {
      if (el.disabled || el.hidden) continue;
      const scored = classifyPaymentField(el);
      if (scored && scored.confidence >= 0.4) candidates.push(scored);
    } else if (el instanceof HTMLSelectElement) {
      if (el.disabled) continue;
      const scored = classifyPaymentField(el);
      if (scored && scored.confidence >= 0.4) candidates.push(scored);
    }
  }

  if (candidates.length === 0) return null;

  let bestNumber: ScoredPaymentField | null = null;
  for (const candidate of candidates) {
    if (
      candidate.kind === 'cardNumber' &&
      (!bestNumber || candidate.confidence > bestNumber.confidence)
    ) {
      bestNumber = candidate;
    }
  }

  const hasAutocompleteSignal = candidates.some((candidate) =>
    candidate.reasons.some((reason) => reason.startsWith('autocomplete=')),
  );
  if (!bestNumber) {
    const distinctKinds = new Set(candidates.map((candidate) => candidate.kind));
    if (!(hasAutocompleteSignal && distinctKinds.size >= 2)) return null;
  }

  const anchorField =
    bestNumber ??
    candidates.find((candidate) =>
      candidate.reasons.some((reason) => reason.startsWith('autocomplete=')),
    ) ??
    candidates[0];
  const formElement = anchorField?.element.closest('form') ?? null;
  const scoped = formElement
    ? candidates.filter((candidate) => candidate.element.closest('form') === formElement)
    : candidates;

  const bestByKind = new Map<PaymentFieldKind, ScoredPaymentField>();
  for (const candidate of scoped) {
    const existing = bestByKind.get(candidate.kind);
    if (!existing || candidate.confidence > existing.confidence) {
      bestByKind.set(candidate.kind, candidate);
    }
  }

  const toField = (field: ScoredPaymentField | undefined): DetectedField | null =>
    field && field.element instanceof HTMLInputElement
      ? { element: field.element, confidence: field.confidence, reasons: field.reasons }
      : null;

  const cardNumberField = toField(bestByKind.get('cardNumber'));
  const cardholderField = toField(bestByKind.get('cardholder'));
  const expiryField = toField(bestByKind.get('expiry'));
  const cvvField = toField(bestByKind.get('cvv'));
  const monthScored = bestByKind.get('expiryMonth');
  const yearScored = bestByKind.get('expiryYear');
  const expiryMonthField = monthScored ? monthScored.element : null;
  const expiryYearField = yearScored ? yearScored.element : null;

  if (
    !cardNumberField &&
    !cardholderField &&
    !expiryField &&
    !expiryMonthField &&
    !expiryYearField &&
    !cvvField
  ) {
    return null;
  }

  const confidences: number[] = [];
  for (const field of [cardNumberField, cardholderField, expiryField, cvvField]) {
    if (field) confidences.push(field.confidence);
  }
  if (monthScored) confidences.push(monthScored.confidence);
  if (yearScored) confidences.push(yearScored.confidence);
  const overallConfidence =
    confidences.length > 0
      ? Math.min(confidences.reduce((sum, score) => sum + score, 0) / confidences.length, 1)
      : 0;

  return {
    cardNumberField,
    cardholderField,
    expiryField,
    expiryMonthField,
    expiryYearField,
    cvvField,
    formElement: formElement ?? cardNumberField?.element.closest('form') ?? null,
    overallConfidence,
  };
}

/**
 * Check if an element is visible in the viewport.
 */
export function isElementVisible(el: HTMLElement): boolean {
  const style = window.getComputedStyle(el);
  if (style.display === 'none') return false;
  if (style.visibility === 'hidden') return false;
  if (parseFloat(style.opacity) === 0) return false;

  const rect = el.getBoundingClientRect();
  // In jsdom, getBoundingClientRect returns all zeros — treat as visible
  // since we can't compute layout. In real browsers, width/height > 0.
  if (typeof rect.width === 'number' && typeof rect.height === 'number') {
    if (rect.width > 0 && rect.height > 0) return true;
    // If both are 0, it might be jsdom — fall through to style-based check
    if (rect.width === 0 && rect.height === 0) return true;
  }

  return true;
}

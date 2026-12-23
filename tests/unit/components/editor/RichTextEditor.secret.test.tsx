// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import { SECRET_NOTE_CONFIG } from '../../../../src/shared/constants';

const clipboardMock = vi.hoisted(() => ({
  copySecure: vi.fn(),
}));

vi.mock('../../../../src/renderer/hooks/useSecureClipboard', () => ({
  useSecureClipboard: () => ({ copySecure: clipboardMock.copySecure }),
}));

vi.mock('@tiptap/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tiptap/react')>();
  return {
    ...actual,
    BubbleMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    FloatingMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  };
});

import RichTextEditor from '../../../../src/renderer/components/editor/RichTextEditor';

const SECRET_TEXT = 'top-secret-masked-value';
const CONTENT = `<p>Public intro <span data-secret="true" class="notion-secret-span">${SECRET_TEXT}</span> outro</p>`;

const writeTextMock = vi.fn();

describe('RichTextEditor masked secret interaction (v0.16.0)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clipboardMock.copySecure.mockResolvedValue(true);
    writeTextMock.mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  async function renderViewMode(onSecretCopied?: () => void) {
    const result = render(
      <RichTextEditor
        content={CONTENT}
        onChange={vi.fn()}
        editable={false}
        onSecretCopied={onSecretCopied}
      />,
    );
    await waitFor(() => {
      const span = result.container.querySelector<HTMLElement>('.notion-secret-span');
      expect(span).not.toBeNull();
      expect(span?.getAttribute('data-secret-index')).toBe('0');
    });
    return result;
  }

  it('renders view mode with the secret masked by default (no is-revealed class)', async () => {
    const { container } = await renderViewMode();

    const wrapper = container.querySelector('.rich-text-editor-wrapper');
    expect(wrapper?.classList.contains('secret-view-mode')).toBe(true);

    const span = container.querySelector<HTMLElement>('.notion-secret-span');
    expect(span).not.toBeNull();
    expect(span?.textContent).toBe(SECRET_TEXT);
    expect(span?.classList.contains('is-revealed')).toBe(false);
    expect(span?.querySelector('[data-secret-copy="true"]')).toBeNull();
    expect(span?.getAttribute('title')).toBe('Click to reveal secret');
  });

  it('reveals the secret on click and shows the 1-click Copy Secret button', async () => {
    const { container } = await renderViewMode();
    const span = container.querySelector<HTMLElement>('.notion-secret-span')!;

    fireEvent.click(span);

    await waitFor(() => {
      expect(span.classList.contains('is-revealed')).toBe(true);
    });
    const copyBtn = span.querySelector<HTMLButtonElement>('[data-secret-copy="true"]');
    expect(copyBtn).not.toBeNull();
    expect(copyBtn?.getAttribute('aria-label')).toBe('Copy Secret');
    expect(copyBtn?.textContent).toBe('Copy Secret');
    expect(span.getAttribute('title')).toBe('Click to hide secret');

    // Clicking the revealed span again hides it immediately.
    fireEvent.click(span);
    await waitFor(() => {
      expect(span.classList.contains('is-revealed')).toBe(false);
    });
    expect(span.querySelector('[data-secret-copy="true"]')).toBeNull();
  });

  it('auto-hides a revealed secret after SECRET_NOTE_CONFIG.AUTO_HIDE_MS (15s)', async () => {
    const { container } = await renderViewMode();
    const span = container.querySelector<HTMLElement>('.notion-secret-span')!;

    vi.useFakeTimers();
    act(() => {
      fireEvent.click(span);
    });
    expect(span.classList.contains('is-revealed')).toBe(true);
    expect(SECRET_NOTE_CONFIG.AUTO_HIDE_MS).toBe(15_000);

    act(() => {
      vi.advanceTimersByTime(SECRET_NOTE_CONFIG.AUTO_HIDE_MS - 1);
    });
    expect(span.classList.contains('is-revealed')).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(span.classList.contains('is-revealed')).toBe(false);
    expect(span.querySelector('[data-secret-copy="true"]')).toBeNull();
  });

  it('copies the revealed secret through the secure clipboard hook, never navigator.clipboard', async () => {
    const onSecretCopied = vi.fn();
    const { container } = await renderViewMode(onSecretCopied);
    const span = container.querySelector<HTMLElement>('.notion-secret-span')!;

    fireEvent.click(span);
    await waitFor(() => {
      expect(span.classList.contains('is-revealed')).toBe(true);
    });

    const copyBtn = span.querySelector<HTMLButtonElement>('[data-secret-copy="true"]')!;
    fireEvent.click(copyBtn);

    await waitFor(() => {
      expect(clipboardMock.copySecure).toHaveBeenCalledWith(SECRET_TEXT, 'other');
    });
    expect(onSecretCopied).toHaveBeenCalledTimes(1);
    expect(writeTextMock).not.toHaveBeenCalled();
    // Still revealed (already revealed before copy) and button still present.
    expect(span.classList.contains('is-revealed')).toBe(true);
  });

  it('does not fire onSecretCopied when the secure clipboard copy fails', async () => {
    clipboardMock.copySecure.mockResolvedValue(false);
    const onSecretCopied = vi.fn();
    const { container } = await renderViewMode(onSecretCopied);
    const span = container.querySelector<HTMLElement>('.notion-secret-span')!;

    fireEvent.click(span);
    await waitFor(() => {
      expect(span.classList.contains('is-revealed')).toBe(true);
    });
    fireEvent.click(span.querySelector<HTMLButtonElement>('[data-secret-copy="true"]')!);

    await waitFor(() => {
      expect(clipboardMock.copySecure).toHaveBeenCalledTimes(1);
    });
    expect(onSecretCopied).not.toHaveBeenCalled();
    expect(writeTextMock).not.toHaveBeenCalled();
  });

  it('resets reveal state and timers when the note content changes', async () => {
    const { container, rerender } = await renderViewMode();
    const span = container.querySelector<HTMLElement>('.notion-secret-span')!;

    fireEvent.click(span);
    await waitFor(() => {
      expect(span.classList.contains('is-revealed')).toBe(true);
    });

    rerender(
      <RichTextEditor
        content={`<p>New <span data-secret="true" class="notion-secret-span">fresh-secret</span></p>`}
        onChange={vi.fn()}
        editable={false}
      />,
    );

    await waitFor(() => {
      const freshSpan = container.querySelector<HTMLElement>('.notion-secret-span');
      expect(freshSpan?.textContent).toBe('fresh-secret');
      expect(freshSpan?.classList.contains('is-revealed')).toBe(false);
    });
  });
});

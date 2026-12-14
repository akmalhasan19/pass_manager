// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useSecureClipboard } from '../../../src/renderer/hooks/useSecureClipboard';
import { useSettingsStore } from '../../../src/renderer/stores/settingsStore';
import { useToastStore } from '../../../src/renderer/stores/toastStore';

const mockCopy = vi.fn();
const mockWriteText = vi.fn();

function setClipboardAutoClearSeconds(seconds: number): void {
  useSettingsStore.setState((state) => ({
    settings: { ...state.settings, clipboardAutoClearSeconds: seconds },
    isLoaded: true,
  }));
}

describe('useSecureClipboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useToastStore.getState().clearToasts();
    Object.defineProperty(window, 'electron', {
      configurable: true,
      value: { clipboard: { copy: mockCopy } },
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: mockWriteText },
    });
    mockCopy.mockResolvedValue({
      success: true,
      clearAfterSeconds: 45,
      message: 'Password copied',
    });
    setClipboardAutoClearSeconds(45);
  });

  it('copies via window.electron.clipboard with the configured duration and never uses navigator.clipboard', async () => {
    const { result } = renderHook(() => useSecureClipboard());

    let copied = false;
    await act(async () => {
      copied = await result.current.copySecure('sensitive-value', 'password');
    });

    expect(copied).toBe(true);
    expect(mockCopy).toHaveBeenCalledWith('sensitive-value', {
      type: 'password',
      clearAfterSeconds: 45,
      showToast: false,
    });
    expect(mockWriteText).not.toHaveBeenCalled();

    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.type).toBe('success');
    expect(toasts[0]?.message).toBe('Password copied — clears in 45s');
  });

  it('maps the Never setting (0) to a null auto-clear duration', async () => {
    setClipboardAutoClearSeconds(0);
    mockCopy.mockResolvedValue({ success: true, clearAfterSeconds: 0, message: 'Username copied' });

    const { result } = renderHook(() => useSecureClipboard());

    let copied = false;
    await act(async () => {
      copied = await result.current.copySecure('someone', 'username');
    });

    expect(copied).toBe(true);
    expect(mockCopy).toHaveBeenCalledWith('someone', {
      type: 'username',
      clearAfterSeconds: null,
      showToast: false,
    });
    expect(useToastStore.getState().toasts[0]?.message).toBe('Username copied');
  });

  it('reports an error toast and resolves false when the main process copy fails', async () => {
    mockCopy.mockResolvedValue({ success: false, error: 'boom' });

    const { result } = renderHook(() => useSecureClipboard());

    let copied = true;
    await act(async () => {
      copied = await result.current.copySecure('sensitive-value', 'otp');
    });

    expect(copied).toBe(false);
    const toasts = useToastStore.getState().toasts;
    expect(toasts[0]?.type).toBe('error');
    expect(toasts[0]?.message).toBe('Failed to copy to clipboard');
  });

  it('does not call the clipboard for empty text', async () => {
    const { result } = renderHook(() => useSecureClipboard());

    let copied = true;
    await act(async () => {
      copied = await result.current.copySecure('', 'password');
    });

    expect(copied).toBe(false);
    expect(mockCopy).not.toHaveBeenCalled();
  });
});

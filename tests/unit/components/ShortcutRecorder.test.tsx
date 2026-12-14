// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import ShortcutRecorder, {
  keyboardEventToAccelerator,
} from '../../../src/renderer/components/settings/ShortcutRecorder';

describe('keyboardEventToAccelerator', () => {
  it('builds Electron accelerators from modifier + key events', () => {
    expect(
      keyboardEventToAccelerator({
        key: 'p',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      }),
    ).toBe('Ctrl+Shift+P');
    expect(
      keyboardEventToAccelerator({
        key: 'l',
        ctrlKey: false,
        metaKey: true,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe('Cmd+L');
    expect(
      keyboardEventToAccelerator({
        key: ' ',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe('Ctrl+Space');
    expect(
      keyboardEventToAccelerator({
        key: 'ArrowUp',
        ctrlKey: false,
        metaKey: false,
        altKey: true,
        shiftKey: false,
      }),
    ).toBe('Alt+Up');
  });

  it('returns null for modifier-only presses and bare Escape', () => {
    expect(
      keyboardEventToAccelerator({
        key: 'Control',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBeNull();
    expect(
      keyboardEventToAccelerator({
        key: 'Escape',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBeNull();
    expect(
      keyboardEventToAccelerator({
        key: 'Escape',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe('Ctrl+Escape');
  });
});

describe('ShortcutRecorder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the current accelerator', () => {
    render(<ShortcutRecorder value="Ctrl+Shift+P" onSave={vi.fn()} />);
    expect(screen.getByText('Ctrl+Shift+P')).toBeDefined();
  });

  it('saves the recorded accelerator on modifier+key', async () => {
    const onSave = vi.fn().mockResolvedValue({ valid: true });
    render(<ShortcutRecorder value="Ctrl+Shift+P" onSave={onSave} />);

    fireEvent.click(screen.getByText('Record'));
    await act(async () => {
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    });

    expect(onSave).toHaveBeenCalledWith('Ctrl+K');
  });

  it('shows the inline error when the main process rejects the binding', async () => {
    const onSave = vi.fn().mockResolvedValue({
      valid: false,
      error: 'Shortcut is already assigned to COPY_PASSWORD.',
    });
    render(<ShortcutRecorder value="Ctrl+Shift+P" onSave={onSave} />);

    fireEvent.click(screen.getByText('Record'));
    await act(async () => {
      fireEvent.keyDown(window, { key: 'p', ctrlKey: true, shiftKey: true });
    });

    expect(await screen.findByRole('alert')).toBeDefined();
    expect(screen.getByText('Shortcut is already assigned to COPY_PASSWORD.')).toBeDefined();
  });

  it('shows a modifier error for a bare key press and keeps recording', async () => {
    const onSave = vi.fn().mockResolvedValue({ valid: true });
    render(<ShortcutRecorder value="Ctrl+Shift+P" onSave={onSave} />);

    fireEvent.click(screen.getByText('Record'));
    await act(async () => {
      fireEvent.keyDown(window, { key: 'k' });
    });

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('modifier');
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const clipboardState = {
  text: '',
  cleared: false,
  markers: [] as Array<{ format: string; buffer: Buffer }>,
  /** Simulate platform builds where writeBuffer clears CF_UNICODETEXT. */
  clearTextOnWriteBuffer: false,
};

const concealPreference = vi.hoisted(() => ({ enabled: true }));

vi.mock('electron', () => ({
  clipboard: {
    write: vi.fn(({ text }: { text: string }) => {
      clipboardState.text = text;
      clipboardState.cleared = false;
    }),
    readText: vi.fn(() => clipboardState.text),
    writeBuffer: vi.fn((format: string, buffer: Buffer) => {
      clipboardState.markers.push({ format, buffer });
      if (clipboardState.clearTextOnWriteBuffer) {
        clipboardState.text = '';
      }
    }),
    clear: vi.fn(() => {
      clipboardState.text = '';
      clipboardState.cleared = true;
    }),
  },
  Notification: class MockNotification {
    static isSupported = vi.fn(() => false);
    show = vi.fn();
  },
}));

vi.mock('@main/services/appLifecycleService', () => ({
  readLifecyclePreferences: vi.fn(() => ({ concealClipboard: concealPreference.enabled })),
}));

describe('clipboardService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    clipboardState.text = '';
    clipboardState.cleared = false;
    clipboardState.markers = [];
    clipboardState.clearTextOnWriteBuffer = false;
    concealPreference.enabled = true;
    vi.resetModules();
  });

  it('copies text with a bounded auto-clear timeout and user-facing message', async () => {
    const { clipboard } = await import('electron');
    const { getClipboardStatus, writeToClipboard } =
      await import('../../../src/main/services/clipboardService');

    const result = writeToClipboard('secret-password', {
      type: 'password',
      clearAfterSeconds: 45,
      showToast: false,
    });

    expect(result).toEqual({
      clearAfterSeconds: 45,
      message: 'Password copied - will clear in 45s',
    });
    expect(clipboard.write).toHaveBeenCalledWith({ text: 'secret-password' });
    expect(getClipboardStatus()).toMatchObject({
      hasAutoClear: true,
      type: 'password',
      message: 'Password copied - will clear in 45s',
    });

    vi.advanceTimersByTime(45_000);

    expect(clipboard.clear).toHaveBeenCalledTimes(1);
    expect(getClipboardStatus()).toEqual({
      hasAutoClear: false,
      clearInSeconds: null,
      message: null,
      type: null,
    });
  });

  it('does not clear clipboard content replaced after SecurePass copy', async () => {
    const { clipboard } = await import('electron');
    const { writeToClipboard } = await import('../../../src/main/services/clipboardService');

    writeToClipboard('secret-password', {
      type: 'password',
      clearAfterSeconds: 30,
      showToast: false,
    });
    clipboardState.text = 'user copied something else';

    vi.advanceTimersByTime(30_000);

    expect(clipboard.clear).not.toHaveBeenCalled();
    expect(clipboardState.text).toBe('user copied something else');
  });
});

function makeAdapter() {
  const written: Array<{ format: string; buffer: Buffer }> = [];
  const state = { text: '', clearTextOnWriteBuffer: false };
  return {
    written,
    state,
    adapter: {
      writeText: (text: string) => {
        state.text = text;
      },
      readText: () => state.text,
      writeBuffer: (format: string, buffer: Buffer) => {
        written.push({ format, buffer });
        if (state.clearTextOnWriteBuffer) state.text = '';
      },
      clear: () => {
        state.text = '';
      },
    },
  };
}

describe('concealed clipboard markers', () => {
  it('marks sensitive types and skips non-sensitive ones unless overridden', async () => {
    const { shouldConcealClipboardType } =
      await import('../../../src/main/services/clipboardService');

    expect(shouldConcealClipboardType('password')).toBe(true);
    expect(shouldConcealClipboardType('otp')).toBe(true);
    expect(shouldConcealClipboardType('other')).toBe(true);
    expect(shouldConcealClipboardType('url')).toBe(false);
    expect(shouldConcealClipboardType('username')).toBe(false);
    expect(shouldConcealClipboardType('url', true)).toBe(true);
    expect(shouldConcealClipboardType('password', false)).toBe(false);
  });

  it('writes Windows clipboard history/cloud exclusion markers', async () => {
    const { writeConcealedText } = await import('../../../src/main/services/clipboardService');
    const { adapter, written, state } = makeAdapter();

    const result = writeConcealedText('s3cret', { conceal: true }, { adapter, platform: 'win32' });

    expect(result).toEqual({ concealed: true, markersWritten: 3, revertedToPlainText: false });
    expect(written.map((entry) => entry.format)).toEqual([
      'ExcludeClipboardContentFromMonitorProcessing',
      'CanIncludeInClipboardHistory',
      'CanUploadClipboardDataToCloud',
    ]);
    for (const entry of written) {
      expect(entry.buffer.equals(Buffer.from([0, 0, 0, 0]))).toBe(true);
    }
    expect(state.text).toBe('s3cret');
  });

  it('writes macOS pasteboard concealed/transient/auto-generated markers', async () => {
    const { writeConcealedText } = await import('../../../src/main/services/clipboardService');
    const { adapter, written, state } = makeAdapter();

    const result = writeConcealedText('s3cret', { conceal: true }, { adapter, platform: 'darwin' });

    expect(result).toEqual({ concealed: true, markersWritten: 3, revertedToPlainText: false });
    expect(written.map((entry) => entry.format)).toEqual([
      'org.nspasteboard.ConcealedType',
      'org.nspasteboard.TransientType',
      'org.nspasteboard.AutoGeneratedType',
    ]);
    for (const entry of written) {
      expect(entry.buffer.length).toBe(0);
    }
    expect(state.text).toBe('s3cret');
  });

  it('writes Linux KDE password manager hint marker', async () => {
    const { writeConcealedText } = await import('../../../src/main/services/clipboardService');
    const { adapter, written, state } = makeAdapter();

    const result = writeConcealedText('s3cret', { conceal: true }, { adapter, platform: 'linux' });

    expect(result).toEqual({ concealed: true, markersWritten: 1, revertedToPlainText: false });
    expect(written).toEqual([
      { format: 'x-kde-passwordManagerHint', buffer: Buffer.from('secret', 'utf8') },
    ]);
    expect(state.text).toBe('s3cret');
  });

  it('writes no markers when concealment is off', async () => {
    const { writeConcealedText } = await import('../../../src/main/services/clipboardService');
    const { adapter, written, state } = makeAdapter();

    const result = writeConcealedText('plain', { conceal: false }, { adapter, platform: 'win32' });

    expect(result).toEqual({ concealed: false, markersWritten: 0, revertedToPlainText: false });
    expect(written).toEqual([]);
    expect(state.text).toBe('plain');
  });

  it('restores plain text when writeBuffer clears the text (read-back guard)', async () => {
    const { writeConcealedText } = await import('../../../src/main/services/clipboardService');
    const { adapter, state } = makeAdapter();
    state.clearTextOnWriteBuffer = true;

    const result = writeConcealedText('s3cret', { conceal: true }, { adapter, platform: 'win32' });

    expect(result.revertedToPlainText).toBe(true);
    expect(result.concealed).toBe(false);
    expect(state.text).toBe('s3cret');
  });

  it('conceals secrets via writeToClipboard and never conceals URLs', async () => {
    const { clipboard } = await import('electron');
    const { writeToClipboard } = await import('../../../src/main/services/clipboardService');
    const { getConcealMarkersForPlatform } =
      await import('../../../src/main/services/clipboardService');
    const expectedMarkers = getConcealMarkersForPlatform(process.platform).length;
    vi.clearAllMocks();
    clipboardState.markers = [];

    writeToClipboard('secret-password', {
      type: 'password',
      clearAfterSeconds: 45,
      showToast: false,
    });
    expect(clipboard.writeBuffer).toHaveBeenCalledTimes(expectedMarkers);
    expect(clipboardState.text).toBe('secret-password');

    vi.clearAllMocks();
    writeToClipboard('https://example.com', {
      type: 'url',
      clearAfterSeconds: 45,
      showToast: false,
    });
    expect(clipboard.writeBuffer).not.toHaveBeenCalled();
  });

  it('does not write markers when concealClipboard preference is off', async () => {
    const { clipboard } = await import('electron');
    const { writeToClipboard } = await import('../../../src/main/services/clipboardService');
    concealPreference.enabled = false;
    vi.clearAllMocks();
    clipboardState.markers = [];

    writeToClipboard('secret-password', {
      type: 'password',
      clearAfterSeconds: 45,
      showToast: false,
    });

    expect(clipboard.write).toHaveBeenCalledWith({ text: 'secret-password' });
    expect(clipboard.writeBuffer).not.toHaveBeenCalled();
  });
});

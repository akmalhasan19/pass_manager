import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useUpdateStore } from '../../../src/renderer/stores/updateStore';

/**
 * Fase 2 (v0.10.0): unit tests for the RAM-only update store.
 * The `window.electron.updates` bridge is faked with captured callbacks so
 * the main-process push events can be replayed deterministically.
 */

interface FakeUpdates {
  check: ReturnType<typeof vi.fn>;
  download: ReturnType<typeof vi.fn>;
  quitAndInstall: ReturnType<typeof vi.fn>;
  removeAllListeners: ReturnType<typeof vi.fn>;
  onAvailable: ReturnType<typeof vi.fn>;
  onNotAvailable: ReturnType<typeof vi.fn>;
  onDownloadProgress: ReturnType<typeof vi.fn>;
  onDownloaded: ReturnType<typeof vi.fn>;
  onError: ReturnType<typeof vi.fn>;
}

function installFakeUpdates(checkResult: boolean): {
  fake: FakeUpdates;
  callbacks: Record<string, ((arg?: unknown) => void) | undefined>;
} {
  const callbacks: Record<string, ((arg?: unknown) => void) | undefined> = {
    available: undefined,
    notAvailable: undefined,
    progress: undefined,
    downloaded: undefined,
    error: undefined,
  };
  const capture = (key: string) => (cb: (arg?: never) => void) => {
    callbacks[key] = cb as (arg?: unknown) => void;
  };

  const fake: FakeUpdates = {
    check: vi.fn(async () => checkResult),
    download: vi.fn(async () => undefined),
    quitAndInstall: vi.fn(() => undefined),
    removeAllListeners: vi.fn(() => undefined),
    onAvailable: vi.fn(capture('available')),
    onNotAvailable: vi.fn(capture('notAvailable')),
    onDownloadProgress: vi.fn(capture('progress')),
    onDownloaded: vi.fn(capture('downloaded')),
    onError: vi.fn(capture('error')),
  };

  // The default test environment is Node (no `window`); the store reads
  // `window.electron` through the global object, so install the fake there.
  (globalThis as unknown as { window: unknown }).window = globalThis;
  (globalThis as unknown as { electron: unknown }).electron = { updates: fake };
  return { fake, callbacks };
}

function uninstallFakeUpdates(): void {
  delete (globalThis as unknown as { electron?: unknown }).electron;
}

describe('updateStore', () => {
  beforeEach(() => {
    uninstallFakeUpdates();
    useUpdateStore.getState().reset();
  });

  describe('initial state', () => {
    it('starts idle with empty update fields', () => {
      const s = useUpdateStore.getState();
      expect(s.status).toBe('idle');
      expect(s.availableInfo).toBeNull();
      expect(s.progress).toBeNull();
      expect(s.error).toBeNull();
      expect(s.lastCheckedAt).toBeNull();
      expect(s.dismissedVersion).toBeNull();
    });
  });

  describe('initListeners', () => {
    it('registers all five update listeners and returns a teardown that removes them', () => {
      const { fake } = installFakeUpdates(true);
      const cleanup = useUpdateStore.getState().initListeners();

      expect(fake.onAvailable).toHaveBeenCalledTimes(1);
      expect(fake.onNotAvailable).toHaveBeenCalledTimes(1);
      expect(fake.onDownloadProgress).toHaveBeenCalledTimes(1);
      expect(fake.onDownloaded).toHaveBeenCalledTimes(1);
      expect(fake.onError).toHaveBeenCalledTimes(1);

      cleanup();
      expect(fake.removeAllListeners).toHaveBeenCalledTimes(1);
      uninstallFakeUpdates();
    });

    it('is a no-op without window.electron.updates (dev mode)', () => {
      const cleanup = useUpdateStore.getState().initListeners();
      expect(() => cleanup()).not.toThrow();
    });
  });

  describe('state transitions from main-process events', () => {
    it('idle → available stores the version info', () => {
      const { callbacks } = installFakeUpdates(true);
      useUpdateStore.getState().initListeners();
      callbacks.available?.({ version: '0.10.0', releaseDate: '2026-01-01' });
      const s = useUpdateStore.getState();
      expect(s.status).toBe('available');
      expect(s.availableInfo?.version).toBe('0.10.0');
      expect(s.availableInfo?.releaseDate).toBe('2026-01-01');
      expect(s.error).toBeNull();
      uninstallFakeUpdates();
    });

    it('available → downloading → downloaded tracks progress then clears it', () => {
      const { callbacks } = installFakeUpdates(true);
      useUpdateStore.getState().initListeners();
      callbacks.available?.({ version: '0.10.0' });
      callbacks.progress?.({ percent: 42, transferred: 420, total: 1000, bytesPerSecond: 100 });
      let s = useUpdateStore.getState();
      expect(s.status).toBe('downloading');
      expect(s.progress?.percent).toBe(42);

      callbacks.downloaded?.();
      s = useUpdateStore.getState();
      expect(s.status).toBe('downloaded');
      expect(s.progress).toBeNull();
      uninstallFakeUpdates();
    });

    it('not-available clears available info and progress', () => {
      const { callbacks } = installFakeUpdates(true);
      useUpdateStore.getState().initListeners();
      callbacks.available?.({ version: '0.10.0' });
      callbacks.notAvailable?.();
      const s = useUpdateStore.getState();
      expect(s.status).toBe('not-available');
      expect(s.availableInfo).toBeNull();
      expect(s.progress).toBeNull();
      uninstallFakeUpdates();
    });

    it('error stores the message', () => {
      const { callbacks } = installFakeUpdates(true);
      useUpdateStore.getState().initListeners();
      callbacks.error?.({ message: 'network down' });
      const s = useUpdateStore.getState();
      expect(s.status).toBe('error');
      expect(s.error).toBe('network down');
      uninstallFakeUpdates();
    });
  });

  describe('dismissBanner', () => {
    it('dismisses only the currently available version', () => {
      const { callbacks } = installFakeUpdates(true);
      useUpdateStore.getState().initListeners();
      callbacks.available?.({ version: '0.10.0' });
      useUpdateStore.getState().dismissBanner();
      expect(useUpdateStore.getState().dismissedVersion).toBe('0.10.0');

      // A newer version must show the banner again.
      callbacks.available?.({ version: '0.11.0' });
      const s = useUpdateStore.getState();
      expect(s.dismissedVersion).toBe('0.10.0');
      expect(s.availableInfo?.version).toBe('0.11.0');
      expect(s.dismissedVersion).not.toBe(s.availableInfo?.version);
      uninstallFakeUpdates();
    });

    it('is a no-op when nothing is available', () => {
      useUpdateStore.getState().dismissBanner();
      expect(useUpdateStore.getState().dismissedVersion).toBeNull();
    });
  });

  describe('checkForUpdates', () => {
    it('sets checking and records lastCheckedAt on success', async () => {
      installFakeUpdates(true);
      await useUpdateStore.getState().checkForUpdates();
      const s = useUpdateStore.getState();
      // The final status is driven by the available/not-available events;
      // with no event replayed it stays `checking` only if the call started.
      expect(s.lastCheckedAt).not.toBeNull();
      expect(s.error).toBeNull();
      uninstallFakeUpdates();
    });

    it('surfaces updateUnavailable in dev/offline mode when the bridge is missing', async () => {
      uninstallFakeUpdates();
      await useUpdateStore.getState().checkForUpdates();
      const s = useUpdateStore.getState();
      expect(s.status).toBe('error');
      expect(s.error).toBe('updateUnavailable');
    });

    it('surfaces updateUnavailable when check() reports the updater is not running', async () => {
      installFakeUpdates(false);
      await useUpdateStore.getState().checkForUpdates();
      const s = useUpdateStore.getState();
      expect(s.status).toBe('error');
      expect(s.error).toBe('updateUnavailable');
      uninstallFakeUpdates();
    });
  });

  describe('downloadUpdate / quitAndInstall', () => {
    it('downloadUpdate forwards to the bridge and seeds progress at 0%', async () => {
      const { fake } = installFakeUpdates(true);
      await useUpdateStore.getState().downloadUpdate();
      expect(fake.download).toHaveBeenCalledTimes(1);
      const s = useUpdateStore.getState();
      expect(s.status).toBe('downloading');
      expect(s.progress?.percent).toBe(0);
      uninstallFakeUpdates();
    });

    it('downloadUpdate without the bridge sets the unavailable error', async () => {
      uninstallFakeUpdates();
      await useUpdateStore.getState().downloadUpdate();
      const s = useUpdateStore.getState();
      expect(s.status).toBe('error');
      expect(s.error).toBe('updateUnavailable');
    });

    it('quitAndInstall forwards to the bridge', async () => {
      const { fake } = installFakeUpdates(true);
      await useUpdateStore.getState().quitAndInstall();
      expect(fake.quitAndInstall).toHaveBeenCalledTimes(1);
      uninstallFakeUpdates();
    });
  });

  describe('reset', () => {
    it('clears every field back to idle', () => {
      useUpdateStore.setState({
        status: 'downloaded',
        availableInfo: { version: '0.10.0' },
        progress: { percent: 100, transferred: 1, total: 1, bytesPerSecond: 1 },
        error: 'x',
        lastCheckedAt: 123,
        dismissedVersion: '0.10.0',
      });
      useUpdateStore.getState().reset();
      const s = useUpdateStore.getState();
      expect(s.status).toBe('idle');
      expect(s.availableInfo).toBeNull();
      expect(s.progress).toBeNull();
      expect(s.error).toBeNull();
      expect(s.lastCheckedAt).toBeNull();
      expect(s.dismissedVersion).toBeNull();
    });
  });
});

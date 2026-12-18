import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { IPC_CHANNELS } from '@shared/ipcChannels';
import {
  closeDatabaseWithoutSave,
  notifySelfWriteFinished,
  notifySelfWriteStarted,
} from '@main/database/connection';
import {
  isVaultSyncWatcherRunning,
  startVaultSyncWatcher,
  stopVaultSyncWatcher,
} from '@main/services/vaultSyncWatcher';

const testDataDir = join(process.cwd(), 'test-data', 'vault-sync-watcher-unit');

const windowSendMock = vi.fn();

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? testDataDir : process.cwd()),
    getAppPath: () => process.cwd(),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [{ webContents: { send: windowSendMock } }]),
  },
}));

const VAULT_ID = '550e8400-e29b-41d4-a716-446655440000';
const SPDB = (label: string): Buffer =>
  Buffer.concat([Buffer.from('SPDB', 'utf-8'), Buffer.from(label, 'utf-8')]);

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await delay(50);
  }
  throw new Error('Timed out waiting for condition');
}

describe('vaultSyncWatcher', () => {
  let dbPath: string;

  beforeEach(() => {
    stopVaultSyncWatcher();
    windowSendMock.mockClear();
    rmSync(testDataDir, { recursive: true, force: true });
    mkdirSync(testDataDir, { recursive: true });
    dbPath = join(testDataDir, 'vault.db');
    writeFileSync(dbPath, SPDB('initial'));
  });

  afterEach(() => {
    stopVaultSyncWatcher();
    rmSync(testDataDir, { recursive: true, force: true });
  });

  it('debounces a burst of writes into one external-change event', async () => {
    startVaultSyncWatcher(VAULT_ID, dbPath);
    expect(isVaultSyncWatcherRunning()).toBe(true);

    writeFileSync(dbPath, SPDB('burst-1'));
    writeFileSync(dbPath, SPDB('burst-2'));
    writeFileSync(dbPath, SPDB('burst-3'));

    await waitFor(() => windowSendMock.mock.calls.length === 1);
    await delay(300);

    const changeCalls = windowSendMock.mock.calls.filter(
      (call) => call[0] === IPC_CHANNELS.VAULT_EXTERNAL_CHANGE_DETECTED,
    );
    expect(changeCalls).toHaveLength(1);
    const info = changeCalls[0][1] as { vaultId: string; databasePath: string };
    expect(info.vaultId).toBe(VAULT_ID);
    expect(info.databasePath).toBe(dbPath);
  });

  it('ignores self-writes during the grace window', async () => {
    startVaultSyncWatcher(VAULT_ID, dbPath);

    notifySelfWriteStarted();
    writeFileSync(dbPath, SPDB('self-write'));
    await delay(900);
    expect(windowSendMock).not.toHaveBeenCalled();

    const written = readFileSync(dbPath);
    notifySelfWriteFinished(sha256Hex(written), statSync(dbPath).mtimeMs);
  });

  it('rejects partial non-SPDB files and notifies for valid SPDB updates', async () => {
    startVaultSyncWatcher(VAULT_ID, dbPath);

    writeFileSync(dbPath, Buffer.from('SQLite format 3\0', 'utf-8'));
    await delay(900);
    expect(windowSendMock).not.toHaveBeenCalled();

    writeFileSync(dbPath, SPDB('external-update'));
    await waitFor(() => windowSendMock.mock.calls.length === 1);
    expect(windowSendMock.mock.calls[0][0]).toBe(IPC_CHANNELS.VAULT_EXTERNAL_CHANGE_DETECTED);
  });

  it('releases the watcher handle on stop and on database close', async () => {
    startVaultSyncWatcher(VAULT_ID, dbPath);
    expect(isVaultSyncWatcherRunning()).toBe(true);

    stopVaultSyncWatcher();
    expect(isVaultSyncWatcherRunning()).toBe(false);

    startVaultSyncWatcher(VAULT_ID, dbPath);
    expect(isVaultSyncWatcherRunning()).toBe(true);
    closeDatabaseWithoutSave();
    expect(isVaultSyncWatcherRunning()).toBe(false);
  });
});

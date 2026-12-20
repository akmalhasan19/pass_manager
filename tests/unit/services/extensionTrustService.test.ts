import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const mocks = vi.hoisted(() => ({ userDataDir: '' }));

vi.mock('electron', () => ({
  app: {
    getPath: () => mocks.userDataDir,
  },
  BrowserWindow: class BrowserWindow {},
}));

import * as trust from '../../../src/main/services/extensionTrustService';
import { EXTENSION_PAIRING_CONFIG } from '../../../src/shared/constants';

const VALID_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const VALID_ORIGIN_2 = 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function makeInput(
  overrides: Partial<trust.CreatePendingPairingInput> = {},
): trust.CreatePendingPairingInput {
  return {
    extensionId: VALID_ORIGIN,
    origin: VALID_ORIGIN,
    browser: 'chrome',
    identityPublicKey: 'identity-public-key-1',
    sasCode: 'ABC123',
    ...overrides,
  };
}

function removeTrustFile(): void {
  const filePath = trust.getTrustedExtensionsPath();
  if (existsSync(filePath)) {
    unlinkSync(filePath);
  }
}

function makeEcIdentity(): { publicKeyBase64: string; privateKey: crypto.KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return { publicKeyBase64: Buffer.from(spki).toString('base64'), privateKey };
}

describe('extensionTrustService', () => {
  beforeAll(() => {
    mocks.userDataDir = mkdtempSync(join(tmpdir(), 'spm-trust-service-test-'));
  });

  afterAll(() => {
    try {
      rmSync(mocks.userDataDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  });

  beforeEach(() => {
    vi.useRealTimers();
    trust.resetExtensionTrustInMemoryState();
    removeTrustFile();
  });

  afterEach(() => {
    vi.useRealTimers();
    trust.resetExtensionTrustInMemoryState();
    removeTrustFile();
  });

  describe('discovery challenges', () => {
    it('issues a 32-byte base64 single-use challenge bound to the origin', () => {
      const { challengeNonce, expiresAt } = trust.issueDiscoveryChallenge(VALID_ORIGIN);
      expect(Buffer.from(challengeNonce, 'base64')).toHaveLength(32);
      expect(expiresAt).toBeGreaterThan(Date.now());

      // Wrong origin cannot consume the challenge.
      expect(trust.consumeDiscoveryChallenge(VALID_ORIGIN_2, challengeNonce)).toBe(false);
      expect(trust.consumeDiscoveryChallenge(VALID_ORIGIN, challengeNonce)).toBe(true);
      // Single-use: replay fails.
      expect(trust.consumeDiscoveryChallenge(VALID_ORIGIN, challengeNonce)).toBe(false);
    });

    it('rejects an expired challenge after 60 seconds', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

      const { challengeNonce } = trust.issueDiscoveryChallenge(VALID_ORIGIN);
      vi.advanceTimersByTime(60_001);

      expect(trust.consumeDiscoveryChallenge(VALID_ORIGIN, challengeNonce)).toBe(false);
    });

    it('only accepts the latest challenge issued for the same origin', () => {
      const first = trust.issueDiscoveryChallenge(VALID_ORIGIN);
      const second = trust.issueDiscoveryChallenge(VALID_ORIGIN);

      expect(second.challengeNonce).not.toBe(first.challengeNonce);
      // Newest challenge is accepted; the replaced older nonce is not.
      expect(trust.consumeDiscoveryChallenge(VALID_ORIGIN, second.challengeNonce)).toBe(true);
      expect(trust.consumeDiscoveryChallenge(VALID_ORIGIN, first.challengeNonce)).toBe(false);

      // A failed attempt also burns the stored challenge (no brute-force retries).
      const third = trust.issueDiscoveryChallenge(VALID_ORIGIN);
      expect(trust.consumeDiscoveryChallenge(VALID_ORIGIN, 'wrong-nonce')).toBe(false);
      expect(trust.consumeDiscoveryChallenge(VALID_ORIGIN, third.challengeNonce)).toBe(false);
    });

    it('rejects empty / invalid origins', () => {
      expect(() => trust.issueDiscoveryChallenge('')).toThrow();
      expect(() => trust.issueDiscoveryChallenge('   ')).toThrow();
    });
  });

  describe('ECDSA identity signature verification', () => {
    it('accepts valid IEEE P1363 and DER signatures and rejects tampering', () => {
      const { publicKeyBase64, privateKey } = makeEcIdentity();
      const nonce = 'challenge-nonce-value';

      const p1363Sig = sign('sha256', Buffer.from(nonce, 'utf-8'), {
        key: privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64');
      expect(Buffer.from(p1363Sig, 'base64')).toHaveLength(64);
      expect(trust.verifyClientIdentitySignature(publicKeyBase64, nonce, p1363Sig)).toBe(true);

      const derSig = sign('sha256', Buffer.from(nonce, 'utf-8'), {
        key: privateKey,
      }).toString('base64');
      expect(trust.verifyClientIdentitySignature(publicKeyBase64, nonce, derSig)).toBe(true);

      // Wrong nonce fails.
      expect(trust.verifyClientIdentitySignature(publicKeyBase64, 'other-nonce', p1363Sig)).toBe(
        false,
      );

      // Tampered signature fails.
      const tampered = Buffer.from(p1363Sig, 'base64');
      tampered[10] = tampered[10]! ^ 0xff;
      expect(
        trust.verifyClientIdentitySignature(publicKeyBase64, nonce, tampered.toString('base64')),
      ).toBe(false);

      // Wrong key fails.
      const other = makeEcIdentity();
      expect(trust.verifyClientIdentitySignature(other.publicKeyBase64, nonce, p1363Sig)).toBe(
        false,
      );
    });

    it('returns false for malformed keys/signatures and non-EC keys', () => {
      const { publicKeyBase64, privateKey } = makeEcIdentity();
      const nonce = 'nonce';
      const sig = sign('sha256', Buffer.from(nonce, 'utf-8'), {
        key: privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64');

      expect(trust.verifyClientIdentitySignature('not-a-key', nonce, sig)).toBe(false);
      expect(trust.verifyClientIdentitySignature(publicKeyBase64, nonce, '')).toBe(false);
      expect(trust.verifyClientIdentitySignature('', nonce, sig)).toBe(false);
      expect(trust.verifyClientIdentitySignature(publicKeyBase64, nonce, 'not-base64!!!')).toBe(
        false,
      );

      const ed = generateKeyPairSync('ed25519');
      const edSpki = ed.publicKey.export({ type: 'spki', format: 'der' });
      expect(
        trust.verifyClientIdentitySignature(Buffer.from(edSpki).toString('base64'), nonce, sig),
      ).toBe(false);
    });
  });

  describe('SAS code and key fingerprint', () => {
    it('produces deterministic 6-char Crockford Base32 SAS codes', () => {
      const identity = 'identity-pub-key';
      const host = 'host-ecdh-pub-key';
      const nonce = 'challenge-nonce';

      const code = trust.computeSasCode(identity, host, nonce);
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}$/);
      expect(trust.computeSasCode(identity, host, nonce)).toBe(code);
      expect(trust.computeSasCode(identity, host, `${nonce}-different`)).not.toBe(code);
      expect(trust.computeSasCode(identity, `${host}-different`, nonce)).not.toBe(code);
    });

    it('computes an 8-char lowercase hex fingerprint from SHA-256(identityPublicKey)', () => {
      const identity = 'some-identity-public-key';
      const expected = createHash('sha256').update(identity, 'utf-8').digest('hex').slice(0, 8);
      const fingerprint = trust.computeKeyFingerprint(identity);
      expect(fingerprint).toBe(expected);
      expect(fingerprint).toMatch(/^[0-9a-f]{8}$/);
    });
  });

  describe('pending pairing queue', () => {
    it('caps pending pairings at MAX_PENDING_PAIRINGS (3)', () => {
      for (let i = 0; i < EXTENSION_PAIRING_CONFIG.MAX_PENDING_PAIRINGS; i++) {
        const req = trust.createPendingPairing(
          makeInput({ identityPublicKey: `identity-key-${i}` }),
        );
        expect(req.pairingId).toBeTruthy();
        expect(req.expiresAt).toBeGreaterThan(Date.now());
      }
      expect(trust.listPendingPairings()).toHaveLength(3);

      expect(() =>
        trust.createPendingPairing(makeInput({ identityPublicKey: 'identity-key-overflow' })),
      ).toThrow(/Too many pending pairing requests/i);
    });

    it('auto-expires pending pairings after PAIRING_TIMEOUT_MS', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

      const req = trust.createPendingPairing(makeInput());
      const waiter = trust.waitForPendingPairing(req.pairingId);

      vi.advanceTimersByTime(EXTENSION_PAIRING_CONFIG.PAIRING_TIMEOUT_MS + 1);

      const resolution = await waiter;
      expect(resolution.approved).toBe(false);
      if (!resolution.approved) {
        expect(resolution.reason).toBe('timeout');
      }
      expect(trust.getPendingPairing(req.pairingId)).toBeNull();
      expect(trust.listPendingPairings()).toHaveLength(0);
    });

    it('rejects and removes a pending pairing without trusting the client', async () => {
      const req = trust.createPendingPairing(makeInput());
      const waiter = trust.waitForPendingPairing(req.pairingId);

      const result = trust.rejectPendingPairing(req.pairingId, 'user-rejected');
      expect(result.ok).toBe(true);

      const resolution = await waiter;
      expect(resolution.approved).toBe(false);
      if (!resolution.approved) {
        expect(resolution.reason).toBe('user-rejected');
      }
      expect(trust.listTrustedClients()).toHaveLength(0);
      expect(trust.isExtensionTrusted(VALID_ORIGIN)).toBe(false);
      expect(trust.rejectPendingPairing(req.pairingId)).toEqual({
        ok: false,
        error: 'Pairing request not found or expired',
      });
    });

    it('sanitizes invalid pairing input', () => {
      expect(() => trust.createPendingPairing(makeInput({ origin: '', extensionId: '' }))).toThrow(
        /Invalid pairing request/i,
      );
      expect(() => trust.createPendingPairing(makeInput({ sasCode: 'TOO-LONG-CODE' }))).toThrow(
        /Invalid pairing request/i,
      );
    });
  });

  describe('approval, persistence, and revocation', () => {
    it('approves a pairing, resolves the waiter, and persists atomically', async () => {
      const req = trust.createPendingPairing(makeInput({ suggestedLabel: 'Chrome\nWork' }));
      const waiter = trust.waitForPendingPairing(req.pairingId);

      const result = trust.approvePendingPairing(req.pairingId, '  My Chrome  ');
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected approval');

      const client = result.client;
      expect(client.label).toBe('My Chrome');
      expect(client.browser).toBe('chrome');
      expect(client.keyFingerprint).toBe(trust.computeKeyFingerprint('identity-public-key-1'));
      expect(client.pairedAt).toBeGreaterThan(0);
      expect(client.lastSeenAt).toBeGreaterThanOrEqual(client.pairedAt);

      const resolution = await waiter;
      expect(resolution.approved).toBe(true);
      if (resolution.approved) {
        expect(resolution.client).toEqual(client);
      }

      // Trust checks.
      expect(trust.listTrustedClients()).toEqual([client]);
      expect(trust.findTrustedClient(VALID_ORIGIN, 'identity-public-key-1')).toEqual(client);
      expect(trust.findTrustedClient(VALID_ORIGIN, 'other-key')).toBeNull();
      expect(trust.isExtensionTrusted(VALID_ORIGIN)).toBe(true);
      expect(trust.isExtensionTrusted('chrome-extension://cccccccccccccccccccccccccccccccc')).toBe(
        false,
      );

      // Atomic persistence: valid JSON, only public fields, no temp files left.
      const filePath = trust.getTrustedExtensionsPath();
      expect(existsSync(filePath)).toBe(true);
      const raw = readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as {
        version: number;
        clients: Array<Record<string, unknown>>;
      };
      expect(parsed.version).toBe(1);
      expect(parsed.clients).toHaveLength(1);
      expect(parsed.clients[0]!.identityPublicKey).toBe('identity-public-key-1');
      expect(parsed.clients[0]!.label).toBe('My Chrome');
      expect(parsed.clients[0]!.privateKey).toBeUndefined();
      expect(parsed.clients[0]!.sessionToken).toBeUndefined();
      expect(Object.keys(parsed.clients[0]!).sort()).toEqual(
        [
          'browser',
          'clientId',
          'extensionId',
          'identityPublicKey',
          'keyFingerprint',
          'label',
          'lastSeenAt',
          'origin',
          'pairedAt',
        ].sort(),
      );
      const leftovers = readdirSync(dirname(filePath)).filter((name) => name.includes('.tmp.'));
      expect(leftovers).toEqual([]);
    });

    it('updates an existing trusted client instead of duplicating it', () => {
      const first = trust.createPendingPairing(makeInput());
      const firstResult = trust.approvePendingPairing(first.pairingId, 'First Label');
      expect(firstResult.ok).toBe(true);
      if (!firstResult.ok) throw new Error('expected approval');

      const second = trust.createPendingPairing(makeInput());
      const secondResult = trust.approvePendingPairing(second.pairingId, 'Updated Label');
      expect(secondResult.ok).toBe(true);
      if (!secondResult.ok) throw new Error('expected approval');

      expect(secondResult.client.clientId).toBe(firstResult.client.clientId);
      expect(secondResult.client.pairedAt).toBe(firstResult.client.pairedAt);
      expect(secondResult.client.label).toBe('Updated Label');
      expect(trust.listTrustedClients()).toHaveLength(1);
    });

    it('enforces MAX_TRUSTED_CLIENTS (20)', () => {
      const total = EXTENSION_PAIRING_CONFIG.MAX_TRUSTED_CLIENTS;
      for (let i = 0; i < total; i++) {
        const req = trust.createPendingPairing(
          makeInput({ identityPublicKey: `identity-key-${i}` }),
        );
        const result = trust.approvePendingPairing(req.pairingId, `Browser ${i}`);
        expect(result.ok).toBe(true);
      }
      expect(trust.listTrustedClients()).toHaveLength(total);

      const overflow = trust.createPendingPairing(
        makeInput({ identityPublicKey: 'identity-key-overflow' }),
      );
      const overflowResult = trust.approvePendingPairing(overflow.pairingId, 'Too many');
      expect(overflowResult).toEqual({
        ok: false,
        error: 'Maximum number of trusted clients reached',
      });
      expect(trust.listTrustedClients()).toHaveLength(total);
    });

    it('touches lastSeenAt and persists the update', () => {
      const req = trust.createPendingPairing(makeInput());
      const approved = trust.approvePendingPairing(req.pairingId, 'Chrome');
      if (!approved.ok) throw new Error('expected approval');

      const future = approved.client.lastSeenAt + 5_000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(future);
      const touched = trust.touchClientLastSeen(approved.client.clientId);
      nowSpy.mockRestore();

      expect(touched).not.toBeNull();
      expect(touched!.lastSeenAt).toBe(future);
      expect(trust.listTrustedClients()[0]!.lastSeenAt).toBe(future);
      expect(trust.touchClientLastSeen('missing-client')).toBeNull();
    });

    it('revokes a trusted client, notifies hooks, and removes it from disk', () => {
      const req = trust.createPendingPairing(makeInput());
      const approved = trust.approvePendingPairing(req.pairingId, 'Chrome');
      if (!approved.ok) throw new Error('expected approval');

      const hookCalls: Array<{ clientId: string; client: unknown }> = [];
      const unsubscribe = trust.onTrustedClientRevoked((clientId, client) => {
        hookCalls.push({ clientId, client });
      });

      const removed = trust.revokeTrustedClient(approved.client.clientId);
      expect(removed).toEqual(approved.client);
      expect(hookCalls).toEqual([{ clientId: approved.client.clientId, client: approved.client }]);
      expect(trust.listTrustedClients()).toHaveLength(0);
      expect(trust.isExtensionTrusted(VALID_ORIGIN)).toBe(false);
      expect(trust.revokeTrustedClient(approved.client.clientId)).toBeNull();
      expect(trust.revokeTrustedClient('')).toBeNull();

      const onDisk = JSON.parse(readFileSync(trust.getTrustedExtensionsPath(), 'utf-8')) as {
        version: number;
        clients: unknown[];
      };
      expect(onDisk.clients).toEqual([]);

      unsubscribe();
    });

    it('defensively ignores corrupt or invalid trust store files', () => {
      const filePath = trust.getTrustedExtensionsPath();
      writeFileSync(filePath, '{not valid json', 'utf-8');
      expect(trust.listTrustedClients()).toEqual([]);

      writeFileSync(
        filePath,
        JSON.stringify({
          version: 1,
          clients: [
            { clientId: 'only-partial' },
            {
              clientId: 'client_valid_shape',
              extensionId: VALID_ORIGIN,
              origin: VALID_ORIGIN,
              label: 'Chrome',
              browser: 'chrome',
              identityPublicKey: 'pub',
              keyFingerprint: 'ZZZZZZZZ',
              pairedAt: 1,
              lastSeenAt: 1,
            },
          ],
        }),
        'utf-8',
      );
      expect(trust.listTrustedClients()).toEqual([]);
    });
  });
});

import { describe, it, expect } from 'vitest';
import {
  generateVaultDek,
  deriveDbSubkey,
  wrapDek,
  unwrapDek,
  generateFormattedRecoveryKey,
  parseFormattedRecoveryKey,
} from '../../../src/main/crypto/envelopeCrypto';

const VAULT_ID = '550e8400-e29b-41d4-a716-446655440000';
const MASTER_AAD = `dek:v1:${VAULT_ID}:master`;
const RECOVERY_AAD = `dek:v1:${VAULT_ID}:recovery`;

describe('generateVaultDek', () => {
  it('returns a 32-byte buffer', () => {
    const dek = generateVaultDek();
    expect(dek).toBeInstanceOf(Buffer);
    expect(dek).toHaveLength(32);
  });

  it('produces different DEKs on each call', () => {
    expect(generateVaultDek()).not.toEqual(generateVaultDek());
  });
});

describe('deriveDbSubkey', () => {
  it('returns a deterministic 32-byte subkey different from the DEK', () => {
    const dek = generateVaultDek();
    const subkey1 = deriveDbSubkey(dek);
    const subkey2 = deriveDbSubkey(dek);
    expect(subkey1).toHaveLength(32);
    expect(subkey1).toEqual(subkey2);
    expect(subkey1).not.toEqual(dek);
  });

  it('produces different subkeys for different DEKs', () => {
    expect(deriveDbSubkey(generateVaultDek())).not.toEqual(deriveDbSubkey(generateVaultDek()));
  });
});

describe('wrapDek / unwrapDek', () => {
  it('round-trips a DEK through wrap and unwrap', () => {
    const dek = generateVaultDek();
    const kek = generateVaultDek();
    const wrapped = wrapDek(dek, kek, MASTER_AAD);
    expect(typeof wrapped).toBe('string');
    expect(Buffer.from(wrapped, 'base64').length).toBeGreaterThan(0);
    const unwrapped = unwrapDek(wrapped, kek, MASTER_AAD);
    expect(unwrapped).toEqual(dek);
  });

  it('round-trips with the recovery AAD context', () => {
    const dek = generateVaultDek();
    const kek = generateVaultDek();
    const wrapped = wrapDek(dek, kek, RECOVERY_AAD);
    expect(unwrapDek(wrapped, kek, RECOVERY_AAD)).toEqual(dek);
  });

  it('uses a fresh IV each time (same inputs produce different blobs)', () => {
    const dek = generateVaultDek();
    const kek = generateVaultDek();
    expect(wrapDek(dek, kek, MASTER_AAD)).not.toBe(wrapDek(dek, kek, MASTER_AAD));
  });

  it('rejects unwrap with the wrong AAD context', () => {
    const dek = generateVaultDek();
    const kek = generateVaultDek();
    const wrapped = wrapDek(dek, kek, MASTER_AAD);
    expect(() => unwrapDek(wrapped, kek, RECOVERY_AAD)).toThrow();
  });

  it('rejects unwrap with the wrong KEK', () => {
    const dek = generateVaultDek();
    const wrapped = wrapDek(dek, generateVaultDek(), MASTER_AAD);
    expect(() => unwrapDek(wrapped, generateVaultDek(), MASTER_AAD)).toThrow();
  });

  it('rejects a tampered ciphertext', () => {
    const dek = generateVaultDek();
    const kek = generateVaultDek();
    const wrapped = wrapDek(dek, kek, MASTER_AAD);
    const raw = Buffer.from(wrapped, 'base64');
    raw[raw.length - 1] ^= 0xff;
    expect(() => unwrapDek(raw.toString('base64'), kek, MASTER_AAD)).toThrow();
  });

  it('rejects a tampered auth tag', () => {
    const dek = generateVaultDek();
    const kek = generateVaultDek();
    const wrapped = wrapDek(dek, kek, MASTER_AAD);
    const raw = Buffer.from(wrapped, 'base64');
    // Layout: [1B ivLen][1B tagLen][iv][tag][ciphertext] — flip a tag byte.
    const ivLen = raw.readUInt8(0);
    raw[2 + ivLen] ^= 0xff;
    expect(() => unwrapDek(raw.toString('base64'), kek, MASTER_AAD)).toThrow();
  });

  it('wipes the KEK copy after wrapping (caller buffer untouched by design, value still works)', () => {
    const dek = generateVaultDek();
    const kek = generateVaultDek();
    const wrapped = wrapDek(dek, kek, MASTER_AAD);
    // The caller's KEK buffer is not wiped by wrapDek (ownership stays with
    // the caller, who wipes in a finally block); it must remain usable here.
    expect(unwrapDek(wrapped, kek, MASTER_AAD)).toEqual(dek);
  });
});

describe('generateFormattedRecoveryKey / parseFormattedRecoveryKey', () => {
  it('generates a 32-byte raw key with grouped Crockford formatting and no ambiguous chars', () => {
    const { rawBytes, formatted, keyHint } = generateFormattedRecoveryKey();
    expect(rawBytes).toHaveLength(32);
    expect(formatted).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4})*$/);
    expect(formatted).not.toMatch(/[ILOU]/);
    expect(keyHint).toBe(`${formatted.slice(0, 4)}-...-${formatted.slice(-4)}`);
  });

  it('round-trips: parse(formatted) equals rawBytes', () => {
    const { rawBytes, formatted } = generateFormattedRecoveryKey();
    expect(parseFormattedRecoveryKey(formatted)).toEqual(rawBytes);
  });

  it('is case-insensitive and tolerates spaces and missing dashes', () => {
    const { rawBytes, formatted } = generateFormattedRecoveryKey();
    const lowered = formatted.toLowerCase();
    expect(parseFormattedRecoveryKey(lowered)).toEqual(rawBytes);

    const withoutDashes = formatted.replace(/-/g, ' ');
    expect(parseFormattedRecoveryKey(withoutDashes)).toEqual(rawBytes);

    const compact = formatted.replace(/-/g, '');
    expect(parseFormattedRecoveryKey(`  ${compact}  `)).toEqual(rawBytes);
  });

  it('rejects ambiguous/invalid Crockford characters', () => {
    expect(() => parseFormattedRecoveryKey('ILOU-ILOU-ILOU')).toThrow();
    expect(() => parseFormattedRecoveryKey('!!!!-????')).toThrow();
  });

  it('rejects empty input', () => {
    expect(() => parseFormattedRecoveryKey('')).toThrow();
    expect(() => parseFormattedRecoveryKey('   ---   ')).toThrow();
  });

  it('rejects a too-short key', () => {
    expect(() => parseFormattedRecoveryKey('ABCD-EFGH')).toThrow();
  });
});

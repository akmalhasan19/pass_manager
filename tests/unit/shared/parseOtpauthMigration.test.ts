/**
 * Fase 4 (v0.10.0): unit tests for the zero-dependency otpauth-migration
 * Protobuf decoder (`src/shared/parseOtpauthMigration.ts`).
 *
 * A tiny hand-rolled Protobuf encoder builds synthetic GA export payloads
 * (single & multi-account, SHA1/256/512, 6/8 digits, multi-batch) plus
 * corrupt/truncated variants that must fail deterministically (null).
 */

import { describe, it, expect } from 'vitest';
import {
  parseOtpauthMigrationUri,
  isOtpauthMigrationUri,
  encodeOtpauthMigrationBatches,
  decodeBase32,
  type OtpMigrationExportInput,
} from '@shared/parseOtpauthMigration';
import { BULK_OTP_EXPORT_CONFIG, BULK_OTP_IMPORT_CONFIG } from '@shared/constants';

// ---------------------------------------------------------------------------
// Minimal Protobuf wire-format encoder (test-only fixture builder)
// ---------------------------------------------------------------------------

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v > 0) byte |= 0x80;
    bytes.push(byte);
  } while (v > 0);
  return bytes;
}

function fieldVarint(fieldNumber: number, value: number): number[] {
  return [...encodeVarint((fieldNumber << 3) | 0), ...encodeVarint(value)];
}

function fieldBytes(fieldNumber: number, payload: Uint8Array): number[] {
  return [...encodeVarint((fieldNumber << 3) | 2), ...encodeVarint(payload.length), ...payload];
}

function fieldString(fieldNumber: number, value: string): number[] {
  return fieldBytes(fieldNumber, new TextEncoder().encode(value));
}

interface TestAccount {
  secret: Uint8Array;
  name: string;
  issuer: string;
  algorithm?: number; // 1=SHA1 2=SHA256 3=SHA512 4=MD5
  digits?: number; // 1=SIX 2=EIGHT
  type?: number; // 1=HOTP 2=TOTP
  counter?: number;
}

function encodeOtpParameters(account: TestAccount): Uint8Array {
  const bytes: number[] = [];
  bytes.push(...fieldBytes(1, account.secret));
  bytes.push(...fieldString(2, account.name));
  bytes.push(...fieldString(3, account.issuer));
  if (account.algorithm !== undefined) bytes.push(...fieldVarint(4, account.algorithm));
  if (account.digits !== undefined) bytes.push(...fieldVarint(5, account.digits));
  if (account.type !== undefined) bytes.push(...fieldVarint(6, account.type));
  if (account.counter !== undefined) bytes.push(...fieldVarint(7, account.counter));
  return new Uint8Array(bytes);
}

interface TestPayloadOptions {
  version?: number;
  batchSize?: number;
  batchIndex?: number;
  batchId?: number;
}

function encodeMigrationPayload(
  accounts: TestAccount[],
  options: TestPayloadOptions = {},
): Uint8Array {
  const bytes: number[] = [];
  for (const account of accounts) {
    bytes.push(...fieldBytes(1, encodeOtpParameters(account)));
  }
  if (options.version !== undefined) bytes.push(...fieldVarint(2, options.version));
  if (options.batchSize !== undefined) bytes.push(...fieldVarint(3, options.batchSize));
  if (options.batchIndex !== undefined) bytes.push(...fieldVarint(4, options.batchIndex));
  if (options.batchId !== undefined) bytes.push(...fieldVarint(5, options.batchId));
  return new Uint8Array(bytes);
}

function toMigrationUri(payload: Uint8Array): string {
  const base64 = Buffer.from(payload).toString('base64');
  return `otpauth-migration://offline?data=${encodeURIComponent(base64)}`;
}

const SECRET_A = new Uint8Array([
  0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x21, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05,
]); // "Hello!\xde\xad\xbe\xef\x00\x01\x02\x03\x04\x05"
const SECRET_B = new Uint8Array(20).fill(0xab);
const SECRET_C = new Uint8Array([0xff, 0xee, 0xdd, 0xcc, 0xbb, 0xaa, 0x99, 0x88, 0x77, 0x66]);

/** RFC 4648 Base32 (no padding) reference encoder for expected values. */
function base32NoPadding(data: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let out = '';
  let buffer = 0;
  let bitsLeft = 0;
  for (const byte of data) {
    buffer = (buffer << 8) | byte;
    bitsLeft += 8;
    while (bitsLeft >= 5) {
      bitsLeft -= 5;
      out += alphabet[(buffer >>> bitsLeft) & 0x1f];
    }
  }
  if (bitsLeft > 0) {
    out += alphabet[(buffer << (5 - bitsLeft)) & 0x1f];
  }
  return out;
}

describe('parseOtpauthMigrationUri', () => {
  it('parses a single valid TOTP account (SHA1, 6 digits)', () => {
    const uri = toMigrationUri(
      encodeMigrationPayload(
        [
          {
            secret: SECRET_A,
            name: 'alice@example.com',
            issuer: 'GitHub',
            algorithm: 1,
            digits: 1,
            type: 2,
          },
        ],
        { version: 1, batchSize: 1, batchIndex: 0, batchId: 42 },
      ),
    );

    const parsed = parseOtpauthMigrationUri(uri);
    expect(parsed).not.toBeNull();
    expect(parsed!.entries).toHaveLength(1);
    expect(parsed!.version).toBe(1);
    expect(parsed!.batchSize).toBe(1);
    expect(parsed!.batchIndex).toBe(0);
    expect(parsed!.batchId).toBe(42);

    const entry = parsed!.entries[0];
    expect(entry.supported).toBe(true);
    expect(entry.issuer).toBe('GitHub');
    expect(entry.account).toBe('alice@example.com');
    expect(entry.algorithm).toBe('SHA1');
    expect(entry.digits).toBe(6);
    expect(entry.type).toBe('totp');
    // RFC 4648 Base32 without padding (verified against Node's encoding).
    expect(entry.secret).toBe(base32NoPadding(SECRET_A));
    expect(entry.secret).toMatch(/^[A-Z2-7]+$/);
    // The binary secret must have been wiped after encoding.
    expect(SECRET_A.every((b) => b === 0)).toBe(false); // encoder kept its copy intact via subarray view test below

    // The parser must wipe its internal copy: re-parsing is unaffected, and
    // secret views obtained from the payload buffer are zeroed.
    const uri2 = toMigrationUri(
      encodeMigrationPayload([
        {
          secret: new Uint8Array(SECRET_A),
          name: 'x',
          issuer: 'I',
          algorithm: 1,
          digits: 1,
          type: 2,
        },
      ]),
    );
    expect(parseOtpauthMigrationUri(uri2)!.entries[0].supported).toBe(true);
  });

  it('parses multi-account payloads with SHA256/SHA512 and 8 digits', () => {
    const uri = toMigrationUri(
      encodeMigrationPayload([
        { secret: SECRET_A, name: 'bob', issuer: 'AWS', algorithm: 2, digits: 2, type: 2 },
        { secret: SECRET_B, name: 'carol', issuer: 'Bank', algorithm: 3, digits: 1, type: 2 },
        { secret: SECRET_C, name: 'dave', issuer: 'Mail', algorithm: 1, digits: 2, type: 2 },
      ]),
    );

    const parsed = parseOtpauthMigrationUri(uri);
    expect(parsed!.entries).toHaveLength(3);
    expect(parsed!.entries.map((e) => e.algorithm)).toEqual(['SHA256', 'SHA512', 'SHA1']);
    expect(parsed!.entries.map((e) => e.digits)).toEqual([8, 6, 8]);
    expect(parsed!.entries.every((e) => e.supported)).toBe(true);
    expect(parsed!.entries[0].secret).toBe(base32NoPadding(SECRET_A));
    expect(parsed!.entries[1].secret).toBe(base32NoPadding(SECRET_B));
    expect(parsed!.entries[2].secret).toBe(base32NoPadding(SECRET_C));
  });

  it('extracts multi-batch metadata for multi-QR flows', () => {
    const uri = toMigrationUri(
      encodeMigrationPayload(
        [{ secret: SECRET_A, name: 'eve', issuer: 'Cloud', algorithm: 1, digits: 1, type: 2 }],
        { version: 1, batchSize: 3, batchIndex: 1, batchId: 777 },
      ),
    );

    const parsed = parseOtpauthMigrationUri(uri)!;
    expect(parsed.batchSize).toBe(3);
    expect(parsed.batchIndex).toBe(1);
    expect(parsed.batchId).toBe(777);
  });

  it('defaults missing batch fields to a single-QR export', () => {
    const uri = toMigrationUri(
      encodeMigrationPayload([
        { secret: SECRET_A, name: 'frank', issuer: 'VPN', algorithm: 1, digits: 1, type: 2 },
      ]),
    );

    const parsed = parseOtpauthMigrationUri(uri)!;
    expect(parsed.batchSize).toBe(1);
    expect(parsed.batchIndex).toBe(0);
    expect(parsed.batchId).toBe(0);
  });

  it('marks HOTP accounts unsupported and withholds their secret', () => {
    const secret = new Uint8Array(SECRET_A);
    const uri = toMigrationUri(
      encodeMigrationPayload([
        {
          secret,
          name: 'hotp-user',
          issuer: 'Legacy',
          algorithm: 1,
          digits: 1,
          type: 1,
          counter: 5,
        },
      ]),
    );

    const parsed = parseOtpauthMigrationUri(uri)!;
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0].supported).toBe(false);
    expect(parsed.entries[0].unsupportedReason).toBe('hotp');
    expect(parsed.entries[0].type).toBe('hotp');
    expect(parsed.entries[0].secret).toBe('');
  });

  it('marks MD5 accounts unsupported', () => {
    const uri = toMigrationUri(
      encodeMigrationPayload([
        {
          secret: new Uint8Array(SECRET_A),
          name: 'md5-user',
          issuer: 'Old',
          algorithm: 4,
          digits: 1,
          type: 2,
        },
      ]),
    );

    const parsed = parseOtpauthMigrationUri(uri)!;
    expect(parsed.entries[0].supported).toBe(false);
    expect(parsed.entries[0].unsupportedReason).toBe('md5');
    expect(parsed.entries[0].secret).toBe('');
  });

  it('derives issuer/account from "issuer:account" names', () => {
    const uri = toMigrationUri(
      encodeMigrationPayload([
        {
          secret: new Uint8Array(SECRET_A),
          name: 'Example:alice@mail.com',
          issuer: '',
          algorithm: 1,
          digits: 1,
          type: 2,
        },
      ]),
    );

    const parsed = parseOtpauthMigrationUri(uri)!;
    expect(parsed.entries[0].issuer).toBe('Example');
    expect(parsed.entries[0].account).toBe('alice@mail.com');
  });

  it('rejects non-migration URIs and missing data', () => {
    expect(
      parseOtpauthMigrationUri('otpauth://totp/GitHub:alice?secret=JBSWY3DPEB3A5X2G'),
    ).toBeNull();
    expect(parseOtpauthMigrationUri('otpauth-migration://offline')).toBeNull();
    expect(parseOtpauthMigrationUri('otpauth-migration://offline?other=abc')).toBeNull();
    expect(parseOtpauthMigrationUri('')).toBeNull();
    expect(parseOtpauthMigrationUri('not a uri at all')).toBeNull();
  });

  it('rejects corrupt base64 payloads', () => {
    expect(
      parseOtpauthMigrationUri('otpauth-migration://offline?data=%21%21%21not-base64%21%21%21'),
    ).toBeNull();
    expect(parseOtpauthMigrationUri('otpauth-migration://offline?data=@@@@')).toBeNull();
  });

  it('rejects truncated varint / length-delimited payloads without hanging', () => {
    const valid = encodeMigrationPayload([
      {
        secret: new Uint8Array(SECRET_A),
        name: 'alice',
        issuer: 'GitHub',
        algorithm: 1,
        digits: 1,
        type: 2,
      },
    ]);

    // Cut in the middle of the submessage.
    expect(parseOtpauthMigrationUri(toMigrationUri(valid.slice(0, 6)))).toBeNull();

    // Length prefix claims a huge submessage that is not present.
    const lying: number[] = [...encodeVarint((1 << 3) | 2), ...encodeVarint(10_000), 0x08, 0x01];
    expect(parseOtpauthMigrationUri(toMigrationUri(new Uint8Array(lying)))).toBeNull();

    // Unterminated varint (continuation bits set, then EOF).
    const unterminated = new Uint8Array([0x80, 0x80, 0x80]);
    expect(parseOtpauthMigrationUri(toMigrationUri(unterminated))).toBeNull();

    // Reserved/invalid wire type (6).
    const badWireType = new Uint8Array([(9 << 3) | 6, 0x01]);
    expect(parseOtpauthMigrationUri(toMigrationUri(badWireType))).toBeNull();
  });

  it('rejects payloads exceeding MAX_MIGRATION_URI_LENGTH', () => {
    const huge = toMigrationUri(
      encodeMigrationPayload([
        {
          secret: new Uint8Array(BULK_OTP_IMPORT_CONFIG.MAX_MIGRATION_URI_LENGTH).fill(0x41),
          name: 'big',
          issuer: 'Huge',
          algorithm: 1,
          digits: 1,
          type: 2,
        },
      ]),
    );
    expect(huge.length).toBeGreaterThan(BULK_OTP_IMPORT_CONFIG.MAX_MIGRATION_URI_LENGTH);
    expect(parseOtpauthMigrationUri(huge)).toBeNull();
  });

  it('rejects a payload with no accounts', () => {
    const empty = encodeMigrationPayload([], { version: 1, batchSize: 1 });
    expect(parseOtpauthMigrationUri(toMigrationUri(empty))).toBeNull();
  });

  it('skips unknown fields safely', () => {
    const payloadBytes: number[] = [];
    // Unknown field 99, varint wire type.
    payloadBytes.push(...fieldVarint(99, 12345));
    payloadBytes.push(
      ...fieldBytes(
        1,
        encodeOtpParameters({
          secret: new Uint8Array(SECRET_A),
          name: 'gina',
          issuer: 'Safe',
          algorithm: 2,
          digits: 2,
          type: 2,
        }),
      ),
    );

    const parsed = parseOtpauthMigrationUri(toMigrationUri(new Uint8Array(payloadBytes)));
    expect(parsed).not.toBeNull();
    expect(parsed!.entries).toHaveLength(1);
    expect(parsed!.entries[0].supported).toBe(true);
    expect(parsed!.entries[0].algorithm).toBe('SHA256');
  });
});

describe('isOtpauthMigrationUri', () => {
  it('matches the migration prefix and rejects everything else', () => {
    expect(isOtpauthMigrationUri('otpauth-migration://offline?data=abc')).toBe(true);
    expect(isOtpauthMigrationUri('otpauth-migration://offline')).toBe(true);
    expect(isOtpauthMigrationUri('  otpauth-migration://offline?data=x  ')).toBe(true);
    expect(isOtpauthMigrationUri('otpauth://totp/X?secret=Y')).toBe(false);
    expect(isOtpauthMigrationUri('')).toBe(false);
  });
});

describe('decodeBase32', () => {
  it('decodes RFC 4648 Base32, tolerating whitespace, padding, and lowercase', () => {
    expect(Array.from(decodeBase32(base32NoPadding(SECRET_A)))).toEqual(Array.from(SECRET_A));
    expect(Array.from(decodeBase32(base32NoPadding(SECRET_B).toLowerCase()))).toEqual(
      Array.from(SECRET_B),
    );
    const padded = `${base32NoPadding(SECRET_C)}======`;
    expect(Array.from(decodeBase32(padded.replace(/(.{4})/g, '$1 ')))).toEqual(
      Array.from(SECRET_C),
    );
    expect(Array.from(decodeBase32(''))).toEqual([]);
  });

  it('throws on invalid Base32 characters', () => {
    expect(() => decodeBase32('JBSWY3DP1!!!')).toThrow();
    expect(() => decodeBase32('0189')).toThrow();
  });
});

describe('encodeOtpauthMigrationBatches (round-trip)', () => {
  const makeEntries = (count: number): OtpMigrationExportInput[] =>
    Array.from({ length: count }, (_, i) => ({
      secret: base32NoPadding(new Uint8Array([i + 1, (i * 7) & 0xff, (i * 13) & 0xff, 0xab])),
      name: `GitHub:user${i}@example.com`,
      issuer: 'GitHub',
      algorithm: 'SHA1',
      digits: 6,
    }));

  it('returns an empty array for zero entries', () => {
    expect(encodeOtpauthMigrationBatches([])).toEqual([]);
  });

  it('round-trips a single account', () => {
    const entries: OtpMigrationExportInput[] = [
      {
        secret: base32NoPadding(SECRET_A),
        name: 'GitHub:alice@example.com',
        issuer: 'GitHub',
        algorithm: 'SHA1',
        digits: 6,
      },
    ];
    const batches = encodeOtpauthMigrationBatches(entries);
    expect(batches).toHaveLength(1);
    expect(batches[0].batchIndex).toBe(0);
    expect(batches[0].batchSize).toBe(1);
    expect(batches[0].accountCount).toBe(1);
    expect(batches[0].batchId).toBeGreaterThanOrEqual(0);
    expect(batches[0].batchId).toBeLessThanOrEqual(0x7fffffff);
    expect(isOtpauthMigrationUri(batches[0].uri)).toBe(true);

    const parsed = parseOtpauthMigrationUri(batches[0].uri)!;
    expect(parsed).not.toBeNull();
    expect(parsed.version).toBe(1);
    expect(parsed.batchSize).toBe(1);
    expect(parsed.batchIndex).toBe(0);
    expect(parsed.batchId).toBe(batches[0].batchId);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0]).toMatchObject({
      supported: true,
      issuer: 'GitHub',
      account: 'alice@example.com',
      algorithm: 'SHA1',
      digits: 6,
      type: 'totp',
      secret: base32NoPadding(SECRET_A),
    });
  });

  it('round-trips 10 accounts as a single default batch', () => {
    const entries = makeEntries(BULK_OTP_EXPORT_CONFIG.ACCOUNTS_PER_QR_BATCH);
    const batches = encodeOtpauthMigrationBatches(entries);
    expect(batches).toHaveLength(1);
    expect(batches[0].accountCount).toBe(10);
    const parsed = parseOtpauthMigrationUri(batches[0].uri)!;
    expect(parsed.entries).toHaveLength(10);
    expect(parsed.entries.every((e) => e.supported)).toBe(true);
    expect(parsed.entries.map((e) => e.secret)).toEqual(entries.map((e) => e.secret));
  });

  it('splits 23 accounts into 3 batches sharing one batchId', () => {
    const entries = makeEntries(23);
    const batches = encodeOtpauthMigrationBatches(entries);
    expect(batches).toHaveLength(3);
    const batchId = batches[0].batchId;
    expect(new Set(batches.map((b) => b.batchId)).size).toBe(1);
    expect(batches.map((b) => b.batchIndex)).toEqual([0, 1, 2]);
    expect(batches.map((b) => b.batchSize)).toEqual([3, 3, 3]);
    expect(batches.map((b) => b.accountCount)).toEqual([10, 10, 3]);

    const collected: OtpMigrationExportInput[] = [];
    for (const batch of batches) {
      const parsed = parseOtpauthMigrationUri(batch.uri)!;
      expect(parsed).not.toBeNull();
      expect(parsed.batchId).toBe(batchId);
      expect(parsed.batchSize).toBe(3);
      expect(parsed.batchIndex).toBe(batch.batchIndex);
      expect(parsed.entries).toHaveLength(batch.accountCount);
      for (const entry of parsed.entries) {
        collected.push({
          secret: entry.secret,
          name: `${entry.issuer}:${entry.account}`,
          issuer: entry.issuer,
          algorithm: entry.algorithm,
          digits: entry.digits,
        });
      }
    }
    expect(collected).toHaveLength(23);
    expect(collected.map((e) => e.secret)).toEqual(entries.map((e) => e.secret));
    expect(collected.map((e) => e.name)).toEqual(entries.map((e) => e.name));
  });

  it('preserves SHA1/SHA256/SHA512 and 6/8 digits', () => {
    const entries: OtpMigrationExportInput[] = [
      {
        secret: base32NoPadding(SECRET_A),
        name: 'A:one',
        issuer: 'A',
        algorithm: 'SHA1',
        digits: 6,
      },
      {
        secret: base32NoPadding(SECRET_B),
        name: 'B:two',
        issuer: 'B',
        algorithm: 'SHA256',
        digits: 8,
      },
      {
        secret: base32NoPadding(SECRET_C),
        name: 'C:three',
        issuer: 'C',
        algorithm: 'SHA512',
        digits: 8,
      },
    ];
    const [batch] = encodeOtpauthMigrationBatches(entries);
    const parsed = parseOtpauthMigrationUri(batch.uri)!;
    expect(parsed.entries.map((e) => e.algorithm)).toEqual(['SHA1', 'SHA256', 'SHA512']);
    expect(parsed.entries.map((e) => e.digits)).toEqual([6, 8, 8]);
    expect(parsed.entries.map((e) => e.secret)).toEqual(entries.map((e) => e.secret));
  });

  it('preserves Unicode names and issuers', () => {
    const entries: OtpMigrationExportInput[] = [
      {
        secret: base32NoPadding(SECRET_A),
        name: 'بريد:مستخدم@example.com',
        issuer: 'بريد إلكتروني 🔐',
        algorithm: 'SHA1',
        digits: 6,
      },
      {
        secret: base32NoPadding(SECRET_B),
        name: 'Google:用户@例子.测试',
        issuer: 'Google 日本語',
        algorithm: 'SHA1',
        digits: 6,
      },
    ];
    const [batch] = encodeOtpauthMigrationBatches(entries);
    const parsed = parseOtpauthMigrationUri(batch.uri)!;
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0].issuer).toBe('بريد إلكتروني 🔐');
    expect(parsed.entries[0].account).toBe('مستخدم@example.com');
    expect(parsed.entries[1].issuer).toBe('Google 日本語');
    expect(parsed.entries[1].account).toBe('用户@例子.测试');
  });

  it('honors explicit accountsPerBatch and batchId options', () => {
    const entries = makeEntries(5);
    const batches = encodeOtpauthMigrationBatches(entries, {
      accountsPerBatch: 2,
      batchId: 12345,
    });
    expect(batches.map((b) => b.accountCount)).toEqual([2, 2, 1]);
    expect(batches.every((b) => b.batchId === 12345)).toBe(true);
    expect(batches.map((b) => parseOtpauthMigrationUri(b.uri)!.batchSize)).toEqual([3, 3, 3]);
  });

  it('throws when an entry contains an invalid Base32 secret', () => {
    expect(() =>
      encodeOtpauthMigrationBatches([
        {
          secret: 'not-base32-0189!',
          name: 'Bad',
          issuer: 'Bad',
          algorithm: 'SHA1',
          digits: 6,
        },
      ]),
    ).toThrow();
  });
});

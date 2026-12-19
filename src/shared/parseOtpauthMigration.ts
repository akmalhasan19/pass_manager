import { BULK_OTP_IMPORT_CONFIG } from './constants';

/**
 * Zero-dependency decoder for Google Authenticator `otpauth-migration://`
 * batch-export URIs (v0.10.0 Fase 4).
 *
 * SECURITY:
 * - The decoded binary secret buffer is wiped (`fill(0)`) immediately after
 *   Base32 encoding. Only the Base32 string leaves this module.
 * - Every varint / length-delimited read is bounds-checked against the
 *   backing buffer; corrupt or truncated payloads fail deterministically
 *   (return `null`) instead of looping or reading out of bounds.
 * - The full URI is logged nowhere, and callers must not persist `secret`.
 */

export type MigrationAccountType = 'totp' | 'hotp';
export type MigrationUnsupportedReason = 'hotp' | 'md5' | 'empty-secret';

export interface ParsedMigrationAccount {
  /** Full `name` field from the payload (usually the account name). */
  name: string;
  issuer: string;
  /** Account identifier derived from `name` (part after `issuer:` if present). */
  account: string;
  /** RFC 4648 Base32 secret, uppercase, without padding. Empty when unsupported. */
  secret: string;
  algorithm: 'SHA1' | 'SHA256' | 'SHA512';
  digits: 6 | 8;
  type: MigrationAccountType;
  supported: boolean;
  unsupportedReason?: MigrationUnsupportedReason;
}

export interface ParsedOtpauthMigration {
  version: number;
  batchSize: number;
  batchIndex: number;
  batchId: number;
  entries: ParsedMigrationAccount[];
}

const MIGRATION_PREFIX = 'otpauth-migration://offline';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

class MigrationParseError extends Error {}

/** Bounds-checked cursor over a Protobuf wire-format buffer. */
class ProtobufReader {
  private pos = 0;

  constructor(private readonly buf: Uint8Array) {}

  get remaining(): number {
    return this.buf.length - this.pos;
  }

  readVarint(): number {
    let result = 0;
    let shift = 0;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.buf.length) {
        throw new MigrationParseError('Truncated varint');
      }
      const byte = this.buf[this.pos++];
      // Low 32 bits only: counter/batch fields never need full int64 precision,
      // and this keeps the arithmetic safely inside JS number range.
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result >>> 0;
      }
      shift += 7;
      if (shift >= 35) {
        throw new MigrationParseError('Varint too long');
      }
    }
    throw new MigrationParseError('Varint too long');
  }

  /** Returns a view into the backing buffer (callers wipe secret views). */
  readLengthDelimited(): Uint8Array {
    const len = this.readVarint();
    if (len > this.remaining) {
      throw new MigrationParseError('Length-delimited field exceeds buffer');
    }
    const start = this.pos;
    this.pos += len;
    return this.buf.subarray(start, start + len);
  }

  skipField(wireType: number): void {
    switch (wireType) {
      case 0: // varint
        this.readVarint();
        return;
      case 1: // 64-bit
        if (this.remaining < 8) throw new MigrationParseError('Truncated 64-bit field');
        this.pos += 8;
        return;
      case 2: // length-delimited
        this.readLengthDelimited();
        return;
      case 5: // 32-bit
        if (this.remaining < 4) throw new MigrationParseError('Truncated 32-bit field');
        this.pos += 4;
        return;
      default:
        throw new MigrationParseError('Unsupported wire type');
    }
  }
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new MigrationParseError('Invalid UTF-8 string field');
  }
}

/** RFC 4648 Base32 encoder (uppercase, no padding). Pure TS, no dependencies. */
function encodeBase32(data: Uint8Array): string {
  let out = '';
  let buffer = 0;
  let bitsLeft = 0;
  for (let i = 0; i < data.length; i++) {
    buffer = (buffer << 8) | data[i];
    bitsLeft += 8;
    while (bitsLeft >= 5) {
      bitsLeft -= 5;
      out += BASE32_ALPHABET[(buffer >>> bitsLeft) & 0x1f];
    }
  }
  if (bitsLeft > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bitsLeft)) & 0x1f];
  }
  return out;
}

/** Strict standard-Base64 decoder (tolerates missing padding / whitespace). */
function decodeBase64(input: string): Uint8Array {
  const cleaned = input.replace(/\s+/g, '').replace(/=+$/, '');
  if (cleaned.length === 0 || !/^[A-Za-z0-9+/]*$/.test(cleaned)) {
    throw new MigrationParseError('Invalid base64 payload');
  }
  const padded = cleaned + '='.repeat((4 - (cleaned.length % 4)) % 4);
  const bytes: number[] = [];
  for (let i = 0; i < padded.length; i += 4) {
    const chunk = padded.slice(i, i + 4);
    const vals = [...chunk].map((c) => {
      if (c === '=') return 0;
      const idx = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(c);
      if (idx < 0) throw new MigrationParseError('Invalid base64 payload');
      return idx;
    });
    bytes.push((vals[0] << 2) | (vals[1] >> 4));
    if (chunk[2] !== '=') bytes.push(((vals[1] & 0x0f) << 4) | (vals[2] >> 2));
    if (chunk[3] !== '=') bytes.push(((vals[2] & 0x03) << 6) | vals[3]);
  }
  return new Uint8Array(bytes);
}

interface RawOtpParameters {
  secretBytes?: Uint8Array;
  name: string;
  issuer: string;
  algorithm: number;
  digits: number;
  type: number;
}

function parseOtpParameters(buf: Uint8Array): RawOtpParameters {
  const reader = new ProtobufReader(buf);
  const raw: RawOtpParameters = { name: '', issuer: '', algorithm: 0, digits: 0, type: 0 };

  while (reader.remaining > 0) {
    const tag = reader.readVarint();
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x07;

    switch (fieldNumber) {
      case 1: // secret (bytes)
        if (wireType !== 2) throw new MigrationParseError('Invalid secret wire type');
        raw.secretBytes = reader.readLengthDelimited();
        break;
      case 2: // name (string)
        if (wireType !== 2) throw new MigrationParseError('Invalid name wire type');
        raw.name = decodeUtf8(reader.readLengthDelimited());
        break;
      case 3: // issuer (string)
        if (wireType !== 2) throw new MigrationParseError('Invalid issuer wire type');
        raw.issuer = decodeUtf8(reader.readLengthDelimited());
        break;
      case 4: // algorithm (enum)
        if (wireType !== 0) throw new MigrationParseError('Invalid algorithm wire type');
        raw.algorithm = reader.readVarint();
        break;
      case 5: // digits (enum)
        if (wireType !== 0) throw new MigrationParseError('Invalid digits wire type');
        raw.digits = reader.readVarint();
        break;
      case 6: // type (enum)
        if (wireType !== 0) throw new MigrationParseError('Invalid type wire type');
        raw.type = reader.readVarint();
        break;
      default:
        // Unknown field (incl. counter = 7): skip safely.
        reader.skipField(wireType);
        break;
    }
  }

  return raw;
}

function toParsedAccount(raw: RawOtpParameters): ParsedMigrationAccount {
  let secret = '';
  const secretIsEmpty = !raw.secretBytes || raw.secretBytes.length === 0;

  if (!secretIsEmpty && raw.secretBytes) {
    try {
      // Convert binary secret to Base32, then wipe the binary buffer at once.
      secret = encodeBase32(raw.secretBytes);
    } finally {
      // SECURITY: Wipe sensitive material before leaving scope
      raw.secretBytes.fill(0);
    }
  }

  // Account/issuer derivation: GA sometimes embeds "issuer:account" in name.
  let issuer = raw.issuer.trim();
  let account = raw.name.trim();
  const colonIdx = account.indexOf(':');
  if (colonIdx > 0) {
    if (!issuer) issuer = account.slice(0, colonIdx).trim();
    account = account.slice(colonIdx + 1).trim();
  }

  // algorithm: 1=SHA1, 2=SHA256, 3=SHA512, 4=MD5; 0/unknown defaults to SHA1.
  let algorithm: ParsedMigrationAccount['algorithm'] = 'SHA1';
  let unsupportedReason: MigrationUnsupportedReason | undefined;
  if (raw.algorithm === 2) algorithm = 'SHA256';
  else if (raw.algorithm === 3) algorithm = 'SHA512';
  else if (raw.algorithm === 4) unsupportedReason = 'md5';

  // type: 1=HOTP (unsupported), 2=TOTP; 0/unknown defaults to TOTP.
  const type: MigrationAccountType = raw.type === 1 ? 'hotp' : 'totp';
  if (type === 'hotp') unsupportedReason = 'hotp';
  if (secretIsEmpty && !unsupportedReason) unsupportedReason = 'empty-secret';

  const supported = unsupportedReason === undefined;

  return {
    name: raw.name,
    issuer,
    account,
    secret: supported ? secret : '',
    algorithm,
    digits: raw.digits === 2 ? 8 : 6,
    type,
    supported,
    ...(unsupportedReason ? { unsupportedReason } : {}),
  };
}

/**
 * Parse an `otpauth-migration://offline?data=...` URI.
 *
 * @returns Parsed payload (with per-account `supported` flags for
 *   HOTP/MD5 entries), or `null` when the URI is malformed, oversized,
 *   or not an otpauth-migration URI. Never log the returned secrets.
 */
export function parseOtpauthMigrationUri(uri: string): ParsedOtpauthMigration | null {
  if (!uri || typeof uri !== 'string') return null;
  const trimmed = uri.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > BULK_OTP_IMPORT_CONFIG.MAX_MIGRATION_URI_LENGTH ||
    !trimmed.startsWith(MIGRATION_PREFIX)
  ) {
    return null;
  }

  let dataParam: string | null;
  try {
    dataParam = new URL(trimmed).searchParams.get('data');
  } catch {
    return null;
  }
  if (!dataParam) return null;

  try {
    const payloadBytes = decodeBase64(dataParam);
    const reader = new ProtobufReader(payloadBytes);
    const entries: ParsedMigrationAccount[] = [];
    let version = 0;
    let batchSize = 0;
    let batchIndex = 0;
    let batchId = 0;

    while (reader.remaining > 0) {
      const tag = reader.readVarint();
      const fieldNumber = tag >>> 3;
      const wireType = tag & 0x07;

      switch (fieldNumber) {
        case 1: // otp_parameters (repeated submessage)
          if (wireType !== 2) throw new MigrationParseError('Invalid otp_parameters wire type');
          entries.push(toParsedAccount(parseOtpParameters(reader.readLengthDelimited())));
          break;
        case 2:
          if (wireType !== 0) throw new MigrationParseError('Invalid version wire type');
          version = reader.readVarint();
          break;
        case 3:
          if (wireType !== 0) throw new MigrationParseError('Invalid batch_size wire type');
          batchSize = reader.readVarint();
          break;
        case 4:
          if (wireType !== 0) throw new MigrationParseError('Invalid batch_index wire type');
          batchIndex = reader.readVarint();
          break;
        case 5:
          if (wireType !== 0) throw new MigrationParseError('Invalid batch_id wire type');
          batchId = reader.readVarint();
          break;
        default:
          reader.skipField(wireType);
          break;
      }
    }

    if (entries.length === 0) return null;

    return {
      version,
      // Absent batch_size means a single-QR export.
      batchSize: batchSize > 0 ? batchSize : 1,
      batchIndex,
      batchId,
      entries,
    };
  } catch (error) {
    if (error instanceof MigrationParseError) return null;
    throw error;
  }
}

/** True when the value looks like an otpauth-migration URI (any malformed body). */
export function isOtpauthMigrationUri(value: string): boolean {
  return typeof value === 'string' && value.trim().startsWith(MIGRATION_PREFIX);
}

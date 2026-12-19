import { BULK_OTP_EXPORT_CONFIG, BULK_OTP_IMPORT_CONFIG } from './constants';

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

// ---------------------------------------------------------------------------
// Encoder (v0.11.0 Fase 3): zero-dependency Protobuf writer + Base32 decoder
// ---------------------------------------------------------------------------

export interface OtpMigrationExportInput {
  /** RFC 4648 Base32 secret (will be decoded to raw bytes and wiped after encoding). */
  secret: string;
  /** Account label (e.g. "GitHub:user@example.com" or title). */
  name: string;
  /** Issuer (e.g. "GitHub"). */
  issuer: string;
  algorithm: 'SHA1' | 'SHA256' | 'SHA512';
  digits: 6 | 8;
}

export interface EncodedOtpMigrationBatch {
  batchIndex: number;
  batchSize: number;
  batchId: number;
  accountCount: number;
  uri: string;
}

/**
 * RFC 4648 Base32 decoder (tolerates whitespace and `=` padding).
 * Throws on any character outside the Base32 alphabet.
 */
export function decodeBase32(input: string): Uint8Array {
  if (typeof input !== 'string') {
    throw new MigrationParseError('Invalid Base32 input');
  }
  const cleaned = input.replace(/\s+/g, '').replace(/=/g, '').toUpperCase();
  if (!/^[A-Z2-7]*$/.test(cleaned)) {
    throw new MigrationParseError('Invalid Base32 character');
  }
  const out: number[] = [];
  let buffer = 0;
  let bitsLeft = 0;
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx < 0) throw new MigrationParseError('Invalid Base32 character');
    buffer = ((buffer << 5) | idx) & 0xffff;
    bitsLeft += 5;
    if (bitsLeft >= 8) {
      bitsLeft -= 8;
      out.push((buffer >>> bitsLeft) & 0xff);
    }
  }
  return new Uint8Array(out);
}

/** Minimal Protobuf wire-format writer (varint + length-delimited fields). */
export class ProtobufWriter {
  private readonly bytes: number[] = [];

  writeVarint(value: number): void {
    let v = value >>> 0;
    do {
      let byte = v & 0x7f;
      v >>>= 7;
      if (v > 0) byte |= 0x80;
      this.bytes.push(byte);
    } while (v > 0);
  }

  writeTag(fieldNumber: number, wireType: 0 | 2): void {
    this.writeVarint(((fieldNumber << 3) | wireType) >>> 0);
  }

  writeBytes(fieldNumber: number, bytes: Uint8Array): void {
    this.writeTag(fieldNumber, 2);
    this.writeVarint(bytes.length);
    for (let i = 0; i < bytes.length; i++) {
      this.bytes.push(bytes[i]);
    }
  }

  writeString(fieldNumber: number, value: string): void {
    this.writeBytes(fieldNumber, new TextEncoder().encode(value));
  }

  toUint8Array(): Uint8Array {
    return new Uint8Array(this.bytes);
  }
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Standard Base64 encoder (with padding) without Node Buffer dependency. */
function encodeBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1] : 0;
    const b2 = hasB2 ? bytes[i + 2] : 0;
    out += BASE64_ALPHABET[b0 >>> 2];
    out += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >>> 4)];
    out += hasB1 ? BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >>> 6)] : '=';
    out += hasB2 ? BASE64_ALPHABET[b2 & 0x3f] : '=';
  }
  return out;
}

const EXPORT_ALGORITHM_ENUM: Record<OtpMigrationExportInput['algorithm'], number> = {
  SHA1: 1,
  SHA256: 2,
  SHA512: 3,
};

/** 31-bit random non-negative integer for the shared `batch_id`. */
function generateBatchId(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] & 0x7fffffff;
}

function encodeOtpParameters(entry: OtpMigrationExportInput): Uint8Array {
  const secretBytes = decodeBase32(entry.secret);
  try {
    const writer = new ProtobufWriter();
    writer.writeBytes(1, secretBytes);
    writer.writeString(2, entry.name);
    writer.writeString(3, entry.issuer);
    writer.writeTag(4, 0);
    writer.writeVarint(EXPORT_ALGORITHM_ENUM[entry.algorithm] ?? 1);
    writer.writeTag(5, 0);
    writer.writeVarint(entry.digits === 8 ? 2 : 1);
    writer.writeTag(6, 0);
    writer.writeVarint(2); // TOTP
    return writer.toUint8Array();
  } finally {
    // SECURITY: Wipe sensitive material before leaving scope
    secretBytes.fill(0);
  }
}

/**
 * Encode TOTP accounts into one or more `otpauth-migration://offline?data=...`
 * batch URIs compatible with Google Authenticator / parseOtpauthMigrationUri().
 *
 * SECURITY: raw secret bytes and Protobuf payload buffers are zeroed as soon
 * as they have been consumed. Never log the returned URIs.
 */
export function encodeOtpauthMigrationBatches(
  entries: OtpMigrationExportInput[],
  options?: { accountsPerBatch?: number; batchId?: number },
): EncodedOtpMigrationBatch[] {
  if (!Array.isArray(entries) || entries.length === 0) return [];

  const requestedBatchSize = options?.accountsPerBatch;
  const accountsPerBatch =
    typeof requestedBatchSize === 'number' && Number.isFinite(requestedBatchSize)
      ? Math.max(1, Math.floor(requestedBatchSize))
      : BULK_OTP_EXPORT_CONFIG.ACCOUNTS_PER_QR_BATCH;

  const batchId =
    typeof options?.batchId === 'number' && Number.isFinite(options.batchId)
      ? Math.floor(options.batchId) & 0x7fffffff
      : generateBatchId();

  const batchSize = Math.ceil(entries.length / accountsPerBatch);
  const batches: EncodedOtpMigrationBatch[] = [];

  for (let batchIndex = 0; batchIndex < batchSize; batchIndex++) {
    const chunk = entries.slice(
      batchIndex * accountsPerBatch,
      batchIndex * accountsPerBatch + accountsPerBatch,
    );
    const writer = new ProtobufWriter();
    for (const entry of chunk) {
      const params = encodeOtpParameters(entry);
      try {
        writer.writeBytes(1, params);
      } finally {
        // SECURITY: Wipe sensitive material before leaving scope
        params.fill(0);
      }
    }
    writer.writeTag(2, 0);
    writer.writeVarint(1); // version
    writer.writeTag(3, 0);
    writer.writeVarint(batchSize);
    writer.writeTag(4, 0);
    writer.writeVarint(batchIndex);
    writer.writeTag(5, 0);
    writer.writeVarint(batchId);

    const payloadBytes = writer.toUint8Array();
    let uri: string;
    try {
      uri = `${MIGRATION_PREFIX}?data=${encodeURIComponent(encodeBase64(payloadBytes))}`;
    } finally {
      // SECURITY: Wipe sensitive material before leaving scope
      payloadBytes.fill(0);
    }

    batches.push({
      batchIndex,
      batchSize,
      batchId,
      accountCount: chunk.length,
      uri,
    });
  }

  return batches;
}

import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv';
import exportV1Schema from '@shared/schemas/export-v1.schema.json';
import exportV2Schema from '@shared/schemas/export-v2.schema.json';
import type {
  ExportPayload,
  ExportPayloadV2,
  EncryptedExportFile,
  EncryptedExportFileV2,
  KdfParams,
} from '@shared/types';
import { EXPORT_FORMAT_VERSION, EXPORT_MAGIC } from '@shared/types';
import { EXPORT_V2 } from '@shared/constants';

const ajv = new Ajv({ allErrors: true, strict: false });

const validateExportPayload: ValidateFunction = ajv.compile(exportV1Schema);
const validateExportPayloadV2: ValidateFunction = ajv.compile(exportV2Schema);

/**
 * Upper bounds for KDF parameters read from an untrusted `.spm` v2 header.
 * They keep a crafted file from forcing an excessive memory/CPU derivation.
 */
const KDF_LIMITS = {
  ARGON2_MEMORY_COST_MAX: 524_288, // KiB (512 MiB)
  ARGON2_TIME_COST_MAX: 20,
  ARGON2_PARALLELISM_MAX: 16,
  PBKDF2_ITERATIONS_MAX: 10_000_000,
} as const;

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export class ExportSchemaError extends Error {
  public readonly errors: ErrorObject[];

  constructor(message: string, errors: ErrorObject[] = []) {
    super(message);
    this.name = 'ExportSchemaError';
    this.errors = errors;
  }
}

export function validateExportPayloadSchema(payload: unknown): ExportPayload {
  if (validateExportPayload(payload)) {
    return payload as ExportPayload;
  }

  const details = formatAjvErrors(validateExportPayload.errors ?? []);
  throw new ExportSchemaError(
    `Export payload failed schema validation: ${details}`,
    validateExportPayload.errors ?? [],
  );
}

export function validateExportPayloadSchemaV2(payload: unknown): ExportPayloadV2 {
  if (validateExportPayloadV2(payload)) {
    return payload as unknown as ExportPayloadV2;
  }

  const details = formatAjvErrors(validateExportPayloadV2.errors ?? []);
  throw new ExportSchemaError(
    `Export v2 payload failed schema validation: ${details}`,
    validateExportPayloadV2.errors ?? [],
  );
}

export function getSupportedFormatVersions(): number[] {
  return [1, 2];
}

export function isSupportedFormatVersion(version: number): boolean {
  return getSupportedFormatVersions().includes(version);
}

export function isEncryptedExportFileV2(
  file: EncryptedExportFile | EncryptedExportFileV2,
): file is EncryptedExportFileV2 {
  return file.formatVersion === 2;
}

function isPositiveIntWithin(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;
}

function validateKdfHeader(kdfAlgorithm: unknown, kdfParams: unknown): KdfParams {
  if (kdfAlgorithm !== 'argon2id' && kdfAlgorithm !== 'pbkdf2') {
    throw new ExportSchemaError(`Unsupported KDF algorithm: "${String(kdfAlgorithm)}".`);
  }
  if (typeof kdfParams !== 'object' || kdfParams === null) {
    throw new ExportSchemaError('Missing or invalid "kdfParams" in encrypted export file.');
  }
  const params = kdfParams as Record<string, unknown>;
  if (params.algorithm !== kdfAlgorithm) {
    throw new ExportSchemaError('"kdfParams.algorithm" does not match "kdfAlgorithm".');
  }

  if (kdfAlgorithm === 'pbkdf2') {
    if (!isPositiveIntWithin(params.iterations, KDF_LIMITS.PBKDF2_ITERATIONS_MAX)) {
      throw new ExportSchemaError('Invalid PBKDF2 "iterations" in encrypted export file.');
    }
    return { algorithm: 'pbkdf2', iterations: params.iterations };
  }

  if (
    !isPositiveIntWithin(params.memoryCost, KDF_LIMITS.ARGON2_MEMORY_COST_MAX) ||
    !isPositiveIntWithin(params.timeCost, KDF_LIMITS.ARGON2_TIME_COST_MAX) ||
    !isPositiveIntWithin(params.parallelism, KDF_LIMITS.ARGON2_PARALLELISM_MAX)
  ) {
    throw new ExportSchemaError('Invalid Argon2id parameters in encrypted export file.');
  }
  return {
    algorithm: 'argon2id',
    memoryCost: params.memoryCost,
    timeCost: params.timeCost,
    parallelism: params.parallelism,
  };
}

export function getExportV2AadBase64(): string {
  return Buffer.from(EXPORT_V2.AAD_PREFIX, 'utf-8').toString('base64');
}

export function validateEncryptedFileStructure(
  data: unknown,
): EncryptedExportFile | EncryptedExportFileV2 {
  if (typeof data !== 'object' || data === null) {
    throw new ExportSchemaError('Encrypted export file must be a JSON object.');
  }

  const obj = data as Record<string, unknown>;

  if (obj.magic !== EXPORT_MAGIC) {
    throw new ExportSchemaError(
      `Invalid file format. Expected magic "${EXPORT_MAGIC}", got "${String(obj.magic)}".`,
    );
  }

  if (typeof obj.formatVersion !== 'number') {
    throw new ExportSchemaError('Missing or invalid "formatVersion" in encrypted export file.');
  }

  if (!isSupportedFormatVersion(obj.formatVersion)) {
    throw new ExportSchemaError(
      `Unsupported export format version ${obj.formatVersion}. Supported versions: ${getSupportedFormatVersions().join(', ')}.`,
    );
  }

  if (obj.encryptionAlgorithm !== 'aes-256-gcm') {
    throw new ExportSchemaError(
      `Unsupported encryption algorithm: "${String(obj.encryptionAlgorithm)}".`,
    );
  }

  if (typeof obj.iv !== 'string' || obj.iv.length === 0) {
    throw new ExportSchemaError('Missing or invalid "iv" in encrypted export file.');
  }

  if (typeof obj.authTag !== 'string' || obj.authTag.length === 0) {
    throw new ExportSchemaError('Missing or invalid "authTag" in encrypted export file.');
  }

  if (typeof obj.ciphertext !== 'string' || obj.ciphertext.length === 0) {
    throw new ExportSchemaError('Missing or invalid "ciphertext" in encrypted export file.');
  }

  const base: EncryptedExportFile = {
    magic: obj.magic as string,
    formatVersion: obj.formatVersion as number,
    encryptionAlgorithm: 'aes-256-gcm',
    iv: obj.iv as string,
    authTag: obj.authTag as string,
    ciphertext: obj.ciphertext as string,
  };

  if (obj.formatVersion !== 2) {
    return base;
  }

  // `.spm` v2 carries the KDF header + salt + AAD needed to rebuild the
  // export key from the passphrase. Everything is validated strictly
  // because it comes from an untrusted file.
  const kdfParams = validateKdfHeader(obj.kdfAlgorithm, obj.kdfParams);

  if (typeof obj.salt !== 'string' || !BASE64_RE.test(obj.salt)) {
    throw new ExportSchemaError('Missing or invalid "salt" in encrypted export file.');
  }
  if (Buffer.from(obj.salt, 'base64').length !== EXPORT_V2.SALT_BYTES) {
    throw new ExportSchemaError(
      `Invalid "salt" length in encrypted export file (expected ${EXPORT_V2.SALT_BYTES} bytes).`,
    );
  }

  if (obj.aad !== getExportV2AadBase64()) {
    throw new ExportSchemaError('Missing or invalid "aad" in encrypted export file.');
  }

  return {
    ...base,
    formatVersion: 2,
    kdfAlgorithm: obj.kdfAlgorithm as 'argon2id' | 'pbkdf2',
    kdfParams,
    salt: obj.salt,
    aad: obj.aad,
  };
}

export function createExportMetadata(
  appVersion: string,
  schemaVersion: number,
  counts: { items: number; folders: number; tags: number; attachments: number },
): ExportPayload['metadata'] {
  return {
    appName: 'SecurePass Manager',
    appVersion,
    exportedAt: Date.now(),
    formatVersion: EXPORT_FORMAT_VERSION,
    schemaVersion,
    itemCount: counts.items,
    folderCount: counts.folders,
    tagCount: counts.tags,
    attachmentCount: counts.attachments,
  };
}

function formatAjvErrors(errors: ErrorObject[]): string {
  return errors
    .map((err) => {
      const path = err.instancePath || '(root)';
      return `${path}: ${err.message ?? 'unknown error'}`;
    })
    .join('; ');
}

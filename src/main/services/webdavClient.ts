/**
 * Zero-dependency WebDAV client for Built-in Zero-Knowledge WebDAV Sync.
 *
 * Uses Node 20's built-in `fetch` and the existing `fast-xml-parser` package.
 * Security invariants:
 *  - HTTPS is required for public hosts; `http://` is only accepted for
 *    localhost/loopback when `allowInsecureLocalhost === true`.
 *  - Embedded URL credentials (`user:pass@host`) are rejected.
 *  - Redirects are never followed (`redirect: 'manual'`) so the Basic auth
 *    header cannot leak to another origin.
 *  - Every request is bounded by an AbortController timeout.
 *  - Downloaded response bodies are capped at MAX_REMOTE_FILE_BYTES.
 *  - Errors/log metadata only ever include the remote host and HTTP status;
 *    never usernames, passwords, paths, or response bodies.
 */

import { XMLParser } from 'fast-xml-parser';
import { DB_ENVELOPE } from '../../shared/constants';
import { secureClear } from '../../shared/secureMemory';

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_REMOTE_FILE_BYTES = 100 * 1024 * 1024;

export type WebDavErrorCode =
  | 'INVALID_URL'
  | 'INSECURE_TRANSPORT'
  | 'EMBEDDED_CREDENTIALS'
  | 'INVALID_PATH'
  | 'REDIRECT_BLOCKED'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'HTTP_ERROR'
  | 'PRECONDITION_FAILED'
  | 'FILE_TOO_LARGE'
  | 'INVALID_RESPONSE';

export class WebDavError extends Error {
  readonly code: WebDavErrorCode;
  readonly remoteHost: string;
  readonly status?: number;

  constructor(
    message: string,
    code: WebDavErrorCode,
    options: { remoteHost?: string; status?: number } = {},
  ) {
    super(message);
    this.name = 'WebDavError';
    this.code = code;
    this.remoteHost = options.remoteHost ?? 'unknown';
    this.status = options.status;
  }
}

export interface WebDavClientConfig {
  serverUrl: string;
  username: string;
  password: string;
  /** Base folder on the server, e.g. `/SecurePass`. Defaults to `/`. */
  remotePath?: string;
  allowInsecureLocalhost?: boolean;
}

export interface WebDavClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRemoteFileBytes?: number;
}

export interface WebDavGetResult {
  bytes: Buffer;
  etag: string | null;
  status: number;
}

export interface WebDavJsonResult<T> {
  data: T;
  etag: string | null;
}

export interface WebDavPutResult {
  etag: string | null;
  status: number;
}

export interface WebDavDirectoryEntry {
  name: string;
  href: string;
  isDirectory: boolean;
  etag: string | null;
  size: number | null;
}

export interface WebDavConnectionTestResult {
  ok: boolean;
  status?: number;
  message?: string;
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

/**
 * Validates and normalizes a WebDAV server URL. Returns the parsed URL with
 * trailing slashes removed from its pathname.
 */
export function validateWebDavServerUrl(serverUrl: string, allowInsecureLocalhost = false): URL {
  if (typeof serverUrl !== 'string' || serverUrl.trim().length === 0) {
    throw new WebDavError('WebDAV server URL is required.', 'INVALID_URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(serverUrl.trim());
  } catch {
    throw new WebDavError('Invalid WebDAV server URL.', 'INVALID_URL');
  }
  if (parsed.username || parsed.password) {
    throw new WebDavError(
      'WebDAV URL must not contain embedded credentials.',
      'EMBEDDED_CREDENTIALS',
      { remoteHost: parsed.host },
    );
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new WebDavError('WebDAV URL must use HTTPS.', 'INSECURE_TRANSPORT', {
      remoteHost: parsed.host,
    });
  }
  if (parsed.protocol === 'http:') {
    if (!allowInsecureLocalhost || !isLoopbackHost(parsed.hostname)) {
      throw new WebDavError(
        'WebDAV URL must use HTTPS (HTTP is only allowed for localhost when explicitly enabled).',
        'INSECURE_TRANSPORT',
        { remoteHost: parsed.host },
      );
    }
  }
  if (parsed.search || parsed.hash) {
    throw new WebDavError(
      'WebDAV URL must not contain a query string or fragment.',
      'INVALID_URL',
      {
        remoteHost: parsed.host,
      },
    );
  }
  // Normalize trailing slash on the pathname.
  parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  return parsed;
}

/** Alias kept for callers/tests that use the shorter helper name. */
export const validateWebDavUrl = validateWebDavServerUrl;

/**
 * Validates and normalizes the user-configured remote base folder.
 * Rejects traversal segments, query/fragment characters, and backslashes.
 */
function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function normalizeRemotePath(remotePath: unknown): string {
  if (remotePath === undefined || remotePath === null) return '/';
  if (typeof remotePath !== 'string') {
    throw new WebDavError('Invalid WebDAV remote path.', 'INVALID_PATH');
  }
  const trimmed = remotePath.trim();
  if (trimmed.length === 0 || trimmed === '/') return '/';
  if (trimmed.length > 512 || /[\\?#]/.test(trimmed) || hasControlChars(trimmed)) {
    throw new WebDavError('Invalid WebDAV remote path.', 'INVALID_PATH');
  }
  const segments = trimmed.split('/').filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || segment.includes('..')) {
      throw new WebDavError('Invalid WebDAV remote path.', 'INVALID_PATH');
    }
  }
  if (segments.length === 0) return '/';
  return `/${segments.join('/')}`;
}

function hasForbiddenControlChars(value: string): boolean {
  return hasControlChars(value);
}

function normalizeRelativePath(relativePath: string): string[] {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    return [];
  }
  if (relativePath.startsWith('/') || relativePath.includes('\\')) {
    throw new WebDavError('Invalid WebDAV path.', 'INVALID_PATH');
  }
  const segments = relativePath.split('/');
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      segment.includes('..') ||
      hasForbiddenControlChars(segment)
    ) {
      throw new WebDavError('Invalid WebDAV path.', 'INVALID_PATH');
    }
  }
  return segments;
}

function getHeader(response: Response, name: string): string | null {
  try {
    const value = response.headers?.get?.(name);
    return value ?? null;
  } catch {
    return null;
  }
}

function toArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value && typeof value === 'object') {
    const text = (value as Record<string, unknown>)['#text'];
    if (typeof text === 'string') return text;
    if (typeof text === 'number') return String(text);
  }
  return '';
}

export class WebDavClient {
  private readonly origin: string;
  private readonly baseSegments: string[];
  private readonly baseUrl: string;
  private readonly host: string;
  private readonly authHeader: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRemoteFileBytes: number;

  constructor(config: WebDavClientConfig, options: WebDavClientOptions = {}) {
    const url = validateWebDavServerUrl(config.serverUrl, config.allowInsecureLocalhost === true);
    const remotePath = normalizeRemotePath(config.remotePath);
    const remoteSegments = remotePath.split('/').filter((segment) => segment.length > 0);
    const serverPathSegments = url.pathname
      .split('/')
      .filter((segment) => segment.length > 0)
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      });
    this.origin = url.origin;
    this.baseSegments = [...serverPathSegments, ...remoteSegments];
    const encodedBase = this.baseSegments.map((segment) => encodeURIComponent(segment)).join('/');
    this.baseUrl = encodedBase.length > 0 ? `${url.origin}/${encodedBase}` : url.origin;
    this.host = url.host;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRemoteFileBytes = options.maxRemoteFileBytes ?? DEFAULT_MAX_REMOTE_FILE_BYTES;

    const username = typeof config.username === 'string' ? config.username : '';
    const password = typeof config.password === 'string' ? config.password : '';
    if (username.length > 0 || password.length > 0) {
      const token = Buffer.from(`${username}:${password}`, 'utf-8').toString('base64');
      this.authHeader = `Basic ${token}`;
    } else {
      this.authHeader = null;
    }
  }

  /** Remote host (hostname + optional port), safe for logs and errors. */
  getRemoteHost(): string {
    return this.host;
  }

  private buildUrl(relativePath: string): string {
    const segments = normalizeRelativePath(relativePath);
    if (segments.length === 0) return this.baseUrl;
    return `${this.baseUrl}/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`;
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: '*/*',
      ...(extra ?? {}),
    };
    if (this.authHeader) {
      headers.Authorization = this.authHeader;
    }
    return headers;
  }

  private httpError(status: number): WebDavError {
    if (status === 412) {
      return new WebDavError(
        `WebDAV request to ${this.host} failed with HTTP 412 (precondition failed).`,
        'PRECONDITION_FAILED',
        { remoteHost: this.host, status },
      );
    }
    return new WebDavError(
      `WebDAV request to ${this.host} failed with HTTP ${status}.`,
      'HTTP_ERROR',
      { remoteHost: this.host, status },
    );
  }

  private async readBodyWithLimit(response: Response, maxBytes: number): Promise<Buffer> {
    const contentLengthHeader = getHeader(response, 'content-length');
    if (contentLengthHeader !== null) {
      const contentLength = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        throw new WebDavError(
          `WebDAV response from ${this.host} exceeds the maximum allowed size.`,
          'FILE_TOO_LARGE',
          { remoteHost: this.host, status: response.status },
        );
      }
    }

    const body = response.body as ReadableStream<Uint8Array> | null | undefined;
    if (body && typeof (body as ReadableStream<Uint8Array>).getReader === 'function') {
      const reader = body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              // Best-effort cancellation.
            }
            throw new WebDavError(
              `WebDAV response from ${this.host} exceeds the maximum allowed size.`,
              'FILE_TOO_LARGE',
              { remoteHost: this.host, status: response.status },
            );
          }
          chunks.push(Buffer.from(value));
        }
        // The concatenated result owns independent memory; source chunks can
        // be wiped in finally without corrupting the returned bytes.
        return Buffer.concat(chunks, total);
      } finally {
        try {
          reader.releaseLock?.();
        } catch {
          // Ignore lock release errors.
        }
        for (const chunk of chunks) secureClear(chunk);
      }
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    let returned = false;
    try {
      if (bytes.length > maxBytes) {
        throw new WebDavError(
          `WebDAV response from ${this.host} exceeds the maximum allowed size.`,
          'FILE_TOO_LARGE',
          { remoteHost: this.host, status: response.status },
        );
      }
      returned = true;
      return bytes;
    } finally {
      if (!returned) secureClear(bytes);
    }
  }

  private async performRequest(
    method: string,
    url: string,
    options: {
      headers?: Record<string, string>;
      body?: string | Uint8Array;
      readBody?: boolean;
      maxBytes?: number;
    } = {},
  ): Promise<{ status: number; etag: string | null; bytes: Buffer }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method,
        headers: this.buildHeaders(options.headers),
        body: options.body,
        redirect: 'manual',
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        throw new WebDavError(
          `WebDAV request to ${this.host} was redirected (HTTP ${response.status}); redirects are blocked.`,
          'REDIRECT_BLOCKED',
          { remoteHost: this.host, status: response.status },
        );
      }

      let bytes: Buffer;
      if (options.readBody) {
        bytes = await this.readBodyWithLimit(response, options.maxBytes ?? this.maxRemoteFileBytes);
      } else {
        bytes = Buffer.alloc(0);
      }
      return { status: response.status, etag: getHeader(response, 'etag'), bytes };
    } catch (error) {
      if (error instanceof WebDavError) throw error;
      if (controller.signal.aborted) {
        throw new WebDavError(`WebDAV request to ${this.host} timed out.`, 'TIMEOUT', {
          remoteHost: this.host,
        });
      }
      throw new WebDavError(`WebDAV request to ${this.host} failed.`, 'NETWORK_ERROR', {
        remoteHost: this.host,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Tests reachability/authentication with PROPFIND on the configured base
   * folder. A 404 is reported as reachable: the folder is created on first sync.
   */
  async testConnection(): Promise<WebDavConnectionTestResult> {
    const propfindBody =
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>';
    try {
      const result = await this.performRequest('PROPFIND', this.baseUrl, {
        headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
        body: propfindBody,
      });
      if (result.status >= 200 && result.status < 300) {
        return { ok: true, status: result.status, message: 'Connection successful.' };
      }
      if (result.status === 401 || result.status === 403) {
        return {
          ok: false,
          status: result.status,
          message: `Authentication failed (HTTP ${result.status}).`,
        };
      }
      if (result.status === 404) {
        // Some servers only expose OPTIONS on the root; verify reachability.
        try {
          const options = await this.performRequest('OPTIONS', `${new URL(this.baseUrl).origin}/`);
          if (options.status === 401 || options.status === 403) {
            return {
              ok: false,
              status: options.status,
              message: `Authentication failed (HTTP ${options.status}).`,
            };
          }
        } catch {
          // A missing root OPTIONS response does not invalidate the 404 result.
        }
        return {
          ok: true,
          status: 404,
          message: 'Remote folder not found yet; it will be created on first sync.',
        };
      }
      return {
        ok: false,
        status: result.status,
        message: `WebDAV server responded with HTTP ${result.status}.`,
      };
    } catch (error) {
      if (error instanceof WebDavError) {
        return {
          ok: false,
          status: error.status,
          message: error.message,
        };
      }
      return { ok: false, message: 'Connection failed.' };
    }
  }

  /**
   * Ensures the configured remote base plus all segments of `relativePath`
   * exist using recursive MKCOL. Existing collections (405) are accepted.
   */
  async ensureDirectory(relativePath = ''): Promise<void> {
    const relativeSegments = normalizeRelativePath(relativePath);
    const allSegments = [...this.baseSegments, ...relativeSegments];
    for (let i = 0; i < allSegments.length; i++) {
      const prefix = allSegments.slice(0, i + 1);
      const encoded = prefix.map((segment) => encodeURIComponent(segment)).join('/');
      await this.mkcol(`${this.origin}/${encoded}`);
    }
  }

  private async mkcol(url: string): Promise<void> {
    const result = await this.performRequest('MKCOL', url);
    if (
      result.status === 201 ||
      result.status === 200 ||
      result.status === 204 ||
      result.status === 405
    ) {
      return;
    }
    throw this.httpError(result.status);
  }

  /** Downloads bytes from a path relative to the configured remote base. */
  async getBytes(
    relativePath: string,
    options: { maxBytes?: number } = {},
  ): Promise<WebDavGetResult | null> {
    const result = await this.performRequest('GET', this.buildUrl(relativePath), {
      readBody: true,
      maxBytes: options.maxBytes ?? this.maxRemoteFileBytes,
    });
    if (result.status === 404) return null;
    if (result.status !== 200) throw this.httpError(result.status);
    return { bytes: result.bytes, etag: result.etag, status: result.status };
  }

  /** Downloads and parses a JSON document. Returns null on 404. */
  async getJson<T>(
    relativePath: string,
    options: { maxBytes?: number } = {},
  ): Promise<WebDavJsonResult<T> | null> {
    const result = await this.getBytes(relativePath, {
      maxBytes: options.maxBytes ?? Math.min(this.maxRemoteFileBytes, 2 * 1024 * 1024),
    });
    if (!result) return null;
    try {
      const data = JSON.parse(result.bytes.toString('utf-8')) as T;
      return { data, etag: result.etag };
    } catch {
      throw new WebDavError(
        `WebDAV response from ${this.host} is not valid JSON.`,
        'INVALID_RESPONSE',
        {
          remoteHost: this.host,
          status: result.status,
        },
      );
    }
  }

  /** Uploads bytes, optionally guarded by `If-Match`. */
  async putBytes(
    relativePath: string,
    bytes: Buffer,
    options: { ifMatch?: string | null; contentType?: string } = {},
  ): Promise<WebDavPutResult> {
    const headers: Record<string, string> = {
      'Content-Type': options.contentType ?? 'application/octet-stream',
      'Content-Length': String(bytes.length),
    };
    if (options.ifMatch) {
      headers['If-Match'] = options.ifMatch;
    }
    const result = await this.performRequest('PUT', this.buildUrl(relativePath), {
      headers,
      body: bytes,
    });
    if (result.status !== 200 && result.status !== 201 && result.status !== 204) {
      throw this.httpError(result.status);
    }
    return { etag: result.etag, status: result.status };
  }

  /** Lists a collection with PROPFIND Depth: 1. */
  async listDirectory(relativePath = ''): Promise<WebDavDirectoryEntry[]> {
    const body =
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<d:propfind xmlns:d="DAV:"><d:prop>' +
      '<d:displayname/><d:getetag/><d:getcontentlength/><d:resourcetype/>' +
      '</d:prop></d:propfind>';
    const url = this.buildUrl(relativePath);
    const result = await this.performRequest('PROPFIND', url, {
      headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      body,
      readBody: true,
      maxBytes: Math.min(this.maxRemoteFileBytes, 4 * 1024 * 1024),
    });
    if (result.status === 404) return [];
    if (result.status !== 207 && result.status !== 200) {
      throw this.httpError(result.status);
    }

    let parsed: Record<string, unknown>;
    try {
      const parser = new XMLParser({
        ignoreAttributes: true,
        removeNSPrefix: true,
        parseTagValue: false,
        trimValues: true,
      });
      parsed = parser.parse(result.bytes.toString('utf-8')) as Record<string, unknown>;
    } catch {
      throw new WebDavError(
        `WebDAV response from ${this.host} is not valid XML.`,
        'INVALID_RESPONSE',
        { remoteHost: this.host, status: result.status },
      );
    }

    const multistatus = parsed.multistatus as Record<string, unknown> | undefined;
    if (!multistatus) return [];
    const responses = toArray(
      multistatus.response as Record<string, unknown> | Record<string, unknown>[],
    );

    const entries: WebDavDirectoryEntry[] = [];
    for (const response of responses) {
      if (!response || typeof response !== 'object') continue;
      const hrefRaw = asText(response.href);
      if (!hrefRaw) continue;
      let href: string;
      let pathname: string;
      try {
        const resolved = new URL(hrefRaw, this.baseUrl);
        href = resolved.toString();
        pathname = resolved.pathname;
      } catch {
        href = hrefRaw;
        pathname = hrefRaw;
      }
      const lastSegment = pathname.replace(/\/+$/, '').split('/').pop() ?? '';
      let name: string;
      try {
        name = decodeURIComponent(lastSegment);
      } catch {
        name = lastSegment;
      }
      if (!name) continue;

      const propstats = toArray(
        response.propstat as Record<string, unknown> | Record<string, unknown>[],
      );
      const prop = (propstats[0]?.prop ?? {}) as Record<string, unknown>;
      const resourceType = prop.resourcetype;
      const isDirectory =
        !!resourceType &&
        typeof resourceType === 'object' &&
        Object.prototype.hasOwnProperty.call(resourceType as Record<string, unknown>, 'collection');

      const sizeRaw = asText(prop.getcontentlength);
      const parsedSize = Number.parseInt(sizeRaw, 10);
      const etagRaw = asText(prop.getetag);

      entries.push({
        name,
        href,
        isDirectory,
        etag: etagRaw.length > 0 ? etagRaw : null,
        size: Number.isFinite(parsedSize) && parsedSize >= 0 ? parsedSize : null,
      });
    }
    return entries;
  }
}

/** Returns the host portion of a WebDAV URL without throwing (for logs). */
export function getWebDavRemoteHost(serverUrl: string): string {
  try {
    const parsed = new URL(serverUrl);
    return parsed.host || 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Checks the SPDB envelope magic for a downloaded database byte buffer. */
export function hasValidSpdbMagic(bytes: Buffer): boolean {
  const magic = Buffer.from(DB_ENVELOPE.MAGIC, 'utf-8');
  return bytes.length >= magic.length && bytes.subarray(0, magic.length).equals(magic);
}

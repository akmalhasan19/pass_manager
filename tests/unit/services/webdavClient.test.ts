import { describe, it, expect } from 'vitest';
import {
  WebDavClient,
  WebDavError,
  normalizeRemotePath,
  validateWebDavServerUrl,
  hasValidSpdbMagic,
} from '../../../src/main/services/webdavClient';

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

function makeFetch(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
  recorded: RecordedRequest[],
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const req: RecordedRequest = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: init?.body,
    };
    recorded.push(req);
    expect(init?.redirect).toBe('manual');
    return handler(req);
  }) as unknown as typeof fetch;
}

function baseConfig(overrides: Record<string, unknown> = {}) {
  return {
    serverUrl: 'https://dav.example.com/remote.php/dav/files/alice',
    username: 'alice',
    password: 'super-secret-webdav-pass',
    remotePath: '/SecurePass',
    ...overrides,
  };
}

describe('webdavClient', () => {
  describe('URL and path validation', () => {
    it('accepts HTTPS URLs and strips trailing slashes', () => {
      const url = validateWebDavServerUrl('https://dav.example.com/remote.php/dav/files/a/');
      expect(url.origin).toBe('https://dav.example.com');
      expect(url.pathname).toBe('/remote.php/dav/files/a');
    });

    it('rejects public HTTP and query/fragment URLs', () => {
      expect(() => validateWebDavServerUrl('http://dav.example.com/dav')).toThrow(WebDavError);
      expect(() => validateWebDavServerUrl('https://dav.example.com/dav?x=1')).toThrow(
        /query string or fragment/,
      );
      expect(() => validateWebDavServerUrl('https://dav.example.com/dav#frag')).toThrow(
        /query string or fragment/,
      );
    });

    it('normalizes remote paths and rejects traversal', () => {
      expect(normalizeRemotePath(undefined)).toBe('/');
      expect(normalizeRemotePath('SecurePass/')).toBe('/SecurePass');
      expect(normalizeRemotePath('/a/b')).toBe('/a/b');
      expect(() => normalizeRemotePath('/a/../b')).toThrow(/Invalid WebDAV remote path/);
      expect(() => normalizeRemotePath('/a\\b')).toThrow(/Invalid WebDAV remote path/);
    });

    it('checks SPDB magic', () => {
      expect(hasValidSpdbMagic(Buffer.from('SPDBxxxx', 'utf-8'))).toBe(true);
      expect(hasValidSpdbMagic(Buffer.from('NOPE', 'utf-8'))).toBe(false);
      expect(hasValidSpdbMagic(Buffer.alloc(0))).toBe(false);
    });
  });

  describe('requests', () => {
    it('ensureDirectory issues recursive MKCOL and tolerates 405', async () => {
      const recorded: RecordedRequest[] = [];
      const fetchImpl = makeFetch((req) => {
        expect(req.method).toBe('MKCOL');
        // Pretend the top-level server prefix exists.
        if (req.url.endsWith('/remote.php')) return new Response(null, { status: 405 });
        return new Response(null, { status: 201 });
      }, recorded);

      const client = new WebDavClient(baseConfig(), { fetchImpl });
      await client.ensureDirectory('attachments');

      const urls = recorded.map((r) => r.url);
      expect(urls).toContain('https://dav.example.com/remote.php');
      expect(urls).toContain('https://dav.example.com/remote.php/dav/files/alice/SecurePass');
      expect(urls[urls.length - 1]).toBe(
        'https://dav.example.com/remote.php/dav/files/alice/SecurePass/attachments',
      );
      expect(recorded[0].headers.authorization).toBe(
        `Basic ${Buffer.from('alice:super-secret-webdav-pass').toString('base64')}`,
      );
    });

    it('getBytes downloads, returns null on 404, and enforces size cap', async () => {
      const recorded: RecordedRequest[] = [];
      const fetchImpl = makeFetch((req) => {
        if (req.url.endsWith('/missing')) return new Response('nope', { status: 404 });
        if (req.url.endsWith('/big-header'))
          return new Response('x', {
            status: 200,
            headers: { 'content-length': '1000' },
          });
        if (req.url.endsWith('/big-stream')) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              for (let i = 0; i < 10; i++) controller.enqueue(new Uint8Array(64));
              controller.close();
            },
          });
          return new Response(stream, { status: 200 });
        }
        return new Response('hello-bytes', {
          status: 200,
          headers: { etag: '"etag-1"' },
        });
      }, recorded);

      const client = new WebDavClient(baseConfig(), {
        fetchImpl,
        maxRemoteFileBytes: 500,
      });
      const ok = await client.getBytes('vault.db');
      expect(ok?.bytes.toString('utf-8')).toBe('hello-bytes');
      expect(ok?.etag).toBe('"etag-1"');
      expect(await client.getBytes('missing')).toBeNull();

      await expect(client.getBytes('big-header')).rejects.toMatchObject({
        code: 'FILE_TOO_LARGE',
      });
      await expect(client.getBytes('big-stream')).rejects.toMatchObject({
        code: 'FILE_TOO_LARGE',
      });
    });

    it('getJson parses JSON and rejects invalid JSON', async () => {
      const recorded: RecordedRequest[] = [];
      const fetchImpl = makeFetch((req) => {
        if (req.url.endsWith('/bad.json')) return new Response('{not json', { status: 200 });
        return new Response(JSON.stringify({ ok: true, n: 2 }), {
          status: 200,
          headers: { etag: '"m1"' },
        });
      }, recorded);
      const client = new WebDavClient(baseConfig(), { fetchImpl });

      const result = await client.getJson<{ ok: boolean; n: number }>('sync-manifest.json');
      expect(result?.data).toEqual({ ok: true, n: 2 });
      expect(result?.etag).toBe('"m1"');
      await expect(client.getJson('bad.json')).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
    });

    it('putBytes supports If-Match and maps HTTP 412 to PRECONDITION_FAILED', async () => {
      const recorded: RecordedRequest[] = [];
      const fetchImpl = makeFetch((req) => {
        if (req.headers['if-match'] === '"stale"') {
          return new Response('', { status: 412 });
        }
        return new Response('', { status: 201, headers: { etag: '"etag-new"' } });
      }, recorded);
      const client = new WebDavClient(baseConfig(), { fetchImpl });

      const result = await client.putBytes('vault.db', Buffer.from('payload'), {
        ifMatch: '"etag-1"',
        contentType: 'application/octet-stream',
      });
      expect(result.etag).toBe('"etag-new"');
      expect(recorded[0].method).toBe('PUT');
      expect(recorded[0].headers['if-match']).toBe('"etag-1"');
      expect(recorded[0].headers['content-type']).toBe('application/octet-stream');

      await expect(
        client.putBytes('vault.db', Buffer.from('x'), { ifMatch: '"stale"' }),
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', status: 412 });
    });

    it('listDirectory parses PROPFIND multistatus and files', async () => {
      const recorded: RecordedRequest[] = [];
      const xml = `<?xml version="1.0" encoding="utf-8"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/remote.php/dav/files/alice/SecurePass/vault-1/</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>/remote.php/dav/files/alice/SecurePass/vault-1/vault.db</d:href>
            <d:propstat><d:prop>
              <d:resourcetype/>
              <d:getetag>"abc123"</d:getetag>
              <d:getcontentlength>42</d:getcontentlength>
            </d:prop></d:propstat>
          </d:response>
        </d:multistatus>`;
      const fetchImpl = makeFetch((req) => {
        expect(req.method).toBe('PROPFIND');
        expect(req.headers.depth).toBe('1');
        return new Response(xml, { status: 207 });
      }, recorded);
      const client = new WebDavClient(baseConfig(), { fetchImpl });
      const entries = await client.listDirectory('');
      expect(entries).toHaveLength(2);
      const dir = entries.find((e) => e.name === 'vault-1');
      expect(dir?.isDirectory).toBe(true);
      const file = entries.find((e) => e.name === 'vault.db');
      expect(file).toMatchObject({
        isDirectory: false,
        etag: '"abc123"',
        size: 42,
      });
    });

    it('listDirectory returns empty for 404', async () => {
      const recorded: RecordedRequest[] = [];
      const fetchImpl = makeFetch(() => new Response('', { status: 404 }), recorded);
      const client = new WebDavClient(baseConfig(), { fetchImpl });
      expect(await client.listDirectory('')).toEqual([]);
    });

    it('blocks redirects and never retries them', async () => {
      const recorded: RecordedRequest[] = [];
      const fetchImpl = makeFetch(
        () => new Response('', { status: 302, headers: { location: 'https://evil.example/x' } }),
        recorded,
      );
      const client = new WebDavClient(baseConfig(), { fetchImpl });
      await expect(client.getBytes('vault.db')).rejects.toMatchObject({
        code: 'REDIRECT_BLOCKED',
        status: 302,
      });
      expect(recorded).toHaveLength(1);
    });

    it('times out long-running requests via AbortController', async () => {
      const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
        })) as unknown as typeof fetch;
      const client = new WebDavClient(baseConfig(), { fetchImpl, timeoutMs: 25 });
      await expect(client.getBytes('vault.db')).rejects.toMatchObject({ code: 'TIMEOUT' });
    });

    it('testConnection reports auth failure and missing folder reachability', async () => {
      let mode: 'ok' | '401' | '404' = 'ok';
      const recorded: RecordedRequest[] = [];
      const fetchImpl = makeFetch((req) => {
        if (mode === 'ok') return new Response('', { status: 207 });
        if (mode === '401') return new Response('', { status: 401 });
        if (req.method === 'OPTIONS') return new Response('', { status: 200 });
        return new Response('', { status: 404 });
      }, recorded);
      const client = new WebDavClient(baseConfig(), { fetchImpl });

      expect(await client.testConnection()).toMatchObject({ ok: true, status: 207 });
      mode = '401';
      const authFail = await client.testConnection();
      expect(authFail.ok).toBe(false);
      expect(authFail.message).toContain('401');
      mode = '404';
      const missing = await client.testConnection();
      expect(missing.ok).toBe(true);
      expect(missing.status).toBe(404);
    });
  });
});

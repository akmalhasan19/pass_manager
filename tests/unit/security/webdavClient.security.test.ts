import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  WebDavClient,
  WebDavError,
  normalizeRemotePath,
  validateWebDavUrl,
} from '../../../src/main/services/webdavClient';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('webdavClient security', () => {
  it('rejects HTTP for public hosts regardless of opt-in', () => {
    expect(() => validateWebDavUrl('http://dav.example.com/secure', true)).toThrow(WebDavError);
    expect(() => validateWebDavUrl('http://localhost.evil.com/secure', true)).toThrow(/HTTPS/);
    expect(() => validateWebDavUrl('ftp://dav.example.com/secure')).toThrow(/HTTPS/);
  });

  it('allows HTTP localhost only when explicitly opted in', () => {
    for (const url of [
      'http://localhost:8080/dav',
      'http://127.0.0.1:8080/dav',
      'http://[::1]:8080/dav',
    ]) {
      expect(() => validateWebDavUrl(url, false)).toThrow(/HTTPS/);
      expect(() => validateWebDavUrl(url, true)).not.toThrow();
    }
  });

  it('rejects embedded credentials without echoing them', () => {
    const secret = 'EmbeddedSecret!99';
    let message = '';
    try {
      validateWebDavUrl(`https://alice:${secret}@dav.example.com/dav`);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
      expect(error).toBeInstanceOf(WebDavError);
      expect((error as WebDavError).code).toBe('EMBEDDED_CREDENTIALS');
    }
    expect(message).toContain('embedded credentials');
    expect(message).not.toContain(secret);
    expect(message).not.toContain('alice');
  });

  it('blocks traversal, backslashes, absolute and control-char paths', async () => {
    expect(() => normalizeRemotePath('/a/../b')).toThrow(WebDavError);
    expect(() => normalizeRemotePath('/a\\b')).toThrow(WebDavError);
    expect(() => normalizeRemotePath('/a\u0000b')).toThrow(WebDavError);

    const fetchMock = vi.fn();
    const client = new WebDavClient(
      {
        serverUrl: 'https://dav.example.com/dav',
        username: 'alice',
        password: 'pw',
        remotePath: '/SecurePass',
      },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );
    await expect(client.getBytes('../secret')).rejects.toBeInstanceOf(WebDavError);
    await expect(client.getBytes('/absolute')).rejects.toBeInstanceOf(WebDavError);
    await expect(client.putBytes('a/../b', Buffer.from('x'))).rejects.toBeInstanceOf(WebDavError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses redirect manual and surfaces redirect error without authorization leak', async () => {
    const password = 'VerySecretWebDavPass!42';
    const authHeader = `Basic ${Buffer.from(`alice:${password}`).toString('base64')}`;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      expect(new Headers(init?.headers).get('authorization')).toBe(authHeader);
      return new Response('', {
        status: 301,
        headers: { location: 'https://attacker.example/collect' },
      });
    });
    const client = new WebDavClient(
      {
        serverUrl: 'https://dav.example.com/dav',
        username: 'alice',
        password,
        remotePath: '/SecurePass',
      },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );

    let message = '';
    try {
      await client.getBytes('vault.db');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(message).toContain('redirects are blocked');
    expect(message).not.toContain(password);
    expect(message).not.toContain(authHeader);
    expect(message).not.toContain('alice');
    expect(message).not.toContain('attacker.example');
  });

  it('HTTP errors only expose remote host and status (zero credential logging)', async () => {
    const password = 'DoNotLeakMe#123';
    const consoleSpies = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
      vi.spyOn(console, 'info').mockImplementation(() => undefined),
      vi.spyOn(console, 'debug').mockImplementation(() => undefined),
    ];
    const fetchMock = vi.fn(async () => new Response('server body with token', { status: 500 }));
    const client = new WebDavClient(
      {
        serverUrl: 'https://dav.example.com/private-folder',
        username: 'alice',
        password,
        remotePath: '/SecuredVault',
      },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );

    let error: WebDavError | null = null;
    try {
      await client.putBytes('vault.db', Buffer.from('data'));
    } catch (caught) {
      error = caught as WebDavError;
    }
    expect(error).toBeInstanceOf(WebDavError);
    expect(error!.code).toBe('HTTP_ERROR');
    expect(error!.status).toBe(500);
    expect(error!.remoteHost).toBe('dav.example.com');
    expect(error!.message).toContain('dav.example.com');
    expect(error!.message).toContain('500');
    expect(error!.message).not.toContain(password);
    expect(error!.message).not.toContain('alice');
    expect(error!.message).not.toContain('vault.db');
    expect(error!.message).not.toContain('private-folder');
    expect(error!.message).not.toContain('SecuredVault');
    expect(error!.message).not.toContain('server body');

    for (const spy of consoleSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('times out stalled custom fetch implementations', async () => {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const client = new WebDavClient(
      {
        serverUrl: 'https://dav.example.com/dav',
        username: 'alice',
        password: 'pw',
      },
      { fetchImpl: fetchMock as unknown as typeof fetch, timeoutMs: 15 },
    );
    await expect(client.getJson('sync-manifest.json')).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});

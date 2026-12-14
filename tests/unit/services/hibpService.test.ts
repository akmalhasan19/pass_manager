import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkVaultBreaches,
  computeSha1PrefixSuffix,
  fetchRangeByPrefix,
  parseRangeResponse,
  type BreachCheckItem,
} from '../../../src/main/services/hibpService';
import { encryptString } from '../../../src/main/crypto/encryption';
import { HIBP_CONFIG } from '../../../src/shared/constants';

const KEY = randomBytes(32);

// SHA-1("password") = 5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8
const PASSWORD_KNOWN = 'password';
const KNOWN_PREFIX = '5BAA6';
const KNOWN_SUFFIX = '1E4C9B93F3F0682250B6CF8331B7EE68FD8';
const KNOWN_HASH = `${KNOWN_PREFIX}${KNOWN_SUFFIX}`;

function makeItem(id: string, title: string, password: string | null): BreachCheckItem {
  return {
    id,
    title,
    passwordEncrypted: password ? (encryptString(password, KEY) as unknown as ArrayBuffer) : null,
  };
}

function fakeResponse(status: number, body = ''): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => body,
    body: { cancel: async () => undefined },
  } as unknown as Response;
}

interface CapturedCall {
  url: string;
  init: { headers?: Record<string, string>; signal?: AbortSignal };
}

const fetchMock = vi.fn(async (..._args: unknown[]): Promise<Response> => fakeResponse(200, ''));

function capturedCalls(): CapturedCall[] {
  return fetchMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    init: (init ?? {}) as CapturedCall['init'],
  }));
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(fakeResponse(200, ''));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('computeSha1PrefixSuffix', () => {
  it('splits an uppercase SHA-1 hash into 5-char prefix and 35-char suffix', () => {
    const { prefix, suffix } = computeSha1PrefixSuffix(PASSWORD_KNOWN);
    expect(prefix).toBe(KNOWN_PREFIX);
    expect(suffix).toBe(KNOWN_SUFFIX);
    expect(prefix).toHaveLength(5);
    expect(suffix).toHaveLength(35);
  });
});

describe('parseRangeResponse', () => {
  it('parses SUFFIX:COUNT lines and normalizes suffix case', () => {
    const map = parseRangeResponse(`${KNOWN_SUFFIX.toLowerCase()}:3861493\r\nABCDEF:7\n`);
    expect(map.get(KNOWN_SUFFIX)).toBe(3861493);
    expect(map.get('ABCDEF')).toBe(7);
  });

  it('ignores padding lines with count 0 and malformed lines', () => {
    const map = parseRangeResponse(
      [`${KNOWN_SUFFIX}:0`, 'NOT-A-LINE', ':12', 'XYZ:NaN', '', '   '].join('\n'),
    );
    expect(map.size).toBe(0);
    expect(map.has(KNOWN_SUFFIX)).toBe(false);
  });
});

describe('fetchRangeByPrefix', () => {
  it('sends only the 5-char prefix (never suffix/hash/plaintext) with Add-Padding header', async () => {
    fetchMock.mockResolvedValue(
      fakeResponse(200, `${KNOWN_SUFFIX}:3861493\r\n0000000PADDING0000000000000000000000:0`),
    );

    const result = await fetchRangeByPrefix(KNOWN_PREFIX);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [call] = capturedCalls();
    const pathSegment = call.url.slice(HIBP_CONFIG.API_BASE_URL.length);
    expect(call.url).toBe(`${HIBP_CONFIG.API_BASE_URL}${KNOWN_PREFIX}`);
    expect(pathSegment).toBe(KNOWN_PREFIX);
    expect(pathSegment).not.toContain(KNOWN_SUFFIX);
    expect(pathSegment).not.toContain(KNOWN_HASH);
    expect(pathSegment).not.toContain(PASSWORD_KNOWN);
    expect(call.init.headers?.['Add-Padding']).toBe('true');
    expect(call.init.headers?.['User-Agent']).toBe(HIBP_CONFIG.USER_AGENT);
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
    expect(result.get(KNOWN_SUFFIX)).toBe(3861493);
    expect(result.size).toBe(1); // padding line excluded
  });

  it.each([429, 503])('retries once on status %s and then succeeds', async (status) => {
    fetchMock
      .mockResolvedValueOnce(fakeResponse(status, ''))
      .mockResolvedValueOnce(fakeResponse(200, `${KNOWN_SUFFIX}:5`));

    const result = await fetchRangeByPrefix(KNOWN_PREFIX);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.get(KNOWN_SUFFIX)).toBe(5);
  });

  it('does not retry on non-retryable status 500', async () => {
    fetchMock.mockResolvedValue(fakeResponse(500, ''));

    await expect(fetchRangeByPrefix(KNOWN_PREFIX)).rejects.toThrow('500');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid prefix without calling fetch', async () => {
    await expect(fetchRangeByPrefix('XYZ!')).rejects.toThrow();
    await expect(fetchRangeByPrefix('TOOLONG')).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects immediately when the caller signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(fetchRangeByPrefix(KNOWN_PREFIX, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('propagates aborts that happen while a request is in flight (timeout path uses same signal)', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation(
      (...args: unknown[]) =>
        new Promise<Response>((_resolve, reject) => {
          const init = (args[1] ?? {}) as CapturedCall['init'];
          init.signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }),
    );

    const pending = fetchRangeByPrefix(KNOWN_PREFIX, controller.signal);
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('checkVaultBreaches', () => {
  it('makes no network requests and reports zeros when there are no passwords', async () => {
    const report = await checkVaultBreaches([makeItem('1', 'No PW', null)], KEY);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(report).toMatchObject({
      totalChecked: 0,
      breachedCount: 0,
      breachedItems: [],
      failedCount: 0,
    });
  });

  it('deduplicates prefixes for reused passwords and matches suffixes locally', async () => {
    const other = computeSha1PrefixSuffix('Unique!Pass42');
    fetchMock.mockImplementation(async (...args: unknown[]) => {
      const url = String(args[0]);
      if (url.endsWith(KNOWN_PREFIX)) {
        return fakeResponse(200, `${KNOWN_SUFFIX}:12345`);
      }
      return fakeResponse(200, `${other.suffix}:0\r\nAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA:9`);
    });

    const onProgress = vi.fn();
    const report = await checkVaultBreaches(
      [
        makeItem('a', 'Bank', PASSWORD_KNOWN),
        makeItem('b', 'Email', PASSWORD_KNOWN),
        makeItem('c', 'Unique', 'Unique!Pass42'),
      ],
      KEY,
      onProgress,
    );

    // Two unique prefixes -> exactly two requests despite three items.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(report.totalChecked).toBe(3);
    expect(report.breachedCount).toBe(2);
    expect(report.breachedItems).toEqual(
      expect.arrayContaining([
        { itemId: 'a', title: 'Bank', breachCount: 12345 },
        { itemId: 'b', title: 'Email', breachCount: 12345 },
      ]),
    );
    expect(report.failedCount).toBe(0);
    expect(onProgress).toHaveBeenLastCalledWith({ completed: 2, total: 2 });
  });

  it('ignores padding-only matches (suffix present with count 0)', async () => {
    fetchMock.mockResolvedValue(fakeResponse(200, `${KNOWN_SUFFIX}:0\r\nABCDEF:3`));

    const report = await checkVaultBreaches([makeItem('a', 'Bank', PASSWORD_KNOWN)], KEY);

    expect(report.breachedCount).toBe(0);
    expect(report.breachedItems).toEqual([]);
    expect(report.failedCount).toBe(0);
  });

  it('returns partial results with failedCount when some prefixes fail', async () => {
    const other = computeSha1PrefixSuffix('Second!Pass9');
    fetchMock.mockImplementation(async (...args: unknown[]) => {
      const url = String(args[0]);
      if (url.endsWith(KNOWN_PREFIX)) {
        throw new TypeError('fetch failed');
      }
      return fakeResponse(200, `${other.suffix}:77`);
    });

    const report = await checkVaultBreaches(
      [makeItem('a', 'Bank', PASSWORD_KNOWN), makeItem('b', 'Second', 'Second!Pass9')],
      KEY,
    );

    expect(report.failedCount).toBe(1);
    expect(report.breachedCount).toBe(1);
    expect(report.breachedItems).toEqual([{ itemId: 'b', title: 'Second', breachCount: 77 }]);
  });

  it('rejects with NETWORK_UNAVAILABLE when every request fails (offline)', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await expect(checkVaultBreaches([makeItem('a', 'Bank', PASSWORD_KNOWN)], KEY)).rejects.toThrow(
      'NETWORK_UNAVAILABLE',
    );
  });

  it('rejects with AbortError without fetching when signal is pre-aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      checkVaultBreaches(
        [makeItem('a', 'Bank', PASSWORD_KNOWN)],
        KEY,
        undefined,
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips items whose password cannot be decrypted', async () => {
    const corrupt: BreachCheckItem = {
      id: 'x',
      title: 'Corrupt',
      passwordEncrypted: Buffer.from('not-a-valid-blob').buffer as ArrayBuffer,
    };
    fetchMock.mockResolvedValue(fakeResponse(200, `${KNOWN_SUFFIX}:10`));

    const report = await checkVaultBreaches([corrupt, makeItem('a', 'Bank', PASSWORD_KNOWN)], KEY);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(report.totalChecked).toBe(1);
    expect(report.breachedCount).toBe(1);
  });

  it('never exceeds the max concurrency of 5 in-flight requests', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    fetchMock.mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight--;
      return fakeResponse(200, '');
    });

    const items = Array.from({ length: 8 }, (_, i) =>
      makeItem(`i${i}`, `Item ${i}`, `Distinct!Pass${i}x`),
    );
    const report = await checkVaultBreaches(items, KEY);

    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(maxInFlight).toBeLessThanOrEqual(HIBP_CONFIG.MAX_CONCURRENCY);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(report.failedCount).toBe(0);
    expect(report.totalChecked).toBe(8);
  });

  it('validates the master key before decrypting anything', async () => {
    await expect(
      checkVaultBreaches([makeItem('a', 'Bank', PASSWORD_KNOWN)], Buffer.alloc(8)),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

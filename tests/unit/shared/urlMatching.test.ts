import { describe, it, expect } from 'vitest';
import {
  MULTI_PART_PUBLIC_SUFFIXES,
  MULTI_TENANT_SUFFIXES,
  isValidUrlMatchMode,
  normalizeHostname,
  extractRegistrableDomain,
  getEffectivePort,
  normalizePathname,
  matchesUrlWithMode,
} from '../../../src/shared/urlMatching';

describe('urlMatching constants', () => {
  it('includes Indonesian and regional multi-part suffixes', () => {
    for (const suffix of [
      'co.id',
      'ac.id',
      'go.id',
      'or.id',
      'web.id',
      'my.id',
      'sch.id',
      'net.id',
      'biz.id',
      'mil.id',
      'desa.id',
      'ponpes.id',
      'co.uk',
      'com.sg',
      'com.my',
    ]) {
      expect(MULTI_PART_PUBLIC_SUFFIXES.has(suffix), suffix).toBe(true);
    }
  });

  it('includes multi-tenant hosting suffixes', () => {
    for (const suffix of ['github.io', 'vercel.app', 'netlify.app', 'pages.dev', 'web.app']) {
      expect(MULTI_TENANT_SUFFIXES.has(suffix), suffix).toBe(true);
    }
  });
});

describe('isValidUrlMatchMode', () => {
  it('accepts all 5 modes and rejects anything else', () => {
    for (const mode of ['base_domain', 'host', 'host_port', 'exact', 'never']) {
      expect(isValidUrlMatchMode(mode)).toBe(true);
    }
    expect(isValidUrlMatchMode('')).toBe(false);
    expect(isValidUrlMatchMode('subdomain')).toBe(false);
    expect(isValidUrlMatchMode(null)).toBe(false);
    expect(isValidUrlMatchMode(42)).toBe(false);
  });
});

describe('normalizeHostname', () => {
  it('lowercases, trims, and strips trailing dots', () => {
    expect(normalizeHostname('  Example.COM. ')).toBe('example.com');
    expect(normalizeHostname('example.com...')).toBe('example.com');
  });
});

describe('extractRegistrableDomain', () => {
  it('handles Indonesian multi-part TLDs', () => {
    expect(extractRegistrableDomain('ibank.bca.co.id')).toBe('bca.co.id');
    expect(extractRegistrableDomain('bca.co.id')).toBe('bca.co.id');
    expect(extractRegistrableDomain('login.ugm.ac.id')).toBe('ugm.ac.id');
    expect(extractRegistrableDomain('sso.bps.go.id')).toBe('bps.go.id');
    expect(extractRegistrableDomain('app.example.web.id')).toBe('example.web.id');
  });

  it('handles regional multi-part TLDs', () => {
    expect(extractRegistrableDomain('sub.example.co.uk')).toBe('example.co.uk');
    expect(extractRegistrableDomain('login.company.com.sg')).toBe('company.com.sg');
  });

  it('treats multi-tenant suffixes as separate registrable domains per tenant', () => {
    expect(extractRegistrableDomain('my-app.vercel.app')).toBe('my-app.vercel.app');
    expect(extractRegistrableDomain('other-app.vercel.app')).toBe('other-app.vercel.app');
    expect(extractRegistrableDomain('user.github.io')).toBe('user.github.io');
    expect(extractRegistrableDomain('sub.my-app.vercel.app')).toBe('my-app.vercel.app');
    expect(extractRegistrableDomain('vercel.app')).toBe('vercel.app');
  });

  it('returns plain host for regular domains, localhost, and IP addresses', () => {
    expect(extractRegistrableDomain('login.paypal.com')).toBe('paypal.com');
    expect(extractRegistrableDomain('paypal.com')).toBe('paypal.com');
    expect(extractRegistrableDomain('localhost')).toBe('localhost');
    expect(extractRegistrableDomain('192.168.1.10')).toBe('192.168.1.10');
    expect(extractRegistrableDomain('[::1]')).toBe('[::1]');
  });
});

describe('getEffectivePort & normalizePathname', () => {
  it('returns default ports when no explicit port exists', () => {
    expect(getEffectivePort(new URL('https://example.com'))).toBe(443);
    expect(getEffectivePort(new URL('http://example.com'))).toBe(80);
    expect(getEffectivePort(new URL('http://localhost:3000'))).toBe(3000);
  });

  it('normalizes trailing slashes except root', () => {
    expect(normalizePathname('/tenant-a/login/')).toBe('/tenant-a/login');
    expect(normalizePathname('/')).toBe('/');
    expect(normalizePathname('')).toBe('/');
    expect(normalizePathname('path')).toBe('/path');
  });
});

describe('matchesUrlWithMode', () => {
  it('base_domain matches same registrable domain, including subdomains', () => {
    expect(matchesUrlWithMode('https://paypal.com', 'https://login.paypal.com')).toBe(true);
    expect(matchesUrlWithMode('https://ibank.bca.co.id', 'https://m.bca.co.id')).toBe(true);
    expect(matchesUrlWithMode('https://ibank.bca.co.id', 'https://mail.mandiri.co.id')).toBe(false);
    expect(matchesUrlWithMode('https://a.vercel.app', 'https://b.vercel.app')).toBe(false);
    expect(matchesUrlWithMode('https://my-app.vercel.app', 'https://login.my-app.vercel.app')).toBe(
      true,
    );
    expect(matchesUrlWithMode('https://user-a.github.io', 'https://user-b.github.io')).toBe(false);
    expect(matchesUrlWithMode('https://a.go.id', 'https://b.go.id')).toBe(false);
  });

  it('base_domain uses exact host for localhost and IP addresses', () => {
    expect(matchesUrlWithMode('http://localhost:3000', 'http://localhost:8080')).toBe(true);
    expect(matchesUrlWithMode('http://127.0.0.1', 'http://127.0.0.1/login')).toBe(true);
    expect(matchesUrlWithMode('http://127.0.0.1', 'http://127.0.0.2')).toBe(false);
  });

  it('host requires the exact normalized hostname', () => {
    expect(matchesUrlWithMode('https://admin.corp.com/a', 'https://admin.corp.com/b', 'host')).toBe(
      true,
    );
    expect(matchesUrlWithMode('https://admin.corp.com', 'https://app.corp.com', 'host')).toBe(
      false,
    );
    expect(matchesUrlWithMode('https://EXAMPLE.com/', 'https://example.com/x', 'host')).toBe(true);
    expect(matchesUrlWithMode('https://www.example.com', 'https://example.com', 'host')).toBe(
      false,
    );
  });

  it('host_port compares hostname and effective port', () => {
    expect(
      matchesUrlWithMode('http://localhost:3000/login', 'http://localhost:3000/admin', 'host_port'),
    ).toBe(true);
    expect(matchesUrlWithMode('http://localhost:3000', 'http://localhost:8080', 'host_port')).toBe(
      false,
    );
    expect(
      matchesUrlWithMode('https://example.com', 'https://example.com:443/path', 'host_port'),
    ).toBe(true);
  });

  it('exact compares scheme, host, effective port, and normalized pathname', () => {
    expect(
      matchesUrlWithMode(
        'https://erp.co.id/tenant-a/login?next=1',
        'https://erp.co.id/tenant-a/login',
        'exact',
      ),
    ).toBe(true);
    expect(
      matchesUrlWithMode(
        'https://erp.co.id/tenant-a/login',
        'https://erp.co.id/tenant-b/login',
        'exact',
      ),
    ).toBe(false);
    expect(matchesUrlWithMode('https://erp.co.id/login', 'http://erp.co.id/login', 'exact')).toBe(
      false,
    );
    expect(matchesUrlWithMode('https://erp.co.id/login/', 'https://erp.co.id/login', 'exact')).toBe(
      true,
    );
  });

  it('never always rejects', () => {
    expect(matchesUrlWithMode('https://example.com', 'https://example.com', 'never')).toBe(false);
    expect(matchesUrlWithMode('https://example.com/a', 'https://example.com/a', 'never')).toBe(
      false,
    );
  });

  it('rejects invalid or empty URLs', () => {
    expect(matchesUrlWithMode('', 'https://example.com')).toBe(false);
    expect(matchesUrlWithMode('https://example.com', '')).toBe(false);
    expect(matchesUrlWithMode('javascript:alert(1)', 'javascript:alert(1)', 'exact')).toBe(false);
    expect(matchesUrlWithMode('not a url', 'https://example.com')).toBe(false);
  });

  it('defaults to base_domain when mode is omitted', () => {
    expect(matchesUrlWithMode('https://example.com', 'https://login.example.com')).toBe(true);
    expect(matchesUrlWithMode('https://a.co.id', 'https://b.co.id')).toBe(false);
  });
});

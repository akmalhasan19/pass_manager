/**
 * Precision URL Matching — shared module for Desktop Main Process and the
 * Browser Extension.
 *
 * Provides a curated subset of the Public Suffix List (including Indonesian
 * ccSLDs and multi-tenant hosting suffixes) plus per-item URL match modes.
 * No external dependencies.
 */

import type { UrlMatchMode } from './types';
import { URL_MATCH_MODES, DEFAULT_URL_MATCH_MODE } from './constants';

export { URL_MATCH_MODES, DEFAULT_URL_MATCH_MODE };

/**
 * Curated multi-part public suffixes (ccSLD). The final two labels of a
 * hostname are treated as a single suffix when they appear here.
 */
export const MULTI_PART_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  // Indonesia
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
  // Global & regional
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'net.uk',
  'nhs.uk',
  'com.au',
  'net.au',
  'org.au',
  'gov.au',
  'edu.au',
  'co.nz',
  'net.nz',
  'org.nz',
  'co.jp',
  'ne.jp',
  'or.jp',
  'ac.jp',
  'go.jp',
  'co.kr',
  'or.kr',
  'go.kr',
  'com.sg',
  'org.sg',
  'gov.sg',
  'edu.sg',
  'com.my',
  'org.my',
  'gov.my',
  'edu.my',
  'com.ph',
  'gov.ph',
  'co.th',
  'or.th',
  'ac.th',
  'go.th',
  'com.vn',
  'gov.vn',
  'edu.vn',
  'com.br',
  'org.br',
  'net.br',
  'gov.br',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'com.tw',
  'org.tw',
  'gov.tw',
  'co.in',
  'org.in',
  'gov.in',
  'ac.in',
  'co.za',
  'org.za',
  'gov.za',
  'com.mx',
  'org.mx',
  'com.tr',
  'org.tr',
  'com.hk',
  'org.hk',
  'gov.hk',
]);

/**
 * Multi-tenant hosting suffixes. Each tenant label below the suffix is its
 * own registrable domain (e.g. `a.vercel.app` never matches `b.vercel.app`).
 */
export const MULTI_TENANT_SUFFIXES: ReadonlySet<string> = new Set([
  'github.io',
  'gitlab.io',
  'vercel.app',
  'netlify.app',
  'pages.dev',
  'workers.dev',
  'web.app',
  'firebaseapp.com',
  'herokuapp.com',
  'appspot.com',
  'azurewebsites.net',
  'cloudfront.net',
  'amazonaws.com',
  'fly.dev',
  'railway.app',
  'onrender.com',
  'supabase.co',
]);

/** Type guard for the supported URL match modes. */
export function isValidUrlMatchMode(value: unknown): value is UrlMatchMode {
  return typeof value === 'string' && (URL_MATCH_MODES as readonly string[]).includes(value);
}

/** Lowercase, trim, and strip trailing dots from a hostname. */
export function normalizeHostname(hostname: string): string {
  return (hostname ?? '').trim().toLowerCase().replace(/\.+$/, '');
}

function isIpHost(host: string): boolean {
  if (host.includes(':')) return true; // IPv6 (with or without brackets)
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/**
 * Extract the registrable domain (eTLD+1) from a hostname.
 *
 * - Multi-tenant suffixes keep the tenant label: `my-app.vercel.app`.
 * - Multi-part public suffixes keep one extra label: `ibank.bca.co.id`
 *   becomes `bca.co.id`.
 * - IP addresses, `localhost`, and single-label hosts are returned as-is.
 */
export function extractRegistrableDomain(hostname: string): string {
  const host = normalizeHostname(hostname);
  if (!host) return '';
  if (!host.includes('.') || isIpHost(host)) return host;

  for (const suffix of MULTI_TENANT_SUFFIXES) {
    if (host === suffix) return host;
    if (host.endsWith(`.${suffix}`)) {
      const remaining = host.slice(0, host.length - suffix.length - 1);
      const tenant = remaining.split('.').pop() ?? '';
      return tenant ? `${tenant}.${suffix}` : suffix;
    }
  }

  const parts = host.split('.');
  if (parts.length <= 2) return host;

  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo)) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}

/** Effective port: explicit port or protocol default (443 / 80). */
export function getEffectivePort(parsedUrl: URL): number {
  if (parsedUrl.port) {
    const explicit = Number(parsedUrl.port);
    if (Number.isFinite(explicit)) return explicit;
  }
  if (parsedUrl.protocol === 'https:') return 443;
  if (parsedUrl.protocol === 'http:') return 80;
  return 0;
}

/** Normalize a pathname: leading slash, no trailing slash except root `/`. */
export function normalizePathname(pathname: string): string {
  let value = pathname || '/';
  if (!value.startsWith('/')) value = `/${value}`;
  if (value.length > 1) value = value.replace(/\/+$/, '');
  return value === '' ? '/' : value;
}

function parseUrlForMatch(input: string): URL | null {
  const trimmed = (input ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Evaluate whether `targetUrl` matches `storedUrl` under the given mode.
 * `'never'` always returns false. Invalid URLs never match.
 */
export function matchesUrlWithMode(
  storedUrl: string,
  targetUrl: string,
  mode: UrlMatchMode = 'base_domain',
): boolean {
  if (mode === 'never') return false;
  if (!isValidUrlMatchMode(mode)) return false;

  const stored = parseUrlForMatch(storedUrl);
  const target = parseUrlForMatch(targetUrl);
  if (!stored || !target) return false;

  const storedHost = normalizeHostname(stored.hostname);
  const targetHost = normalizeHostname(target.hostname);

  switch (mode) {
    case 'base_domain': {
      const storedRegistrable = extractRegistrableDomain(storedHost);
      const targetRegistrable = extractRegistrableDomain(targetHost);
      return storedRegistrable.length > 0 && storedRegistrable === targetRegistrable;
    }
    case 'host':
      return storedHost === targetHost;
    case 'host_port':
      return storedHost === targetHost && getEffectivePort(stored) === getEffectivePort(target);
    case 'exact':
      return (
        stored.protocol === target.protocol &&
        storedHost === targetHost &&
        getEffectivePort(stored) === getEffectivePort(target) &&
        normalizePathname(stored.pathname) === normalizePathname(target.pathname)
      );
    default:
      return false;
  }
}

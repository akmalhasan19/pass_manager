/**
 * Privacy-first favicon helpers for the popup.
 *
 * External favicon lookups are opt-in (`enableExternalFavicons === false` by
 * default). When disabled, callers render a deterministic local monogram
 * based on the item's hostname instead of contacting any external service.
 *
 * @module shared/favicon
 */

export function getFaviconUrl(url: string, enableExternalFavicons: boolean): string {
  if (!enableExternalFavicons) return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(parsed.hostname)}&sz=32`;
  } catch {
    return '';
  }
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

/** 1-2 uppercase initials derived from hostname (or title as fallback). */
export function getMonogram(url: string, title?: string): string {
  const host = hostnameOf(url);
  if (host) {
    const parts = host.split('.').filter(Boolean);
    const label = parts.length > 1 ? parts[0] : parts.join('');
    const letters = label.slice(0, 2);
    if (letters) return letters.toUpperCase();
  }
  const fallback = (title ?? '').trim().slice(0, 2);
  return (fallback || 'SP').toUpperCase();
}

const MONOGRAM_PALETTE = [
  '#2563eb',
  '#7c3aed',
  '#db2777',
  '#dc2626',
  '#d97706',
  '#059669',
  '#0891b2',
  '#4f46e5',
];

/** Deterministic color derived from the hostname. */
export function getMonogramColor(url: string): string {
  const host = hostnameOf(url);
  let hash = 0;
  for (let i = 0; i < host.length; i++) {
    hash = (hash * 31 + host.charCodeAt(i)) >>> 0;
  }
  return MONOGRAM_PALETTE[hash % MONOGRAM_PALETTE.length];
}

/**
 * Shared helper for the "Never for this site" domain blocklist.
 *
 * Stored in `chrome.storage.local` under `neverSaveDomains` as a normalized,
 * deduplicated, alphabetically sorted array of lowercase hostnames.
 *
 * @module shared/neverSaveDomains
 */

export const NEVER_SAVE_DOMAINS_KEY = 'neverSaveDomains';

/** Normalize a domain/hostname string for blocklist comparisons. */
export function normalizeDomainForBlocklist(domain: string): string {
  if (typeof domain !== 'string') return '';
  let value = domain.trim().toLowerCase();
  if (!value) return '';
  // Accept full URLs as well as bare hostnames.
  if (value.includes('://')) {
    try {
      value = new URL(value).hostname;
    } catch {
      return '';
    }
  }
  value = value.replace(/^www\./, '').replace(/\.+$/, '');
  return value;
}

function normalizeList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const set = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const normalized = normalizeDomainForBlocklist(entry);
    if (normalized) set.add(normalized);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

async function readStoredList(): Promise<string[]> {
  try {
    const result = await chrome.storage.local.get(NEVER_SAVE_DOMAINS_KEY);
    return normalizeList(result?.[NEVER_SAVE_DOMAINS_KEY]);
  } catch {
    return [];
  }
}

export async function getNeverSaveDomains(): Promise<string[]> {
  return readStoredList();
}

export async function addNeverSaveDomain(domain: string): Promise<string[]> {
  const normalized = normalizeDomainForBlocklist(domain);
  const current = await readStoredList();
  if (!normalized) return current;
  if (current.includes(normalized)) return current;
  const next = normalizeList([...current, normalized]);
  await chrome.storage.local.set({ [NEVER_SAVE_DOMAINS_KEY]: next });
  return next;
}

export async function removeNeverSaveDomain(domain: string): Promise<string[]> {
  const normalized = normalizeDomainForBlocklist(domain);
  const current = await readStoredList();
  const next = current.filter((entry) => entry !== normalized);
  if (next.length !== current.length) {
    await chrome.storage.local.set({ [NEVER_SAVE_DOMAINS_KEY]: next });
  }
  return next;
}

export async function clearNeverSaveDomains(): Promise<void> {
  await chrome.storage.local.set({ [NEVER_SAVE_DOMAINS_KEY]: [] });
}

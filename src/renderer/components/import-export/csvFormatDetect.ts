/**
 * Detects the browser CSV export format from the first header row.
 * Returns null when the headers do not match a known browser export.
 */
export function detectBrowserCsvFormat(content: string): 'chrome-csv' | 'firefox-csv' | null {
  if (!content) {
    return null;
  }
  const firstLine = content.split(/\r?\n/, 1)[0] ?? '';
  const headers = firstLine
    .replace(/^\uFEFF/, '')
    .split(',')
    .map((header) => header.replace(/^"|"$/g, '').trim().toLowerCase());
  const has = (name: string): boolean => headers.includes(name);

  if (has('httprealm') && has('formactionorigin') && has('timepasswordchanged')) {
    return 'firefox-csv';
  }
  if (has('name') && has('url') && has('username') && has('password')) {
    return 'chrome-csv';
  }
  return null;
}

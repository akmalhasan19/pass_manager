import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Security regression: sensitive renderer components must route clipboard
 * copies through the secure clipboard service (useSecureClipboard hook ->
 * main process), never through navigator.clipboard directly.
 */
const SENSITIVE_COMPONENTS = [
  'src/renderer/components/views/ItemDetailView.tsx',
  'src/renderer/components/views/FolderView.tsx',
  'src/renderer/components/otp/OtpWidget.tsx',
  'src/renderer/components/widgets/PasswordGenerator.tsx',
];

describe('security regression: no navigator.clipboard for sensitive data', () => {
  for (const relPath of SENSITIVE_COMPONENTS) {
    it(`${relPath} does not use navigator.clipboard`, () => {
      const path = join(process.cwd(), relPath);
      expect(existsSync(path)).toBe(true);

      const source = readFileSync(path, 'utf8');
      expect(source).not.toContain('navigator.clipboard');
      expect(source).toContain('useSecureClipboard');
    });
  }
});

import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@app-shared': resolve(__dirname, '../src/shared'),
    },
  },
  test: {
    globals: true,
    include: ['tests/**/*.test.ts'],
    testTimeout: 10000,
    // Environment is set per-file using // @vitest-environment directive
    // Default is 'node' for crypto tests; content tests use 'jsdom'
  },
});

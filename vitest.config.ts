import { defineConfig } from 'vitest/config';
import { resolve } from 'path';

export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared'),
      '@app-shared': resolve(__dirname, 'src/shared'),
      '@main': resolve(__dirname, 'src/main'),
      '@renderer': resolve(__dirname, 'src/renderer'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    setupFiles: [],
    include: ['tests/**/*.test.{ts,tsx}'],
    exclude: ['node_modules', 'dist', 'dist-electron'],
    environmentMatchGlobs: [['tests/unit/components/**', 'jsdom']],
    // Integration/performance suites perform real Argon2id derivations
    // and bulk seeding; under parallel workers a single derivation can
    // exceed the 5s default. Internal budget assertions (e.g. the 60s
    // migration UX budget) still enforce the real limits.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Argon2id derivations are CPU-saturating: with the default
    // one-worker-per-core pool, latency-sensitive benchmarks measure
    // scheduler contention instead of steady-state performance.
    poolOptions: {
      forks: { maxForks: 4, minForks: 1 },
    },
  },
});

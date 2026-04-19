import { defineConfig } from 'vitest/config';

/**
 * Vitest configuration for integration tests.
 *
 * These tests run against a live local Supabase instance and are NOT
 * included in the standard `pnpm test` or coverage runs.
 *
 * Prerequisites:
 *   pnpm supabase start
 *
 * Run with:
 *   pnpm test:integration
 */
export default defineConfig({
  test: {
    include: ['packages/shared/test/db/**/*.test.ts'],
    // DB round-trips can be slow on first run (cold Docker containers)
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Run serially to avoid connection pool contention on the local stack
    pool: 'forks',
    poolOptions: {
      forks: { maxForks: 1 },
    },
  },
});

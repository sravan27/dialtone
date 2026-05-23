import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/**/test/**/*.test.ts', 'apps/admin/test/**/*.test.ts', 'apps/kitchen/test/**/*.test.ts'],
    // Integration tests in test/db/ require a live Supabase instance.
    // They run separately via `pnpm test:integration`.
    exclude: ['**/test/db/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      // index.ts re-export barrels and generated types are excluded.
      // supabase/client.ts is implemented code; included from M3 onwards.
      include: [
        'packages/shared/src/*.ts',
        'packages/shared/src/supabase/client.ts',
        'packages/shared/src/voice/*.ts',
        'packages/shared/src/payment/*.ts',
        'packages/shared/src/branding/*.ts',
        'packages/shared/src/policy/*.ts',
        'packages/shared/src/carrier/*.ts',
        'packages/shared/src/carrier/doordash/*.ts',
        'apps/admin/src/lib/*.ts',
        'apps/kitchen/src/lib/*.ts',
      ],
      exclude: [
        'packages/shared/src/index.ts',
        'packages/shared/src/supabase/index.ts',
        'packages/shared/src/supabase/types.ts',
        'packages/shared/src/voice/index.ts',
        'packages/shared/src/payment/index.ts',
        'packages/shared/src/branding/index.ts',
        'packages/shared/src/policy/index.ts',
        'packages/shared/src/carrier/index.ts',
        // types.ts is interface declarations only — no runtime code to cover.
        'packages/shared/src/carrier/types.ts',
        // Admin's branding.ts is a one-line re-export shim. Implementation
        // and tests live in packages/shared/branding.
        'apps/admin/src/lib/branding.ts',
      ],
      thresholds: {
        lines: 85,
        functions: 85,
        branches: 85,
        statements: 85,
      },
    },
  },
});

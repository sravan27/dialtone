import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/**/test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      // index.ts is a re-export barrel with no logic — excluded from coverage.
      // Supabase client files (src/supabase/*) are scaffolded stubs that won't
      // have real test coverage until M3. Excluded until implemented.
      include: ['packages/shared/src/*.ts'],
      exclude: ['packages/shared/src/index.ts', '**/supabase/**'],
      thresholds: {
        lines: 85,
        functions: 85,
        branches: 85,
        statements: 85,
      },
    },
  },
});

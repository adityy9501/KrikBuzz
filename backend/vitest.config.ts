import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 120_000,
    // Integration suites share one Aiven database; run files sequentially so
    // migrations/setup and match fixtures never race each other.
    fileParallelism: false,
  },
});

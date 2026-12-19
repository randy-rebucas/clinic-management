import { defineConfig } from 'vitest/config';
import path from 'path';

/**
 * Integration tests: the Postgres data layer (lib/data/*, lib/db/*) against a real database.
 *
 *   pnpm test:int        needs the local Docker Postgres (pnpm db:pg:up)
 *
 * They use their own database, clinic_test, recreated from drizzle/ on every run, so they never
 * touch the copied data in clinic_management.
 */
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['__tests__/integration/**/*.int.test.ts'],
    globalSetup: ['__tests__/integration/global-setup.ts'],
    // One database: files run one after another so their truncates don't collide.
    fileParallelism: false,
    // A busy machine makes a test with many queries pass the default 5 s.
    testTimeout: 20_000,
    env: {
      MONGODB_URI: 'mongodb://127.0.0.1:1/vitest-no-db',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://clinic:clinic@127.0.0.1:5432/clinic_test',
      NODE_ENV: 'test',
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './'),
      'server-only': path.resolve(__dirname, 'node_modules/server-only/empty.js'),
    },
  },
});

import { defineConfig } from 'vitest/config';

/** Engine, protocol and client sync tests. Runs in Node with an in-memory IndexedDB. */
export default defineConfig({
  test: {
    name: 'unit',
    include: ['test/unit/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['fake-indexeddb/auto'],
  },
});

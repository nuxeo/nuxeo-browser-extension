// Tests that run the built extension (dist/chrome) in headless Chrome for
// Testing against a mock Nuxeo server: the smoke test (`pnpm test:smoke`) and
// the popup functional tests (`pnpm test:popup`), which build the extension
// first. The unit tests use vitest.config.js.
// eslint-disable-next-line import/no-unresolved -- an "exports" subpath, unknown to eslint-plugin-import
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/extension/**/*.test.js'],
    environment: 'node',
    globalSetup: ['test/extension/support/global-setup.js'],
    // Each test starts its own browser; one test file at a time keeps the machine responsive.
    fileParallelism: false,
    testTimeout: 60000,
    hookTimeout: 60000,
  },
});

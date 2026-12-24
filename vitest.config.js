// Unit tests (BDE-361). Kept separate from vite.config.js, which is the build
// configuration and needs BUILD_ENTRY; Vitest reads this file instead of it.
// eslint-disable-next-line import/no-unresolved -- an "exports" subpath, unknown to eslint-plugin-import
import { defineConfig } from 'vitest/config';

// Coverage floors per file, [statements, branches, functions, lines]: 5 points
// below each file's BDE-361 baseline, so that losing the tests of one module
// fails the run. The baseline counts all tests, the known failures included.
const FILE_FLOORS = {
  'src/content/main.js': [79, 86, 95, 79],
  'src/main/browser-store.js': [95, 95, 95, 95],
  'src/main/connect-locator.js': [95, 95, 95, 95],
  'src/main/content-script.js': [95, 95, 95, 95],
  'src/main/cookie-manager.js': [95, 95, 95, 95],
  'src/main/declarative-net-engine.js': [95, 92, 95, 95],
  'src/main/designer-live-preview.js': [94, 93, 95, 94],
  'src/main/desktop-notifier.js': [95, 95, 95, 95],
  'src/main/document-browser.js': [77, 90, 85, 77],
  'src/main/groovy/connect-location.js': [95, 95, 95, 95],
  'src/main/groovy/connect-registration.js': [95, 95, 95, 95],
  'src/main/groovy/developed-studio-projects.js': [95, 95, 95, 95],
  'src/main/groovy/index.js': [95, 95, 95, 95],
  'src/main/groovy/installed-addons.js': [95, 95, 95, 95],
  'src/main/groovy/register-developed-studio-project.js': [95, 95, 95, 95],
  'src/main/json-highlighter.js': [89, 87, 95, 89],
  'src/main/main-chrome.js': [95, 95, 95, 95],
  'src/main/main-firefox.js': [95, 95, 95, 95],
  'src/main/repository-indexer.js': [95, 95, 95, 95],
  'src/main/runtime-build-info.js': [95, 95, 95, 95],
  'src/main/server-connector.js': [91, 95, 91, 91],
  'src/main/service-worker-component.js': [91, 88, 95, 91],
  'src/main/service-worker.js': [93, 89, 95, 93],
  'src/main/studio-hot-reloader.js': [56, 79, 95, 56],
  'src/main/tab-navigation-handler.js': [95, 95, 95, 95],
  'src/service-worker-bridge.js': [95, 95, 95, 95],
};

const floorsOf = ([statements, branches, functions, lines]) => ({
  statements, branches, functions, lines,
});

export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.js'],
    environment: 'node',
    setupFiles: ['test/unit/support/setup.js'],
    restoreMocks: true,
    unstubGlobals: true,
    unstubEnvs: true,
    silent: 'passed-only',
    // A regression that loops in microtasks (for example a component walk that
    // follows the worker back-reference) cannot be stopped by the test timeout.
    // A smaller heap makes such a run fail in seconds instead of minutes.
    pool: 'forks',
    poolOptions: { forks: { execArgv: ['--max-old-space-size=1024'] } },
    coverage: {
      provider: 'v8',
      include: ['src/main/**/*.js', 'src/service-worker-bridge.js', 'src/content/**/*.js'],
      reporter: ['text', 'html', 'json-summary'],
      reportsDirectory: 'coverage/unit',
      thresholds: {
        // The whole layer, 1 point below its BDE-361 baseline
        // (statements 95.07, branches 97.47, functions 99, lines 95.07).
        ...floorsOf([94, 96, 98, 94]),
        ...Object.fromEntries(Object.entries(FILE_FLOORS).map(([file, floors]) => [file, floorsOf(floors)])),
      },
    },
  },
});

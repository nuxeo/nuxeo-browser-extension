/*
 * Runs before every unit test file (vitest.config.js `setupFiles`).
 *
 * - Replaces the `nuxeo` client with the fake from fake-nuxeo.js, so the real
 *   client (and its node-fetch HTTP stack) is never loaded.
 * - Installs a fresh fake `chrome` global before each test.
 * - Blocks network access: global fetch rejects unless a test stubs it with
 *   vi.stubGlobal('fetch', ...). Stubs are undone after each test
 *   (`unstubGlobals` in vitest.config.js). If the code drops that rejection,
 *   it is still reported as unhandled, so a stray request cannot go unnoticed.
 */
import {
  afterEach, beforeEach, vi,
} from 'vitest';

import { createFakeChrome, reportingDroppedRejections } from './fake-chrome';
import { nuxeoServer } from './fake-nuxeo';

vi.mock('nuxeo', () => import('./fake-nuxeo'));

export const blockedFetch = (input) => Promise.reject(new Error(
  `Network access is disabled in unit tests (fetch ${input}). Stub it with vi.stubGlobal('fetch', ...).`,
));

beforeEach(() => {
  vi.stubGlobal('chrome', createFakeChrome());
  vi.stubGlobal('fetch', vi.fn((input) => reportingDroppedRejections(blockedFetch(input))));
  nuxeoServer.reset();
});

afterEach(() => {
  vi.useRealTimers();
  // See MAX_CONNECTS_PER_TEST in fake-nuxeo.js.
  if (nuxeoServer.connectLoop) throw new Error(nuxeoServer.connectLoop);
});

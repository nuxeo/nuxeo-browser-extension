/*
 * Smoke test of the built extension (BDE-362).
 *
 * It loads dist/chrome, as users install it, in headless Chrome for Testing,
 * against a mock Nuxeo server on 127.0.0.1 (support/mock-nuxeo-server.js), and
 * checks that:
 * - the extension installs and its service worker starts without an error;
 * - the worker answers the component inventory request of a UI page;
 * - its content script runs in web pages;
 * - the popup, opened over a Nuxeo tab, connects and shows the server;
 * - the popup, about, json and es-reindex pages log no error, except the errors
 *   of catalogued defects (test/README.md), which are known failures.
 * Features are not tested in depth here: the unit tests and the popup
 * functional tests do that. `pnpm test:smoke` builds the extension first.
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it,
} from 'vitest';

import { COMPONENT_NAMES } from '../unit/support/helpers';
import { DIST, describeError, launchExtension } from './support/extension-browser';
import {
  PRODUCT_VERSION, STUDIO_PROJECT, startMockNuxeo, startWebsite,
} from './support/mock-nuxeo-server';

// Whether dist/chrome is a development build (pnpm build:chrome) or a production
// one (NODE_ENV=production, as releases are built), from the global setup; null
// when its service worker did not activate.
const { developmentMode } = inject('build');

const MANIFEST = JSON.parse(fs.readFileSync(path.join(DIST, 'manifest.json'), 'utf8'));

let mock;
let website;
let extension;

beforeAll(async () => {
  mock = await startMockNuxeo();
  website = await startWebsite();
});

afterAll(async () => {
  await (mock && mock.close());
  await (website && website.close());
});

beforeEach(async () => {
  mock.requests.length = 0;
  website.requests.length = 0;
  extension = await launchExtension();
});

afterEach(async () => {
  await (extension && extension.close());
});

const extensionErrors = () => extension.errors.ofExtension(extension.extensionId);

async function waitUntil(condition, description, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeout} ms waiting until ${description}`);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
}

/** Opens the popup over a mock Nuxeo tab and waits until it shows the connected server. */
async function openConnectedPopup() {
  const tab = await extension.openPage(mock.webUiUrl);
  const popup = await extension.openPopup();
  await extension.waitFor(popup, 'the popup shows the connected server', (serverUrl) => {
    const element = document.querySelector('div.server-name-url');
    return element !== null && element.textContent === serverUrl;
  }, mock.serverUrl);
  return { tab, popup };
}

// The pages the smoke test opens, each opened and waited for the way a user sees it.
const PAGES = {
  popup: async () => (await openConnectedPopup()).popup,
  about: async () => {
    const page = await extension.openExtensionPage('about/index.html');
    await extension.waitFor(page, 'the about page shows the version', () => document.querySelector('#version').textContent.trim() !== '');
    return page;
  },
  json: () => extension.openExtensionPage('json/index.html'),
  'es-reindex': () => extension.openExtensionPage('es-reindex/index.html'),
};

// Errors that a catalogued defect makes a page log today (test/README.md, "Known defects at baseline").
const KNOWN_ERRORS = [
  {
    kd: 'KD-64',
    page: 'popup',
    // In a production build, the popup's unguarded asDevelopmentMode() call rejects unhandled with
    // the bridge's ComponentError for 'DevelopmentMode.asPromise unavailale' (sic). Both names come
    // from class names: if the bundler stops keeping them, this error no longer matches and fails.
    matches: (entry) => entry.kind === 'exception'
      && String(entry.text).startsWith('ComponentError: ')
      && /"message":"DevelopmentMode\.asPromise /.test(entry.details || ''),
  },
];

const isKnownError = (page, entry) => KNOWN_ERRORS.some((known) => known.page === page && known.matches(entry));

describe('the built extension in headless Chrome for Testing', () => {
  it('installs, and the service worker of its manifest starts without an error', async () => {
    await extension.settle();

    expect(extension.worker.url()).toBe(extension.urlOf(MANIFEST.background.service_worker));
    expect(extensionErrors().map(describeError)).toEqual([]);
  });

  // The worker compares constructor names at run time (service-worker-component.js: 'DevelopmentMode',
  // and '<Class>.<member>' messages), so a production bundle must keep class names (terser keep_classnames).
  it('keeps the class names that the worker compares at run time', async () => {
    const names = await extension.worker.evaluate(() => ({
      worker: globalThis.nuxeoWebExtension.constructor.name,
      developmentMode: globalThis.nuxeoWebExtension.developmentMode.constructor.name,
      serverConnector: globalThis.nuxeoWebExtension.serverConnector.constructor.name,
    }));

    expect(names).toEqual({ worker: 'ServiceWorker', developmentMode: 'DevelopmentMode', serverConnector: 'ServerConnector' });
  });

  it('answers the component inventory request that a UI page sends first', async () => {
    const answer = await extension.sendRuntimeMessage({
      extension: 'nuxeo-web-extension', component: 'componentInventory', action: 'list', params: [],
    });

    expect(answer).toEqual(COMPONENT_NAMES);
  });

  it('runs its content script in web pages, which asks the page origin whether it is a Nuxeo server', async () => {
    await extension.openPage(mock.webUiUrl);
    // The worker's own requests are not same-origin: this one comes from the page.
    await waitUntil(
      () => mock.requests.some(({ path: requested, fetchSite }) => requested === '/nuxeo/json/cmis' && fetchSite === 'same-origin'),
      'the Nuxeo page asked /nuxeo/json/cmis',
    );

    await extension.openPage(website.pageUrl);
    await waitUntil(
      () => website.requests.some(({ path: requested }) => requested === '/nuxeo/json/cmis'),
      'the other website was asked /nuxeo/json/cmis',
    );
  });

  it('opens the popup over a Nuxeo tab, which connects to the server and shows it', async () => {
    const { popup } = await openConnectedPopup();
    await extension.settle();

    // No alert (SweetAlert2) over the popup, such as "Oops... An internal error comes up while loading the popup!".
    await expect(popup.$eval('.swal2-popup', (element) => element.innerText).catch(() => null)).resolves.toBeNull();
    await expect(popup.$eval('#platform-version', (element) => element.textContent.trim())).resolves.toBe(PRODUCT_VERSION);
    await expect(popup.$eval('div.studio-package-name', (element) => element.textContent)).resolves.toBe(STUDIO_PROJECT);
    expect(mock.requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'POST', path: '/nuxeo/api/v1/automation/login', status: 200 }),
      expect.objectContaining({ method: 'GET', path: '/nuxeo/api/v1/user/Administrator', status: 200 }),
      expect.objectContaining({ script: 'installed-addons', status: 200 }),
      expect.objectContaining({ script: 'connect-registration', status: 200 }),
    ]));
    // The toolbar action stays enabled on the server tab, without the disconnected badge.
    const action = await extension.worker.evaluate(async (pattern) => {
      const [tab] = await chrome.tabs.query({ url: pattern });
      return {
        enabled: await chrome.action.isEnabled(tab.id),
        badge: await chrome.action.getBadgeText({ tabId: tab.id }),
      };
    }, `${mock.origin}/*`);
    expect(action).toEqual({ enabled: true, badge: '' });
  });
});

describe('page health: no uncaught error or console error', () => {
  it.each(Object.keys(PAGES))('the %s page logs no error, except those of catalogued defects', async (page) => {
    await PAGES[page]();
    await extension.settle(1000);

    const unexpected = extensionErrors().filter((entry) => !isKnownError(page, entry));
    expect(unexpected.map(describeError)).toEqual([]);
  });

  it.skipIf(developmentMode !== false).fails('KD-64: the popup of a production build logs no error', async () => {
    await PAGES.popup();
    await extension.settle(1000);

    expect(extensionErrors().map(describeError)).toEqual([]);
  });
});

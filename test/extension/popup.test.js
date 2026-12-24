/*
 * Functional tests of the popup, in the built extension.
 *
 * Each test opens the real popup over a mock Nuxeo tab (support/mock-nuxeo-server.js),
 * in headless Chrome for Testing, drives one feature the way a user does, and
 * checks its outcome: what the popup shows, the request the mock server
 * received, the tab Chrome opened, the notification the worker created. After
 * every passing test, the extension must have reported no error other than
 * those of catalogued defects (support/known-errors.js).
 *
 * Flows that a catalogued defect breaks are known failures (it.fails) that cite
 * it (test/README.md, "Known defects at baseline").
 *
 * The Connect settings form exists only in a development build, so
 * `pnpm test:popup` builds one; on a production build those tests are skipped.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  afterEach, beforeEach, describe, expect, inject, it,
} from 'vitest';

import {
  DIST, describeError, launchExtension, waitUntil,
} from './support/extension-browser';
import { unexpectedErrors } from './support/known-errors';
import {
  MEMBER, PRODUCT_VERSION, STUDIO_PROJECT, documentEntity, startMockNuxeo,
} from './support/mock-nuxeo-server';

const { developmentMode } = inject('build');

const MANIFEST = JSON.parse(fs.readFileSync(path.join(DIST, 'manifest.json'), 'utf8'));

const INVOICE = documentEntity({
  uid: '5f2a8a5e-7a4b-4c1d-9e2f-0123456789ab',
  path: '/default-domain/workspaces/finance/invoice-2023',
  title: 'Invoice 2023',
  majorVersion: 1,
  minorVersion: 2,
});
const REPORT = documentEntity({
  uid: '6a3b9b6f-8b5c-4d2e-8f30-1234567890bc',
  path: '/default-domain/workspaces/finance/q4-report',
  title: 'Q4 report',
  type: 'Note',
  icon: '/icons/note.gif',
});

let mock;
let extension;

beforeEach(async () => {
  mock = await startMockNuxeo();
  extension = await launchExtension();
});

afterEach(async ({ task }) => {
  try {
    if (!task.fails) {
      await extension.settle(300);
      expect(unexpectedErrors(extension).map(describeError), 'errors reported by the extension').toEqual([]);
    }
  } finally {
    await extension.close();
    await mock.close();
  }
});

const sha512 = (text) => createHash('sha512').update(text).digest('hex');

/** Changes fields of the Connect registration that the server reports. */
function registration(fields) {
  const original = mock.scripts['connect-registration'];
  mock.scripts['connect-registration'] = () => ({ ...original(), ...fields });
}

/** Opens a tab (a Web UI page by default), then the popup over it, connected to the server. */
async function openPopup(tabUrl = mock.webUiUrl) {
  const tab = await extension.openPage(tabUrl);
  const popup = await extension.openPopup();
  await extension.waitFor(popup, 'the popup shows the connected server', (serverUrl) => {
    const element = document.querySelector('div.server-name-url');
    return element !== null && element.textContent === serverUrl;
  }, mock.serverUrl);
  return { tab, popup };
}

const isShown = (page, selector) => page.$eval(selector, (element) => {
  const style = getComputedStyle(element);
  return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
});

const textOf = (page, selector) => page.$eval(selector, (element) => element.textContent.trim());

/** The SweetAlert2 dialog shown over a page, once it is shown. */
async function dialogOf(page) {
  await page.waitForSelector('.swal2-popup', { visible: true, timeout: 10000 });
  return {
    title: await textOf(page, '.swal2-title'),
    text: await textOf(page, '.swal2-html-container'),
    confirm: await textOf(page, '.swal2-confirm'),
  };
}

const searchRequests = () => mock.requests.filter((request) => request.path === '/nuxeo/api/v1/search/execute');
const serverTabLoads = () => mock.requests.filter((request) => request.path === '/nuxeo/ui/').length;

/** Types in the search field; the popup searches one second after the last key. */
async function search(popup, input) {
  const before = searchRequests().length;
  await popup.type('#search', input);
  return before;
}

/** The page Chrome opened for the extension's JSON view, once it shows highlighted JSON. */
async function jsonView() {
  const target = await extension.browser.waitForTarget(
    (candidate) => candidate.type() === 'page' && candidate.url() === extension.urlOf('json/index.html'),
    { timeout: 15000 },
  );
  const page = await target.asPage();
  await extension.waitFor(page, 'the JSON view is highlighted', () => document.querySelector('#json-string .hljs-attr') !== null);
  return page;
}

/** Opens the Elasticsearch re-index page in the popup. */
async function openReindexPage(popup) {
  await popup.click('#reindex-es-button');
  await popup.waitForSelector('#reindex-page', { timeout: 10000 });
}

describe('connection and state display', () => {
  it('shows the connected server, its platform version and the Studio project to an administrator', async () => {
    const { popup } = await openPopup();

    await expect(textOf(popup, '#platform-version')).resolves.toBe(PRODUCT_VERSION);
    await expect(textOf(popup, 'div.studio-package-name')).resolves.toBe(STUDIO_PROJECT);
    await expect(isShown(popup, '#studio-buttons')).resolves.toBe(true);
    await expect(isShown(popup, '#main-page > .buttons')).resolves.toBe(true);
    await expect(isShown(popup, '#no-admin-rights')).resolves.toBe(false);
    // The popup's Bootstrap stylesheet is applied.
    await expect(popup.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bs-blue').trim()))
      .resolves.not.toBe('');
  });

  it('shows that no Studio project is associated with the server, and notifies it', async () => {
    registration({ package: undefined });
    mock.scripts['developed-studio-projects'] = () => ({ developmentMode: true, projects: [] });

    const { popup } = await openPopup();
    await waitUntil(async () => (await textOf(popup, 'div.studio-package-name')) !== '', 'the Studio project is shown');

    await expect(textOf(popup, 'div.studio-package-name')).resolves.toBe('<No associated Studio project>');
    await expect(extension.notifications()).resolves.toContainEqual({
      id: 'nuxeo-web-extension-no_studio_project',
      options: expect.objectContaining({ title: 'No associated Studio project' }),
    });
  });

  it('hides the actions from a user who is not an administrator and says why', async () => {
    mock.user = MEMBER;

    const { popup } = await openPopup();
    await extension.settle();

    await expect(isShown(popup, '#main-page > .buttons')).resolves.toBe(false);
    await expect(isShown(popup, '#no-admin-rights')).resolves.toBe(true);
    // The administrator-only Groovy scripts are not run.
    expect(mock.requests.filter((request) => request.script)).toEqual([]);
  });

  it('shows that the server is not in development mode and explains how to enable it', async () => {
    registration({ developmentMode: false });

    const { popup } = await openPopup();
    await popup.waitForSelector('#hot-reload-message', { visible: true, timeout: 10000 });
    await popup.click('#hot-reload-message a');
    const dialog = await dialogOf(popup);

    expect(dialog.title).toBe('Info!');
    expect(dialog.text).toContain('org.nuxeo.dev=true');
    expect(dialog.text).toContain('org.nuxeo.runtime.reload_strategy=standby');
  });
});

describe('search', () => {
  it('searches the full text and shows each result with its title, version, parent folder and icon', async () => {
    mock.searchResults = [INVOICE, REPORT];
    const { popup } = await openPopup();

    await search(popup, 'invoice');
    await popup.waitForSelector('tr.search-result', { timeout: 10000 });

    expect(searchRequests().map(({ query }) => query)).toEqual([
      { query: 'SELECT * FROM Document WHERE ecm:fulltext = "invoice"', sortBy: 'dc:modified' },
    ]);
    await expect(popup.$$eval('td.doc-title', (cells) => cells.map((cell) => cell.textContent))).resolves
      .toEqual(['Invoice 2023 v1.2', 'Q4 report']);
    await expect(popup.$$eval('td.doc-path', (cells) => cells.map((cell) => cell.textContent))).resolves
      .toEqual(['/default-domain/workspaces/finance/', '/default-domain/workspaces/finance/']);
    await expect(popup.$$eval('img.doc-icon', (images) => images.map((image) => image.getAttribute('src')))).resolves
      .toEqual([`${mock.serverUrl}/icons/file.gif`, `${mock.serverUrl}/icons/note.gif`]);
  });

  it('shows a title with HTML-like text and quotes as plain text', async () => {
    const title = '<img src=x onerror="window.injected=true"><b>Q4</b> "final" & it\'s';
    mock.searchResults = [documentEntity({ ...REPORT, uid: REPORT.uid, title })];
    const { popup } = await openPopup();

    await search(popup, 'final');
    await popup.waitForSelector('tr.search-result', { timeout: 10000 });

    await expect(textOf(popup, 'td.doc-title')).resolves.toBe(title);
    await expect(popup.$$eval('td.doc-title *', (elements) => elements.length)).resolves.toBe(0);
    await expect(popup.evaluate(() => window.injected)).resolves.toBeUndefined();
  });

  it('escapes a quote of the searched term in the NXQL it sends', async () => {
    const { popup } = await openPopup();

    await search(popup, 'O\'Brien');
    await waitUntil(() => searchRequests().length > 0, 'the popup searched');

    expect(searchRequests()[0].query.query).toBe('SELECT * FROM Document WHERE ecm:fulltext = "O\\\'Brien"');
  });

  it('sends an NXQL query as typed, with its single quotes turned into double quotes', async () => {
    const { popup } = await openPopup();

    await search(popup, 'SELECT * FROM Note WHERE dc:title = \'Q4\'');
    await waitUntil(() => searchRequests().length > 0, 'the popup searched');

    expect(searchRequests()[0].query.query).toBe('SELECT * FROM Note WHERE dc:title = "Q4"');
  });

  it('shows the searched term, sanitised by DOMPurify, when nothing matches', async () => {
    const { popup } = await openPopup();

    await search(popup, '<img src=x onerror=alert(1)>budget');
    await popup.waitForSelector('.no-result', { visible: true, timeout: 10000 });

    await expect(textOf(popup, '#search-term')).resolves.toBe('<img src="x">budget');
    await expect(popup.$$eval('#search-results tr', (rows) => rows.length)).resolves.toBe(0);
  });

  it('opens a result in Web UI in a new tab', async () => {
    mock.searchResults = [INVOICE];
    const { popup } = await openPopup();
    await search(popup, 'invoice');
    await popup.waitForSelector('td.doc-title', { timeout: 10000 });

    await popup.click('td.doc-title');

    await waitUntil(async () => (await extension.createdTabs()).length === 1, 'a tab was opened');
    await expect(extension.createdTabs()).resolves.toEqual([
      expect.objectContaining({ url: `${mock.serverUrl}/ui/#!/doc/${INVOICE.uid}` }),
    ]);
  });

  it('opens the JSON of a result, highlighted by highlight.js, from its JSON icon', async () => {
    mock.searchResults = [INVOICE];
    mock.documents = [INVOICE];
    const { popup } = await openPopup();
    await search(popup, 'invoice');
    await popup.waitForSelector('.json-icon', { timeout: 10000 });

    await popup.click('.json-icon');
    const page = await jsonView();

    expect(mock.requests).toContainEqual(expect.objectContaining({ path: `/nuxeo/api/v1/repo/default/id/${INVOICE.uid}`, status: 200 }));
    await expect(textOf(page, '#json-string')).resolves.toContain(`"uid": "${INVOICE.uid}"`);
  });

  it('opens the JSON of a document whose path is typed in the search field', async () => {
    mock.documents = [INVOICE];
    const { popup } = await openPopup();

    await search(popup, INVOICE.path);
    const page = await jsonView();

    await expect(textOf(page, '#json-string')).resolves.toContain(`"path": "${INVOICE.path}"`);
  });

  it('opens the JSON of the document the server tab shows', async () => {
    mock.documents = [INVOICE];
    const { popup } = await openPopup(`${mock.serverUrl}/ui/#!/doc/${INVOICE.uid}`);
    await popup.waitForSelector('#export-current', { visible: true, timeout: 10000 });

    await popup.click('#export-current');
    const page = await jsonView();

    await expect(textOf(page, '#json-string')).resolves.toContain(`"title": "${INVOICE.title}"`);
  });

  it.fails('KD-66: tells the user when the search fails on the server', async () => {
    mock.searchResults = null; // the search answers 500
    const { popup } = await openPopup();

    await search(popup, 'invoice');
    await waitUntil(() => searchRequests().length > 0, 'the popup searched');
    await extension.settle(1500);

    await expect(extension.notifications()).resolves.toContainEqual(expect.objectContaining({ id: 'nuxeo-web-extension-error' }));
    expect(unexpectedErrors(extension).map(describeError)).toEqual([]);
  });

  it.fails('KD-67: escapes every quote of the searched term in the NXQL it sends', async () => {
    const { popup } = await openPopup();

    await search(popup, 'say "hi" and "bye"');
    await waitUntil(() => searchRequests().length > 0, 'the popup searched');

    expect(searchRequests()[0].query.query).toBe('SELECT * FROM Document WHERE ecm:fulltext = "say \\"hi\\" and \\"bye\\""');
  });
});

describe('Studio and developer actions', () => {
  it('hot reloads the Studio project, notifies the success and reloads the server tab', async () => {
    const { popup } = await openPopup();
    const loads = serverTabLoads();

    await popup.click('#hot-reload-button');
    await waitUntil(() => serverTabLoads() > loads, 'the server tab reloaded');

    expect(mock.operationCalls('Service.HotReloadStudioSnapshot').map(({ params }) => params)).toEqual([{ validate: true }]);
    await expect(extension.notifications()).resolves.toContainEqual({
      id: 'nuxeo-web-extension-hot_reload',
      options: expect.objectContaining({ title: 'Success!', message: 'Studio project hot reloaded.' }),
    });
  });

  it('notifies a hot reload that the server reports as failed', async () => {
    mock.operations['Service.HotReloadStudioSnapshot'] = () => [{ status: 'error', message: 'The Studio snapshot is not valid.' }];
    const { popup } = await openPopup();

    await popup.click('#hot-reload-button');
    await waitUntil(async () => (await extension.notifications()).length > 0, 'a notification was created');

    await expect(extension.notifications()).resolves.toContainEqual({
      id: 'nuxeo-web-extension-hot_reload',
      options: expect.objectContaining({ title: 'Error', message: 'The Studio snapshot is not valid.' }),
    });
  });

  it.fails('KD-16: reports a hot reload request that the server refuses with its error, not an internal error', async () => {
    mock.operations['Service.HotReloadStudioSnapshot'] = () => ({
      status: 500,
      type: 'application/json',
      body: JSON.stringify({ 'entity-type': 'exception', status: 500, message: 'Snapshot unavailable' }),
    });
    const { popup } = await openPopup();

    await popup.click('#hot-reload-button');
    await waitUntil(async () => (await extension.notifications()).length > 0, 'a notification was created');
    await extension.settle(1000);

    await expect(popup.$('.swal2-popup')).resolves.toBeNull();
  });

  it('enables designer live preview, which installs the Studio session cookie rule, then disables it', async () => {
    const { popup } = await openPopup();
    const loads = serverTabLoads();

    await popup.click('#designer-live-preview-button');
    await extension.waitFor(popup, 'live preview is enabled', () => document.querySelector('#designer-live-preview-button').classList.contains('enabled'));
    await waitUntil(() => serverTabLoads() > loads, 'the server tab reloaded');

    await expect(extension.sessionRules()).resolves.toEqual([expect.objectContaining({
      condition: { urlFilter: '*://127.0.0.1/*' },
      action: { type: 'modifyHeaders', requestHeaders: [expect.objectContaining({ header: 'Cookie', operation: 'set' })] },
    })]);

    await popup.click('#designer-live-preview-button');
    await extension.waitFor(popup, 'live preview is disabled', () => !document.querySelector('#designer-live-preview-button').classList.contains('enabled'));
    await waitUntil(async () => (await extension.sessionRules()).length === 0, 'the rules are removed');
  });

  it('turns automation call tracing on and off', async () => {
    const { popup } = await openPopup();
    await expect(popup.$eval('#traces-button', (button) => button.classList.contains('enabled'))).resolves.toBe(false);

    await popup.click('#traces-button');
    await extension.waitFor(popup, 'tracing is on', () => document.querySelector('#traces-button').classList.contains('enabled'));
    await popup.click('#traces-button');
    await extension.waitFor(popup, 'tracing is off', () => !document.querySelector('#traces-button').classList.contains('enabled'));

    expect(mock.operationCalls('Traces.ToggleRecording').map(({ params }) => params))
      .toEqual([{ readOnly: true }, { readOnly: false }, { readOnly: false }]);
  });
});

describe('server actions', () => {
  const restartRequests = () => mock.requests.filter((request) => request.path === '/nuxeo/site/connectClient/restartView');

  it('restarts a server in development mode at once, from the server tab', async () => {
    const { popup } = await openPopup();

    await popup.click('#restart-button');
    // No confirmation: the popup closes once the server tab shows the restart view.
    await waitUntil(() => restartRequests().length === 1, 'the server tab opened the restart view');
    await waitUntil(() => popup.isClosed(), 'the popup closed');

    await expect(extension.tabs()).resolves.toContainEqual(expect.objectContaining({
      url: `${mock.serverUrl}/site/connectClient/restartView`, active: true,
    }));
  });

  it('asks before restarting a server that is not in development mode', async () => {
    registration({ developmentMode: false });
    const { popup } = await openPopup();

    await popup.click('#restart-button');
    const dialog = await dialogOf(popup);
    expect(dialog).toEqual(expect.objectContaining({ title: 'Warning!', confirm: 'Restart' }));
    expect(dialog.text).toContain('not in development mode');
    await popup.click('.swal2-cancel');
    await extension.settle();
    expect(restartRequests()).toEqual([]);

    await popup.click('#restart-button');
    await dialogOf(popup);
    await popup.click('.swal2-confirm');
    await waitUntil(() => restartRequests().length === 1, 'the server tab opened the restart view');
  });

  it('re-indexes the whole repository of a server in development mode, and notifies it', async () => {
    const { popup } = await openPopup();
    await openReindexPage(popup);

    await popup.click('#reindex');
    await waitUntil(() => mock.operationCalls('Elasticsearch.Index').length === 1, 'the popup re-indexed');

    expect(mock.operationCalls('Elasticsearch.Index').map(({ params, input }) => ({ params, input }))).toEqual([{ params: {}, input: undefined }]);
    await waitUntil(async () => (await extension.notifications()).length > 0, 'a notification was created');
    await expect(extension.notifications()).resolves.toContainEqual({
      id: 'nuxeo-web-extension-repository-reindexing',
      options: expect.objectContaining({ title: 'Indexing!', message: 'Your repository index is rebuilding (all documents).' }),
    });
  });

  it.each([
    ['the whole repository', undefined],
    ['a document, by its id', INVOICE.uid],
    ['the documents of an NXQL query', 'SELECT * FROM Document WHERE ecm:primaryType = \'File\''],
  ])('asks before re-indexing %s on a server that is not in development mode, then sends it', async (_, input) => {
    registration({ developmentMode: false });
    const { popup } = await openPopup();
    await openReindexPage(popup);
    if (input) {
      await popup.click('#reindex-nxql');
      await popup.type('#reindex-input', input);
    }

    await popup.click('#reindex');
    const dialog = await dialogOf(popup);
    expect(dialog).toEqual(expect.objectContaining({ title: 'Warning!', confirm: 'Re-index' }));
    await popup.click('.swal2-confirm');
    await waitUntil(() => mock.operationCalls('Elasticsearch.Index').length === 1, 'the popup re-indexed');

    expect(mock.operationCalls('Elasticsearch.Index')[0].input).toBe(input);
  });

  it('sends nothing when re-indexing is cancelled', async () => {
    registration({ developmentMode: false });
    const { popup } = await openPopup();
    await openReindexPage(popup);

    await popup.click('#reindex');
    await dialogOf(popup);
    await popup.click('.swal2-cancel');
    await extension.settle();

    expect(mock.operationCalls('Elasticsearch.Index')).toEqual([]);
  });
});

describe.skipIf(developmentMode === false)('Connect settings (development build)', () => {
  const CONNECT_URL = 'https://connect.example.com/nuxeo/site/';

  /** Opens the settings form with the logo, and types the Connect URL. */
  async function fillConnectUrl(popup, value) {
    await popup.click('#logo');
    await popup.waitForSelector('#connect-url', { visible: true, timeout: 10000 });
    await popup.$eval('#connect-url-input', (input) => { input.value = ''; });
    await popup.type('#connect-url-input', value);
  }

  it('saves the Connect URL and its credentials for the server, then reloads the extension', async () => {
    const { popup } = await openPopup();
    await expect(popup.$eval('#connect-url-input', (input) => input.value)).resolves.toBe(mock.connectUrl);
    await fillConnectUrl(popup, 'https://jdoe:s3cret@connect.example.com/nuxeo/site/');
    await popup.select('#studio-package-name-input', '');

    await popup.click('#save');
    await waitUntil(async () => (await extension.reloadRequests()) === 1, 'the extension asked to reload');

    await expect(extension.storage()).resolves.toEqual(expect.objectContaining({
      [`nuxeo-browser-extension.connect-locator.nuxeo.${sha512(mock.serverUrl)}`]: CONNECT_URL,
      [`nuxeo-browser-extension.connect-locator.credentials.${sha512(CONNECT_URL)}`]: Buffer.from('jdoe:s3cret').toString('base64'),
    }));
  });

  it.fails('KD-68: shows the lock icon of the settings form, from the Font Awesome font', async () => {
    const { popup } = await openPopup();
    await popup.click('#logo');
    await popup.waitForSelector('#grant .fa-lock', { visible: true, timeout: 10000 });
    await extension.settle(1000);

    await expect(popup.evaluate(() => document.fonts.check('900 16px "Font Awesome 6 Free"'))).resolves.toBe(true);
    expect(extension.errors.ofExtension(extension.extensionId).map(describeError)).toEqual([]);
  });

  it.fails('KD-69: lists the Studio projects developed on the server in the settings form', async () => {
    const { popup } = await openPopup();
    await popup.click('#logo');
    await popup.waitForSelector('#connect-url', { visible: true, timeout: 10000 });
    await extension.settle(1000);

    await expect(popup.$$eval('#studio-package-name-input option', (options) => options.map((option) => option.value)))
      .resolves.toContain(STUDIO_PROJECT);
  });

  // KD-69 leaves the select box without the projects, so this test adds the option the box would list.
  it.fails('KD-13: saves the settings with the Studio project chosen, registering it on the server', async () => {
    const { popup } = await openPopup();
    await fillConnectUrl(popup, CONNECT_URL);
    await popup.$eval('#studio-package-name-input', (select, project) => {
      select.add(new Option(project, project));
    }, STUDIO_PROJECT);
    await popup.select('#studio-package-name-input', STUDIO_PROJECT);

    await popup.click('#save');
    await extension.settle(2000);

    expect(mock.requests).toContainEqual(expect.objectContaining({ script: 'register-developed-studio-project' }));
    await expect(extension.reloadRequests()).resolves.toBe(1);
  });
});

describe('navigation', () => {
  it('opens each useful link of the dropdown in a new tab', async () => {
    const { popup } = await openPopup();
    const LINKS = {
      '#studio': `${mock.connectUrl}studio/ide?project=${STUDIO_PROJECT}`,
      '#nuxeo-status': 'https://status.nuxeo.com/',
      '#automation-doc': `${mock.serverUrl}/site/automation/doc/`,
      '#api-playground': `${mock.serverUrl}/playground/#/${mock.serverUrl}`,
      '#explorer': 'https://explorer.nuxeo.com',
      '#nxql': 'https://doc.nuxeo.com/nxdoc/nxql/',
      '#el-scripting': 'https://doc.nuxeo.com/nxdoc/understand-expression-and-scripting-languages-used-in-nuxeo/',
      '#mvel': 'https://doc.nuxeo.com/nxdoc/use-of-mvel-in-automation-chains/',
      '#workflow-variables': 'https://doc.nuxeo.com/nxdoc/variables-available-in-the-automation-context/',
      '#escalation-rules': 'https://doc.nuxeo.com/nxdoc/escalation-service/',
      '#nuxeo-elements': 'https://www.webcomponents.org/author/nuxeo',
      '#nuxeo-layouts': 'http://showcase.nuxeo.com/nuxeo/layoutDemo/',
      '#style-guide': 'http://showcase.nuxeo.com/nuxeo/styleGuide/',
    };
    await expect(isShown(popup, '#dropdown-content')).resolves.toBe(false);

    // eslint-disable-next-line no-restricted-syntax
    for (const link of Object.keys(LINKS)) {
      // eslint-disable-next-line no-await-in-loop
      await popup.hover('.useful-links');
      // eslint-disable-next-line no-await-in-loop
      await popup.click(link);
    }

    await waitUntil(async () => (await extension.createdTabs()).length === Object.keys(LINKS).length, 'every link opened a tab');
    expect((await extension.createdTabs()).map(({ url }) => url)).toEqual(Object.values(LINKS));
  });

  it('shows the about page, with the extension version, from the popup', async () => {
    const { popup } = await openPopup();

    await popup.click('#about');
    await extension.waitFor(popup, 'the about page shows the version', () => document.querySelector('#version') !== null
      && document.querySelector('#version').textContent.trim() !== '');

    expect(popup.url()).toBe(extension.urlOf('about/index.html'));
    await expect(textOf(popup, '#version')).resolves.toBe(MANIFEST.version_name);
    await expect(textOf(popup, '#copyright')).resolves.toContain(String(new Date().getFullYear()));
  });

  it.fails('KD-26: opens the Apache licence from the about page', async () => {
    const { popup } = await openPopup();
    await popup.click('#about');
    await popup.waitForSelector('#apache', { timeout: 10000 });

    await popup.click('#apache');

    await waitUntil(async () => (await extension.createdTabs()).some(({ url }) => url === 'http://www.apache.org/licenses/LICENSE-2.0'), 'a tab opened the licence');
  });
});

describe('known broken flows', () => {
  it.fails('KD-65: shows the dependency mismatch of the last hot reload, with the nuxeoctl command', async () => {
    await extension.worker.evaluate(() => chrome.storage.local.set({
      'nuxeo-browser-extension.studioDependenciesMismatch': ['nuxeo-drive-2023.1', 'nuxeo-csv-2023.0'],
    }));
    const { popup } = await openPopup();
    await extension.settle(1000);

    await expect(isShown(popup, '#deps-mismatch')).resolves.toBe(true);
    await expect(textOf(popup, '#deps-mismatch .shade-nuxeoctl-command')).resolves.toBe('nuxeoctl mp-install nuxeo-drive-2023.1 nuxeo-csv-2023.0');
    await expect(popup.$('.swal2-popup')).resolves.toBeNull();
  });
});

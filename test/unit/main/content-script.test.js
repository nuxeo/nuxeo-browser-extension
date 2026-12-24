/*
 * src/main/content-script.js, the content script the manifest injects in every
 * http and https page. It runs on import: it fetches /nuxeo/json/cmis from the
 * page origin and, when the page is not a Nuxeo server, asks the service worker
 * to disconnect (serverConnector.disconnect).
 *
 * A real service worker is activated on the fake chrome as the receiving end.
 * This file owns the content script disconnect flow.
 */
import {
  describe, expect, it, vi,
} from 'vitest';

import {
  SERVER_TAB, activatedWorker, captureUnhandledRejections, connectWorker, errorResponse, flushPromises, jsonResponse,
  messageOf, outcomeOf, requestOf, useRealisticServer,
} from '../support/helpers';

const DISCONNECT_REQUEST = requestOf('serverConnector', 'disconnect');

const INTRANET_PAGE = 'https://intranet.example.com/home';

// What /nuxeo/json/cmis answers on a Nuxeo server (trimmed).
const CMIS_REPOSITORIES = {
  default: { repositoryId: 'default', productName: 'Nuxeo Platform', productVersion: '2023.10' },
};

/** An HTML page, as many sites answer for a path they do not have. */
const htmlResponse = (body, status = 200) => jsonResponse(body, { status, contentType: 'text/html' });

/** Makes the page answer fetch() with the given Response, or fail with the given error. */
function pageAnswers(answer) {
  vi.stubGlobal('fetch', vi.fn(() => (answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer))));
}

/**
 * Makes the page answer /nuxeo/json/cmis like a Nuxeo server the user is logged in to:
 * the repositories with the session cookies of the page, 401 without them.
 */
function serverRequiringTheSession() {
  vi.stubGlobal('fetch', vi.fn((input, init = {}) => Promise.resolve(init.credentials === 'omit'
    ? jsonResponse({ 'entity-type': 'exception', status: 401, message: 'Unauthorized' }, { status: 401 })
    : jsonResponse(CMIS_REPOSITORIES))));
}

/** The URL the page fetched, resolved against the page URL as the browser does. */
const fetchedUrl = (pageUrl, call = 0) => new URL(String(fetch.mock.calls[call][0]), pageUrl).href;

/** Injects the content script in a page of the given tab, as Chrome does on navigation. */
async function injectContentScript({ pageUrl = INTRANET_PAGE, tabId = SERVER_TAB.id } = {}) {
  chrome.__fake.runtime.setSender({
    url: pageUrl, origin: new URL(pageUrl).origin, tab: { id: tabId, url: pageUrl }, frameId: 0,
  });
  // Content scripts see the location of the page they run in.
  vi.stubGlobal('location', new URL(pageUrl));
  vi.resetModules();
  await import('../../../src/main/content-script');
  await flushPromises(5);
}

/** The messages the content script sent with chrome.runtime.sendMessage. */
const sentMessages = () => chrome.__fake.calls('runtime.sendMessage').map(({ args }) => messageOf(args));

/** The answer the content script waits for, to its first runtime message. */
const firstAnswer = () => chrome.runtime.sendMessage.mock.results[0].value;

/**
 * Checks that the worker answered (outcomeOf() of the answer), and not with an
 * error. The content script only waits for the answer; it does not read it.
 */
function expectAnswered(outcome) {
  expect(outcome.status).toBe('fulfilled');
  expect(outcome.value).not.toEqual(errorResponse());
}

describe('content script page check', () => {
  it.each([
    [SERVER_TAB.url, 'http://localhost:8080/nuxeo/json/cmis'],
    ['https://intranet.example.com/teams/docs/index.html?tab=2', 'https://intranet.example.com/nuxeo/json/cmis'],
  ])('fetches /nuxeo/json/cmis from the origin of the page %s once', async (pageUrl, cmisUrl) => {
    await activatedWorker();
    pageAnswers(jsonResponse(CMIS_REPOSITORIES));

    await injectContentScript({ pageUrl });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetchedUrl(pageUrl)).toBe(cmisUrl);
  });

  it('sends nothing when /nuxeo/json/cmis answers JSON with a 200 status', async () => {
    await activatedWorker();
    pageAnswers(jsonResponse(CMIS_REPOSITORIES));

    await injectContentScript({ pageUrl: SERVER_TAB.url });

    expect(sentMessages()).toEqual([]);
  });

  it('sends the session cookies of the page with the check, so a page of a Nuxeo server the user is logged in to sends nothing', async () => {
    await activatedWorker();
    serverRequiringTheSession();

    await injectContentScript({ pageUrl: SERVER_TAB.url });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sentMessages()).toEqual([]);
  });

  it.each([
    ['the request fails', () => new TypeError('Failed to fetch')],
    ['the page answers 200 with a body that is not JSON', () => htmlResponse('<html><body>Welcome</body></html>')],
    ['the page answers JSON with an error status', () => jsonResponse({ status: 404, message: 'Not Found' }, { status: 404 })],
  ])('sends one serverConnector.disconnect request when %s', async (label, answer) => {
    await activatedWorker();
    pageAnswers(answer());

    await injectContentScript();

    expect(sentMessages()).toEqual([DISCONNECT_REQUEST]);
  });
});

describe('content script with the service worker', () => {
  it('disconnects the worker and disables the extension on the tab when the tab leaves the Nuxeo server', async () => {
    const { worker } = await activatedWorker();
    useRealisticServer();
    await connectWorker(worker, { tab: SERVER_TAB });
    chrome.__fake.tabs.setActive({ ...SERVER_TAB, url: INTRANET_PAGE });
    pageAnswers(htmlResponse('<html><body>Not Found</body></html>', 404));

    await injectContentScript({ pageUrl: INTRANET_PAGE, tabId: SERVER_TAB.id });

    expectAnswered(await outcomeOf(firstAnswer()));
    await expect(worker.serverConnector.asRuntimeInfo()).rejects.toThrow('Not connected to Nuxeo');
    // The badge colour belongs to tab-navigation-handler.test.js.
    expect(chrome.__fake.action.stateOf(SERVER_TAB.id)).toMatchObject({ enabled: false, badgeText: 'D' });
    // The server tab is forgotten, so the popup can no longer reload it.
    await expect(worker.tabNavigationHandler.reloadServerTab()).rejects.toThrow('No nuxeo server tab info selected');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the worker connected when the tab shows a Nuxeo server', async () => {
    const { worker } = await activatedWorker();
    const { installedAddons } = useRealisticServer();
    await connectWorker(worker, { tab: SERVER_TAB });
    pageAnswers(jsonResponse(CMIS_REPOSITORIES));

    await injectContentScript({ pageUrl: SERVER_TAB.url, tabId: SERVER_TAB.id });

    expect(sentMessages()).toEqual([]);
    await expect(worker.serverConnector.asRuntimeInfo()).resolves.toMatchObject({ installedAddons });
    expect(chrome.__fake.action.stateOf(SERVER_TAB.id)).toMatchObject({ enabled: true, badgeText: '' });
  });

  it.fails('KD-04: the worker answers the disconnect request of a page that is not a Nuxeo server before any connection', async () => {
    await activatedWorker();
    pageAnswers(new TypeError('Failed to fetch'));

    await injectContentScript();

    expectAnswered(await outcomeOf(firstAnswer()));
  });

  // Every page that is not a Nuxeo server, in any tab, sends the disconnect request, and the worker does
  // not check which tab sent it. So once the popup has connected, opening any other site in another tab
  // disconnects the worker and disables the server tab's action, whose popup then no longer opens.
  it.fails('KD-63: keeps the connection and the server tab enabled when a page in another tab is not a Nuxeo server', async () => {
    const { worker } = await activatedWorker();
    useRealisticServer();
    await connectWorker(worker, { tab: SERVER_TAB });
    // The user opens another site in a second tab; the server tab still shows the server.
    chrome.__fake.tabs.set([{ ...SERVER_TAB }, { id: 9, url: INTRANET_PAGE, active: true }]);
    pageAnswers(htmlResponse('<html><body>Not Found</body></html>', 404));

    await injectContentScript({ pageUrl: INTRANET_PAGE, tabId: 9 });

    await expect(worker.serverConnector.asRuntimeInfo()).resolves.toMatchObject({ serverUrl: expect.anything() });
    expect(chrome.__fake.action.stateOf(SERVER_TAB.id)).toMatchObject({ enabled: true, badgeText: '' });
  });

  // KD-04 and KD-32 make this happen today: before any connection the worker never answers the disconnect
  // request but keeps its channel open, and the request rejects when Chrome closes that channel. A fix of
  // KD-04 or KD-32, or a KD-63 fix that also answers disconnect requests while no server tab is known,
  // answers the request and so also flips this test, although KD-61 remains: the test then needs a request
  // that fails another way, such as 'Extension context invalidated.'.
  it.fails('KD-61: leaks no unhandled rejection in the content script when its disconnect request fails', async () => {
    await activatedWorker();
    pageAnswers(new TypeError('Failed to fetch'));

    const leaked = await captureUnhandledRejections(async () => {
      await injectContentScript();
      // Chrome closes the channels left open when the worker stops.
      chrome.__fake.runtime.closeOpenChannels();
    });

    expect(sentMessages()).toEqual([DISCONNECT_REQUEST]);
    expect(leaked).toEqual([]);
  });
});

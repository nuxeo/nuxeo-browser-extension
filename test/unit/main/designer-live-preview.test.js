/*
 * Unit tests for src/main/designer-live-preview.js (BDE-361).
 *
 * Designer Live Preview serves the Studio Designer resources of a project from
 * the Studio workspace on Connect instead of the Nuxeo server: it installs
 * declarativeNetRequest session rules that redirect the server URLs of the
 * workspace resources to Connect, and set the Cookie, Cache-Control and
 * (optionally) Authorization headers of the Connect requests.
 *
 * The popup calls isEnabled(name) and toggle(name) through the service worker
 * bridge, and shows the message of a failure under the live preview button.
 * serverConnector.asDevelopedStudioProjects() calls isEnabled(name) for each
 * developed Studio project.
 */
import {
  describe, expect, it, vi,
} from 'vitest';

import { nuxeoServer } from '../support/fake-nuxeo';
import {
  SERVER_TAB, SERVER_URL, captureUnhandledRejections, connectedWorker, createWorker, flushPromises, jsonResponse,
  openBridge, settled,
} from '../support/helpers';

const RUNNING_STATUS_URL = `${SERVER_URL}/runningstatus`;
// The connectUrl of the Connect registration that useRealisticServer() reports.
const CONNECT_URL = 'https://connect.nuxeo.com/nuxeo/site/';

const PROJECT = 'my-project';
const WORKSPACE_URL = `${CONNECT_URL}studio/v2/project/${PROJECT}/workspace/ws.resources`;
const DASHBOARD_PATH = '/nuxeo/site/studio/v2/project/my-project/workspace/ws.resources/nuxeo.war/ui/nuxeo-home.html';
const DASHBOARD_URL = `${WORKSPACE_URL}/nuxeo.war/ui/nuxeo-home.html`;
const LOGO_PATH = '/nuxeo/site/studio/v2/project/my-project/workspace/ws.resources/nuxeo.war/img/logo.png';
const LOGO_URL = `${WORKSPACE_URL}/nuxeo.war/img/logo.png`;
const MESSAGES_PATH = '/nuxeo/site/studio/v2/project/my-project/workspace/ws.resources/nuxeo.war/ui/i18n/messages.json';
const MESSAGES_URL = `${WORKSPACE_URL}/nuxeo.war/ui/i18n/messages.json`;

// What Studio answers for a project whose Web UI dashboard was customized in
// Designer: the resource URLs by file name, grouped by base path. The base
// paths have no trailing slash: pushRedirectionsOf joins them to the file
// names with '/', as the MV2 extension did.
const WORKSPACE_JSON = { '/nuxeo.war/ui': { 'nuxeo-home.html': DASHBOARD_URL } };

// Benign Connect credentials, as stored by connectLocator.asRegistration('https://jdoe:token@...').
const CREDENTIALS = 'amRvZTp0b2tlbg=='; // base64 of 'jdoe:token'

// The browser's cookies, as chrome.cookies.getAll reports them. Connect is
// served over https and sets its session cookie Secure and HttpOnly. The
// development server on http://localhost:8080 sets its own session cookie,
// HttpOnly but not Secure.
const STUDIO_SESSION_COOKIE = {
  name: 'JSESSIONID',
  value: 'studio-session-id',
  domain: 'connect.nuxeo.com',
  hostOnly: true,
  path: '/nuxeo',
  secure: true,
  httpOnly: true,
  sameSite: 'unspecified',
  session: true,
  storeId: '0',
};
const SERVER_SESSION_COOKIE = {
  ...STUDIO_SESSION_COOKIE, value: 'server-session-id', domain: 'localhost', secure: false,
};
const BROWSER_COOKIES = [STUDIO_SESSION_COOKIE, SERVER_SESSION_COOKIE];
// A Connect cookie without the Secure attribute, such as a preference.
const CONNECT_LANGUAGE_COOKIE = {
  ...STUDIO_SESSION_COOKIE, name: 'nxlang', value: 'en', path: '/', secure: false, httpOnly: false,
};

// The message asWorkspace rejects with when Studio answers 401. The popup shows
// it under the live preview button, so it is pinned, in this one place.
const NOT_AUTHENTICATED = 'Not authenticated on studio.';

const BROWSER_ERROR = 'Internal error while updating session rules.';

// The '; Secure', '; HttpOnly' and '; SameSite=<value>' that cookieHeaderOf()
// writes after each name=value pair today. The Cookie header checks here allow
// them without requiring them: one test in cookie-manager.test.js documents
// that format.
const ATTRIBUTES = '(?:; (?:Secure|HttpOnly|SameSite=[a-z_]+))*';
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The pattern of a Cookie header with exactly these [name, value] pairs, in this order.
const cookiePairsPattern = (pairs) => pairs
  .map(([name, value]) => `${escapeRegExp(name)}=${escapeRegExp(value)}${ATTRIBUTES}`)
  .join('; ');

// Rule ids are the 32-bit string hash of the rule keys, computed once with an
// independent implementation and pinned here.
const cookieRule = (...pairs) => ({
  id: 848267186, // 'cookieHeader-connect.nuxeo.com'
  priority: 1,
  condition: { urlFilter: '*://connect.nuxeo.com/*' },
  action: {
    type: 'modifyHeaders',
    requestHeaders: [{
      header: 'Cookie', operation: 'set', value: expect.stringMatching(new RegExp(`^${cookiePairsPattern(pairs)}$`)),
    }],
  },
});
// The Cookie rule of the Studio session in BROWSER_COOKIES.
const COOKIE_RULE = cookieRule(['JSESSIONID', 'studio-session-id']);

const noCacheRule = (id, urlFilter) => ({
  id,
  priority: 1,
  condition: { urlFilter },
  action: {
    type: 'modifyHeaders',
    requestHeaders: [{ header: 'Cache-Control', operation: 'set', value: 'no-cache, no-store, must-revalidate' }],
  },
});

const redirectRule = (id, urlFilter, { host = 'connect.nuxeo.com', path }) => ({
  id,
  priority: 1,
  condition: { urlFilter },
  action: {
    type: 'redirect',
    redirect: {
      transform: {
        scheme: 'https', host, port: '', path,
      },
    },
  },
});

const NO_CACHE_RULE = noCacheRule(719959011, DASHBOARD_URL); // `cacheControlHeader-${DASHBOARD_URL}`

// Web UI URLs get an empty path segment inserted after 'ui'. Since BDE-237
// (1622c3c) only this 'ui//<file>' variant is redirected; before, the plain
// 'ui/<file>' URL was redirected as well. Whether Web UI requests 'ui/<file>'
// or 'ui//<file>' needs a check in a browser: these tests pin the current
// behaviour.
const REDIRECT_RULE = redirectRule(
  1094113369, // 'redirection-http://localhost:8080/nuxeo/ui//nuxeo-home.html'
  'http://localhost:8080/nuxeo/ui//nuxeo-home.html',
  { path: DASHBOARD_PATH },
);

const AUTH_RULE = {
  id: 1932738762, // `authHeader-${DASHBOARD_URL}`
  priority: 1,
  condition: { urlFilter: DASHBOARD_URL },
  action: {
    type: 'modifyHeaders',
    requestHeaders: [{ header: 'Authorization', operation: 'set', value: `Basic ${CREDENTIALS}` }],
  },
};

// A session rule this component did not install.
const OTHER_RULE = {
  id: 1,
  priority: 1,
  condition: { urlFilter: '*://localhost:8080/*' },
  action: {
    type: 'modifyHeaders',
    requestHeaders: [{ header: 'X-Requested-With', operation: 'set', value: 'XMLHttpRequest' }],
  },
};

const byId = (rules) => Object.fromEntries(rules.map((rule) => [rule.id, rule]));
const sessionRules = () => byId(chrome.__fake.declarativeNetRequest.rules());
const reloadedTabIds = () => chrome.__fake.tabs.reloads().map(({ tabId }) => tabId);

// Whether Chrome applies a urlFilter to a URL: the filter matches anywhere in
// the URL and '*' matches any characters (the rules here use no other syntax).
const urlFilterMatches = (urlFilter, url) => new RegExp(urlFilter
  .split('*')
  .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
  .join('.*')).test(url);

/** The request headers that the installed session rules set on a request to `url`, as 'Name: value'. */
const headersSetFor = (url) => chrome.__fake.declarativeNetRequest.rules()
  .filter((rule) => rule.action.type === 'modifyHeaders' && urlFilterMatches(rule.condition.urlFilter, url))
  .flatMap((rule) => rule.action.requestHeaders.map(({ header, value }) => `${header}: ${value}`));

/** Asserts that a settled() outcome is fulfilled, showing the rejection reason otherwise. */
const expectFulfilled = (outcome) => {
  expect(outcome.reason).toBeUndefined();
  expect(outcome.status).toBe('fulfilled');
};

// The TypeError that DeclarativeNetEngine.pop() leaks from its logging chain
// while KD-08 stands (the popped rule is undefined).
const isKd08Leak = (reason) => reason instanceof TypeError
  && reason.message === 'Cannot read properties of undefined (reading \'toJson\')';

/**
 * Stubs fetch for the Studio workspace of any project and for the running
 * status of the server, which tabNavigationHandler.reloadServerTab() polls
 * after enable(). Responses have the URL they were fetched from (not
 * redirected). Any other request rejects.
 */
function stubFetch({
  workspace = (url) => jsonResponse(WORKSPACE_JSON, { url }),
  runningStatus = (url) => jsonResponse('Ok', { contentType: 'text/plain', url }),
} = {}) {
  const fetchMock = vi.fn((input, init) => Promise.resolve().then(() => {
    const url = String(input);
    if (url === RUNNING_STATUS_URL) return runningStatus(url, init);
    if (url.endsWith('/workspace/ws.resources')) return workspace(url, init);
    throw new Error(`Unexpected fetch ${url}`);
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const workspaceRequestsOf = (fetchMock) => fetchMock.mock.calls
  .filter(([input]) => String(input).endsWith('/workspace/ws.resources'))
  .map(([input, init]) => ({ url: String(input), init }));

// What Connect needs to see the Studio session: the workspace is fetched with the browser's Connect cookies.
const WORKSPACE_REQUEST = { url: WORKSPACE_URL, init: expect.objectContaining({ credentials: 'include' }) };

/**
 * A worker connected to the registered development server like the popup
 * leaves it (connectedWorker()), in a browser that has a Studio session on
 * Connect and a session on the server (BROWSER_COOKIES), with the host
 * permissions granted at install only. With `connectLocation`, the Connect
 * location is also saved from the popup options, like the popup does.
 */
async function connectedStudioWorker({ connectLocation } = {}) {
  chrome.__fake.cookies.set(BROWSER_COOKIES);
  const worker = await connectedWorker();
  if (connectLocation) await worker.connectLocator.asRegistration(connectLocation);
  return worker;
}

describe('DesignerLivePreview', () => {
  describe('asWorkspace', () => {
    it('fetches the project workspace from the registered Connect location, with credentials included', async () => {
      const worker = await connectedStudioWorker();
      const fetchMock = stubFetch();

      await worker.designerLivePreview.asWorkspace(PROJECT);

      expect(workspaceRequestsOf(fetchMock)).toEqual([WORKSPACE_REQUEST]);
    });

    it('resolves the workspace URL, its resources and no credentials when none are stored', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();

      const workspace = await worker.designerLivePreview.asWorkspace(PROJECT);

      expect(workspace).toEqual({ workspaceUrl: expect.any(URL), json: WORKSPACE_JSON, credentials: undefined });
      expect(String(workspace.workspaceUrl)).toBe(WORKSPACE_URL);
    });

    it('resolves the Connect credentials stored with the Connect location', async () => {
      const worker = await connectedStudioWorker({ connectLocation: 'https://jdoe:token@connect.nuxeo.com/nuxeo/site/' });
      const fetchMock = stubFetch();

      const workspace = await worker.designerLivePreview.asWorkspace(PROJECT);

      expect(workspace.credentials).toBe(CREDENTIALS);
      expect(workspaceRequestsOf(fetchMock)).toEqual([WORKSPACE_REQUEST]);
    });

    it('fetches the workspace from the Connect location saved by the user', async () => {
      const preprodLocation = 'https://nos-preprod-connect.nuxeocloud.com/nuxeo/site/';
      const preprodWorkspaceUrl = `${preprodLocation}studio/v2/project/my-project/workspace/ws.resources`;
      const worker = await connectedStudioWorker({ connectLocation: preprodLocation });
      const fetchMock = stubFetch();

      const { workspaceUrl } = await worker.designerLivePreview.asWorkspace(PROJECT);

      expect(String(workspaceUrl)).toBe(preprodWorkspaceUrl);
      expect(workspaceRequestsOf(fetchMock)).toEqual([{ ...WORKSPACE_REQUEST, url: preprodWorkspaceUrl }]);
    });

    it('accepts a JSON content type with parameters', async () => {
      const worker = await connectedStudioWorker();
      stubFetch({ workspace: (url) => jsonResponse(WORKSPACE_JSON, { url, contentType: 'application/json;charset=UTF-8' }) });

      await expect(worker.designerLivePreview.asWorkspace(PROJECT)).resolves
        .toMatchObject({ json: WORKSPACE_JSON });
    });

    it('rejects with the not-authenticated message on a 401 response', async () => {
      const worker = await connectedStudioWorker();
      stubFetch({ workspace: (url) => jsonResponse({ message: 'Unauthorized' }, { status: 401, url }) });

      const error = await worker.designerLivePreview.asWorkspace(PROJECT).catch((cause) => cause);

      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe(NOT_AUTHENTICATED);
    });

    it.each([403, 404, 500, 503])('rejects with "Request failed with status %i" on that response status', async (status) => {
      const worker = await connectedStudioWorker();
      stubFetch({ workspace: (url) => jsonResponse({ message: 'Failure' }, { status, url }) });

      const error = await worker.designerLivePreview.asWorkspace(PROJECT).catch((cause) => cause);

      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe(`Request failed with status ${status}`);
    });

    it('documents the current detail: a Studio error carries the failed response as error.response, which no caller reads', async () => {
      const worker = await connectedStudioWorker();
      stubFetch({ workspace: (url) => jsonResponse({ message: 'Unauthorized' }, { status: 401, url }) });

      const error = await worker.designerLivePreview.asWorkspace(PROJECT).catch((cause) => cause);

      expect(error.response).toBeInstanceOf(Response);
      expect(error.response.status).toBe(401);
    });

    it('rejects a response redirected away from the workspace, as when Connect asks to log in', async () => {
      const loginUrl = 'https://connect.nuxeo.com/nuxeo/login.jsp';
      const worker = await connectedStudioWorker();
      stubFetch({ workspace: () => jsonResponse('<html>Login</html>', { contentType: 'text/html', url: loginUrl }) });

      await expect(worker.designerLivePreview.asWorkspace(PROJECT)).rejects.toThrow(
        `Redirected from ${WORKSPACE_URL} to ${loginUrl}, possibly due to not being authenticated.`,
      );
    });

    it('rejects with "Unexpected content type" when the workspace is not JSON', async () => {
      const worker = await connectedStudioWorker();
      stubFetch({ workspace: (url) => jsonResponse('<html></html>', { contentType: 'text/html', url }) });

      await expect(worker.designerLivePreview.asWorkspace(PROJECT)).rejects.toThrow('Unexpected content type');
    });

    it('rejects with "Unexpected content type" when the response has no content type', async () => {
      const worker = await connectedStudioWorker();
      stubFetch({ workspace: (url) => jsonResponse(null, { contentType: null, url }) });

      await expect(worker.designerLivePreview.asWorkspace(PROJECT)).rejects.toThrow('Unexpected content type');
    });

    it('rejects with the fetch error when Connect cannot be reached', async () => {
      const worker = await connectedStudioWorker();
      const offline = new TypeError('Failed to fetch');
      stubFetch({ workspace: () => { throw offline; } });

      await expect(worker.designerLivePreview.asWorkspace(PROJECT)).rejects.toBe(offline);
    });

    it('rejects with "Not connected to Nuxeo" and fetches nothing when no server is connected', async () => {
      const worker = createWorker();
      const fetchMock = stubFetch();

      await expect(worker.designerLivePreview.asWorkspace(PROJECT)).rejects.toThrow('Not connected to Nuxeo');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects without fetching when the user is not an administrator, so the Connect registration is not read', async () => {
      nuxeoServer.user = { id: 'jdoe', isAdministrator: false, properties: { username: 'jdoe' } };
      const worker = await connectedWorker();
      const fetchMock = stubFetch();

      await expect(worker.designerLivePreview.asWorkspace(PROJECT)).rejects.toBeInstanceOf(Error);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('isEnabled', () => {
    it('resolves false while live preview was never enabled', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();

      await expect(worker.designerLivePreview.isEnabled(PROJECT)).resolves.toBe(false);
    });

    it('resolves true for the enabled project only', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();
      await worker.designerLivePreview.enable(PROJECT);
      await flushPromises();

      await expect(worker.designerLivePreview.isEnabled(PROJECT)).resolves.toBe(true);
      await expect(worker.designerLivePreview.isEnabled('other-project')).resolves.toBe(false);
    });

    it('rejects with the Studio error when the workspace cannot be read', async () => {
      const worker = await connectedStudioWorker();
      stubFetch({ workspace: (url) => jsonResponse({ message: 'Unauthorized' }, { status: 401, url }) });

      await expect(worker.designerLivePreview.isEnabled(PROJECT)).rejects.toThrow(NOT_AUTHENTICATED);
    });
  });

  describe('enable', () => {
    it('installs the Cookie, no-cache and redirect rules of the workspace resources and resolves true', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();

      await expect(worker.designerLivePreview.enable(PROJECT)).resolves.toBe(true);
      await flushPromises();

      expect(sessionRules()).toEqual(byId([COOKIE_RULE, NO_CACHE_RULE, REDIRECT_RULE]));
      await expect(worker.designerLivePreview.isEnabled(PROJECT)).resolves.toBe(true);
    });

    it('also installs a Basic authorization rule per resource when Connect credentials are stored', async () => {
      const worker = await connectedStudioWorker({ connectLocation: 'https://jdoe:token@connect.nuxeo.com/nuxeo/site/' });
      stubFetch();

      await expect(worker.designerLivePreview.enable(PROJECT)).resolves.toBe(true);
      await flushPromises();

      expect(sessionRules()).toEqual(byId([COOKIE_RULE, NO_CACHE_RULE, REDIRECT_RULE, AUTH_RULE]));
    });

    it('sets the Cookie, no-cache and Authorization headers on the requests it redirects to Connect', async () => {
      const worker = await connectedStudioWorker({ connectLocation: 'https://jdoe:token@connect.nuxeo.com/nuxeo/site/' });
      stubFetch();

      await worker.designerLivePreview.enable(PROJECT);
      await flushPromises();

      // The server URL of the dashboard is redirected to DASHBOARD_URL.
      expect(headersSetFor(DASHBOARD_URL).sort()).toEqual([
        `Authorization: Basic ${CREDENTIALS}`,
        'Cache-Control: no-cache, no-store, must-revalidate',
        expect.stringMatching(new RegExp(`^Cookie: ${cookiePairsPattern([['JSESSIONID', 'studio-session-id']])}$`)),
      ]);
    });

    // Chrome's cookie access rule, not a defect: chrome.cookies.getAll shows the
    // extension a cookie only if it has host permission for https://<domain>/
    // (a Secure cookie) or http://<domain>/ (a cookie that is not Secure). At
    // install the extension has https://connect.nuxeo.com/* only, so a Connect
    // cookie that is not Secure stays out of the Cookie header until the user
    // grants the optional http://*/* host permission and live preview is
    // enabled again. The other tests use the Secure Connect session cookie only,
    // so that this is the one test of the rule (see the open question about
    // Connect cookies in test/README.md).
    it('documents Chrome\'s cookie access rule: a Connect cookie that is not Secure is left out of the Cookie header until the optional http://*/* host permission is granted', async () => {
      const worker = await connectedStudioWorker();
      chrome.__fake.cookies.set([...BROWSER_COOKIES, CONNECT_LANGUAGE_COOKIE]);
      stubFetch();

      await worker.designerLivePreview.enable(PROJECT);
      await flushPromises();
      expect(sessionRules()[COOKIE_RULE.id]).toEqual(cookieRule(['JSESSIONID', 'studio-session-id']));

      chrome.__fake.permissions.grant({ origins: ['http://*/*'] });
      await worker.designerLivePreview.disable(PROJECT);
      await flushPromises();
      await worker.designerLivePreview.enable(PROJECT);
      await flushPromises();
      expect(sessionRules()[COOKIE_RULE.id]).toEqual(cookieRule(['JSESSIONID', 'studio-session-id'], ['nxlang', 'en']));
    });

    it('installs a redirect and a no-cache rule for every resource of the workspace', async () => {
      const worker = await connectedStudioWorker();
      stubFetch({
        workspace: (url) => jsonResponse({
          '/nuxeo.war/ui': { 'nuxeo-home.html': DASHBOARD_URL },
          '/nuxeo.war/ui/i18n': { 'messages.json': MESSAGES_URL },
          '/nuxeo.war/img': { 'logo.png': LOGO_URL },
        }, { url }),
      });

      await expect(worker.designerLivePreview.enable(PROJECT)).resolves.toBe(true);
      await flushPromises();

      // Only Web UI URLs get an empty path segment, right after 'ui'.
      expect(sessionRules()).toEqual(byId([
        COOKIE_RULE,
        NO_CACHE_RULE,
        REDIRECT_RULE,
        noCacheRule(104676892, MESSAGES_URL),
        redirectRule(
          647889880, // 'redirection-http://localhost:8080/nuxeo/ui//i18n/messages.json'
          'http://localhost:8080/nuxeo/ui//i18n/messages.json',
          { path: MESSAGES_PATH },
        ),
        noCacheRule(1848377794, LOGO_URL),
        redirectRule(
          1735046771, // 'redirection-http://localhost:8080/nuxeo/img/logo.png'
          'http://localhost:8080/nuxeo/img/logo.png',
          { path: LOGO_PATH },
        ),
      ]));
    });

    it('installs only the Cookie rule, and still reloads the server tab, for a workspace without resources', async () => {
      const worker = await connectedStudioWorker();
      stubFetch({ workspace: (url) => jsonResponse({}, { url }) });

      await expect(worker.designerLivePreview.enable(PROJECT)).resolves.toBe(true);
      await flushPromises();

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([COOKIE_RULE]);
      expect(reloadedTabIds()).toEqual([SERVER_TAB.id]);
      await expect(worker.designerLivePreview.isEnabled(PROJECT)).resolves.toBe(true);
    });

    it('reloads the server tab once the rules are installed', async () => {
      const worker = await connectedStudioWorker();
      let rulesWhenPolled;
      stubFetch({
        runningStatus: (url) => {
          rulesWhenPolled = chrome.__fake.declarativeNetRequest.rules().length;
          return jsonResponse('Ok', { contentType: 'text/plain', url });
        },
      });

      await worker.designerLivePreview.enable(PROJECT);
      await flushPromises();

      expect(rulesWhenPolled).toBe(3);
      expect(reloadedTabIds()).toEqual([SERVER_TAB.id]);
    });

    it.fails('KD-22: reloads the server tab bypassing the cache', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();

      await worker.designerLivePreview.enable(PROJECT);
      await flushPromises();

      expect(chrome.__fake.tabs.reloads()).toEqual([{ tabId: SERVER_TAB.id, properties: { bypassCache: true } }]);
    });

    it('rejects with the Studio error without installing rules or reloading the tab', async () => {
      const worker = await connectedStudioWorker();
      stubFetch({ workspace: (url) => jsonResponse({ message: 'Unauthorized' }, { status: 401, url }) });

      await expect(worker.designerLivePreview.enable(PROJECT)).rejects.toThrow(NOT_AUTHENTICATED);
      await flushPromises();

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([]);
      expect(chrome.__fake.tabs.reloads()).toEqual([]);
    });

    it('rejects with the browser error, installing no rules, when the Connect cookies cannot be read', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();
      // A stand-in failure: for missing host permissions, getAll({ domain })
      // leaves the cookies out instead of failing.
      chrome.__fake.failNext('cookies.getAll', 'Failed to read cookies.');

      await expect(worker.designerLivePreview.enable(PROJECT)).rejects.toThrow('Failed to read cookies.');
      await flushPromises();

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([]);
      expect(chrome.__fake.tabs.reloads()).toEqual([]);
      await expect(worker.designerLivePreview.isEnabled(PROJECT)).resolves.toBe(false);
    });

    it('rejects with the browser error and stays disabled when the rules cannot be installed', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();
      chrome.__fake.failNext('declarativeNetRequest.updateSessionRules', BROWSER_ERROR);

      await expect(worker.designerLivePreview.enable(PROJECT)).rejects.toThrow(BROWSER_ERROR);
      await flushPromises();

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([]);
      expect(chrome.__fake.tabs.reloads()).toEqual([]);
      await expect(worker.designerLivePreview.isEnabled(PROJECT)).resolves.toBe(false);
    });

    // enable() calls this.disable() without the project name, so the installed
    // rules are pushed again and Chrome rejects their ids as not unique. The
    // popup's toggle avoids this by checking isEnabled first. A generic fix of
    // KD-41 in the engine (a flush that also removes the ids of the rules it
    // adds, so that installed rules are replaced) flips this test too, without
    // fixing enable().
    it.fails('KD-53: replaces the rules it installed when the project is already enabled', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();
      await worker.designerLivePreview.enable(PROJECT);
      await flushPromises();

      await expect(worker.designerLivePreview.enable(PROJECT)).resolves.toBe(true);
      await flushPromises();

      expect(sessionRules()).toEqual(byId([COOKIE_RULE, NO_CACHE_RULE, REDIRECT_RULE]));
    });

    // The live preview side of KD-40: the failed flush keeps the rules pending,
    // and the retried enable() pushes them again, so the next flush sends
    // duplicate ids. The engine-level KD-40 tests in
    // declarative-net-engine.test.js have the same root cause; one fix (pending
    // rules de-duplicated by key) flips all three. A generic KD-41 fix does not.
    it.fails('KD-40: succeeds when retried after the rules could not be installed', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();
      chrome.__fake.failNext('declarativeNetRequest.updateSessionRules', BROWSER_ERROR);
      await expect(worker.designerLivePreview.enable(PROJECT)).rejects.toThrow(BROWSER_ERROR);

      await expect(worker.designerLivePreview.enable(PROJECT)).resolves.toBe(true);
      await flushPromises();

      expect(sessionRules()).toEqual(byId([COOKIE_RULE, NO_CACHE_RULE, REDIRECT_RULE]));
    });

    it.fails('KD-55: does not leak a rejection when the server tab cannot be reloaded', async () => {
      vi.useFakeTimers();
      const worker = await connectedStudioWorker();
      stubFetch({ runningStatus: (url) => jsonResponse('Starting', { status: 503, contentType: 'text/plain', url }) });

      const leaked = await captureUnhandledRejections(async () => {
        await worker.designerLivePreview.enable(PROJECT).catch(() => {});
        // reloadServerTab() gives up 8 s after a poll that is not ok: its
        // 4000 ms waitingTime, plus the extra 4000 ms of KD-52. Running all the
        // timers covers both waits, so a fix of KD-52 does not change this test.
        await vi.runAllTimersAsync();
      });

      expect(leaked).toEqual([]);
    });
  });

  describe('disable', () => {
    it('removes the rules installed by enable and resolves false', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();
      await worker.designerLivePreview.enable(PROJECT);
      await flushPromises();

      await expect(worker.designerLivePreview.disable(PROJECT)).resolves.toBe(false);
      await flushPromises();

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([]);
      await expect(worker.designerLivePreview.isEnabled(PROJECT)).resolves.toBe(false);
    });

    it('keeps the session rules it did not install', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();
      chrome.__fake.declarativeNetRequest.seed([OTHER_RULE]);
      await worker.designerLivePreview.enable(PROJECT);
      await flushPromises();

      await worker.designerLivePreview.disable(PROJECT);
      await flushPromises();

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([OTHER_RULE]);
    });

    it('resolves false without touching the session rules or Connect for a project that is not enabled', async () => {
      const worker = createWorker();
      const fetchMock = stubFetch();
      chrome.__fake.declarativeNetRequest.seed([OTHER_RULE]);

      await expect(worker.designerLivePreview.disable(PROJECT)).resolves.toBe(false);
      await flushPromises();

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([OTHER_RULE]);
      expect(chrome.__fake.calls('declarativeNetRequest.updateSessionRules')).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('lets the project be enabled again', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();
      await worker.designerLivePreview.enable(PROJECT);
      await worker.designerLivePreview.disable(PROJECT);
      await flushPromises();

      await expect(worker.designerLivePreview.enable(PROJECT)).resolves.toBe(true);
      await flushPromises();

      expect(sessionRules()).toEqual(byId([COOKIE_RULE, NO_CACHE_RULE, REDIRECT_RULE]));
      expect(reloadedTabIds()).toEqual([SERVER_TAB.id, SERVER_TAB.id]);
    });

    // disable() calls the undo of the flush without returning its promise: it
    // resolves false and forgets the project while the rules stay installed,
    // and the dropped rejection is reported as uncaught (by Chrome and by the
    // fake). Returning the promise of the undo fixes both, and also keeps the
    // project enabled, so that disabling can be retried.
    it.fails('KD-54: rejects with the browser error, leaking nothing, when the rules of the project cannot be removed', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();
      await worker.designerLivePreview.enable(PROJECT);
      await flushPromises();
      chrome.__fake.failNext('declarativeNetRequest.updateSessionRules', BROWSER_ERROR);

      let outcome;
      const leaked = await captureUnhandledRejections(async () => {
        outcome = await settled(worker.designerLivePreview.disable(PROJECT));
      });

      expect({ outcome, leaked }).toEqual({
        outcome: { status: 'rejected', reason: expect.objectContaining({ message: BROWSER_ERROR }) },
        leaked: [],
      });
    });
  });

  describe('toggle', () => {
    it('enables a disabled project and resolves true', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();

      await expect(worker.designerLivePreview.toggle(PROJECT)).resolves.toBe(true);
      await flushPromises();

      expect(sessionRules()).toEqual(byId([COOKIE_RULE, NO_CACHE_RULE, REDIRECT_RULE]));
      expect(reloadedTabIds()).toEqual([SERVER_TAB.id]);
    });

    it('disables an enabled project and resolves false', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();
      await worker.designerLivePreview.toggle(PROJECT);
      await flushPromises();

      await expect(worker.designerLivePreview.toggle(PROJECT)).resolves.toBe(false);
      await flushPromises();

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([]);
      await expect(worker.designerLivePreview.isEnabled(PROJECT)).resolves.toBe(false);
    });

    it('rejects with the Studio error and changes nothing when the workspace cannot be read', async () => {
      const worker = await connectedStudioWorker();
      stubFetch({ workspace: (url) => jsonResponse({ message: 'Unauthorized' }, { status: 401, url }) });

      await expect(worker.designerLivePreview.toggle(PROJECT)).rejects.toThrow(NOT_AUTHENTICATED);
      await flushPromises();

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([]);
      expect(chrome.__fake.tabs.reloads()).toEqual([]);
    });
  });

  describe('pushRedirectionsOf', () => {
    it('redirects a Web UI resource from the server, with an empty path segment inserted after "ui"', async () => {
      const worker = await connectedStudioWorker();

      await worker.designerLivePreview.pushRedirectionsOf(WORKSPACE_JSON);
      await worker.declarativeNetEngine.flush();

      expect(sessionRules()).toEqual(byId([NO_CACHE_RULE, REDIRECT_RULE]));
    });

    it('treats a doubled slash after "/nuxeo.war" like a single one', async () => {
      const worker = await connectedStudioWorker();

      await worker.designerLivePreview.pushRedirectionsOf({ '/nuxeo.war//ui': { 'nuxeo-home.html': DASHBOARD_URL } });
      await worker.declarativeNetEngine.flush();

      expect(sessionRules()).toEqual(byId([NO_CACHE_RULE, REDIRECT_RULE]));
    });

    it('redirects to the scheme and host of the registered Connect URL', async () => {
      const worker = await connectedStudioWorker();
      const plainHttpUrl = DASHBOARD_URL.replace('https://', 'http://');

      await worker.designerLivePreview.pushRedirectionsOf({ '/nuxeo.war/ui': { 'nuxeo-home.html': plainHttpUrl } });
      await worker.declarativeNetEngine.flush();

      const redirects = chrome.__fake.declarativeNetRequest.rules().filter((rule) => rule.action.type === 'redirect');
      expect(redirects).toEqual([REDIRECT_RULE]);
    });

    // The no-cache rule keeps the URL listed by Studio, while the redirect and
    // the Authorization rule use the URL rebuilt on the registered Connect URL.
    it.fails('KD-57: sets the no-cache header on the Connect URL that a plain http resource is redirected to', async () => {
      const worker = await connectedStudioWorker();
      const plainHttpUrl = DASHBOARD_URL.replace('https://', 'http://');

      await worker.designerLivePreview.pushRedirectionsOf({ '/nuxeo.war/ui': { 'nuxeo-home.html': plainHttpUrl } });
      await worker.declarativeNetEngine.flush();

      // The server URL is redirected to DASHBOARD_URL (previous test).
      expect(headersSetFor(DASHBOARD_URL)).toContain('Cache-Control: no-cache, no-store, must-revalidate');
    });

    it('adds a Basic authorization rule per resource when credentials are given', async () => {
      const worker = await connectedStudioWorker();

      await worker.designerLivePreview.pushRedirectionsOf(WORKSPACE_JSON, CREDENTIALS);
      await worker.declarativeNetEngine.flush();

      expect(sessionRules()).toEqual(byId([NO_CACHE_RULE, REDIRECT_RULE, AUTH_RULE]));
    });

    it('redirects between the server and Connect URLs of the runtime info it is given, without a connection', async () => {
      const worker = createWorker();
      const runtimeInfo = {
        serverUrl: 'https://nuxeo.example.com/nuxeo',
        connectRegistration: { connectUrl: 'https://nos-preprod-connect.nuxeocloud.com/nuxeo/site/' },
      };

      await worker.designerLivePreview.pushRedirectionsOf(WORKSPACE_JSON, undefined, runtimeInfo);
      await worker.declarativeNetEngine.flush();

      // Only the redirect is pinned: the no-cache rule stays on the connect.nuxeo.com
      // URL listed by Studio instead of the URL redirected to (KD-57).
      const redirects = chrome.__fake.declarativeNetRequest.rules().filter((rule) => rule.action.type === 'redirect');
      expect(redirects).toEqual([redirectRule(
        1006702869, // 'redirection-https://nuxeo.example.com/nuxeo/ui//nuxeo-home.html'
        'https://nuxeo.example.com/nuxeo/ui//nuxeo-home.html',
        { host: 'nos-preprod-connect.nuxeocloud.com', path: DASHBOARD_PATH },
      )]);
    });

    it('skips base paths without resources', async () => {
      const worker = await connectedStudioWorker();

      await worker.designerLivePreview.pushRedirectionsOf({
        '': { 'nuxeo-home.html': DASHBOARD_URL },
        '/nuxeo.war/ui': null,
        '/nuxeo.war/img': {},
      });

      await expect(worker.declarativeNetEngine.pending()).resolves.toEqual({ addRules: [], removeRuleIds: [] });
    });
  });

  describe('pushRedirection', () => {
    // See REDIRECT_RULE about the 'ui//<file>' variant.
    it('queues a redirect from a Web UI URL with an empty path segment inserted after "ui"', async () => {
      const worker = createWorker();

      await worker.designerLivePreview.pushRedirection(
        new URL('http://localhost:8080/nuxeo/ui/nuxeo-home.html'),
        new URL(DASHBOARD_URL),
      );
      await worker.declarativeNetEngine.flush();

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([REDIRECT_RULE]);
    });

    it('queues a redirect from any other URL as it is', async () => {
      const worker = createWorker();

      await worker.designerLivePreview.pushRedirection(
        new URL('http://localhost:8080/nuxeo/img/logo.png'),
        new URL(LOGO_URL),
      );
      await worker.declarativeNetEngine.flush();

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([redirectRule(
        1735046771, // 'redirection-http://localhost:8080/nuxeo/img/logo.png'
        'http://localhost:8080/nuxeo/img/logo.png',
        { path: LOGO_PATH },
      )]);
    });
  });

  describe('pushAuthentication', () => {
    it('queues a Basic authorization rule for the URL', async () => {
      const worker = createWorker();

      await worker.designerLivePreview.pushAuthentication(new URL(DASHBOARD_URL), CREDENTIALS);
      await worker.declarativeNetEngine.flush();

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([AUTH_RULE]);
    });

    it('resolves without queuing a rule when there are no credentials', async () => {
      const worker = createWorker();

      await expect(worker.designerLivePreview.pushAuthentication(new URL(DASHBOARD_URL), undefined)).resolves
        .toBeUndefined();

      await expect(worker.declarativeNetEngine.pending()).resolves.toEqual({ addRules: [], removeRuleIds: [] });
    });
  });

  describe('pushCookieHeaderOf', () => {
    it('queues a Cookie header rule with the cookies of the URL host', async () => {
      const worker = createWorker();
      chrome.__fake.cookies.set(BROWSER_COOKIES);
      // With the optional http://*/* host permission granted, Chrome also shows
      // the extension the session cookie of the server on localhost.
      chrome.__fake.permissions.grant({ origins: ['http://*/*'] });

      await worker.designerLivePreview.pushCookieHeaderOf(new URL(WORKSPACE_URL));
      await worker.declarativeNetEngine.flush();

      // The JSESSIONID cookie of localhost is left out.
      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([COOKIE_RULE]);
    });
  });

  describe('pushNoCacheControlHeaderOf', () => {
    it('queues a no-cache Cache-Control rule for the URL', async () => {
      const worker = createWorker();

      await worker.designerLivePreview.pushNoCacheControlHeaderOf(new URL(DASHBOARD_URL));
      await worker.declarativeNetEngine.flush();

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([NO_CACHE_RULE]);
    });
  });

  describe('addRedirectionsOf', () => {
    // A Designer save, as seen by the old webRequest listener: a POST of the
    // saved resource paths to the workspace.
    const saveRequest = {
      method: 'POST',
      url: WORKSPACE_URL,
      requestBody: { formData: { path: ['/nuxeo.war/ui/nuxeo-home.html'] } },
    };

    it('ignores requests other than POST', async () => {
      const worker = await connectedStudioWorker();

      await expect(worker.designerLivePreview.addRedirectionsOf({ ...saveRequest, method: 'GET' })).resolves
        .toBeUndefined();

      await expect(worker.declarativeNetEngine.pending()).resolves.toEqual({ addRules: [], removeRuleIds: [] });
    });

    it.fails('KD-20: redirects a resource saved in Designer to the workspace and installs the rule', async () => {
      const worker = await connectedStudioWorker();

      await Promise.resolve().then(() => worker.designerLivePreview.addRedirectionsOf(saveRequest));

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([expect.objectContaining({
        condition: { urlFilter: expect.stringMatching(/^http:\/\/localhost:8080\/nuxeo\/ui\/+nuxeo-home\.html$/) },
        action: {
          type: 'redirect',
          redirect: { transform: expect.objectContaining({ scheme: 'https', host: 'connect.nuxeo.com', path: DASHBOARD_PATH }) },
        },
      })]);
    });
  });

  describe('removeRedirectionsOf', () => {
    // A Designer revert to default: a DELETE of the customized resource.
    const revertRequest = { method: 'DELETE', url: DASHBOARD_URL };

    it('ignores requests other than DELETE', async () => {
      const worker = await connectedStudioWorker();

      await expect(worker.designerLivePreview.removeRedirectionsOf({ ...revertRequest, method: 'GET' })).resolves
        .toBeUndefined();

      await expect(worker.declarativeNetEngine.pending()).resolves.toEqual({ addRules: [], removeRuleIds: [] });
    });

    // Also needs KD-56 fixed (the missing this.flush, and the lookup of the
    // redirect by its Connect URL), and everything the popRedirection KD-08
    // test below needs.
    it.fails('KD-21 (with KD-07, KD-08, KD-56): removes the redirect of a resource reverted in Designer', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();
      await worker.designerLivePreview.enable(PROJECT);
      await flushPromises();

      let outcome;
      const leaked = await captureUnhandledRejections(async () => {
        outcome = await settled(Promise.resolve()
          .then(() => worker.designerLivePreview.removeRedirectionsOf(revertRequest)));
      });

      expectFulfilled(outcome);
      expect(leaked).toEqual([]);
      expect(sessionRules()).not.toHaveProperty(String(REDIRECT_RULE.id));
    });
  });

  describe('popRedirection', () => {
    const webUiUrl = new URL('http://localhost:8080/nuxeo/ui/nuxeo-home.html');

    it.fails('KD-21: resolves when it pops the redirect of a Web UI URL', async () => {
      const worker = createWorker();
      await worker.designerLivePreview.pushRedirection(webUiUrl, new URL(DASHBOARD_URL));
      await worker.declarativeNetEngine.flush();

      let popped;
      const leaked = await captureUnhandledRejections(async () => {
        popped = await settled(worker.designerLivePreview.popRedirection(webUiUrl));
      });

      expectFulfilled(popped);
      // Each pop leaks the engine's KD-08 TypeError (next test); nothing else may leak.
      expect(leaked.filter((reason) => !isKd08Leak(reason))).toEqual([]);
    });

    // The engine-level KD-08 test isolates KD-08; this one flips only once
    // popRedirection works end to end. The engine files every rule under the
    // undefined rule.keyOf (KD-07), and popRedirection rejects (KD-21) before
    // it pops the 'ui//' variant that pushRedirection installed. In addition,
    // popRedirection must pop the key that push() files the redirect under (it
    // passes the URL), and pop() must ignore a key without a rule, since the
    // plain 'ui/<file>' variant it also pops is not pushed since BDE-237.
    it.fails('KD-08 (with KD-07, KD-21): pops the redirect of a Web UI URL, so the next flush removes it', async () => {
      const worker = createWorker();
      await worker.designerLivePreview.pushRedirection(webUiUrl, new URL(DASHBOARD_URL));
      await worker.declarativeNetEngine.flush();

      let flushed;
      const leaked = await captureUnhandledRejections(async () => {
        // popRedirection itself rejects because of KD-21, covered above.
        await worker.designerLivePreview.popRedirection(webUiUrl).catch(() => {});
        flushed = await settled(Promise.resolve().then(() => worker.declarativeNetEngine.flush()));
      });

      expect(leaked).toEqual([]);
      expectFulfilled(flushed);
      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([]);
    });
  });

  describe('through the service worker bridge, as the popup uses it', () => {
    it('answers isEnabled and toggle requests', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();
      const popup = await openBridge(worker);

      await expect(popup.designerLivePreview.isEnabled(PROJECT)).resolves.toBe(false);
      await expect(popup.designerLivePreview.toggle(PROJECT)).resolves.toBe(true);
      await flushPromises();
      expect(sessionRules()).toEqual(byId([COOKIE_RULE, NO_CACHE_RULE, REDIRECT_RULE]));
      expect(reloadedTabIds()).toEqual([SERVER_TAB.id]);

      await expect(popup.designerLivePreview.isEnabled(PROJECT)).resolves.toBe(true);
      await expect(popup.designerLivePreview.toggle(PROJECT)).resolves.toBe(false);
      await flushPromises();
      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([]);
    });

    it('rejects with a component error carrying the Studio error message, which the popup shows', async () => {
      const worker = await connectedStudioWorker();
      stubFetch({ workspace: (url) => jsonResponse({ message: 'Unauthorized' }, { status: 401, url }) });
      const popup = await openBridge(worker);

      const error = await popup.designerLivePreview.isEnabled(PROJECT).catch((cause) => cause);

      expect(popup.isComponentError(error)).toBe(true);
      expect(error.component()).toBe('designerLivePreview');
      expect(error.json().message).toBe(NOT_AUTHENTICATED);
    });
  });

  describe('as seen by serverConnector.asDevelopedStudioProjects', () => {
    it('reports the enabled project as live previewed, and only that one', async () => {
      const worker = await connectedStudioWorker();
      stubFetch();
      nuxeoServer.scripts['developed-studio-projects'] = () => ({
        developmentMode: true,
        projects: [{ packageName: PROJECT, isRegistered: true }, { packageName: 'other-project', isRegistered: false }],
      });
      await worker.designerLivePreview.enable(PROJECT);
      await flushPromises();

      const projects = await worker.serverConnector.asDevelopedStudioProjects();

      expect(projects).toHaveLength(2);
      expect(projects[0]).toMatchObject({
        packageName: PROJECT, isRegistered: true, isDesignerLivePreviewEnabled: true, developmentMode: true,
      });
      expect(projects[0]).not.toHaveProperty('inError');
      // The inError that the other project gets is KD-46 (server-connector.operations.test.js).
      expect(projects[1]).toMatchObject({ packageName: 'other-project', isDesignerLivePreviewEnabled: false });
    });
  });
});

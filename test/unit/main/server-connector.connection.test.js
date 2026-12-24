/*
 * Connection side of ServerConnector (BDE-361): how the service worker finds
 * the Nuxeo server behind the active tab, connects to it, reuses or drops the
 * connection, and reports connection errors to the user. The connector's
 * registrationKeyOf() and notifyError() tests live here too.
 *
 * The tests pin the behaviour that works today. Known defects are written as
 * it.fails tests that assert the intended behaviour, so they fail now and
 * start passing (which fails the run) once the defect is fixed. A passing test
 * named 'KD-xx (load-bearing)' pins current behaviour that working features
 * depend on. A test named 'documents the current detail' pins a detail that
 * nothing reads, so that changing it on purpose means editing that test only.
 *
 * Error answers are matched with errorResponse(), which ignores their stack,
 * and the forbidden_domain notification by what the popup reads of it.
 */
import { createHash } from 'node:crypto';
import {
  beforeEach, describe, expect, it, vi,
} from 'vitest';

import scripts from '../../../src/main/groovy';
import { httpError, nuxeoServer } from '../support/fake-nuxeo';
import {
  NO_ANSWER, SERVER_TAB, SERVER_URL, activatedWorker, captureUnhandledRejections, connectWorker, createWorker,
  errorResponse, flushPromises, outcomeOf, sendToWorker, settled, useRealisticServer,
} from '../support/helpers';

const CONNECT_TAB_URL = 'https://connect.nuxeo.com/nuxeo/site/connect/';
const PREPROD_CONNECT_URL = 'https://nos-preprod-connect.nuxeocloud.com/nuxeo';

// ServerConnector.serverErrorDesktopNotification.options: the defaults of every
// notification the connector shows.
const SERVER_ERROR_OPTIONS = {
  title: 'Server Error',
  message: 'Please ensure that Dev Mode is activated.',
  iconUrl: '../images/access_denied.png',
};

const FORBIDDEN_DOMAIN_OPTIONS = {
  ...SERVER_ERROR_OPTIONS,
  message: '\nYou are trying to connect to a Nuxeo Connect server.\n'
    + 'This extension is only compatible with Nuxeo Platform servers.\n',
};

// The popup (src/popup/index.js) shows the title, message and icon of the
// notification options, and adds its own Force and Close buttons when the id
// is forbidden_domain. Other fields of the notification are not matched.
const forbiddenDomainNotification = expect.objectContaining({ id: 'forbidden_domain', options: FORBIDDEN_DOMAIN_OPTIONS });

// A logged-in user who is not an administrator, as the client exposes it.
const NON_ADMINISTRATOR = Object.freeze({ id: 'jdoe', isAdministrator: false, properties: { username: 'jdoe' } });

const newTab = (url, id = 7) => ({ id, url });

// The options DesktopNotifier hands to chrome.notifications.create for a
// connector notification.
const shownOptions = (options = {}) => ({
  type: 'basic', requireInteraction: false, ...SERVER_ERROR_OPTIONS, ...options,
});

const connectedBaseUrls = () => nuxeoServer.callsOf('connect').map(({ baseURL }) => String(baseURL));

const scriptRuns = () => nuxeoServer.callsOf('operation').map(({
  id, params, input, script,
}) => ({
  id, params, name: input && input.name, script,
}));

// What Chrome shows for the action of a tab once the tab is connected (enabled,
// no badge) or disconnected (disabled, 'D' badge). The badge colour and the
// chrome.action calls themselves belong to tab-navigation-handler.test.js.
const CONNECTED_ACTION = { enabled: true, badgeText: '' };
const DISCONNECTED_ACTION = { enabled: false, badgeText: 'D' };

// Gives a tab the action state that an earlier disconnection leaves on it, so
// that a test can tell whether connecting enabled the tab again. Chrome keeps
// that state on the tab until the extension changes it, the tab loads another
// page, or the tab is closed.
const showDisconnected = async (tabId) => {
  await chrome.action.disable(tabId);
  await chrome.action.setBadgeText({ tabId, text: 'D' });
  await chrome.action.setBadgeBackgroundColor({ tabId, color: '#FF7F7F' });
};

let worker;

beforeEach(() => {
  // DesktopNotifier clears notifications with a 10 s setTimeout; keep it fake.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  useRealisticServer();
  worker = createWorker();
});

describe('ServerConnector (connection side)', () => {
  describe('serverUrlOf()', () => {
    it.each([
      ['a Web UI hash route', 'http://localhost:8080/nuxeo/ui/#!/home', 'http://localhost:8080/nuxeo'],
      ['a deep Web UI route', 'https://nuxeo.example.com/nuxeo/ui/#!/browse/default-domain/workspaces', 'https://nuxeo.example.com/nuxeo'],
      ['a context path without trailing slash', 'http://localhost:8080/nuxeo', 'http://localhost:8080/nuxeo'],
      ['a context path with trailing slash', 'http://localhost:8080/nuxeo/', 'http://localhost:8080/nuxeo'],
      ['an HTTPS host with a port', 'https://nuxeo.example.com:8443/nuxeo/ui/', 'https://nuxeo.example.com:8443/nuxeo'],
      ['an explicit default port', 'http://localhost:80/nuxeo/ui/', 'http://localhost/nuxeo'],
      ['a loopback IP', 'http://127.0.0.1:8080/nuxeo/site/automation', 'http://127.0.0.1:8080/nuxeo'],
      ['a LAN IP with a REST path', 'http://192.168.1.20:8080/nuxeo/api/v1/path/default-domain', 'http://192.168.1.20:8080/nuxeo'],
      ['a JSF view', 'http://localhost:8080/nuxeo/view_documents.faces?conversationId=0NXMAIN', 'http://localhost:8080/nuxeo'],
      ['a JSF document path', 'http://localhost:8080/nuxeo/nxpath/default/default-domain/workspaces@view_documents?tabIds=%3A', 'http://localhost:8080/nuxeo'],
      ['a JSF document id', 'http://localhost:8080/nuxeo/nxdoc/default/3c3fd6c3-c4e6-4b7f-9d5a-a3d0e4cbc3d1/view_documents', 'http://localhost:8080/nuxeo'],
      ['a cloud host', 'https://my-company.nuxeocloud.com/nuxeo/ui/', 'https://my-company.nuxeocloud.com/nuxeo'],
      ['a custom context path', 'http://dev-server_1.local:8080/custom-context/ui/', 'http://dev-server_1.local:8080/custom-context'],
      ['any page, taking its first path segment as the context path', 'https://www.example.com/docs/page.html', 'https://www.example.com/docs'],
    ])('returns the server URL of %s', (_, tabUrl, expected) => {
      const serverUrl = worker.serverConnector.serverUrlOf(tabUrl);
      expect(serverUrl).toBeInstanceOf(URL);
      expect(serverUrl.href).toBe(expected);
    });

    it.each([
      ['an extension page', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup/index.html'],
      ['a browser page', 'chrome://extensions/'],
      ['a blank page', 'about:blank'],
      ['a local file', 'file:///Users/developer/report.html'],
      ['the source view of a server page', 'view-source:http://localhost:8080/nuxeo/ui/'],
      ['a host without a context path', 'http://localhost:8080/'],
      ['a host without a path', 'http://localhost:8080'],
      ['a hash route at the root', 'http://localhost:8080/#!/home'],
      ['a tab without a URL', undefined],
    ])('returns undefined for %s', (_, tabUrl) => {
      expect(worker.serverConnector.serverUrlOf(tabUrl)).toBeUndefined();
    });
  });

  describe('registrationKeyOf()', () => {
    const sha512 = (text) => createHash('sha512').update(text).digest('hex');

    it.each([
      {
        connectUrl: 'https://connect.nuxeo.com/nuxeo/site/',
        nuxeoUrl: 'http://localhost:8080/nuxeo',
        projectName: 'my-project-0.0.0-SNAPSHOT',
      },
      {
        connectUrl: 'https://nos-preprod-connect.nuxeocloud.com/nuxeo/site/',
        nuxeoUrl: 'https://nuxeo.example.com/nuxeo',
        projectName: 'acme-studio',
      },
    ])('hashes "<connectUrl>-<nuxeoUrl>-<projectName>" with SHA-512 for $projectName', (registration) => {
      const { connectUrl, nuxeoUrl, projectName } = registration;
      expect(worker.serverConnector.registrationKeyOf(registration))
        .toBe(`server-connector.${sha512(`${connectUrl}-${nuxeoUrl}-${projectName}`)}`);
    });

    it('keeps the key of a registered project stable', () => {
      expect(worker.serverConnector.registrationKeyOf({
        connectUrl: 'https://connect.nuxeo.com/nuxeo/site/',
        nuxeoUrl: 'http://localhost:8080/nuxeo',
        projectName: 'my-project-0.0.0-SNAPSHOT',
      })).toBe('server-connector.3c0625f567d542566dfc962b5753e20e267d5e3635e5c5e3c211becfe12facf5'
        + '4164cda66e9a61a3d2419e1426c1e4431057476eea37f648621bc97b386e821d');
    });

    it('gives a URL object the same key as its string form', () => {
      const registration = { connectUrl: 'https://connect.nuxeo.com/nuxeo/site/', projectName: 'my-project-0.0.0-SNAPSHOT' };
      expect(worker.serverConnector.registrationKeyOf({ ...registration, nuxeoUrl: new URL(SERVER_URL) }))
        .toBe(worker.serverConnector.registrationKeyOf({ ...registration, nuxeoUrl: SERVER_URL }));
    });
  });

  describe('checkOperableDomain()', () => {
    const domainCheckOf = (url, options = { forceForbiddenDomains: false }) => worker.serverConnector
      .checkOperableDomain(new URL(url), options);

    const CONNECT_DOMAINS = [
      ['connect.nuxeo.com', 'https://connect.nuxeo.com/nuxeo'],
      ['nos-preprod-connect.nuxeocloud.com', PREPROD_CONNECT_URL],
    ];

    it.each([
      'http://localhost:8080/nuxeo',
      'https://nuxeo.example.com/nuxeo',
      'https://my-company.nuxeocloud.com/nuxeo',
      'http://192.168.1.20:8080/nuxeo',
    ])('lets %s through', async (url) => {
      await expect(domainCheckOf(url)).resolves.toBeUndefined();
    });

    it.each(CONNECT_DOMAINS)('rejects %s with the forbidden_domain notification', async (host, url) => {
      const { reason } = await settled(domainCheckOf(url));
      expect(reason).toBeInstanceOf(Error);
      expect(reason.message).toBe(`Connection to ${host} is forbidden`);
      expect(reason.notification).toEqual(forbiddenDomainNotification);
      expect(chrome.__fake.notifications.shown()).toEqual({});
    });

    it.each(CONNECT_DOMAINS)('rejects %s with the forbidden_domain notification in development mode too', async (host, url) => {
      worker = createWorker({ developmentMode: true });
      const { reason } = await settled(domainCheckOf(url));
      expect(reason).toBeInstanceOf(Error);
      expect(reason.message).toBe(`Connection to ${host} is forbidden`);
      expect(reason.notification).toEqual(forbiddenDomainNotification);
      expect(chrome.__fake.notifications.shown()).toEqual({});
    });

    // Nothing reads these fields: the notification is only sent to the popup,
    // which shows its own Force and Close buttons for any forbidden_domain id.
    it('documents the current detail: only in development mode does the pre-production notification carry buttons and requireInteraction at its top level', async () => {
      const { reason: outsideDevelopmentMode } = await settled(domainCheckOf(PREPROD_CONNECT_URL));
      worker = createWorker({ developmentMode: true });
      const { reason: inDevelopmentMode } = await settled(domainCheckOf(PREPROD_CONNECT_URL));

      expect(outsideDevelopmentMode.notification).toEqual({ id: 'forbidden_domain', options: FORBIDDEN_DOMAIN_OPTIONS });
      expect(inDevelopmentMode.notification).toEqual({
        id: 'forbidden_domain',
        options: FORBIDDEN_DOMAIN_OPTIONS,
        buttons: [{ title: 'Force' }, { title: 'Close' }],
        requireInteraction: true,
      });
    });

    it('applies the check when the options do not mention forceForbiddenDomains', async () => {
      await expect(domainCheckOf('https://connect.nuxeo.com/nuxeo', {}))
        .rejects.toThrow('Connection to connect.nuxeo.com is forbidden');
    });

    it.each([
      'https://connect.nuxeo.com/nuxeo',
      PREPROD_CONNECT_URL,
    ])('lets %s through when forceForbiddenDomains is set', async (url) => {
      await expect(domainCheckOf(url, { forceForbiddenDomains: true })).resolves.toBeUndefined();
    });
  });

  describe('connect()', () => {
    const connectTo = (url, tab = { ...SERVER_TAB }, options = undefined) => {
      chrome.__fake.tabs.setActive(tab);
      return worker.serverConnector.connect(new URL(url), tab, options);
    };

    it('connects the client to the server URL and records the runtime info', async () => {
      const { installedAddons, connectRegistration } = useRealisticServer();

      await connectTo(SERVER_URL);

      const { nuxeo, runtimeInfo } = worker.serverConnector;
      expect(nuxeoServer.instances).toHaveLength(1);
      expect(nuxeo).toBe(nuxeoServer.instances[0]);
      expect(connectedBaseUrls()).toEqual([SERVER_URL]);
      expect(nuxeo.connected).toBe(true);
      expect(worker.serverConnector.serverUrl).toEqual(new URL(SERVER_URL));
      expect(runtimeInfo).toEqual({
        nuxeo,
        serverUrl: new URL(SERVER_URL),
        installedAddons,
        connectRegistration: { ...connectRegistration, serverUrl: new URL(SERVER_URL) },
      });
      expect(runtimeInfo.nuxeo).toBe(nuxeo);
      await expect(worker.serverConnector.isConnected()).resolves.toBe(true);
    });

    it('lists the installed add-ons and reads the Connect registration through Groovy scripts', async () => {
      await connectTo(SERVER_URL);
      expect(scriptRuns()).toEqual([
        {
          id: 'RunInputScript', params: { type: 'groovy' }, name: 'installed-addons', script: scripts['installed-addons'](),
        },
        {
          id: 'RunInputScript', params: { type: 'groovy' }, name: 'connect-registration', script: scripts['connect-registration'](),
        },
      ]);
    });

    it('enables the extension on the tab with an empty badge', async () => {
      const tab = { ...SERVER_TAB };
      await showDisconnected(7);
      await connectTo(SERVER_URL, tab);
      await flushPromises();
      expect(chrome.__fake.action.stateOf(7)).toMatchObject(CONNECTED_ACTION);
      expect(worker.tabNavigationHandler.tabInfo).toBe(tab);
    });

    it('skips the add-on and registration scripts for a non-administrator', async () => {
      nuxeoServer.user = NON_ADMINISTRATOR;
      await showDisconnected(7);
      await connectTo(SERVER_URL);
      await flushPromises();
      expect(scriptRuns()).toEqual([]);
      expect(worker.serverConnector.runtimeInfo).toEqual({
        nuxeo: nuxeoServer.instances[0],
        serverUrl: new URL(SERVER_URL),
        installedAddons: [],
        connectRegistration: [],
      });
      expect(chrome.__fake.action.stateOf(7)).toMatchObject(CONNECTED_ACTION);
      await expect(worker.serverConnector.isConnected()).resolves.toBe(true);
    });

    // The administrator scripts go through asNuxeo(), so a broken reuse makes
    // connect() connect again and again. fake-nuxeo stops such a loop after 100
    // connections (and fails the test); outcomeOf() keeps this test from
    // waiting for the test timeout meanwhile.
    it('runs the administrator scripts on the new connection without connecting again', async () => {
      await outcomeOf(connectTo(SERVER_URL));
      expect(connectedBaseUrls()).toEqual([SERVER_URL]);
      expect(nuxeoServer.instances).toHaveLength(1);
      expect(scriptRuns().map(({ name }) => name)).toEqual(['installed-addons', 'connect-registration']);
    });

    it('still connects when the server drops while the add-ons are listed', async () => {
      nuxeoServer.scripts['installed-addons'] = () => { throw new TypeError('Failed to fetch'); };
      await showDisconnected(7);
      await connectTo(SERVER_URL);
      await flushPromises();
      expect(scriptRuns().map(({ name }) => name)).toEqual(['installed-addons']);
      expect(worker.serverConnector.runtimeInfo).toEqual({
        nuxeo: nuxeoServer.instances[0],
        serverUrl: new URL(SERVER_URL),
        installedAddons: [],
        connectRegistration: [],
      });
      expect(chrome.__fake.action.stateOf(7)).toMatchObject(CONNECTED_ACTION);
      await expect(worker.serverConnector.isConnected()).resolves.toBe(true);
    });

    it('still connects with the add-ons, but no registration, when the server drops while the registration is read', async () => {
      const { installedAddons } = useRealisticServer();
      nuxeoServer.scripts['connect-registration'] = () => { throw new TypeError('Failed to fetch'); };
      await connectTo(SERVER_URL);
      const { runtimeInfo } = worker.serverConnector;
      expect(runtimeInfo.installedAddons).toEqual(installedAddons);
      // The popup reads the development mode and the Studio package of the registration.
      expect(runtimeInfo.connectRegistration).toEqual(expect.objectContaining({ serverUrl: new URL(SERVER_URL) }));
      expect(runtimeInfo.connectRegistration).not.toHaveProperty('developmentMode');
      expect(runtimeInfo.connectRegistration).not.toHaveProperty('package');
      await expect(worker.serverConnector.isConnected()).resolves.toBe(true);
    });

    it('refuses a Connect domain before contacting it', async () => {
      await showDisconnected(3);
      await expect(connectTo('https://connect.nuxeo.com/nuxeo', newTab(CONNECT_TAB_URL, 3)))
        .rejects.toThrow('Connection to connect.nuxeo.com is forbidden');
      expect(nuxeoServer.calls).toEqual([]);
      expect(worker.serverConnector.nuxeo).toBeUndefined();
      expect(chrome.__fake.action.stateOf(3)).toMatchObject(DISCONNECTED_ACTION);
      await expect(worker.serverConnector.isConnected()).resolves.toBe(false);
    });

    it('connects to a Connect domain when forceForbiddenDomains is set', async () => {
      await connectTo('https://connect.nuxeo.com/nuxeo', newTab(CONNECT_TAB_URL, 3), { forceForbiddenDomains: true });
      expect(connectedBaseUrls()).toEqual(['https://connect.nuxeo.com/nuxeo']);
      expect(String(worker.serverConnector.serverUrl)).toBe('https://connect.nuxeo.com/nuxeo');
      await expect(worker.serverConnector.isConnected()).resolves.toBe(true);
    });

    it.each([
      [401, 'access_denied', { title: 'Access denied!', message: 'You should login to interact with the nuxeo web extension.' }],
      [500, 'server_error', {}],
    ])('shows a desktop notification when the server answers %i', async (status, id, options) => {
      nuxeoServer.connectError = httpError(status);
      await settled(connectTo(SERVER_URL));
      await flushPromises();
      expect(chrome.__fake.notifications.shown()).toEqual({ [`nuxeo-web-extension-${id}`]: shownOptions(options) });
    });

    it('stays disconnected when the server refuses the connection', async () => {
      nuxeoServer.connectError = httpError(401);
      await showDisconnected(7);
      await settled(connectTo(SERVER_URL));
      await flushPromises();
      expect(worker.serverConnector.nuxeo).toBeUndefined();
      expect(worker.serverConnector.serverUrl).toBeUndefined();
      expect(worker.serverConnector.runtimeInfo).toBeUndefined();
      expect(chrome.__fake.action.stateOf(7)).toMatchObject(DISCONNECTED_ACTION);
      await expect(worker.serverConnector.isConnected()).resolves.toBe(false);
    });

    it('stays disconnected when the server cannot be reached', async () => {
      nuxeoServer.connectError = new TypeError('Failed to fetch');
      await showDisconnected(7);
      await settled(connectTo(SERVER_URL));
      await flushPromises();
      expect(worker.serverConnector.nuxeo).toBeUndefined();
      expect(worker.serverConnector.serverUrl).toBeUndefined();
      expect(worker.serverConnector.runtimeInfo).toBeUndefined();
      expect(chrome.__fake.action.stateOf(7)).toMatchObject(DISCONNECTED_ACTION);
      await expect(worker.serverConnector.isConnected()).resolves.toBe(false);
    });

    it.fails('KD-11: connect() rejects with "Cannot establish connection with <server>" when the server answers 401', async () => {
      nuxeoServer.connectError = httpError(401);
      const connecting = connectTo(SERVER_URL);
      await settled(connecting);
      await flushPromises();
      await expect(connecting).rejects.toThrow(`Cannot establish connection with ${SERVER_URL}`);
    });

    it.fails('KD-11: connect() rejects with "Cannot establish connection with <server>" when the server cannot be reached', async () => {
      nuxeoServer.connectError = new TypeError('Failed to fetch');
      await expect(connectTo(SERVER_URL)).rejects.toThrow(`Cannot establish connection with ${SERVER_URL}`);
    });

    // connect() starts notifyError() for a refused connection and drops the
    // promise, so nobody handles its rejection.
    it.fails('KD-45: leaks no unhandled rejection when Chrome cannot show the notification of a refused connection', async () => {
      nuxeoServer.connectError = httpError(401);
      chrome.__fake.failNext('notifications.create', 'Unable to download all specified images.');
      const leaked = await captureUnhandledRejections(() => settled(connectTo(SERVER_URL)));
      expect(leaked).toEqual([]);
    });
  });

  describe('isConnected()', () => {
    it('resolves false before any connection', async () => {
      await expect(worker.serverConnector.isConnected()).resolves.toBe(false);
    });

    it('resolves true once connected', async () => {
      await connectWorker(worker);
      await expect(worker.serverConnector.isConnected()).resolves.toBe(true);
    });

    it.fails('KD-10: isConnected() resolves false after disconnect()', async () => {
      await connectWorker(worker);
      worker.serverConnector.disconnect();
      await flushPromises();
      await expect(worker.serverConnector.isConnected()).resolves.toBe(false);
    });
  });

  describe('disconnect()', () => {
    it('forgets the connection and marks the tab disconnected', async () => {
      await connectWorker(worker);
      worker.serverConnector.disconnect();
      await flushPromises();
      expect(worker.serverConnector.nuxeo).toBeUndefined();
      expect(worker.serverConnector.serverUrl).toBeUndefined();
      expect(worker.serverConnector.runtimeInfo).toBeUndefined();
      expect(worker.tabNavigationHandler.tabInfo).toBeNull();
      expect(chrome.__fake.action.stateOf(7)).toMatchObject(DISCONNECTED_ACTION);
      await expect(worker.serverConnector.asRuntimeInfo()).rejects.toThrow('Not connected to Nuxeo');
    });

    it('marks the tab of the latest connection disconnected', async () => {
      await connectWorker(worker);
      await connectWorker(worker, { tab: newTab('https://nuxeo.example.com/nuxeo/ui/', 9) });
      worker.serverConnector.disconnect();
      await flushPromises();
      expect(chrome.__fake.action.stateOf(9)).toMatchObject(DISCONNECTED_ACTION);
    });

    it('lets asNuxeo() reconnect and re-enable the tab afterwards', async () => {
      await connectWorker(worker);
      worker.serverConnector.disconnect();
      await flushPromises();

      const nuxeo = await worker.serverConnector.asNuxeo();
      await flushPromises();

      expect(nuxeo).toBe(nuxeoServer.instances[1]);
      expect(worker.serverConnector.nuxeo).toBe(nuxeo);
      expect(connectedBaseUrls()).toEqual([SERVER_URL, SERVER_URL]);
      expect(chrome.__fake.action.stateOf(7)).toMatchObject(CONNECTED_ACTION);
      expect(worker.tabNavigationHandler.tabInfo).toMatchObject(SERVER_TAB);
    });

    // As a no-op, it leaves the action of the active tab as it is.
    it.fails('KD-04: disconnect() is a callable no-op before the first connection', async () => {
      chrome.__fake.tabs.setActive({ ...SERVER_TAB });
      const actionBefore = chrome.__fake.action.stateOf(7);
      expect(typeof worker.serverConnector.disconnect).toBe('function');
      worker.serverConnector.disconnect();
      await flushPromises();
      expect(chrome.__fake.action.stateOf(7)).toEqual(actionBefore);
      await expect(worker.serverConnector.isConnected()).resolves.toBe(false);
    });
  });

  describe('checkLiveConnection()', () => {
    it('resolves false without contacting the server when not connected', async () => {
      await expect(worker.serverConnector.checkLiveConnection()).resolves.toBe(false);
      expect(nuxeoServer.calls).toEqual([]);
    });

    it('rejects with the server error when the logged-in user can no longer be fetched', async () => {
      await connectWorker(worker);
      const expired = httpError(401, { message: 'Session expired' });
      nuxeoServer.users = () => { throw expired; };
      await expect(worker.serverConnector.checkLiveConnection()).rejects.toBe(expired);
    });

    // The client's user has no top-level username: today the user is fetched
    // as 'undefined', which the server answers with 404.
    it.fails('KD-44: checkLiveConnection() resolves true while the logged-in user can be fetched', async () => {
      await connectWorker(worker);
      await expect(worker.serverConnector.checkLiveConnection()).resolves.toBe(true);
      expect(nuxeoServer.callsOf('users.fetch').at(-1)).toEqual({ kind: 'users.fetch', username: 'Administrator' });
    });

    it.fails('KD-10: checkLiveConnection() resolves false after disconnect()', async () => {
      await connectWorker(worker);
      worker.serverConnector.disconnect();
      await flushPromises();
      await expect(worker.serverConnector.checkLiveConnection()).resolves.toBe(false);
    });
  });

  describe('asRuntimeInfo()', () => {
    it('rejects with "Not connected to Nuxeo" and the server error notification before any connection', async () => {
      const { reason } = await settled(worker.serverConnector.asRuntimeInfo());
      expect(reason).toBeInstanceOf(Error);
      expect(reason.message).toBe('Not connected to Nuxeo');
      expect(reason.notification).toEqual({ id: 'server_error', options: SERVER_ERROR_OPTIONS });
      expect(chrome.__fake.notifications.shown()).toEqual({});
    });

    it('resolves the runtime info of the connection', async () => {
      const { installedAddons, connectRegistration } = useRealisticServer();
      const nuxeo = await connectWorker(worker);
      await expect(worker.serverConnector.asRuntimeInfo()).resolves.toEqual({
        nuxeo,
        serverUrl: new URL(SERVER_URL),
        installedAddons,
        connectRegistration: { ...connectRegistration, serverUrl: new URL(SERVER_URL) },
      });
    });
  });

  describe('asNuxeo()', () => {
    it('connects to the server of the active tab in the current window', async () => {
      chrome.__fake.tabs.set([
        { id: 2, url: 'https://www.example.com/docs/page.html', active: false },
        {
          id: 5, url: 'https://nuxeo.example.com/nuxeo/ui/', active: true, currentWindow: false, windowId: 2,
        },
        { ...SERVER_TAB, active: true },
      ]);

      const nuxeo = await worker.serverConnector.asNuxeo();
      await flushPromises();

      expect(nuxeo).toBe(nuxeoServer.instances[0]);
      expect(nuxeo.connected).toBe(true);
      expect(connectedBaseUrls()).toEqual([SERVER_URL]);
      expect(String(worker.serverConnector.serverUrl)).toBe(SERVER_URL);
      expect(worker.tabNavigationHandler.tabInfo).toMatchObject(SERVER_TAB);
    });

    it('rejects a Connect domain unless the options force it', async () => {
      chrome.__fake.tabs.setActive(newTab(CONNECT_TAB_URL, 3));
      await expect(worker.serverConnector.asNuxeo({ forceForbiddenDomains: false }))
        .rejects.toThrow('Connection to connect.nuxeo.com is forbidden');
      expect(nuxeoServer.calls).toEqual([]);

      const nuxeo = await worker.serverConnector.asNuxeo({ forceForbiddenDomains: true });
      expect(nuxeo.connected).toBe(true);
      expect(connectedBaseUrls()).toEqual(['https://connect.nuxeo.com/nuxeo']);
    });

    // After the popup's Force button, the popup's later requests (operations,
    // scripts) reach asNuxeo() without options.
    it('reuses a forced Connect connection for calls made without options', async () => {
      chrome.__fake.tabs.setActive(newTab(CONNECT_TAB_URL, 3));
      const forced = await worker.serverConnector.asNuxeo({ forceForbiddenDomains: true });
      await flushPromises();
      const before = nuxeoServer.calls.length;

      await expect(worker.serverConnector.asNuxeo()).resolves.toBe(forced);

      expect(nuxeoServer.calls.slice(before)).toEqual([{ kind: 'users.fetch', username: 'Administrator' }]);
      expect(String(worker.serverConnector.serverUrl)).toBe('https://connect.nuxeo.com/nuxeo');
    });

    it.each([
      'http://localhost:8080/nuxeo/ui/#!/browse/default-domain/workspaces',
      'http://localhost:8080/nuxeo/view_documents.faces?conversationId=0NXMAIN',
      'http://localhost:8080/nuxeo/site/automation',
      'http://localhost:8080/nuxeo',
    ])('reuses the live connection for %s after refetching the user', async (url) => {
      const first = await connectWorker(worker);
      const before = nuxeoServer.calls.length;
      chrome.__fake.tabs.setActive(newTab(url));

      const nuxeo = await worker.serverConnector.asNuxeo();

      expect(nuxeo).toBe(first);
      expect(nuxeoServer.calls.slice(before)).toEqual([{ kind: 'users.fetch', username: 'Administrator' }]);
      expect(worker.serverConnector.nuxeo).toBe(first);
    });

    it('reconnects when the logged-in user can no longer be fetched', async () => {
      const first = await connectWorker(worker);
      // The first refetch finds the session expired; later look-ups find the user.
      nuxeoServer.users = () => {
        nuxeoServer.users = undefined;
        throw httpError(401, { message: 'Session expired' });
      };

      const nuxeo = await worker.serverConnector.asNuxeo();
      await flushPromises();

      expect(nuxeo).not.toBe(first);
      expect(nuxeo).toBe(nuxeoServer.instances[1]);
      expect(nuxeo.connected).toBe(true);
      expect(connectedBaseUrls()).toEqual([SERVER_URL, SERVER_URL]);
      expect(worker.serverConnector.nuxeo).toBe(nuxeo);
      expect(worker.serverConnector.runtimeInfo.nuxeo).toBe(nuxeo);
    });

    it.each([
      ['another port', 'http://localhost:8081/nuxeo/ui/', 'http://localhost:8081/nuxeo'],
      ['another protocol', 'https://localhost:8080/nuxeo/ui/', 'https://localhost:8080/nuxeo'],
      ['another host name', 'http://127.0.0.1:8080/nuxeo/ui/', 'http://127.0.0.1:8080/nuxeo'],
      ['another context path', 'http://localhost:8080/nuxeo2/ui/', 'http://localhost:8080/nuxeo2'],
      ['another server', 'https://nuxeo.example.com/nuxeo/ui/', 'https://nuxeo.example.com/nuxeo'],
    ])('connects again when the tab moves to %s', async (_, url, baseUrl) => {
      const first = await connectWorker(worker);
      const before = nuxeoServer.calls.length;
      chrome.__fake.tabs.setActive(newTab(url, 9));
      await showDisconnected(9);

      const nuxeo = await worker.serverConnector.asNuxeo();
      await flushPromises();

      expect(nuxeoServer.calls[before]).toEqual({ kind: 'connect', baseURL: new URL(baseUrl) });
      expect(nuxeo).not.toBe(first);
      expect(nuxeo).toBe(nuxeoServer.instances[1]);
      expect(connectedBaseUrls()).toEqual([SERVER_URL, baseUrl]);
      expect(String(worker.serverConnector.serverUrl)).toBe(baseUrl);
      expect(String(worker.serverConnector.runtimeInfo.serverUrl)).toBe(baseUrl);
      expect(chrome.__fake.action.stateOf(9)).toMatchObject(CONNECTED_ACTION);
      expect(worker.tabNavigationHandler.tabInfo).toMatchObject({ id: 9, url });
    });

    it('keeps the connection when the tab moves to a Connect domain', async () => {
      const first = await connectWorker(worker);
      chrome.__fake.tabs.setActive(newTab(CONNECT_TAB_URL));
      await expect(worker.serverConnector.asNuxeo()).rejects.toThrow('Connection to connect.nuxeo.com is forbidden');
      expect(worker.serverConnector.nuxeo).toBe(first);
      expect(String(worker.serverConnector.serverUrl)).toBe(SERVER_URL);
      expect(worker.serverConnector.runtimeInfo.nuxeo).toBe(first);
    });

    it('rejects without contacting a server when the active tab is not a Nuxeo page', async () => {
      chrome.__fake.tabs.setActive(newTab('chrome://extensions/'));
      await expect(worker.serverConnector.asNuxeo()).rejects.toThrow();
      expect(nuxeoServer.calls).toEqual([]);
      await expect(worker.serverConnector.isConnected()).resolves.toBe(false);
    });

    it('keeps the connection when the active tab is not a Nuxeo page', async () => {
      const first = await connectWorker(worker);
      const before = nuxeoServer.calls.length;
      chrome.__fake.tabs.setActive(newTab('about:blank'));
      await expect(worker.serverConnector.asNuxeo()).rejects.toThrow();
      expect(nuxeoServer.calls.slice(before)).toEqual([]);
      expect(worker.serverConnector.nuxeo).toBe(first);
      expect(worker.serverConnector.runtimeInfo.nuxeo).toBe(first);
    });

    it('drops the previous connection when connecting to the new server fails', async () => {
      await connectWorker(worker);
      nuxeoServer.connectError = httpError(401);
      chrome.__fake.tabs.setActive(newTab('https://nuxeo.example.com/nuxeo/ui/', 9));
      await settled(worker.serverConnector.asNuxeo());
      await flushPromises();
      expect(worker.serverConnector.nuxeo).toBeUndefined();
      expect(worker.serverConnector.serverUrl).toBeUndefined();
      expect(worker.serverConnector.runtimeInfo).toBeUndefined();
      await expect(worker.serverConnector.isConnected()).resolves.toBe(false);
      await expect(worker.serverConnector.asRuntimeInfo()).rejects.toThrow('Not connected to Nuxeo');
    });

    it.fails('KD-11: asNuxeo() rejects with "Cannot establish connection with <server>" instead of resolving undefined', async () => {
      nuxeoServer.connectError = httpError(401);
      chrome.__fake.tabs.setActive({ ...SERVER_TAB });
      const connecting = worker.serverConnector.asNuxeo();
      await settled(connecting);
      await flushPromises();
      await expect(connecting).rejects.toThrow(`Cannot establish connection with ${SERVER_URL}`);
    });
  });

  describe('notifyError()', () => {
    const ACCESS_DENIED = { title: 'Access denied!', message: 'You should login to interact with the nuxeo web extension.' };
    const BAD_LOGIN = { title: 'Bad Login', message: 'Your Login and/or Password are incorrect' };
    const NO_HOT_RELOAD = {
      title: 'Hot Reload Operation not found.',
      message: 'Your current version of Nuxeo does not support the Hot Reload function.',
    };

    const expectNotified = async (cause, id, options) => {
      const notificationId = `nuxeo-web-extension-${id}`;
      await expect(worker.serverConnector.notifyError(cause))
        .resolves.toEqual({ id: notificationId, options: shownOptions(options) });
      expect(chrome.__fake.notifications.shown()).toEqual({ [notificationId]: shownOptions(options) });
    };

    it.each([
      [401, 'access_denied', ACCESS_DENIED],
      [500, 'server_error', {}],
      [502, 'server_error', {}],
      [503, 'server_error', {}],
      [300, 'bad_login', BAD_LOGIN],
      [302, 'bad_login', BAD_LOGIN],
      [400, 'bad_login', BAD_LOGIN],
      [403, 'bad_login', BAD_LOGIN],
      [404, 'bad_login', BAD_LOGIN],
      [499, 'bad_login', BAD_LOGIN],
    ])('notifies HTTP %i as %s', async (status, id, options) => {
      await expectNotified(httpError(status), id, options);
    });

    it.each([200, 299])('notifies HTTP %i as unknown_error with the server message', async (status) => {
      await expectNotified(httpError(status, { message: 'Unexpected answer' }), 'unknown_error', {
        title: 'Unknown Error',
        message: 'An unknown error has occurred. Please try again later...\nUnexpected answer',
      });
    });

    it.each([401, 404, 500])('notifies a null message as no_hot_reload whatever the status (%i)', async (status) => {
      await expectNotified(httpError(status, { message: null }), 'no_hot_reload', NO_HOT_RELOAD);
    });

    it.each([
      [401, 'access_denied', ACCESS_DENIED, { error: 'Unauthorized' }],
      [503, 'server_error', {}, { 'entity-type': 'exception', status: 503 }],
    ])('notifies a JSON body without a message by its status (%i)', async (status, id, options, body) => {
      await expectNotified(httpError(status, body), id, options);
    });

    it('parses a body that declares no content type as JSON', async () => {
      const cause = httpError(404, { message: null });
      // Deleted after construction: a Response built from a string without
      // headers gets 'text/plain;charset=UTF-8'.
      cause.response.headers.delete('content-type');
      await expectNotified(cause, 'no_hot_reload', NO_HOT_RELOAD);
    });

    it('parses a JSON body that declares a charset', async () => {
      await expectNotified(httpError(404, { message: null }, 'application/json; charset=UTF-8'), 'no_hot_reload', NO_HOT_RELOAD);
    });

    it('turns a non-JSON body into a "status: ... text: ..." message', async () => {
      await expectNotified(httpError(200, 'Service temporarily unavailable', 'text/plain'), 'unknown_error', {
        title: 'Unknown Error',
        message: 'An unknown error has occurred. Please try again later...\n'
          + 'status: 200 Status 200\ntext: Service temporarily unavailable',
      });
    });

    it('notifies a non-JSON server error page as server_error', async () => {
      await expectNotified(httpError(502, 'Bad gateway', 'text/html; charset=utf-8'), 'server_error', {});
    });
  });

  describe('desktopNotify()', () => {
    it('shows the server error notification by default', async () => {
      await expect(worker.serverConnector.desktopNotify())
        .resolves.toEqual({ id: 'nuxeo-web-extension-server_error', options: shownOptions() });
      expect(chrome.__fake.notifications.shown()).toEqual({ 'nuxeo-web-extension-server_error': shownOptions() });
    });

    it('merges the given options over the server error defaults', async () => {
      const notification = await worker.serverConnector.desktopNotify('error', {
        title: 'Something went wrong...',
        message: `An error occurred (${SERVER_URL}) : Failed to fetch`,
      });
      const options = shownOptions({
        title: 'Something went wrong...',
        message: `An error occurred (${SERVER_URL}) : Failed to fetch`,
      });
      expect(notification).toEqual({ id: 'nuxeo-web-extension-error', options });
      expect(chrome.__fake.notifications.shown()).toEqual({ 'nuxeo-web-extension-error': options });
    });

    it('lets the given options replace the default icon', async () => {
      await worker.serverConnector.desktopNotify('hot_reload', {
        title: 'Success!', message: 'A Hot Reload has successfully been completed.', iconUrl: '../images/nuxeo-128.png',
      });
      expect(chrome.__fake.notifications.shown()).toEqual({
        'nuxeo-web-extension-hot_reload': shownOptions({
          title: 'Success!', message: 'A Hot Reload has successfully been completed.', iconUrl: '../images/nuxeo-128.png',
        }),
      });
    });

    it('rejects when Chrome cannot create the notification', async () => {
      chrome.__fake.failNext('notifications.create', 'Unable to create the notification.');
      await expect(worker.serverConnector.desktopNotify()).rejects.toThrow('Failed to create notification');
      expect(chrome.__fake.notifications.shown()).toEqual({});
    });

    it('clears the notification after 10 seconds outside development mode', async () => {
      await worker.serverConnector.desktopNotify();
      await vi.advanceTimersByTimeAsync(9999);
      expect(Object.keys(chrome.__fake.notifications.shown())).toEqual(['nuxeo-web-extension-server_error']);
      await vi.advanceTimersByTimeAsync(1);
      await flushPromises();
      expect(chrome.__fake.notifications.shown()).toEqual({});
    });
  });

  describe('desktopCancelNotification()', () => {
    it('clears a shown notification', async () => {
      await worker.serverConnector.desktopNotify();
      await expect(worker.serverConnector.desktopCancelNotification('server_error')).resolves.toBe(true);
      expect(chrome.__fake.notifications.shown()).toEqual({});
    });

    it('resolves false for a notification that is not shown', async () => {
      await expect(worker.serverConnector.desktopCancelNotification('access_denied')).resolves.toBe(false);
    });
  });

  describe('connectionErrorOf()', () => {
    it('builds an Error carrying the server error notification by default', () => {
      const error = worker.serverConnector.connectionErrorOf('Not connected to Nuxeo');
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('Not connected to Nuxeo');
      expect(error.notification).toEqual({ id: 'server_error', options: SERVER_ERROR_OPTIONS });
    });

    it('carries the given notification', () => {
      const notification = { id: 'forbidden_domain', options: FORBIDDEN_DOMAIN_OPTIONS };
      const error = worker.serverConnector.connectionErrorOf('Connection to connect.nuxeo.com is forbidden', notification);
      expect(error.message).toBe('Connection to connect.nuxeo.com is forbidden');
      expect(error.notification).toBe(notification);
    });
  });
});

// Requests as src/service-worker-bridge.js (for the popup) and src/main/content-script.js send them.
// The requests sent before any connection are only routed because of KD-01
// (see the load-bearing test): a fix that awaits isConnected() leaves them
// unanswered. These are the only tests of the connector's requests at this
// layer; service-worker.test.js tests the message handler itself with a probe
// component.
describe('connection requests from the popup and the content script', () => {
  // The asNuxeo() parameters of the popup: first without, then (after its
  // Force button) with forceForbiddenDomains.
  const POPUP_OPTIONS = [{ forceForbiddenDomains: false }];
  const FORCED_POPUP_OPTIONS = [{ forceForbiddenDomains: true }];

  // What the content script of a web page that is not a Nuxeo server sends.
  // Wraps sendToWorker() because the request needs that page as its sender.
  const disconnectFromPage = ({ tabId }) => {
    chrome.__fake.runtime.setSender({
      url: 'https://www.example.com/',
      origin: 'https://www.example.com',
      tab: { id: tabId, url: 'https://www.example.com/' },
    });
    return sendToWorker('serverConnector', 'disconnect');
  };

  beforeEach(async () => {
    ({ worker } = await activatedWorker());
  });

  it('answers the popup with the forbidden_domain notification behind its Force button', async () => {
    chrome.__fake.tabs.setActive(newTab(CONNECT_TAB_URL, 3));
    await expect(sendToWorker('serverConnector', 'asNuxeo', POPUP_OPTIONS)).resolves.toEqual(errorResponse({
      message: 'Connection to connect.nuxeo.com is forbidden',
      notification: forbiddenDomainNotification,
    }));
    expect(nuxeoServer.calls).toEqual([]);
  });

  it('connects once the popup forces a Connect domain', async () => {
    chrome.__fake.tabs.setActive(newTab(CONNECT_TAB_URL, 3));
    await expect(sendToWorker('serverConnector', 'asNuxeo', FORCED_POPUP_OPTIONS))
      .resolves.toMatchObject({ connected: true, user: { isAdministrator: true } });
    expect(connectedBaseUrls()).toEqual(['https://connect.nuxeo.com/nuxeo']);
  });

  it.fails('KD-11: answers the popup with "Cannot establish connection with <server>" when the server answers 401', async () => {
    nuxeoServer.connectError = httpError(401);
    chrome.__fake.tabs.setActive({ ...SERVER_TAB });
    const response = await sendToWorker('serverConnector', 'asNuxeo', POPUP_OPTIONS);
    await flushPromises();
    expect(response).toEqual(errorResponse({ message: `Cannot establish connection with ${SERVER_URL}` }));
  });

  // The popup's first asNuxeo request arrives before any connection exists:
  // the message handler only routes it because of KD-01.
  it('KD-01 (load-bearing): answers the popup\'s first asNuxeo request, sent before any connection, with the connected client and the user role', async () => {
    nuxeoServer.user = NON_ADMINISTRATOR;
    chrome.__fake.tabs.setActive({ ...SERVER_TAB });
    await expect(sendToWorker('serverConnector', 'asNuxeo', POPUP_OPTIONS))
      .resolves.toMatchObject({ connected: true, user: { isAdministrator: false } });
  });

  it('answers the popup with an error when the active tab is not a Nuxeo page', async () => {
    chrome.__fake.tabs.setActive(newTab('chrome://extensions/'));
    await expect(sendToWorker('serverConnector', 'asNuxeo', POPUP_OPTIONS))
      .resolves.toEqual(errorResponse({ message: expect.any(String) }));
    expect(nuxeoServer.calls).toEqual([]);
  });

  it('answers a runtime info request before any connection with the server error notification', async () => {
    await expect(sendToWorker('serverConnector', 'asRuntimeInfo')).resolves.toEqual(errorResponse({
      message: 'Not connected to Nuxeo',
      notification: { id: 'server_error', options: SERVER_ERROR_OPTIONS },
    }));
  });

  // The popup reads the server URL (as text), the add-ons, the development mode
  // of the registration, and the client's connected flag and server version.
  // The rest of the registration (the CLID, ...) is not matched here: only
  // components of the worker read it (see the asRuntimeInfo() tests).
  it('answers the popup runtime info request with the server URL as text', async () => {
    const { installedAddons, connectRegistration: { developmentMode } } = useRealisticServer();
    chrome.__fake.tabs.setActive({ ...SERVER_TAB });
    await sendToWorker('serverConnector', 'asNuxeo', POPUP_OPTIONS);

    const runtimeInfo = await sendToWorker('serverConnector', 'asRuntimeInfo');

    expect(runtimeInfo).toMatchObject({
      serverUrl: SERVER_URL,
      installedAddons,
      connectRegistration: { developmentMode },
      nuxeo: { connected: true, serverVersion: { version: '2023.10' } },
    });
  });

  it('answers the content script disconnect request and marks the tab disconnected', async () => {
    await connectWorker(worker);

    const answer = await disconnectFromPage({ tabId: 7 });
    await flushPromises();

    expect(answer).not.toBe(NO_ANSWER);
    expect(answer).not.toEqual(errorResponse());
    expect(chrome.__fake.action.stateOf(7)).toMatchObject(DISCONNECTED_ACTION);
    await expect(worker.serverConnector.asRuntimeInfo()).rejects.toThrow('Not connected to Nuxeo');
  });

  // The content script of any web page that is not a Nuxeo server, in any tab,
  // asks for a disconnect, which disables the action of the connection's tab
  // (KD-63). The worker has no tabs.onRemoved listener, so it keeps that tab
  // after the user closed it. Chrome then rejects the three chrome.action calls,
  // and nobody handles the rejections: disableTabExtension() drops the
  // chrome.action promises, and disconnect() drops the promise of
  // disableTabExtension(). As disconnect is never reset (KD-10), every later
  // such page load leaks them again. Today a page in another tab (KD-63) is
  // what gets here, so a KD-63 fix that ignores such pages also flips this
  // test. The test checks the leak only: a tabs.onRemoved fix that
  // resets disconnect leaves this request unanswered (KD-04), and must flip it.
  it.fails('KD-58: leaks no unhandled rejection when a web page disconnects after the server tab was closed', async () => {
    await connectWorker(worker);
    // The user closes the server tab, then opens a web page that is not a Nuxeo server.
    chrome.__fake.tabs.close(7);
    chrome.__fake.tabs.setActive(newTab('https://www.example.com/', 9));

    const leaked = await captureUnhandledRejections(async () => {
      await disconnectFromPage({ tabId: 9 });
    });

    expect(leaked).toEqual([]);
  });
});

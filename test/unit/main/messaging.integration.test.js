/*
 * End-to-end messaging between the UI pages and the service worker: a real
 * ServiceWorker is activated on the fake chrome, and a real ServiceWorkerBridge
 * is bootstrapped in the same fake runtime, as the popup does (openBridge()).
 * Every request and response crosses chrome.runtime messaging, so it is
 * JSON-serialized.
 *
 * This file keeps the flows that cross components: the bootstrap, development
 * mode, the server connection (with the Force flow for forbidden domains and
 * the Connect registration), the JSON export, and the extension reload and
 * reset. The bridge-level test of a UI call served by one component lives in
 * that component's own test file.
 */
import {
  describe, expect, it, vi,
} from 'vitest';

import ServiceWorkerBridge from '../../../src/service-worker-bridge';
import { nuxeoServer } from '../support/fake-nuxeo';
import {
  COMPONENT_NAMES, SERVER_TAB, SERVER_URL, activatedWorker, createWorker, errorResponse, flushPromises, jsonResponse,
  openBridge, outcomeOf, requestOf, unavailableMessage, useRealisticServer,
} from '../support/helpers';

// What the popup passes to serverConnector.asNuxeo() unless the user forces a forbidden domain.
const POPUP_CONNECT_OPTIONS = { forceForbiddenDomains: false };

const serverErrorNotification = {
  id: 'server_error',
  options: {
    title: 'Server Error',
    message: 'Please ensure that Dev Mode is activated.',
    iconUrl: '../images/access_denied.png',
  },
};

const DOCUMENT_UID = '0a1b2c3d-0000-4000-8000-000000000001';

// A document as the REST API answers it, with the properties the popup reads.
const WORKSPACE = {
  'entity-type': 'document',
  repository: 'default',
  uid: DOCUMENT_UID,
  path: '/default-domain/workspaces/contracts',
  type: 'Workspace',
  title: 'Contracts',
  properties: {
    'dc:title': 'Contracts',
    'common:icon': '/icons/workspace.gif',
    'uid:major_version': 0,
    'uid:minor_version': 1,
  },
};

/** The error response of the worker, as the bridge hands it to the page with ComponentError.json(). */
const errorAnswerOf = (componentError) => ({ error: componentError.json() });

/**
 * Matches the Connect registration of the server as the popup receives it, from
 * asConnectRegistration() or in the runtime info, on the fields the popup reads
 * (popup/index.js), with the server URL as a string. The CLID and the other fields
 * are left out: no UI page reads them.
 */
const registrationForThePopup = ({
  package: studioPackage, connectUrl, connectSubscription, developmentMode,
}) => expect.objectContaining({
  package: studioPackage, connectUrl, connectSubscription, developmentMode, serverUrl: SERVER_URL,
});

/**
 * Opens the popup on a new worker with openBridge(). Also returns the page (the
 * window global openBridge() stubs) and the entrypoint spy, which the tests read.
 */
async function openPopup({ developmentMode = false } = {}) {
  const worker = createWorker({ developmentMode });
  const entrypoint = vi.fn();
  const bridge = await openBridge(worker, { entrypoint });
  return {
    worker, bridge, page: window, entrypoint,
  };
}

/** Opens the popup on a Nuxeo server tab and connects to the server through the bridge, as the popup does first. */
async function openConnectedPopup() {
  const opened = await openPopup();
  const server = useRealisticServer();
  chrome.__fake.tabs.setActive({ ...SERVER_TAB });
  const nuxeo = await opened.bridge.serverConnector.asNuxeo(POPUP_CONNECT_OPTIONS);
  await flushPromises();
  return { ...opened, ...server, nuxeo };
}

describe('bootstrapping a UI page against the service worker', () => {
  it('proxies exactly the components the worker lists, then runs the page', async () => {
    const { bridge, entrypoint } = await openPopup();

    expect(Object.keys(bridge)).toEqual([...COMPONENT_NAMES, 'popup']);
    expect(entrypoint).toHaveBeenCalledTimes(1);
    expect(entrypoint.mock.calls[0][0] === bridge).toBe(true);
    await expect(bridge.componentInventory.list()).resolves.toEqual([...COMPONENT_NAMES]);
  });

  it('KD-01 (load-bearing): routes requests before any server connection exists, which the popup bootstrap relies on', async () => {
    const { worker } = await activatedWorker();

    // Through outcomeOf(), a KD-01 fix that holds requests until a connection fails fast instead of timing out.
    const bootstrapped = await outcomeOf(openBridge(worker, { activate: false }));

    expect(bootstrapped.status).toBe('fulfilled');
    const bridge = bootstrapped.value;
    expect(bridge instanceof ServiceWorkerBridge).toBe(true);
    // isConnected() is still false: an incomplete KD-04 fix that makes it true before connecting is flagged here.
    expect(await outcomeOf(bridge.serverConnector.isConnected())).toEqual({ status: 'fulfilled', value: false });
    expect(await outcomeOf(bridge.componentInventory.list())).toEqual({ status: 'fulfilled', value: [...COMPONENT_NAMES] });
  });
});

describe('development mode across the bridge', () => {
  it('rejects developmentMode calls with a development mode error when development mode is off', async () => {
    const { bridge, page, entrypoint } = await openPopup();

    const error = await bridge.asDevelopmentMode().catch((cause) => cause);

    expect(bridge.isComponentError(error)).toBe(true);
    expect(bridge.isDevelopmentModeError(error)).toBe(true);
    expect(error.component()).toBe('developmentMode');
    expect(error.request()).toEqual(requestOf('developmentMode', 'asPromise'));
    expect(errorAnswerOf(error)).toEqual(errorResponse({ message: unavailableMessage('DevelopmentMode.asPromise') }));
    const isEnabledError = await bridge.developmentMode.isEnabled().catch((cause) => cause);
    expect(bridge.isDevelopmentModeError(isEnabledError)).toBe(true);
    expect(page).toEqual({});
    expect(entrypoint).toHaveBeenCalledTimes(1);
  });

  it('answers developmentMode calls and exposes the bridge on the page when development mode is on', async () => {
    const { bridge, page, entrypoint } = await openPopup({ developmentMode: true });

    expect(page.nuxeoWebExtension === bridge).toBe(true);
    expect(entrypoint).toHaveBeenCalledTimes(1);
    // The popup only waits for asDevelopmentMode() to resolve; it does not read the value.
    expect(await outcomeOf(bridge.asDevelopmentMode())).toMatchObject({ status: 'fulfilled' });
    await expect(bridge.developmentMode.isEnabled()).resolves.toBe(true);
  });

  it.fails('KD-37: asConsole() resolves a console whose log method can be called when development mode is on', async () => {
    const { bridge } = await openPopup({ developmentMode: true });

    const pageConsole = await bridge.asConsole();

    expect(typeof pageConsole.log).toBe('function');
  });
});

describe('server connection across the bridge', () => {
  it('rejects serverConnector.asRuntimeInfo() before any connection with the not-connected error and its notification', async () => {
    const { bridge } = await openPopup();

    const error = await bridge.serverConnector.asRuntimeInfo().catch((cause) => cause);

    expect(bridge.isComponentError(error)).toBe(true);
    expect(error.component()).toBe('serverConnector');
    expect(errorAnswerOf(error)).toEqual(errorResponse({
      message: 'Not connected to Nuxeo',
      notification: serverErrorNotification,
    }));
  });

  it('connects with serverConnector.asNuxeo(options) to the server of the active tab and answers the client as JSON', async () => {
    const { nuxeo } = await openConnectedPopup();

    expect(nuxeoServer.callsOf('connect').map(({ baseURL }) => String(baseURL))).toEqual([SERVER_URL]);
    // The popup reads nuxeo.user.isAdministrator from this answer.
    expect(nuxeo).toMatchObject({ connected: true, user: { isAdministrator: true } });
  });

  it('answers serverConnector.asRuntimeInfo() as JSON, with the server URL as a string', async () => {
    const { bridge, installedAddons, connectRegistration } = await openConnectedPopup();

    const runtimeInfo = await bridge.serverConnector.asRuntimeInfo();

    // The popup calls runtimeInfo.serverUrl.replace(), so it must arrive as a string.
    expect(runtimeInfo.serverUrl).toBe(SERVER_URL);
    expect(runtimeInfo.installedAddons).toEqual(installedAddons);
    expect(runtimeInfo.connectRegistration).toEqual(registrationForThePopup(connectRegistration));
    expect(runtimeInfo.nuxeo).toMatchObject({ connected: true, serverVersion: { version: '2023.10' } });
  });

  it('answers serverConnector.asConnectRegistration() with the registration of the server, its server URL as a string', async () => {
    const { bridge, connectRegistration } = await openConnectedPopup();

    await expect(bridge.serverConnector.asConnectRegistration())
      .resolves.toEqual(registrationForThePopup(connectRegistration));
  });

  it('rejects serverConnector.asNuxeo() on a Connect server tab with the forbidden-domain notification', async () => {
    const { bridge } = await openPopup();
    chrome.__fake.tabs.setActive({ id: 9, url: 'https://connect.nuxeo.com/nuxeo/site/connect' });

    const error = await bridge.serverConnector.asNuxeo(POPUP_CONNECT_OPTIONS).catch((cause) => cause);

    expect(bridge.isComponentError(error)).toBe(true);
    // The popup shows the message and the notification options, and offers Force for the forbidden_domain id.
    expect(errorAnswerOf(error)).toEqual(errorResponse({
      message: 'Connection to connect.nuxeo.com is forbidden',
      notification: expect.objectContaining({
        id: 'forbidden_domain',
        options: {
          title: 'Server Error',
          message: '\nYou are trying to connect to a Nuxeo Connect server.\nThis extension is only compatible with Nuxeo Platform servers.\n',
          iconUrl: '../images/access_denied.png',
        },
      }),
    }));
    expect(nuxeoServer.callsOf('connect')).toEqual([]);
  });

  it('connects to a Connect server tab once the popup forces it with asNuxeo({ forceForbiddenDomains: true })', async () => {
    const { bridge } = await openPopup();
    useRealisticServer();
    chrome.__fake.tabs.setActive({ id: 9, url: 'https://nos-preprod-connect.nuxeocloud.com/nuxeo/site/connect' });
    const refused = await bridge.serverConnector.asNuxeo(POPUP_CONNECT_OPTIONS).catch((cause) => cause);
    expect(refused.json().notification.id).toBe('forbidden_domain');

    const nuxeo = await bridge.serverConnector.asNuxeo({ ...POPUP_CONNECT_OPTIONS, forceForbiddenDomains: true });
    await flushPromises();

    expect(nuxeoServer.callsOf('connect').map(({ baseURL }) => String(baseURL)))
      .toEqual(['https://nos-preprod-connect.nuxeocloud.com/nuxeo']);
    expect(nuxeo).toMatchObject({ connected: true, user: { isAdministrator: true } });
    await expect(bridge.serverConnector.asRuntimeInfo())
      .resolves.toMatchObject({ serverUrl: 'https://nos-preprod-connect.nuxeocloud.com/nuxeo' });
  });

  it.each([
    ['granted, as the manifest grants them at install', [], true],
    ['not granted once the user withholds the site access to connect.nuxeo.com', ['https://connect.nuxeo.com/*'], false],
  ])('answers connectLocator.asRegistration() with the Connect location of the server, its cookies %s', async (label, withheldOrigins, granted) => {
    const { bridge } = await openConnectedPopup();
    chrome.__fake.permissions.revoke({ origins: withheldOrigins });

    const { credentials, ...registration } = await bridge.connectLocator.asRegistration();

    expect(registration).toEqual({ location: 'https://connect.nuxeo.com/nuxeo/site/', cookiesGranted: granted });
    // No credentials are stored for the Connect location.
    expect([null, undefined]).toContain(credentials);
  });

  it('stores the Connect URL saved in the popup with connectLocator.asRegistration(url), and answers it from then on', async () => {
    const { bridge } = await openConnectedPopup();
    const saved = 'https://nos-preprod-connect.nuxeocloud.com/nuxeo/site/';

    const { credentials, ...registration } = await bridge.connectLocator.asRegistration(saved);

    // The manifest grants the host permission of the preprod Connect server, and the cookies permission.
    expect(registration).toEqual({ location: saved, cookiesGranted: true });
    expect([null, undefined]).toContain(credentials);
    const later = await bridge.connectLocator.asRegistration();
    expect(later.location).toBe(saved);
    expect(later.cookiesGranted).toBe(true);
  });

  it('runs serverConnector.executeOperation() on the server and answers the operation result', async () => {
    const { bridge } = await openConnectedPopup();
    nuxeoServer.operations['Traces.ToggleRecording'] = () => ({ value: true });

    await expect(bridge.serverConnector.executeOperation('Traces.ToggleRecording', { readOnly: true }))
      .resolves.toEqual({ value: true });

    expect(nuxeoServer.callsOf('operation').filter(({ id }) => id === 'Traces.ToggleRecording'))
      .toEqual([expect.objectContaining({ params: { readOnly: true } })]);
  });

  it('searches documents with serverConnector.query({ query, sortBy }) and answers the result entries', async () => {
    const { bridge } = await openConnectedPopup();
    const result = { 'entity-type': 'documents', entries: [WORKSPACE] };
    nuxeoServer.query = () => result;
    const query = 'SELECT * FROM Document WHERE ecm:fulltext = "contracts"';

    await expect(bridge.serverConnector.query({ query, sortBy: 'dc:modified' })).resolves.toEqual(result);

    expect(nuxeoServer.callsOf('query')).toEqual([
      expect.objectContaining({ input: { query, sortBy: 'dc:modified' }, schemas: ['dublincore', 'common', 'uid'] }),
    ]);
  });

  it('restarts the server with serverConnector.restart(): the server tab opens the restart view', async () => {
    const { bridge } = await openConnectedPopup();

    expect(await outcomeOf(bridge.serverConnector.restart())).toMatchObject({ status: 'fulfilled' });

    expect(chrome.__fake.tabs.list()).toEqual([
      expect.objectContaining({ id: SERVER_TAB.id, url: `${SERVER_URL}/site/connectClient/restartView`, active: true }),
    ]);
  });
});

describe('other UI calls across the bridge', () => {
  it('opens a document as JSON like the popup: documentBrowser.jsonOf(), jsonHighlighter.input(text), then the JSON page tab', async () => {
    const { worker, bridge: popup } = await openConnectedPopup();
    nuxeoServer.requests[`/repo/default/id/${DOCUMENT_UID}`] = () => jsonResponse(WORKSPACE);

    const document = await popup.documentBrowser.jsonOf('default', `id/${DOCUMENT_UID}`);
    const text = JSON.stringify(document, undefined, 2);
    await popup.jsonHighlighter.input(text);
    await popup.tabNavigationHandler.loadNewExtensionTab('json/index.html');

    expect(document).toEqual(WORKSPACE);
    const jsonTab = chrome.__fake.tabs.list().at(-1);
    // Chrome resolves the relative URL given to tabs.create() against the extension root, where the worker runs.
    expect(jsonTab).toMatchObject({ url: chrome.runtime.getURL('json/index.html'), openerTabId: SERVER_TAB.id, active: false });
    const jsonPage = await openBridge(worker, { name: 'json', activate: false });
    await expect(jsonPage.jsonHighlighter.input()).resolves.toBe(text);
  });

  it('reloads the extension with componentInventory.reload()', async () => {
    const { bridge } = await openPopup();

    await expect(bridge.componentInventory.reload()).resolves.toBeUndefined();

    expect(chrome.runtime.reload).toHaveBeenCalledTimes(1);
  });

  it('clears the extension storage, then reloads the extension with componentInventory.reset()', async () => {
    const { bridge } = await openPopup();
    chrome.__fake.storage.local.seed({ 'nuxeo-browser-extension.highlight': false });
    const storedWhenReloading = [];
    chrome.runtime.reload.mockImplementation(() => { storedWhenReloading.push(chrome.__fake.storage.local.dump()); });

    await expect(bridge.componentInventory.reset()).resolves.toBeUndefined();

    expect(storedWhenReloading).toEqual([{}]);
    expect(chrome.__fake.storage.local.dump()).toEqual({});
  });

  // The bridge-level consequence of KD-32: service-worker.test.js has the message-level tests of the same defect.
  it.fails('KD-32: answers a request for an unknown action with an error, so the bridge rejects with a ComponentError', async () => {
    const { bridge } = await openPopup();

    const outcome = await outcomeOf(bridge.buildInfo.notAnAction());

    expect(outcome.status).toBe('rejected');
    expect(bridge.isComponentError(outcome.reason)).toBe(true);
    expect(outcome.reason.json().message).toMatch(/^Invalid action /);
  });
});

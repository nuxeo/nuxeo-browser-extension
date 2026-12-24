/*
 * ServiceWorkerBridge (src/service-worker-bridge.js): how the UI pages (popup,
 * json, about) and the content entry talk to the service worker.
 *
 * The bridge only talks to chrome.runtime, so these tests script the other end
 * of the channel: a runtime.onMessage listener answering like the service
 * worker does. End-to-end flows against the real worker live in
 * test/unit/main/messaging.integration.test.js.
 */
import {
  beforeEach, describe, expect, it, vi,
} from 'vitest';

import ServiceWorkerBridge from '../../src/service-worker-bridge';
import {
  COMPONENT_NAMES, messageOf, outcomeOf, requestOf,
} from './support/helpers';

const LIST_REQUEST = requestOf('componentInventory', 'list');
const DEVELOPMENT_MODE_REQUEST = requestOf('developmentMode', 'asPromise');

// What the worker answers when a developmentMode method is called while development mode is off.
const developmentModeUnavailable = {
  error: {
    message: 'DevelopmentMode.asPromise unavailable',
    stack: 'Error: DevelopmentMode.asPromise unavailable',
  },
};

const notConnectedError = {
  message: 'Not connected to Nuxeo',
  stack: 'Error: Not connected to Nuxeo',
  notification: {
    id: 'server_error',
    options: {
      title: 'Server Error',
      message: 'Please ensure that Dev Mode is activated.',
      iconUrl: '../images/access_denied.png',
    },
  },
};

/**
 * Stands in for the service worker at the other end of chrome.runtime messaging.
 * It lists the components the worker lists, and answers each request with
 * answers['component.action'] (a function gets the request params). Returns the
 * requests as the worker receives them, that is JSON-serialized.
 */
function serviceWorkerAnswering(overrides = {}) {
  const answers = {
    'componentInventory.list': [...COMPONENT_NAMES],
    'developmentMode.asPromise': {},
    ...overrides,
  };
  const received = [];
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    received.push(request);
    const answer = answers[`${request.component}.${request.action}`];
    sendResponse(typeof answer === 'function' ? answer(...request.params) : answer);
    return false;
  });
  return received;
}

/** The messages the bridge sent with chrome.runtime.sendMessage, as it passed them. */
const sentMessages = () => chrome.__fake.calls('runtime.sendMessage').map(({ args }) => messageOf(args));

let page;
let bridge;

beforeEach(() => {
  // UI pages and content scripts have a window; Node has neither window nor self.
  page = {};
  vi.stubGlobal('window', page);
  bridge = new ServiceWorkerBridge();
});

describe('ServiceWorkerBridge.bootstrap()', () => {
  it('asks the worker for its components, then checks development mode', async () => {
    const received = serviceWorkerAnswering();

    await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });

    expect(sentMessages()).toEqual([LIST_REQUEST, DEVELOPMENT_MODE_REQUEST]);
    expect(received).toEqual([LIST_REQUEST, DEVELOPMENT_MODE_REQUEST]);
  });

  it('creates one proxy per component name the worker returns, each sending requests to its component', async () => {
    const received = serviceWorkerAnswering({
      'componentInventory.list': ['buildInfo', 'developmentMode', 'serverConnector'],
      'buildInfo.browserVendor': 'chrome',
      'developmentMode.isEnabled': true,
      'serverConnector.isConnected': false,
    });

    await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });
    const receivedBefore = received.length;

    expect(Object.keys(bridge)).toEqual(['buildInfo', 'developmentMode', 'serverConnector', 'popup']);
    expect(bridge.browserStore).toBeUndefined();
    await expect(Promise.all([
      bridge.buildInfo.browserVendor(),
      bridge.developmentMode.isEnabled(),
      bridge.serverConnector.isConnected(),
    ])).resolves.toEqual(['chrome', true, false]);
    expect(received.slice(receivedBefore)).toEqual([
      requestOf('buildInfo', 'browserVendor'),
      requestOf('developmentMode', 'isEnabled'),
      requestOf('serverConnector', 'isConnected'),
    ]);
  });

  it('sets bridge[name] to the entrypoint before running it with the bridge', async () => {
    serviceWorkerAnswering();
    let entrypointSeenByThePage;
    const entrypoint = vi.fn((worker) => { entrypointSeenByThePage = worker.popup; });

    await bridge.bootstrap({ name: 'popup', entrypoint });

    expect(entrypoint).toHaveBeenCalledTimes(1);
    expect(entrypoint.mock.calls[0][0] === bridge).toBe(true);
    expect(entrypointSeenByThePage).toBe(entrypoint);
    expect(bridge.popup).toBe(entrypoint);
  });

  it('resolves with the bridge itself', async () => {
    serviceWorkerAnswering();

    const result = await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });

    expect(result === bridge).toBe(true);
  });

  it('waits for an asynchronous entrypoint before resolving', async () => {
    serviceWorkerAnswering();
    let finishLoading;
    const entrypoint = vi.fn(() => new Promise((resolve) => { finishLoading = resolve; }));

    const bootstrapped = bridge.bootstrap({ name: 'popup', entrypoint });

    expect(await outcomeOf(bootstrapped)).toEqual({ status: 'pending' });
    finishLoading();
    const outcome = await outcomeOf(bootstrapped);
    expect(outcome.status).toBe('fulfilled');
    expect(outcome.value === bridge).toBe(true);
  });

  it('exposes the bridge as window.nuxeoWebExtension before running the entrypoint when development mode is available', async () => {
    const scope = {};
    vi.stubGlobal('self', scope);
    serviceWorkerAnswering();
    let exposedWhenTheEntrypointRuns;
    const entrypoint = vi.fn(() => { exposedWhenTheEntrypointRuns = window.nuxeoWebExtension; });

    await bridge.bootstrap({ name: 'popup', entrypoint });

    expect(page.nuxeoWebExtension === bridge).toBe(true);
    expect(exposedWhenTheEntrypointRuns === bridge).toBe(true);
    expect(scope).toEqual({});
  });

  it('exposes the bridge as self.nuxeoWebExtension when there is no window', async () => {
    vi.stubGlobal('window', undefined);
    const scope = {};
    vi.stubGlobal('self', scope);
    serviceWorkerAnswering();

    await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });

    expect(scope.nuxeoWebExtension === bridge).toBe(true);
  });

  it('runs the entrypoint without exposing the bridge when development mode is unavailable', async () => {
    serviceWorkerAnswering({ 'developmentMode.asPromise': developmentModeUnavailable });
    const entrypoint = vi.fn();

    const result = await bridge.bootstrap({ name: 'popup', entrypoint });

    expect(result === bridge).toBe(true);
    expect(entrypoint).toHaveBeenCalledTimes(1);
    expect(entrypoint.mock.calls[0][0] === bridge).toBe(true);
    expect(page).toEqual({});
  });

  it('rejects with the entrypoint error when the entrypoint fails and development mode is unavailable', async () => {
    serviceWorkerAnswering({ 'developmentMode.asPromise': developmentModeUnavailable });
    const failure = new Error('page setup failed');
    const entrypoint = vi.fn(() => { throw failure; });

    await expect(bridge.bootstrap({ name: 'popup', entrypoint })).rejects.toBe(failure);
    expect(entrypoint).toHaveBeenCalledTimes(1);
  });

  it.fails('KD-36: runs a failing entrypoint only once when development mode is available', async () => {
    serviceWorkerAnswering();
    const entrypoint = vi.fn(() => Promise.reject(new Error('page setup failed')));

    await bridge.bootstrap({ name: 'popup', entrypoint }).catch(() => {});

    expect(entrypoint).toHaveBeenCalledTimes(1);
  });

  it('rejects with chrome.runtime.lastError when the service worker cannot be reached', async () => {
    const entrypoint = vi.fn();

    const outcome = await outcomeOf(bridge.bootstrap({ name: 'popup', entrypoint }));

    // The pages only read the message, so the type of the rejection (lastError object or Error) is not pinned.
    expect(outcome).toMatchObject({ status: 'rejected', reason: { message: 'Could not establish connection. Receiving end does not exist.' } });
    expect(bridge.isComponentError(outcome.reason)).toBe(false);
    expect(entrypoint).not.toHaveBeenCalled();
    expect(Object.keys(bridge)).toEqual([]);
  });

  it('rejects with the error the worker answers to the component listing', async () => {
    const listingError = { message: 'listing failed', stack: 'Error: listing failed' };
    serviceWorkerAnswering({ 'componentInventory.list': { error: listingError } });
    const entrypoint = vi.fn();

    await expect(bridge.bootstrap({ name: 'popup', entrypoint })).rejects.toEqual(listingError);
    expect(entrypoint).not.toHaveBeenCalled();
    expect(Object.keys(bridge)).toEqual([]);
  });
});

describe('component proxies', () => {
  it('send nothing until an action is called', async () => {
    serviceWorkerAnswering();
    await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });
    const sentBefore = sentMessages().length;

    const executeOperation = bridge.serverConnector.executeOperation;

    expect(typeof executeOperation).toBe('function');
    expect(sentMessages()).toHaveLength(sentBefore);
  });

  it('send one request with the component, the action and the params, and resolve the answer', async () => {
    const received = serviceWorkerAnswering({
      'serverConnector.executeOperation': (operationId, params) => ({ value: params.readOnly }),
    });
    await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });
    const sentBefore = sentMessages().length;

    await expect(bridge.serverConnector.executeOperation('Traces.ToggleRecording', { readOnly: true }))
      .resolves.toEqual({ value: true });

    const expected = requestOf('serverConnector', 'executeOperation', ['Traces.ToggleRecording', { readOnly: true }]);
    expect(sentMessages().slice(sentBefore)).toEqual([expected]);
    expect(received.at(-1)).toEqual(expected);
  });

  it('send each param in its position, so an undefined param reaches the worker as null, as JSON messaging delivers it', async () => {
    // The popup asks for the server tab URL with tabNavigationHandler.asTabParams(undefined, true).
    const received = serviceWorkerAnswering({
      'tabNavigationHandler.asTabParams': (inputUrl, appendNuxeoBasePath) => ({ inputUrl, appendNuxeoBasePath }),
    });
    await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });

    await expect(bridge.tabNavigationHandler.asTabParams(undefined, true))
      .resolves.toEqual({ inputUrl: null, appendNuxeoBasePath: true });

    expect(received.at(-1)).toEqual(requestOf('tabNavigationHandler', 'asTabParams', [null, true]));
  });

  it('resolve false and empty answers as they are', async () => {
    serviceWorkerAnswering({
      'serverConnector.isConnected': false,
      'tabNavigationHandler.reloadServerTab': undefined,
    });
    await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });

    expect(await outcomeOf(bridge.serverConnector.isConnected())).toEqual({ status: 'fulfilled', value: false });
    expect(await outcomeOf(bridge.tabNavigationHandler.reloadServerTab())).toEqual({ status: 'fulfilled', value: undefined });
  });

  it('answer concurrent requests with their own responses', async () => {
    serviceWorkerAnswering({
      'serverConnector.isConnected': true,
      'tabNavigationHandler.asTabParams': (url) => ({ url, openerTabId: 7 }),
    });
    await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });

    await expect(Promise.all([
      bridge.serverConnector.isConnected(),
      bridge.tabNavigationHandler.asTabParams('json/index.html'),
    ])).resolves.toEqual([true, { url: 'json/index.html', openerTabId: 7 }]);
  });

  it('reject with a ComponentError exposing the component, the request and the error json', async () => {
    serviceWorkerAnswering({ 'serverConnector.asRuntimeInfo': { error: notConnectedError } });
    await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });

    const error = await bridge.serverConnector.asRuntimeInfo().catch((cause) => cause);

    expect(error).toBeInstanceOf(Error);
    expect(bridge.isComponentError(error)).toBe(true);
    expect(bridge.isDevelopmentModeError(error)).toBe(false);
    expect(error.component()).toBe('serverConnector');
    expect(error.request()).toEqual(requestOf('serverConnector', 'asRuntimeInfo'));
    expect(error.json()).toEqual(notConnectedError);
  });

  it('documents the current detail: a component error carries a fixed message pointing to its accessors, which no page reads', async () => {
    serviceWorkerAnswering({ 'serverConnector.asRuntimeInfo': { error: notConnectedError } });
    await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });

    const error = await bridge.serverConnector.asRuntimeInfo().catch((cause) => cause);

    expect(error.message).toBe('component request error, use \'component,request,json\' accessors');
  });

  it('reject with chrome.runtime.lastError when the request cannot be delivered', async () => {
    serviceWorkerAnswering();
    await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });
    chrome.__fake.failNext('runtime.sendMessage', 'Extension context invalidated.');

    const outcome = await outcomeOf(bridge.serverConnector.isConnected());

    expect(outcome).toMatchObject({ status: 'rejected', reason: { message: 'Extension context invalidated.' } });
    expect(bridge.isComponentError(outcome.reason)).toBe(false);
    expect(bridge.isDevelopmentModeError(outcome.reason)).toBe(false);
  });
});

describe('ServiceWorkerBridge helpers', () => {
  it('asPromise() resolves the bridge itself without messaging', async () => {
    const result = await bridge.asPromise();

    expect(result === bridge).toBe(true);
    expect(sentMessages()).toEqual([]);
  });

  it('asDevelopmentMode() sends developmentMode.asPromise and resolves the answer', async () => {
    const received = serviceWorkerAnswering();
    await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });

    await expect(bridge.asDevelopmentMode()).resolves.toEqual({});
    expect(received.at(-1)).toEqual(DEVELOPMENT_MODE_REQUEST);
  });

  it('asDevelopmentMode() rejects with a development mode error when development mode is unavailable', async () => {
    serviceWorkerAnswering({ 'developmentMode.asPromise': developmentModeUnavailable });
    await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });

    const error = await bridge.asDevelopmentMode().catch((cause) => cause);

    expect(bridge.isDevelopmentModeError(error)).toBe(true);
    expect(error.request()).toEqual(DEVELOPMENT_MODE_REQUEST);
    expect(error.json()).toEqual(developmentModeUnavailable.error);
  });

  it('asConsole() sends developmentMode.asConsole and resolves undefined instead of rejecting when development mode is unavailable', async () => {
    const received = serviceWorkerAnswering({
      'developmentMode.asPromise': developmentModeUnavailable,
      'developmentMode.asConsole': { error: { message: 'DevelopmentMode.asConsole unavailable' } },
    });
    await bridge.bootstrap({ name: 'popup', entrypoint: vi.fn() });

    const outcome = await outcomeOf(bridge.asConsole());

    expect(outcome).toEqual({ status: 'fulfilled', value: undefined });
    expect(received.at(-1)).toEqual(requestOf('developmentMode', 'asConsole'));
  });

  it('isComponentError() recognizes component errors built for any request, and nothing else', () => {
    const notConnected = bridge.componentErrorOf('serverConnector', requestOf('serverConnector', 'asRuntimeInfo'), notConnectedError);
    const unavailable = bridge.componentErrorOf('developmentMode', DEVELOPMENT_MODE_REQUEST, developmentModeUnavailable.error);

    expect(bridge.isComponentError(notConnected)).toBe(true);
    expect(bridge.isComponentError(unavailable)).toBe(true);
    expect(bridge.isComponentError(new Error('Not connected to Nuxeo'))).toBe(false);
    expect(bridge.isComponentError({ message: 'Could not establish connection. Receiving end does not exist.' })).toBe(false);
  });

  it('isDevelopmentModeError() is true only for component errors of the developmentMode component', () => {
    const unavailable = bridge.componentErrorOf('developmentMode', DEVELOPMENT_MODE_REQUEST, developmentModeUnavailable.error);
    const notConnected = bridge.componentErrorOf('serverConnector', requestOf('serverConnector', 'asRuntimeInfo'), notConnectedError);
    const plain = new Error('DevelopmentMode.asPromise unavailable');

    expect(bridge.isDevelopmentModeError(unavailable)).toBe(true);
    expect(bridge.isDevelopmentModeError(notConnected)).toBe(false);
    expect(bridge.isDevelopmentModeError(plain)).toBe(false);
  });

  it('componentErrorOf() returns the error without sending anything', () => {
    const request = requestOf('serverConnector', 'asRuntimeInfo');

    const error = bridge.componentErrorOf('serverConnector', request, notConnectedError);

    expect(error).toBeInstanceOf(Error);
    expect(error.component()).toBe('serverConnector');
    expect(error.request()).toBe(request);
    expect(error.json()).toBe(notConnectedError);
    expect(sentMessages()).toEqual([]);
  });
});

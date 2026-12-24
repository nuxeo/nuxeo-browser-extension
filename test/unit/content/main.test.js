/*
 * src/content/main.js, the 'content' build entry. It runs on import: it
 * bootstraps a ServiceWorkerBridge named 'content', creates a Content that reads
 * the stored server url through the bridge (browserStore.get(['server'])), and
 * registers a ContentMessageHandler on chrome.runtime.onMessage for requests of
 * the form { extension: 'nuxeo-web-extension', service: 'content', action, params }.
 *
 * A real service worker is activated on the fake chrome as the receiving end.
 * The fake has a single runtime.onMessage for every context, so the content
 * listener is picked out and called directly, the way Chrome would deliver a
 * message sent to the tab.
 */
import {
  describe, expect, it, vi,
} from 'vitest';

import { EXTENSION_ID } from '../support/fake-chrome';
import {
  COMPONENT_NAMES, activatedWorker, flushPromises, messageOf, requestOf,
} from '../support/helpers';

// What a listener may return when it does not answer: Chrome closes the channel unless it returns true.
const NO_ASYNC_RESPONSE = [undefined, false];

// A message sent to the tab by the extension (for example with chrome.tabs.sendMessage).
const EXTENSION_SENDER = { id: EXTENSION_ID, origin: `chrome-extension://${EXTENSION_ID}` };

/**
 * Records each request the page sends with chrome.runtime.sendMessage, as the worker
 * receives it (JSON-serialized), with the answer delivered to the page or the delivery
 * error (the fake records the requests only). Supports the callback and the Promise forms.
 * The wrapper is a plain function, not a vi.fn: a spy marks the promise it returns as
 * handled, which would hide a rejection that the page drops (an unhandled rejection
 * must fail the run).
 * A failed Promise-form request still rejects the promise the page gets.
 */
function recordExchanges() {
  const exchanges = [];
  const send = chrome.runtime.sendMessage;
  const delivered = (request) => JSON.parse(JSON.stringify(request));
  chrome.runtime.sendMessage = (...args) => {
    const callback = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
    const request = messageOf(args);
    if (!callback) {
      return send(...args).then((response) => {
        exchanges.push({ request: delivered(request), response, lastError: undefined });
        return response;
      }, (error) => {
        exchanges.push({ request: delivered(request), response: undefined, lastError: { message: error.message } });
        throw error;
      });
    }
    return send(...args, (response) => {
      exchanges.push({ request: delivered(request), response, lastError: chrome.runtime.lastError });
      callback(response);
    });
  };
  return exchanges;
}

/**
 * Activates a real worker, then injects the content entry in a page, as Chrome does on
 * navigation. The entry bootstraps its own bridge, so openBridge() does not apply here.
 */
async function injectContentEntry({ developmentMode = false, stored = {} } = {}) {
  const page = {};
  vi.stubGlobal('window', page);
  const { worker } = await activatedWorker({ developmentMode });
  chrome.__fake.storage.local.seed(stored);
  const exchanges = recordExchanges();
  const workerListeners = chrome.runtime.onMessage.listeners();
  vi.resetModules();
  await import('../../../src/content/main');
  await flushPromises(5);
  const contentListeners = chrome.runtime.onMessage.listeners()
    .filter((listener) => !workerListeners.includes(listener));
  return {
    worker, page, exchanges, contentListeners,
  };
}

/** The keys a browserStore.get() request asks for, whether given as an array or as an object of defaults. */
const keysOf = (keys) => (Array.isArray(keys) ? keys : Object.keys(keys));

describe('content entry bootstrap', () => {
  it('bootstraps the bridge, then asks the worker\'s browserStore for the stored server', async () => {
    const { exchanges } = await injectContentEntry();

    expect(exchanges.map(({ request }) => request).slice(0, 2)).toEqual([
      requestOf('componentInventory', 'list'),
      requestOf('developmentMode', 'asPromise'),
    ]);
    expect(exchanges[0].response).toEqual([...COMPONENT_NAMES]);
    // The shape of the keys is not pinned, as get(['server']) is what triggers KD-06; the
    // key must still reach the worker, so an undefined default (dropped by JSON) would not do.
    expect(exchanges).toHaveLength(3);
    const { request: serverRead } = exchanges[2];
    expect(serverRead).toEqual(requestOf('browserStore', 'get', [expect.anything()]));
    expect(keysOf(serverRead.params[0])).toEqual(['server']);
    expect(exchanges.map(({ lastError }) => lastError)).toEqual([undefined, undefined, undefined]);
  });

  it('registers one runtime.onMessage listener once the bridge is bootstrapped', async () => {
    const { contentListeners } = await injectContentEntry();

    expect(contentListeners).toHaveLength(1);
  });

  it('does not expose the bridge on window when development mode is disabled', async () => {
    const { page } = await injectContentEntry();

    expect(page).toEqual({});
  });

  it('exposes the bridge, with the content entry point, as window.nuxeoWebExtension in development mode', async () => {
    const { page } = await injectContentEntry({ developmentMode: true });

    const bridge = page.nuxeoWebExtension;

    // The entry imports its own copy of the bridge module (vi.resetModules()), so its class is checked by name.
    expect(bridge.constructor.name).toBe('ServiceWorkerBridge');
    expect(Object.keys(bridge)).toEqual([...COMPONENT_NAMES, 'content']);
    expect(typeof bridge.content).toBe('function');
    await expect(bridge.buildInfo.browserVendor()).resolves.toBe('chrome');
  });

  it.fails('KD-06: reads the stored server url with browserStore.get([\'server\'])', async () => {
    const { exchanges } = await injectContentEntry({
      stored: { 'nuxeo-browser-extension.server': 'http://localhost:8080/nuxeo' },
    });

    const serverRead = exchanges.find(({ request }) => request.component === 'browserStore');

    expect(serverRead.response).toEqual({ server: 'http://localhost:8080/nuxeo' });
  });
});

describe('content message handler', () => {
  it('ignores messages of other extensions', async () => {
    const { contentListeners: [listener] } = await injectContentEntry();
    const sendResponse = vi.fn();

    const keepsChannelOpen = listener({
      extension: 'another-extension', service: 'content', action: 'server', params: [],
    }, EXTENSION_SENDER, sendResponse);

    expect(NO_ASYNC_RESPONSE).toContain(keepsChannelOpen);
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('ignores messages for other services', async () => {
    const { contentListeners: [listener] } = await injectContentEntry();
    const sendResponse = vi.fn();

    const keepsChannelOpen = listener({
      extension: 'nuxeo-web-extension', service: 'popup', action: 'reload', params: [],
    }, EXTENSION_SENDER, sendResponse);

    expect(NO_ASYNC_RESPONSE).toContain(keepsChannelOpen);
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('leaves service worker requests to the service worker', async () => {
    const { contentListeners: [listener] } = await injectContentEntry();
    const sendResponse = vi.fn();

    const keepsChannelOpen = listener(requestOf('buildInfo', 'browserVendor'), EXTENSION_SENDER, sendResponse);

    expect(NO_ASYNC_RESPONSE).toContain(keepsChannelOpen);
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it.fails('KD-38: answers { error: \'Invalid action\' } to a content request for an action Content does not have', async () => {
    const { contentListeners: [listener] } = await injectContentEntry();
    const sendResponse = vi.fn();
    let keepsChannelOpen;

    expect(() => {
      keepsChannelOpen = listener({
        extension: 'nuxeo-web-extension', service: 'content', action: 'server', params: [],
      }, EXTENSION_SENDER, sendResponse);
    }).not.toThrow();
    expect(keepsChannelOpen).toBe(false);
    expect(sendResponse.mock.calls).toEqual([[{ error: 'Invalid action' }]]);
  });
});

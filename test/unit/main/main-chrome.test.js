/*
 * Unit tests for the service worker entry points (BDE-361):
 * src/main/main-chrome.js, the Chrome build's service worker script, and
 * src/main/main-firefox.js, its Firefox counterpart.
 *
 * Both run on import, so each test stubs the service worker scope (`self`) and
 * the VITE_* build environment, resets the module registry and imports the entry
 * point again. A fresh registry also means a fresh ServiceWorker class, so the
 * class is imported after the entry point when a test needs it.
 *
 * Workers are compared with === or instanceof inside expect(...).toBe(true), never
 * handed to a matcher: a failing matcher would format the whole worker graph.
 */
import {
  describe, expect, it, vi,
} from 'vitest';

import {
  COMPONENT_NAMES, captureUnhandledRejections, createWorkerScope, errorResponse, expectOnlyKnownLeaks, flushPromises,
  sendToWorker, unavailableMessage,
} from '../support/helpers';

// The variables vite.env.js writes to .env.<vendor>; Vite exposes them as strings.
const BUILD_ENV = {
  VITE_BUILD_TIMESTAMP: '1700000000000',
  VITE_BUILD_VERSION: '1.2.3',
  VITE_BROWSER_VENDOR: 'chrome',
  VITE_DEVELOPMENT_MODE: 'false',
};

/**
 * Stubs the service worker scope and the build environment, then evaluates `entry`
 * again, as the browser does when it starts the worker. A local helper: re-running
 * an entry point needs this set-up, which no shared helper provides.
 */
async function importEntry(entry, env = {}) {
  const scope = createWorkerScope();
  vi.stubGlobal('self', scope);
  Object.entries({ ...BUILD_ENV, ...env }).forEach(([name, value]) => vi.stubEnv(name, value));
  vi.resetModules();
  await import(`../../../src/main/${entry}.js`);
  await flushPromises();
  return scope;
}

describe('main-chrome.js', () => {
  const importMainChrome = (env) => importEntry('main-chrome', env);

  // Activating while the script is evaluated is right for MV3: the browser stops an
  // idle service worker and evaluates the script again when it restarts it, without
  // an activate event, so a worker that activated only on that event would answer
  // nothing after a restart. The fake scope never dispatches events, so whatever is
  // registered for 'activate' never runs here. KD-33 is only that the listener it
  // registers is the activation Promise, not a function (see the known failure below).
  it('KD-33 (load-bearing): activates the worker when the script is evaluated, as MV3 needs since a restarted worker gets no activate event', async () => {
    const scope = await importMainChrome();

    expect(chrome.runtime.onMessage.listeners()).toHaveLength(1);
    expect(scope.nuxeoWebExtension.deactivate).toBeTypeOf('function');
    await expect(sendToWorker('componentInventory', 'list')).resolves.toEqual(COMPONENT_NAMES);
  });

  // The DOM calls a listener object through its handleEvent method, which a Promise
  // does not have: on a fresh install, the activate event reports a TypeError.
  it.fails('KD-33: registers only a callable listener, if any, for the activate event', async () => {
    const scope = await importMainChrome();

    const listeners = scope.addEventListener.mock.calls
      .filter(([type]) => type === 'activate')
      .map(([, listener]) => listener);

    listeners.forEach((listener) => {
      const callable = typeof listener === 'function' || typeof (listener && listener.handleEvent) === 'function';
      expect(callable, 'the activate listener can be called').toBe(true);
    });
  });

  it('exposes the ServiceWorker it constructs on self as nuxeoWebExtension', async () => {
    const scope = await importMainChrome();
    const { default: ServiceWorker } = await import('../../../src/main/service-worker');

    expect(scope.nuxeoWebExtension instanceof ServiceWorker, 'self.nuxeoWebExtension is a ServiceWorker').toBe(true);
  });

  // In development mode, where the debug listener belongs (with development mode off
  // it is installed too today, which is KD-31: service-worker-component.test.js).
  it('activates the worker it exposes: its components listen to chrome events and deactivate() stops the messaging', async () => {
    const scope = await importMainChrome({ VITE_DEVELOPMENT_MODE: 'true' });
    const worker = scope.nuxeoWebExtension;

    expect(chrome.omnibox.onInputEntered.listeners()).toEqual([worker.documentBrowser.openDocument]);
    expect(chrome.declarativeNetRequest.onRuleMatchedDebug.listeners()).toHaveLength(1);

    await worker.deactivate();

    expect(chrome.runtime.onMessage.listeners()).toEqual([]);
  });

  // Session rules outlive the worker: a restarted worker finds those of its previous run.
  it('removes the session rules left over by a previous run of the worker', async () => {
    chrome.__fake.declarativeNetRequest.seed([{
      id: 21,
      priority: 1,
      condition: { urlFilter: 'https://connect.nuxeo.com/nuxeo/site/studio/v2/project/my-project/' },
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'Cache-Control', operation: 'set', value: 'no-cache, no-store, must-revalidate' }],
      },
    }]);

    await importMainChrome();

    expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([]);
  });

  it.each(['chrome', 'firefox'])('builds the worker for VITE_BROWSER_VENDOR %s', async (vendor) => {
    await importMainChrome({ VITE_BROWSER_VENDOR: vendor });

    await expect(sendToWorker('buildInfo', 'browserVendor')).resolves.toBe(vendor);
  });

  // The build flag is observed as the popup sees it: bridge.asDevelopmentMode() sends
  // developmentMode.asPromise, which development mode answers and production refuses.
  it('enables development mode when VITE_DEVELOPMENT_MODE is "true"', async () => {
    await importMainChrome({ VITE_DEVELOPMENT_MODE: 'true' });

    await expect(sendToWorker('developmentMode', 'isEnabled')).resolves.toBe(true);
    await expect(sendToWorker('developmentMode', 'asPromise')).resolves.toEqual({});
  });

  it.each(['false', undefined])('keeps development mode off when VITE_DEVELOPMENT_MODE is %s', async (value) => {
    await importMainChrome({ VITE_DEVELOPMENT_MODE: value });

    await expect(sendToWorker('developmentMode', 'asPromise'))
      .resolves.toEqual(errorResponse({ message: unavailableMessage('DevelopmentMode.asPromise') }));
  });
});

// main-firefox.js calls activate() without the scope (KD-34), so activation fails
// after the message listener is installed, with this unhandled rejection.
const KD34_MESSAGE = 'Cannot set properties of undefined (setting \'nuxeoWebExtension\')';

/**
 * Fails on any rejection leaked while main-firefox.js is imported, except the one
 * KD-34 TypeError: any other leak is a regression, and a KD-34 fix leaks nothing.
 */
const expectNoLeakButKd34 = (rejections) => expectOnlyKnownLeaks(rejections, {
  kd: 'KD-34',
  isKnown: (reason) => reason instanceof TypeError && reason.message === KD34_MESSAGE,
  max: 1,
});

// Importing main-firefox.js leaks an unhandled rejection (KD-34), so every test here
// imports it inside captureUnhandledRejections and checks that nothing else leaked.
describe('main-firefox.js', () => {
  async function importMainFirefox(env) {
    let scope;
    const rejections = await captureUnhandledRejections(async () => {
      scope = await importEntry('main-firefox', { VITE_BROWSER_VENDOR: 'firefox', ...env });
    });
    return { scope, rejections };
  }

  // activate() installs the message listener before it fails on the missing scope (KD-34).
  it('installs a message listener on import that answers UI requests (import leaks KD-34)', async () => {
    const { rejections } = await importMainFirefox();

    expectNoLeakButKd34(rejections);
    expect(chrome.runtime.onMessage.listeners()).toHaveLength(1);
    await expect(sendToWorker('buildInfo', 'browserVendor')).resolves.toBe('firefox');
    await expect(sendToWorker('componentInventory', 'list')).resolves.toEqual(COMPONENT_NAMES);
  });

  it('serves developmentMode requests when VITE_DEVELOPMENT_MODE is "true" (import leaks KD-34)', async () => {
    const { rejections } = await importMainFirefox({ VITE_DEVELOPMENT_MODE: 'true' });

    expectNoLeakButKd34(rejections);
    await expect(sendToWorker('developmentMode', 'asPromise')).resolves.toEqual({});
  });

  it.fails('KD-34: activates the worker with the service worker scope, exposing self.nuxeoWebExtension without an unhandled rejection', async () => {
    const { scope, rejections } = await importMainFirefox();

    expect(rejections.map(String)).toEqual([]);
    expect(scope.nuxeoWebExtension === undefined, 'self.nuxeoWebExtension is set').toBe(false);
  });

  it.fails('KD-35: keeps development mode off when VITE_DEVELOPMENT_MODE is "false"', async () => {
    const { rejections } = await importMainFirefox({ VITE_DEVELOPMENT_MODE: 'false' });
    expectNoLeakButKd34(rejections);

    await expect(sendToWorker('developmentMode', 'asPromise'))
      .resolves.toEqual(errorResponse({ message: unavailableMessage('DevelopmentMode.asPromise') }));
  });
});

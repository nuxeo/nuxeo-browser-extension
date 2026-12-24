/*
 * Unit tests for src/main/service-worker.js (BDE-361): the ServiceWorker object
 * graph, its activation, the runtime message handler that UI pages reach through
 * the service worker bridge, and the component inventory.
 *
 * Requests are sent through chrome.runtime.sendMessage on the fake chrome, the
 * way src/service-worker-bridge.js sends them, so messages and responses are
 * JSON-serialized like in Chrome. The message handler is tested with a probe
 * component; what the server connector answers UI pages is tested in
 * server-connector.connection.test.js.
 *
 * Workers and components are compared with === or instanceof inside
 * expect(...).toBe(true), never handed to a matcher: a failing matcher would
 * format the whole circular worker graph, and formatting a disabled development
 * mode proxy reads each of its members, which leaks a rejection per member.
 */
import {
  describe, expect, it, vi,
} from 'vitest';

import BrowserStore from '../../../src/main/browser-store';
import ConnectLocator from '../../../src/main/connect-locator';
import CookieManager from '../../../src/main/cookie-manager';
import DeclarativeNetComponents from '../../../src/main/declarative-net-engine';
import DesignerLivePreview from '../../../src/main/designer-live-preview';
import DesktopNotifier from '../../../src/main/desktop-notifier';
import DocumentBrowser from '../../../src/main/document-browser';
import JsonHighlighter from '../../../src/main/json-highlighter';
import RepositoryIndexer from '../../../src/main/repository-indexer';
import RuntimeBuildComponents from '../../../src/main/runtime-build-info';
import ServerConnector from '../../../src/main/server-connector';
import ServiceWorker from '../../../src/main/service-worker';
import ServiceWorkerComponent from '../../../src/main/service-worker-component';
import StudioHotReloader from '../../../src/main/studio-hot-reloader';
import TabNavigationHandler from '../../../src/main/tab-navigation-handler';
import {
  COMPONENT_NAMES, SERVER_URL, activatedWorker, captureUnhandledRejections, createWorker,
  createWorkerScope, errorResponse, flushPromises, requestOf, sendToWorker,
} from '../support/helpers';

// A notification as the popup shows it from an error answer (popup/index.js
// stopLoading reads its id and options).
const ACCESS_DENIED_NOTIFICATION = {
  id: 'nuxeo-web-extension-access_denied',
  options: {
    title: 'Access denied!',
    message: 'You should login to interact with the nuxeo web extension.',
    iconUrl: '../images/access_denied.png',
  },
};

/** A component added to a worker, to observe how requests are routed and how errors are reported. */
class ProbeComponent extends ServiceWorkerComponent {
  constructor(worker, name) {
    super(worker);
    this.name = name;
  }

  echo(...args) {
    return Promise.resolve({ name: this.name, args });
  }

  // Like the runtime info, which keeps the server URL as a URL.
  serverUrls() {
    return Promise.resolve({ serverUrl: new URL(SERVER_URL), registration: { serverUrl: new URL(SERVER_URL) } });
  }

  throwNow() {
    throw new Error('Probe failed synchronously');
  }

  // Like a connection error whose notification is the Promise that notifyError() returns.
  rejectWithDetails() {
    const error = new Error('Probe failed with details');
    error.code = 'PROBE_FAILED';
    error.notification = Promise.resolve(ACCESS_DENIED_NOTIFICATION);
    error.lost = Promise.reject(new Error('details are gone'));
    error.lost.catch(() => {}); // awaited later by the message handler
    return Promise.reject(error);
  }
}

describe('ServiceWorker', () => {
  describe('constructor', () => {
    it('creates every component, each holding a reference to the worker', () => {
      const worker = createWorker();

      expect(worker.worker === worker).toBe(true);
      COMPONENT_NAMES.forEach((name) => {
        expect(worker[name] instanceof ServiceWorkerComponent, `${name} is a component`).toBe(true);
        expect(worker[name].worker === worker, `${name} refers to the worker`).toBe(true);
      });
    });

    it('wires each component name to its implementation', () => {
      const worker = createWorker();
      const implementations = {
        developmentMode: RuntimeBuildComponents.DevelopmentMode,
        buildInfo: RuntimeBuildComponents.RuntimeBuildInfo,
        browserStore: BrowserStore,
        cookieManager: CookieManager,
        connectLocator: ConnectLocator,
        declarativeNetEngine: DeclarativeNetComponents.DeclarativeNetEngine,
        designerLivePreview: DesignerLivePreview,
        desktopNotifier: DesktopNotifier,
        documentBrowser: DocumentBrowser,
        jsonHighlighter: JsonHighlighter,
        repositoryIndexer: RepositoryIndexer,
        serverConnector: ServerConnector,
        studioHotReloader: StudioHotReloader,
        tabNavigationHandler: TabNavigationHandler,
      };

      // componentInventory's class is not exported; its behaviour is tested below.
      Object.entries(implementations).forEach(([name, Implementation]) => {
        expect(worker[name] instanceof Implementation, `${name} is a ${Implementation.name}`).toBe(true);
      });
    });

    it('takes (developmentMode, buildTime, buildVersion, browserVendor), the arguments main-chrome.js passes', async () => {
      const worker = new ServiceWorker(true, '1700000000000', '1.2.3', 'firefox');

      expect(worker.developmentMode.isEnabled()).toBe(true);
      await expect(worker.buildInfo.browserVendor()).resolves.toBe('firefox');
    });

    it('creates developmentMode before the components that read it while constructing', async () => {
      vi.useFakeTimers();
      const options = { title: 'Success!', message: 'A Hot Reload has successfully been completed.' };

      await createWorker({ developmentMode: true }).desktopNotifier.notify('in-development', options);
      await createWorker({ developmentMode: false }).desktopNotifier.notify('in-production', options);
      await vi.advanceTimersByTimeAsync(10000);
      await flushPromises();

      // DesktopNotifier reads the mode when it is constructed: it only dismisses
      // notifications by itself when development mode is off.
      expect(Object.keys(chrome.__fake.notifications.shown())).toEqual(['nuxeo-web-extension-in-development']);
    });

    it('does not call any chrome API or install any listener while constructing', () => {
      createWorker();

      expect(chrome.__fake.calls()).toEqual([]);
      expect(chrome.runtime.onMessage.listeners()).toEqual([]);
      expect(chrome.omnibox.onInputEntered.listeners()).toEqual([]);
      expect(chrome.declarativeNetRequest.onRuleMatchedDebug.listeners()).toEqual([]);
    });

    it('binds its methods, so they keep working when detached from the worker', async () => {
      const worker = createWorker();
      const { asPromise, activate } = worker;

      expect(await asPromise() === worker).toBe(true);
      await activate(createWorkerScope());
      expect(chrome.runtime.onMessage.listeners()).toHaveLength(1);
    });
  });

  describe('activate(self)', () => {
    it('removes the session rules left over by a previous run of the worker', async () => {
      chrome.__fake.declarativeNetRequest.seed([
        {
          id: 11,
          priority: 1,
          condition: { urlFilter: 'https://connect.nuxeo.com/nuxeo/site/studio/v2/project/my-project/' },
          action: {
            type: 'modifyHeaders',
            requestHeaders: [{ header: 'Cache-Control', operation: 'set', value: 'no-cache, no-store, must-revalidate' }],
          },
        },
        {
          id: 12,
          priority: 1,
          condition: { urlFilter: 'http://localhost:8080/nuxeo/ui/i18n/messages.json' },
          action: {
            type: 'redirect',
            redirect: {
              transform: {
                scheme: 'https', host: 'connect.nuxeo.com', port: '', path: '/nuxeo/site/studio/v2/project/my-project/messages.json',
              },
            },
          },
        },
      ]);

      await activatedWorker();

      expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([]);
    });

    it.each([false, true])('installs exactly one runtime.onMessage listener (developmentMode %s)', async (developmentMode) => {
      await activatedWorker({ developmentMode });

      expect(chrome.runtime.onMessage.listeners()).toHaveLength(1);
    });

    it('activates DocumentBrowser, which listens to the omnibox', async () => {
      const { worker } = await activatedWorker();

      expect(chrome.omnibox.onInputEntered.listeners()).toEqual([worker.documentBrowser.openDocument]);
      expect(chrome.omnibox.onInputChanged.listeners()).toEqual([worker.documentBrowser.suggestDocument]);
    });

    // In development mode only: with development mode off the listener is installed
    // too today, which is KD-31 (service-worker-component.test.js); the engine's own
    // tests cover that case.
    it('activates DeclarativeNetEngine, which listens to matched rules for debugging in development mode', async () => {
      await activatedWorker({ developmentMode: true });

      expect(chrome.declarativeNetRequest.onRuleMatchedDebug.listeners()).toHaveLength(1);
    });

    // Chrome offers onRuleMatchedDebug to unpacked extensions only.
    it.each([false, true])('activates where declarativeNetRequest.onRuleMatchedDebug is unavailable, as in packed installs (developmentMode %s)', async (developmentMode) => {
      chrome.__fake.declarativeNetRequest.removeDebugEvent();

      const { worker, scope } = await activatedWorker({ developmentMode });

      expect(chrome.runtime.onMessage.listeners()).toHaveLength(1);
      expect(chrome.omnibox.onInputEntered.listeners()).toEqual([worker.documentBrowser.openDocument]);
      expect(scope.nuxeoWebExtension === worker, 'self.nuxeoWebExtension is the worker').toBe(true);
      await expect(sendToWorker('buildInfo', 'browserVendor')).resolves.toBe('chrome');
    });

    it('activates even when the previous session rules cannot be read', async () => {
      chrome.__fake.failNext('declarativeNetRequest.getSessionRules', 'Failed to get session rules.');

      const { worker, scope } = await activatedWorker();

      expect(chrome.runtime.onMessage.listeners()).toHaveLength(1);
      expect(scope.nuxeoWebExtension === worker, 'self.nuxeoWebExtension is the worker').toBe(true);
      await expect(sendToWorker('buildInfo', 'browserVendor')).resolves.toBe('chrome');
    });

    it('exposes the worker on the service worker scope as self.nuxeoWebExtension', async () => {
      const { worker, scope } = await activatedWorker();

      expect(scope.nuxeoWebExtension === worker, 'self.nuxeoWebExtension is the worker').toBe(true);
    });

    it('resolves the deactivate function, also kept as worker.deactivate, which works when called detached', async () => {
      const worker = createWorker();

      const deactivate = await worker.activate(createWorkerScope());

      expect(worker.deactivate).toBe(deactivate);
      deactivate();
      expect(chrome.runtime.onMessage.listeners()).toEqual([]);
    });
  });

  describe('deactivate()', () => {
    it('removes the runtime message listener, so UI requests no longer reach the worker', async () => {
      const { worker } = await activatedWorker();

      await worker.deactivate();

      expect(chrome.runtime.onMessage.listeners()).toEqual([]);
      await expect(sendToWorker('componentInventory', 'list'))
        .rejects.toThrow('Could not establish connection. Receiving end does not exist.');
    });

    // The known-failure tests below first check what activate() installed, so they can
    // only start passing when deactivate() is fixed, not when activation breaks.
    it.fails('KD-02: removes the omnibox listeners installed by DocumentBrowser', async () => {
      const { worker } = await activatedWorker();
      expect(chrome.omnibox.onInputEntered.listeners()).toEqual([worker.documentBrowser.openDocument]);
      expect(chrome.omnibox.onInputChanged.listeners()).toEqual([worker.documentBrowser.suggestDocument]);

      await worker.deactivate();
      await flushPromises();

      expect(chrome.omnibox.onInputEntered.listeners()).toEqual([]);
      expect(chrome.omnibox.onInputChanged.listeners()).toEqual([]);
    });

    // Passing this also needs DeclarativeNetEngine.activate() to resolve its clean-up
    // function, which it does not either (declarative-net-engine.js:219-240, KD-39).
    // It runs in development mode, where the listener belongs: once KD-31 is fixed,
    // no listener is installed with development mode off.
    it.fails('KD-02 (with KD-39): removes the declarativeNetRequest debug listener installed by DeclarativeNetEngine', async () => {
      const { worker } = await activatedWorker({ developmentMode: true });
      expect(chrome.declarativeNetRequest.onRuleMatchedDebug.listeners()).toHaveLength(1);

      await worker.deactivate();
      await flushPromises();

      expect(chrome.declarativeNetRequest.onRuleMatchedDebug.listeners()).toEqual([]);
    });

    it.fails('KD-03: removes the worker exposed as self.nuxeoWebExtension', async () => {
      const { worker, scope } = await activatedWorker();
      expect(scope.nuxeoWebExtension === worker, 'self.nuxeoWebExtension is the worker once activated').toBe(true);

      await worker.deactivate();

      expect(scope.nuxeoWebExtension === undefined, 'self.nuxeoWebExtension is cleared').toBe(true);
    });
  });

  // Requests reach a component through its asPromise() proxy, so a component that is
  // unavailable refuses them: runtime-build-info.test.js pins that for developmentMode,
  // the only component that can be unavailable, as the UI pages see it.
  describe('runtime message handling', () => {
    it('leaves messages that are not for nuxeo-web-extension unanswered and unprocessed', async () => {
      await activatedWorker();
      chrome.__fake.storage.local.seed({ 'nuxeo-browser-extension.highlight': true });

      // Unanswered, and the channel is not kept open: Chrome resolves the Promise form with undefined.
      await expect(chrome.runtime.sendMessage({ ...requestOf('componentInventory', 'reset'), extension: 'another-extension' }))
        .resolves.toBeUndefined();
      await expect(chrome.runtime.sendMessage({ component: 'componentInventory', action: 'reset', params: [] }))
        .resolves.toBeUndefined();
      await flushPromises();

      expect(chrome.runtime.reload).not.toHaveBeenCalled();
      expect(chrome.__fake.storage.local.dump()).toEqual({ 'nuxeo-browser-extension.highlight': true });
    });

    // The popup's first asNuxeo request, which also depends on KD-01, is pinned in
    // server-connector.connection.test.js.
    it('KD-01 (load-bearing): routes requests before any server connection, so the popup can bootstrap with componentInventory.list', async () => {
      const { worker } = await activatedWorker();

      await expect(worker.serverConnector.isConnected()).resolves.toBe(false);
      await expect(sendToWorker('componentInventory', 'list')).resolves.toEqual(COMPONENT_NAMES);
    });

    it('answers with the value the action resolves', async () => {
      await activatedWorker();

      await expect(sendToWorker('buildInfo', 'browserVendor')).resolves.toBe('chrome');
    });

    it('calls the action with the request params spread as arguments, as they arrive through JSON', async () => {
      const { worker } = await activatedWorker();
      worker.probe = new ProbeComponent(worker, 'probe');

      await expect(sendToWorker('probe', 'echo', ['ui/#!/home', 2, { readOnly: true }, undefined]))
        .resolves.toEqual({ name: 'probe', args: ['ui/#!/home', 2, { readOnly: true }, null] });
    });

    // UI pages get such URLs as text: the popup, for example, reads the server URL of
    // the runtime info as a string.
    it('answers with the JSON form of the resolved value, as UI pages read it: a URL arrives as its href', async () => {
      const { worker } = await activatedWorker();
      worker.probe = new ProbeComponent(worker, 'probe');

      await expect(sendToWorker('probe', 'serverUrls')).resolves.toEqual({
        serverUrl: SERVER_URL,
        registration: { serverUrl: SERVER_URL },
      });
    });

    // No UI page sends a dotted path: the bridge only proxies the top-level names list()
    // answers. A fix that restricts lookups to those names changes this test on purpose.
    it('documents a current detail: dotted component paths reach nested components, which no UI page sends', async () => {
      const { worker } = await activatedWorker();
      worker.probe = new ProbeComponent(worker, 'outer');
      worker.probe.inner = new ProbeComponent(worker, 'inner');

      await expect(sendToWorker('probe.inner', 'echo', ['ping'])).resolves.toEqual({ name: 'inner', args: ['ping'] });
    });

    // The only test of the stack: no UI page reads it, so a fix that stops sending it
    // (as a CodeQL stack trace exposure fix would) changes this test only.
    it('documents a current detail: an error response also carries the stack of the error, which no UI page reads', async () => {
      const { worker } = await activatedWorker();
      worker.probe = new ProbeComponent(worker, 'probe');

      const answer = await sendToWorker('probe', 'throwNow');

      expect(answer.error.stack).toContain('Probe failed synchronously');
    });

    it('turns a rejection with a plain object, such as chrome.runtime.lastError, into an error response', async () => {
      await activatedWorker();
      chrome.__fake.failNext('storage.local.set', 'QUOTA_BYTES quota exceeded');

      await expect(sendToWorker('browserStore', 'set', [{ highlight: false }]))
        .resolves.toEqual(errorResponse({ message: 'QUOTA_BYTES quota exceeded' }));
    });

    it('turns an error thrown synchronously by the action into an error response', async () => {
      const { worker } = await activatedWorker();
      worker.probe = new ProbeComponent(worker, 'probe');

      await expect(sendToWorker('probe', 'throwNow'))
        .resolves.toEqual(errorResponse({ message: 'Probe failed synchronously' }));
    });

    // The popup reads the message and the notification of an error answer
    // (popup/index.js stopLoading). A property whose promise rejects does not keep the
    // others from being sent: the answer says why it could not be read instead.
    it('turns a rejected error into an error response with its message and own properties, awaiting those that hold a promise, such as a notification', async () => {
      const { worker } = await activatedWorker();
      worker.probe = new ProbeComponent(worker, 'probe');

      await expect(sendToWorker('probe', 'rejectWithDetails')).resolves.toEqual(errorResponse({
        message: 'Probe failed with details',
        code: 'PROBE_FAILED',
        notification: ACCESS_DENIED_NOTIFICATION,
        lost: expect.stringContaining('details are gone'),
      }));
    });

    // errorResponseOf reads the own properties of the rejection reason, which throws
    // for undefined; the error is then only logged (service-worker.js:62-63,100-103).
    // DevelopmentMode.asExecutor() is the action that rejects without a reason, while
    // development mode is enabled (runtime-build-info.js:57-59).
    it.fails('KD-30: answers an error response when the action rejects without a reason', async () => {
      await activatedWorker({ developmentMode: true });
      await expect(sendToWorker('developmentMode', 'isEnabled')).resolves.toBe(true);

      await expect(sendToWorker('developmentMode', 'asExecutor')).resolves.toEqual(errorResponse());
    });

    it('answers concurrent requests independently', async () => {
      const { worker } = await activatedWorker();
      worker.probe = new ProbeComponent(worker, 'probe');
      chrome.__fake.tabs.setActive({ id: 3, url: 'http://localhost:8080/nuxeo/ui/#!/browse/default-domain' });

      const answers = await Promise.all([
        sendToWorker('componentInventory', 'list'),
        sendToWorker('buildInfo', 'browserVendor'),
        sendToWorker('probe', 'throwNow'),
        sendToWorker('tabNavigationHandler', 'asTabParams', [undefined, true]),
      ]);

      expect(answers).toEqual([
        [...COMPONENT_NAMES, 'probe'],
        'chrome',
        errorResponse({ message: 'Probe failed synchronously' }),
        { url: 'http://localhost:8080/nuxeo/ui/#!/browse/default-domain', openerTabId: 3 },
      ]);
    });

    it('keeps serving requests after one for an unknown component or action, without running anything for it', async () => {
      await activatedWorker();

      const unknownAction = sendToWorker('componentInventory', 'factoryReset');
      const unknownComponent = sendToWorker('extensionResetter', 'reset');
      await expect(sendToWorker('buildInfo', 'browserVendor')).resolves.toBe('chrome');
      await Promise.all([unknownAction, unknownComponent]);

      expect(chrome.runtime.reload).not.toHaveBeenCalled();
    });

    // KD-32 at the worker; messaging.integration.test.js has it through the bridge.
    it.fails('KD-32: answers a request for an unknown component with an error response', async () => {
      await activatedWorker();

      await expect(sendToWorker('extensionResetter', 'reset'))
        .resolves.toEqual(errorResponse({ message: expect.stringContaining('Invalid component') }));
    });

    it.fails('KD-32: answers a request for an unknown action with an error response', async () => {
      await activatedWorker();

      await expect(sendToWorker('componentInventory', 'factoryReset'))
        .resolves.toEqual(errorResponse({ message: expect.stringContaining('Invalid action') }));
    });
  });

  describe('componentInventory', () => {
    it('list() resolves the names of the top-level components, in creation order', async () => {
      await expect(createWorker().componentInventory.list()).resolves.toEqual(COMPONENT_NAMES);
    });

    it('list(true) of a fresh worker resolves the same names, as no component nests another', async () => {
      await expect(createWorker().componentInventory.list(true)).resolves.toEqual(COMPONENT_NAMES);
    });

    it('list(true) walks into components and names nested ones with dotted paths', async () => {
      const worker = createWorker();
      worker.probe = new ProbeComponent(worker, 'outer');
      worker.probe.inner = new ProbeComponent(worker, 'inner');

      await expect(worker.componentInventory.list()).resolves.toEqual([...COMPONENT_NAMES, 'probe']);
      await expect(worker.componentInventory.list(true)).resolves.toEqual([...COMPONENT_NAMES, 'probe', 'probe.inner']);
    });

    // KD-28 as a UI page would see it, through runtime messaging; the recursive walk
    // itself is tested in service-worker-component.test.js. The nested probe makes these
    // known-failure tests require a recursive walk, so a list(true) that stops walking
    // does not make them pass.
    it.fails('KD-28: list(true) does not name the cached proxies of components that served requests', async () => {
      const { worker } = await activatedWorker({ developmentMode: true });
      worker.probe = new ProbeComponent(worker, 'outer');
      worker.probe.inner = new ProbeComponent(worker, 'inner');
      await sendToWorker('buildInfo', 'browserVendor');

      await expect(sendToWorker('componentInventory', 'list', [true]))
        .resolves.toEqual([...COMPONENT_NAMES, 'probe', 'probe.inner']);
    });

    it.fails('KD-28: list(true) answers without leaking unhandled rejections outside development mode', async () => {
      const { worker } = await activatedWorker();
      worker.probe = new ProbeComponent(worker, 'outer');
      worker.probe.inner = new ProbeComponent(worker, 'inner');
      await sendToWorker('buildInfo', 'browserVendor');
      let answer;

      const rejections = await captureUnhandledRejections(async () => {
        answer = await sendToWorker('componentInventory', 'list', [true]);
      });

      expect(rejections.map(String)).toEqual([]);
      expect(answer).toEqual(expect.arrayContaining([...COMPONENT_NAMES, 'probe', 'probe.inner']));
    });

    it('reset() clears the extension storage, then reloads the extension', async () => {
      await activatedWorker();
      chrome.__fake.storage.local.seed({
        'nuxeo-browser-extension.highlight': false,
        'nuxeo-browser-extension.studioDependenciesMismatch': [],
      });
      let storedWhenReloading;
      chrome.runtime.reload.mockImplementation(() => {
        storedWhenReloading = chrome.__fake.storage.local.dump();
      });

      await expect(sendToWorker('componentInventory', 'reset')).resolves.toBeUndefined();

      expect(chrome.runtime.reload).toHaveBeenCalledTimes(1);
      expect(storedWhenReloading).toEqual({});
      expect(chrome.__fake.storage.local.dump()).toEqual({});
    });

    it('reset() does not reload the extension when the storage cannot be cleared', async () => {
      await activatedWorker();
      chrome.__fake.storage.local.seed({ 'nuxeo-browser-extension.highlight': false });
      chrome.__fake.failNext('storage.local.clear', 'Storage is unavailable.');

      await expect(sendToWorker('componentInventory', 'reset'))
        .resolves.toEqual(errorResponse({ message: 'Storage is unavailable.' }));

      expect(chrome.runtime.reload).not.toHaveBeenCalled();
      expect(chrome.__fake.storage.local.dump()).toEqual({ 'nuxeo-browser-extension.highlight': false });
    });

    it('reload() reloads the extension and leaves the storage as it is', async () => {
      await activatedWorker();
      chrome.__fake.storage.local.seed({ 'nuxeo-browser-extension.highlight': false });

      await expect(sendToWorker('componentInventory', 'reload')).resolves.toBeUndefined();

      expect(chrome.runtime.reload).toHaveBeenCalledTimes(1);
      expect(chrome.__fake.storage.local.dump()).toEqual({ 'nuxeo-browser-extension.highlight': false });
    });
  });
});

// Unit tests for TabNavigationHandler (BDE-361): the tab helpers used by the popup
// and by ServerConnector, StudioHotReloader and DesignerLivePreview. They describe
// the current behaviour, so that dependency bumps and security fixes cannot
// silently change it. They pin what Chrome and the popup observe: the action state
// of the server tab and the tabs opened, updated and reloaded. The exact arguments
// of each Chrome call, and the values nothing reads, are documented once, at the end.
import {
  describe, expect, it, vi,
} from 'vitest';

import { nuxeoServer } from '../support/fake-nuxeo';
import {
  NO_ANSWER, SERVER_TAB, SERVER_URL, answerOf, captureUnhandledRejections, connectWorker, connectedWorker,
  createWorker, expectOnlyKnownLeaks, flushPromises, jsonResponse, openBridge, settled, track, useRealisticServer,
} from '../support/helpers';

const RUNNING_STATUS_URL = `${SERVER_URL}/runningstatus`;
const RESTART_VIEW_URL = `${SERVER_URL}/site/connectClient/restartView`;
const STUDIO_URL = 'https://connect.nuxeo.com/nuxeo/site/studio/ide?project=my-project';
const DOC_UID = '5f2a8a5e-7a4b-4c1d-9e2f-0123456789ab';

// The action state Chrome shows on the server tab while connected, and once disconnected:
// a light red 'D' badge, its colour as Chrome reports it ([r, g, b, a]; set today as '#FF7F7F').
const ENABLED = { enabled: true, badgeText: '' };
const DISABLED = { enabled: false, badgeText: 'D', badgeBackgroundColor: [255, 127, 127, 255] };

// What Chrome rejects a tab-specific call with (chrome.tabs.* and chrome.action.*)
// once the user closed the tab: kTabNotFoundError, 'No tab with id: *.'.
const SERVER_TAB_CLOSED = `No tab with id: ${SERVER_TAB.id}.`;

// KD-58: disableTabExtension() drops the three chrome.action calls that Chrome rejects for a
// closed tab. A passing test that disables a closed server tab cannot avoid that leak, so it
// captures it and checks that nothing else leaked (and nothing at all once KD-58 is fixed).
const expectNoLeakButKd58 = (leaked) => expectOnlyKnownLeaks(leaked, {
  kd: 'KD-58',
  isKnown: (reason) => reason instanceof Error && reason.message === SERVER_TAB_CLOSED,
  max: 3,
});

const actionCalls = () => chrome.__fake.calls().filter(({ path }) => path.startsWith('action.'));

// The tabs Chrome was asked to open, as Chrome opens them: `selected: false` is the
// deprecated spelling of `active: false`, a tab opened in the background.
const openedTabs = () => chrome.__fake.calls('tabs.create').map(({ args: [properties] }) => ({
  url: properties.url,
  openerTabId: properties.openerTabId,
  active: properties.active !== undefined ? properties.active : properties.selected !== false,
}));

// The tabs Chrome reloaded. reload(id) and reload(id, { bypassCache: false }) are the same to Chrome.
const reloadedTabs = () => chrome.__fake.tabs.reloads()
  .map(({ tabId, properties }) => ({ tabId, bypassCache: Boolean(properties && properties.bypassCache) }));

const tabOf = (id) => chrome.__fake.tabs.list().find((tab) => tab.id === id);

// What /runningstatus answers once the server runs, and while it is starting.
const runningResponse = () => jsonResponse('Ok', { contentType: 'text/plain', url: RUNNING_STATUS_URL });
const notRunningResponse = () => jsonResponse('Service Unavailable', {
  status: 503, contentType: 'text/plain', url: RUNNING_STATUS_URL,
});
// what the server answers while its web application is not deployed (yet)
const notDeployedResponse = () => jsonResponse('Not Found', {
  status: 404, contentType: 'text/html', url: RUNNING_STATUS_URL,
});

describe('TabNavigationHandler', () => {
  describe('enableTabExtension', () => {
    it('enables the action of the tab, clears its badge and remembers it as the server tab', async () => {
      const { tabNavigationHandler } = createWorker();
      const tabInfo = { ...SERVER_TAB };
      // the tab still shows the red 'D' badge of an earlier disconnection
      await tabNavigationHandler.disableTabExtension(tabInfo);
      await flushPromises();
      expect(chrome.__fake.action.stateOf(7)).toEqual(DISABLED);

      await tabNavigationHandler.enableTabExtension(tabInfo);
      await flushPromises();

      expect(tabNavigationHandler.tabInfo).toBe(tabInfo);
      expect(chrome.__fake.action.stateOf(7)).toMatchObject(ENABLED);
    });

    it('is called with the active tab when the server connection is established', async () => {
      const worker = await connectedWorker();

      expect(worker.tabNavigationHandler.tabInfo).toEqual(chrome.__fake.tabs.list()[0]);
      expect(worker.tabNavigationHandler.tabInfo).toMatchObject(SERVER_TAB);
      expect(chrome.__fake.action.stateOf(7)).toMatchObject(ENABLED);
    });

    it('enables the server tab again when the connection is established after a disconnection', async () => {
      const worker = await connectedWorker();
      worker.serverConnector.disconnect();
      await flushPromises();
      expect(chrome.__fake.action.stateOf(7)).toEqual(DISABLED);

      await connectWorker(worker);

      expect(worker.tabNavigationHandler.tabInfo).toMatchObject(SERVER_TAB);
      expect(chrome.__fake.action.stateOf(7)).toMatchObject(ENABLED);
    });

    // Rarer than KD-58 and KD-59 (same pattern): the connection the popup starts runs several requests (login,
    // user, then the installed-addons and connect-registration scripts) before it enables the tab it started
    // from. If the user closes that tab meanwhile, Chrome rejects chrome.action.enable and setBadgeText with
    // 'No tab with id: 7.', and enableTabExtension() drops both rejections while asNuxeo() resolves.
    it.fails('KD-60: leaves no unhandled rejection when the server tab is closed while the connection is established', async () => {
      const { connectRegistration } = useRealisticServer();
      let registrationAsked;
      const asked = new Promise((resolve) => { registrationAsked = resolve; });
      let answerRegistration;
      nuxeoServer.scripts['connect-registration'] = () => new Promise((resolve) => {
        answerRegistration = () => resolve(connectRegistration);
        registrationAsked();
      });
      const worker = createWorker();
      chrome.__fake.tabs.setActive({ ...SERVER_TAB });

      let scriptAsked;
      let client;
      const leaked = await captureUnhandledRejections(async () => {
        const connecting = worker.serverConnector.asNuxeo();
        scriptAsked = await answerOf(asked);
        if (scriptAsked === NO_ANSWER) return;
        // the user closes the server tab before the last script answers
        chrome.__fake.tabs.close(SERVER_TAB.id);
        answerRegistration();
        client = await connecting;
      });

      expect(scriptAsked).not.toBe(NO_ANSWER);
      expect(client).toMatchObject({ connected: true });
      expect(leaked).toEqual([]);
    });
  });

  describe('disableTabExtension', () => {
    it('disables the action of the tab, shows a red "D" badge and forgets the server tab', async () => {
      const { tabNavigationHandler } = createWorker();
      const tabInfo = { ...SERVER_TAB };
      await tabNavigationHandler.enableTabExtension(tabInfo);
      await flushPromises();

      await tabNavigationHandler.disableTabExtension(tabInfo);
      await flushPromises();

      expect(tabNavigationHandler.tabInfo).toBeNull();
      expect(chrome.__fake.action.stateOf(7)).toEqual(DISABLED);
    });

    it('disables the remembered server tab when no tab is given', async () => {
      const { tabNavigationHandler } = createWorker();
      await tabNavigationHandler.enableTabExtension({ ...SERVER_TAB });

      await tabNavigationHandler.disableTabExtension();
      await flushPromises();

      expect(tabNavigationHandler.tabInfo).toBeNull();
      expect(chrome.__fake.action.stateOf(7)).toEqual(DISABLED);
    });

    it('is called with the server tab when the server connection is disconnected', async () => {
      const worker = await connectedWorker();

      worker.serverConnector.disconnect();
      await flushPromises();

      expect(worker.tabNavigationHandler.tabInfo).toBeNull();
      expect(chrome.__fake.action.stateOf(7)).toEqual(DISABLED);
    });

    // The worker has no tabs.onRemoved listener, so it still remembers the server tab after the user closed it.
    // When the server is then disconnected (today only a page in another tab does that, which is KD-63),
    // disableTabExtension() must still forget that tab, although Chrome rejects its three chrome.action calls:
    // reloadServerTab() then reports that no server tab is selected instead of reloading a closed tab. The leak
    // of those rejections is KD-58, whose known-failure test (server-connector.connection.test.js) sends the
    // disconnect as the content script does.
    it('forgets a server tab that the user closed, although Chrome rejects its action calls (KD-58 leak captured)', async () => {
      const { tabNavigationHandler } = createWorker();
      chrome.__fake.tabs.setActive({ ...SERVER_TAB });
      await tabNavigationHandler.enableTabExtension({ ...SERVER_TAB });
      await flushPromises();
      chrome.__fake.tabs.close(SERVER_TAB.id);

      const leaked = await captureUnhandledRejections(() => settled(tabNavigationHandler.disableTabExtension()));

      expect(tabNavigationHandler.tabInfo).toBeNull();
      expect(tabNavigationHandler.isTabExtensionEnabled()).toBe(false);
      expectNoLeakButKd58(leaked);
    });
  });

  describe('isTabExtensionEnabled', () => {
    it('is false until a server tab is enabled, true while it is, and false once it is disabled', async () => {
      const { tabNavigationHandler } = createWorker();
      expect(tabNavigationHandler.isTabExtensionEnabled()).toBe(false);

      await tabNavigationHandler.enableTabExtension({ ...SERVER_TAB });
      expect(tabNavigationHandler.isTabExtensionEnabled()).toBe(true);

      await tabNavigationHandler.disableTabExtension();
      expect(tabNavigationHandler.isTabExtensionEnabled()).toBe(false);
    });

    it('follows the server connection', async () => {
      const worker = await connectedWorker();
      expect(worker.tabNavigationHandler.isTabExtensionEnabled()).toBe(true);

      worker.serverConnector.disconnect();
      await flushPromises();
      expect(worker.tabNavigationHandler.isTabExtensionEnabled()).toBe(false);
    });
  });

  describe('asTabInfo', () => {
    it('resolves the given tab info as it is, without querying the tabs', async () => {
      const { tabNavigationHandler } = createWorker();
      const tabInfo = { ...SERVER_TAB };

      await expect(tabNavigationHandler.asTabInfo(tabInfo)).resolves.toBe(tabInfo);
      expect(chrome.__fake.calls('tabs.query')).toEqual([]);
    });

    it('resolves the active tab of the current window', async () => {
      const { tabNavigationHandler } = createWorker();
      chrome.__fake.tabs.set([
        { id: 3, url: 'https://example.com/', active: false },
        {
          id: 5, url: 'https://example.org/', active: true, currentWindow: false, windowId: 2,
        },
        { id: 7, url: SERVER_TAB.url, active: true },
      ]);

      await expect(tabNavigationHandler.asTabInfo()).resolves.toEqual(chrome.__fake.tabs.list()[2]);
    });

    it('rejects when the tabs cannot be queried', async () => {
      const { tabNavigationHandler } = createWorker();
      chrome.__fake.failNext('tabs.query', 'Tabs cannot be queried right now.');

      await expect(tabNavigationHandler.asTabInfo()).rejects.toThrow(new Error('Tabs cannot be queried right now.'));
    });
  });

  describe('asTabParams', () => {
    it('pairs the url with the active tab of the current window as opener', async () => {
      const { tabNavigationHandler } = createWorker();
      chrome.__fake.tabs.set([
        {
          id: 3, url: 'https://example.com/', active: true, currentWindow: false, windowId: 2,
        },
        { id: 7, url: SERVER_TAB.url, active: true },
      ]);

      await expect(tabNavigationHandler.asTabParams(STUDIO_URL)).resolves.toEqual({ url: STUDIO_URL, openerTabId: 7 });
    });

    it('prefixes the url with the connected server url when the Nuxeo base path is requested', async () => {
      const worker = await connectedWorker();

      await expect(worker.tabNavigationHandler.asTabParams('site/connectClient/restartView', true))
        .resolves.toEqual({ url: RESTART_VIEW_URL, openerTabId: 7 });
    });

    it('resolves the url of the active tab when the base path is requested without a url', async () => {
      const worker = await connectedWorker();

      await expect(worker.tabNavigationHandler.asTabParams(undefined, true))
        .resolves.toEqual({ url: SERVER_TAB.url, openerTabId: 7 });
      // the service worker bridge delivers an undefined parameter as null
      await expect(worker.tabNavigationHandler.asTabParams(null, true))
        .resolves.toEqual({ url: SERVER_TAB.url, openerTabId: 7 });
    });
  });

  describe('loadNewExtensionTab', () => {
    it('opens the url in a new background tab, opened by the active tab', async () => {
      const { tabNavigationHandler } = createWorker();
      chrome.__fake.tabs.set([
        { id: 3, url: 'https://example.com/', active: false },
        { id: 7, url: SERVER_TAB.url, active: true },
      ]);

      await tabNavigationHandler.loadNewExtensionTab(STUDIO_URL);

      expect(openedTabs()).toEqual([{ url: STUDIO_URL, openerTabId: 7, active: false }]);
      expect(chrome.__fake.tabs.list()).toHaveLength(3);
    });

    it.each([
      [`ui/#!/doc/${DOC_UID}`],
      [`nxdoc/default/${DOC_UID}/view_documents`],
      [`api/v1/repo/default/id/${DOC_UID}?enrichers.document=acls,permissions&properties=*`],
    ])('opens %s of the connected server when the Nuxeo base path is requested', async (path) => {
      const worker = await connectedWorker();

      await worker.tabNavigationHandler.loadNewExtensionTab(path, true);

      expect(openedTabs()).toEqual([{ url: `${SERVER_URL}/${path}`, openerTabId: 7, active: false }]);
    });

    // popup/index.js opens the JSON viewer with loadNewExtensionTab('json/index.html'). The call runs in the
    // service worker (main.js, at the extension root), against which Chrome resolves a relative url.
    it('opens an extension page given by its path, relative to the service worker', async () => {
      const { tabNavigationHandler } = createWorker();
      chrome.__fake.tabs.setActive(SERVER_TAB);

      await tabNavigationHandler.loadNewExtensionTab('json/index.html');

      const [opened] = openedTabs();
      expect(openedTabs()).toHaveLength(1);
      expect(new URL(opened.url, chrome.runtime.getURL('main.js')).href).toBe(chrome.runtime.getURL('json/index.html'));
      expect(opened).toMatchObject({ openerTabId: 7, active: false });
    });

    it('rejects when Chrome cannot create the tab', async () => {
      const { tabNavigationHandler } = createWorker();
      chrome.__fake.tabs.setActive(SERVER_TAB);
      chrome.__fake.failNext('tabs.create', 'Tabs cannot be edited right now (user may be dragging a tab).');

      await expect(tabNavigationHandler.loadNewExtensionTab(STUDIO_URL))
        .rejects.toThrow(new Error('Tabs cannot be edited right now (user may be dragging a tab).'));
      expect(chrome.__fake.tabs.list()).toHaveLength(1);
    });
  });

  describe('updateServerTab', () => {
    it('navigates the active tab to the url', async () => {
      const { tabNavigationHandler } = createWorker();
      chrome.__fake.tabs.set([
        { id: 3, url: 'https://example.com/', active: false },
        { id: 7, url: SERVER_TAB.url, active: true },
      ]);

      await tabNavigationHandler.updateServerTab(RESTART_VIEW_URL);

      expect(tabOf(7)).toMatchObject({ url: RESTART_VIEW_URL, active: true });
      expect(tabOf(3)).toMatchObject({ url: 'https://example.com/', active: false });
    });

    it('prefixes the url with the connected server url when the Nuxeo base path is requested', async () => {
      const worker = await connectedWorker();

      await worker.tabNavigationHandler.updateServerTab('site/connectClient/restartView', true);

      expect(tabOf(7)).toMatchObject({ url: RESTART_VIEW_URL });
    });

    it('opens the restart view of the server for serverConnector.restart()', async () => {
      const worker = await connectedWorker();

      await worker.serverConnector.restart();

      expect(chrome.__fake.calls('tabs.update')).toHaveLength(1);
      expect(tabOf(7)).toMatchObject({ url: RESTART_VIEW_URL });
    });

    // serverConnector.restart() relies on this rejection to notify the user.
    it('rejects when Chrome cannot update the tab', async () => {
      const { tabNavigationHandler } = createWorker();
      chrome.__fake.tabs.setActive(SERVER_TAB);
      chrome.__fake.failNext('tabs.update', 'Tabs cannot be edited right now (user may be dragging a tab).');

      await expect(tabNavigationHandler.updateServerTab(RESTART_VIEW_URL))
        .rejects.toThrow(new Error('Tabs cannot be edited right now (user may be dragging a tab).'));
      expect(chrome.__fake.tabs.list()).toEqual([expect.objectContaining({ id: 7, url: SERVER_TAB.url })]);
    });
  });

  describe('reloadServerTab', () => {
    it('reloads the server tab once its running status answers ok', async () => {
      const worker = await connectedWorker();
      const fetchStub = vi.fn(() => Promise.resolve(runningResponse()));
      vi.stubGlobal('fetch', fetchStub);

      await worker.tabNavigationHandler.reloadServerTab();
      await flushPromises();

      expect(fetchStub.mock.calls).toEqual([[RUNNING_STATUS_URL]]);
      expect(reloadedTabs()).toEqual([{ tabId: 7, bypassCache: false }]);
    });

    it('bypasses the cache when asked to', async () => {
      const worker = await connectedWorker();
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(runningResponse())));

      await worker.tabNavigationHandler.reloadServerTab({ bypassCache: true });
      await flushPromises();

      expect(reloadedTabs()).toEqual([{ tabId: 7, bypassCache: true }]);
    });

    it('polls the running status again every waitingTime (4 s by default) until it answers ok', async () => {
      const worker = await connectedWorker();
      // any status that is not ok means the server is not running yet
      const fetchStub = vi.fn()
        .mockResolvedValueOnce(notRunningResponse())
        .mockResolvedValueOnce(notDeployedResponse())
        .mockResolvedValueOnce(runningResponse());
      vi.stubGlobal('fetch', fetchStub);
      vi.useFakeTimers();

      const outcome = track(worker.tabNavigationHandler.reloadServerTab({ maxAttempts: 3 }));

      await vi.advanceTimersByTimeAsync(3999);
      expect(fetchStub).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchStub).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(3999);
      expect(fetchStub).toHaveBeenCalledTimes(2);
      expect(outcome.status).toBe('pending');
      expect(reloadedTabs()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await flushPromises();

      expect(fetchStub.mock.calls).toEqual([[RUNNING_STATUS_URL], [RUNNING_STATUS_URL], [RUNNING_STATUS_URL]]);
      expect(outcome.status).toBe('fulfilled');
      expect(reloadedTabs()).toEqual([{ tabId: 7, bypassCache: false }]);
    });

    it('keeps polling while the running status cannot be fetched', async () => {
      const worker = await connectedWorker();
      const fetchStub = vi.fn()
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce(runningResponse());
      vi.stubGlobal('fetch', fetchStub);
      vi.useFakeTimers();

      const outcome = track(worker.tabNavigationHandler.reloadServerTab({ maxAttempts: 2, waitingTime: 250 }));

      await vi.advanceTimersByTimeAsync(249);
      expect(fetchStub).toHaveBeenCalledTimes(1);
      expect(outcome.status).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      await flushPromises();

      expect(fetchStub).toHaveBeenCalledTimes(2);
      expect(outcome.status).toBe('fulfilled');
      expect(reloadedTabs()).toEqual([{ tabId: 7, bypassCache: false }]);
    });

    // The popup shows this message (designer live preview message, hot reload alert).
    it('rejects, without reloading, after maxAttempts polls that did not answer ok', async () => {
      const worker = await connectedWorker();
      const fetchStub = vi.fn(() => Promise.resolve(notRunningResponse()));
      vi.stubGlobal('fetch', fetchStub);
      vi.useFakeTimers();

      const outcome = track(worker.tabNavigationHandler.reloadServerTab({ maxAttempts: 2, waitingTime: 100 }));
      await vi.advanceTimersByTimeAsync(10000);
      await flushPromises();

      expect(outcome.status).toBe('rejected');
      expect(outcome.reason).toEqual(new Error(`Maximum number of attempts reached on ${SERVER_URL}...`));
      expect(fetchStub).toHaveBeenCalledTimes(2);
      expect(reloadedTabs()).toEqual([]);
    });

    it('rejects one waitingTime after the only default attempt when the server cannot be reached', async () => {
      const worker = await connectedWorker();
      const fetchStub = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
      vi.stubGlobal('fetch', fetchStub);
      vi.useFakeTimers();

      const outcome = track(worker.tabNavigationHandler.reloadServerTab());

      await vi.advanceTimersByTimeAsync(3999);
      expect(outcome.status).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      await flushPromises();

      expect(outcome.status).toBe('rejected');
      expect(outcome.reason).toEqual(new Error(`Maximum number of attempts reached on ${SERVER_URL}...`));
      expect(fetchStub.mock.calls).toEqual([[RUNNING_STATUS_URL]]);
      expect(reloadedTabs()).toEqual([]);
    });

    it('polls the given rootUrl and reloads the given tab', async () => {
      const { tabNavigationHandler } = createWorker();
      chrome.__fake.tabs.set([{ id: 12, url: 'http://localhost:8180/nuxeo/ui/', active: true }]);
      const fetchStub = vi.fn(() => Promise.resolve(runningResponse()));
      vi.stubGlobal('fetch', fetchStub);

      await tabNavigationHandler.reloadServerTab({ rootUrl: 'http://localhost:8180/nuxeo', tabInfo: { id: 12 } });
      await flushPromises();

      expect(fetchStub.mock.calls).toEqual([['http://localhost:8180/nuxeo/runningstatus']]);
      expect(reloadedTabs()).toEqual([{ tabId: 12, bypassCache: false }]);
    });

    it('rejects when no server tab is known', async () => {
      const { tabNavigationHandler } = createWorker();
      const fetchStub = vi.fn(() => Promise.resolve(runningResponse()));
      vi.stubGlobal('fetch', fetchStub);

      await expect(tabNavigationHandler.reloadServerTab()).rejects.toThrow(new Error('No nuxeo server tab info selected'));
      expect(fetchStub).not.toHaveBeenCalled();
      expect(reloadedTabs()).toEqual([]);
    });

    it('rejects once the server connection is disconnected', async () => {
      const worker = await connectedWorker();
      worker.serverConnector.disconnect();
      await flushPromises();
      const fetchStub = vi.fn(() => Promise.resolve(runningResponse()));
      vi.stubGlobal('fetch', fetchStub);

      await expect(worker.tabNavigationHandler.reloadServerTab()).rejects.toThrow(new Error('No nuxeo server tab info selected'));
      expect(fetchStub).not.toHaveBeenCalled();
    });

    // The .catch() meant for fetch failures also catches the 'Maximum number of
    // attempts' error of the nested retry and waits once more before giving up, so
    // every attempt that did not answer ok costs twice waitingTime (8 s by default).
    it.fails('KD-52: rejects as soon as waitingTime has elapsed after the last allowed poll did not answer ok', async () => {
      const worker = await connectedWorker();
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(notRunningResponse())));
      vi.useFakeTimers();

      const outcome = track(worker.tabNavigationHandler.reloadServerTab());
      await vi.advanceTimersByTimeAsync(4000);
      await flushPromises();
      const statusAfterWaitingTime = outcome.status;
      // let the current implementation settle as well, so nothing is left pending
      await vi.advanceTimersByTimeAsync(60000);
      await flushPromises();

      expect(outcome.status).toBe('rejected');
      expect(statusAfterWaitingTime).toBe('rejected');
    });
  });

  describe('through the service worker bridge, as the popup calls it', () => {
    it('resolves the url of the active tab for asTabParams(undefined, true)', async () => {
      const worker = await connectedWorker();
      const popup = await openBridge(worker);

      // popup/index.js reads only the url of the current page
      await expect(popup.tabNavigationHandler.asTabParams(undefined, true))
        .resolves.toMatchObject({ url: SERVER_TAB.url });
    });

    it('opens a background tab for loadNewExtensionTab(url)', async () => {
      const worker = await connectedWorker();
      const popup = await openBridge(worker);

      await popup.tabNavigationHandler.loadNewExtensionTab(STUDIO_URL);

      expect(openedTabs()).toEqual([{ url: STUDIO_URL, openerTabId: 7, active: false }]);
    });

    it('opens a server page for loadNewExtensionTab(path, true)', async () => {
      const worker = await connectedWorker();
      const popup = await openBridge(worker);
      const jsonPath = `api/v1/repo/default/id/${DOC_UID}?enrichers.document=acls,permissions&properties=*`;

      await popup.tabNavigationHandler.loadNewExtensionTab(jsonPath, true);

      expect(openedTabs()).toEqual([{ url: `${SERVER_URL}/${jsonPath}`, openerTabId: 7, active: false }]);
    });

    it('reloads the server tab for reloadServerTab()', async () => {
      const worker = await connectedWorker();
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(runningResponse())));
      const popup = await openBridge(worker);

      await popup.tabNavigationHandler.reloadServerTab();
      await flushPromises();

      expect(fetch.mock.calls).toEqual([[RUNNING_STATUS_URL]]);
      expect(reloadedTabs()).toEqual([{ tabId: 7, bypassCache: false }]);
    });

    it('rejects reloadServerTab() with a component error carrying the message when the server cannot be reached', async () => {
      const worker = await connectedWorker();
      vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))));
      const popup = await openBridge(worker);
      vi.useFakeTimers();

      const outcome = track(popup.tabNavigationHandler.reloadServerTab());
      await vi.advanceTimersByTimeAsync(4000);
      await flushPromises();

      expect(outcome.status).toBe('rejected');
      const error = outcome.reason;
      // what the popup reads: isComponentError, component() (for isDevelopmentModeError) and json().message
      expect(popup.isComponentError(error)).toBe(true);
      expect(error.component()).toBe('tabNavigationHandler');
      expect(error.json().message).toBe(`Maximum number of attempts reached on ${SERVER_URL}...`);
      expect(reloadedTabs()).toEqual([]);
    });

    // The user opened the server in a second tab, closed the first one, and opens the popup over the second. The
    // popup's asNuxeo() reuses the connection, so the worker still remembers the closed tab. The hot reload button
    // and the live preview toggle (popup/index.js) end with reloadServerTab(): Chrome rejects the reload of the
    // closed tab, and reloadServerTab() drops that rejection and resolves. So today the popup reports success, the
    // server tab the user is on is not reloaded, and the rejection leaks. designerLivePreview.enable(), which
    // fires reloadServerTab() itself, reaches it too.
    it.fails('KD-59: reloads the server tab the user is on, or reports the failure to the popup, without leaking a rejection, after the remembered server tab was closed', async () => {
      const worker = await connectedWorker();
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(runningResponse())));
      chrome.__fake.tabs.set([{ ...SERVER_TAB }, { id: 9, url: SERVER_TAB.url, active: true }]);
      chrome.__fake.tabs.close(SERVER_TAB.id);
      const popup = await openBridge(worker);
      await popup.serverConnector.asNuxeo();
      vi.useFakeTimers();

      let outcome;
      const leaked = await captureUnhandledRejections(async () => {
        outcome = track(popup.tabNavigationHandler.reloadServerTab());
        // a fix may give up after its retry wait instead of resolving
        await vi.advanceTimersByTimeAsync(60000);
      });

      // The popup shows an error only when reloadServerTab() rejects (hot reload alert, live preview message).
      const userSees = outcome.status === 'rejected' ? 'an error' : { reloaded: reloadedTabs().map(({ tabId }) => tabId) };
      expect([{ reloaded: [9] }, 'an error']).toContainEqual(userSees);
      expect(leaked).toEqual([]);
    });
  });

  // Details that nothing reads, or that Chrome treats the same in other spellings, pinned here only, so that
  // a deliberate change means editing one test.
  describe('current details, each documented by one test', () => {
    it('documents the current chrome.action calls and resolved values of enableTabExtension and disableTabExtension', async () => {
      const { tabNavigationHandler } = createWorker();
      const tabInfo = { ...SERVER_TAB };

      await expect(tabNavigationHandler.enableTabExtension(tabInfo)).resolves.toBe(tabInfo);
      await expect(tabNavigationHandler.disableTabExtension()).resolves.toBe(tabInfo);
      await flushPromises();

      expect(actionCalls()).toEqual([
        { path: 'action.enable', args: [7] },
        { path: 'action.setBadgeText', args: [{ tabId: 7, text: '' }] },
        { path: 'action.disable', args: [7] },
        { path: 'action.setBadgeText', args: [{ tabId: 7, text: 'D' }] },
        { path: 'action.setBadgeBackgroundColor', args: [{ tabId: 7, color: '#FF7F7F' }] },
      ]);
    });

    it('documents the current tabs.query of asTabInfo: the active tab of the current window', async () => {
      const { tabNavigationHandler } = createWorker();
      chrome.__fake.tabs.setActive(SERVER_TAB);

      await tabNavigationHandler.asTabInfo();

      expect(chrome.__fake.calls('tabs.query')).toEqual([
        { path: 'tabs.query', args: [{ active: true, currentWindow: true }] },
      ]);
    });

    it('documents the current tabs.create properties (selected: false) and resolved value (the tab) of loadNewExtensionTab', async () => {
      const { tabNavigationHandler } = createWorker();
      chrome.__fake.tabs.setActive(SERVER_TAB);

      const created = await tabNavigationHandler.loadNewExtensionTab(STUDIO_URL);

      expect(chrome.__fake.calls('tabs.create')).toEqual([
        { path: 'tabs.create', args: [{ url: STUDIO_URL, openerTabId: 7, selected: false }] },
      ]);
      expect(created).toEqual(chrome.__fake.tabs.list()[1]);
    });

    it('documents the current tabs.update properties (active, highlighted) and resolved value (the tab) of updateServerTab', async () => {
      const { tabNavigationHandler } = createWorker();
      chrome.__fake.tabs.setActive(SERVER_TAB);

      const updated = await tabNavigationHandler.updateServerTab(RESTART_VIEW_URL);

      expect(chrome.__fake.calls('tabs.update')).toEqual([
        { path: 'tabs.update', args: [7, { url: RESTART_VIEW_URL, active: true, highlighted: true }] },
      ]);
      expect(updated).toEqual(chrome.__fake.tabs.list()[0]);
    });

    it('documents the current tabs.reload properties ({ bypassCache: false }) and resolved value (the running status response) of reloadServerTab', async () => {
      const worker = await connectedWorker();
      const running = runningResponse();
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(running)));

      await expect(worker.tabNavigationHandler.reloadServerTab()).resolves.toBe(running);
      await flushPromises();

      expect(chrome.__fake.tabs.reloads()).toEqual([{ tabId: 7, properties: { bypassCache: false } }]);
    });
  });
});

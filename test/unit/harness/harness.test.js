// Checks that the shared test doubles behave like the real APIs they stand in for.
import {
  describe, expect, it, vi,
} from 'vitest';
import Nuxeo from 'nuxeo';
import ServerVersion from 'nuxeo/lib/server-version';

import { MAX_CONNECTS_PER_TEST, nuxeoServer, httpError } from '../support/fake-nuxeo';
import {
  COMPONENT_NAMES, NO_ANSWER, SERVER_URL, activatedWorker, captureUnhandledRejections, connectWorker, connectedWorker,
  createWorker, errorResponse, flushPromises, jsonResponse, openBridge, outcomeOf, requestOf, sendToWorker, settled,
  track, unavailableError, unavailableMessage,
} from '../support/helpers';

describe('fake chrome API', () => {
  it('supports both the callback and the Promise forms', async () => {
    await chrome.storage.local.set({ a: 1 });
    const viaPromise = await chrome.storage.local.get(['a']);
    const viaCallback = await new Promise((resolve) => { chrome.storage.local.get(['a'], resolve); });
    expect(viaPromise).toEqual({ a: 1 });
    expect(viaCallback).toEqual({ a: 1 });
  });

  it('calls callbacks asynchronously', () => {
    const callback = vi.fn();
    chrome.storage.local.get(null, callback);
    expect(callback).not.toHaveBeenCalled();
  });

  it('sets runtime.lastError only while a failing callback runs', async () => {
    chrome.__fake.failNext('storage.local.set', 'QUOTA_BYTES quota exceeded');
    const seen = await new Promise((resolve) => {
      chrome.storage.local.set({ a: 1 }, () => resolve(chrome.runtime.lastError));
    });
    expect(seen).toEqual({ message: 'QUOTA_BYTES quota exceeded' });
    expect(chrome.runtime.lastError).toBeUndefined();
  });

  it('rejects the Promise form on failure', async () => {
    chrome.__fake.failNext('storage.local.get', 'boom');
    await expect(chrome.storage.local.get(null)).rejects.toThrow('boom');
  });

  it('serializes stored values like Chrome', async () => {
    await chrome.storage.local.set({
      url: new URL('http://localhost:8080/nuxeo'),
      skipped: undefined,
      list: [1, undefined],
      date: new Date(0),
    });
    const stored = chrome.__fake.storage.local.dump();
    expect(stored.url).toEqual({});
    expect('skipped' in stored).toBe(false);
    expect(stored.list).toEqual([1, null]);
    expect(typeof stored.date).toBe('string');
  });

  it('returns defaults for missing keys when get() receives an object', async () => {
    await chrome.storage.local.set({ present: 'yes' });
    expect(await chrome.storage.local.get({ present: 'no', missing: 'default' }))
      .toEqual({ present: 'yes', missing: 'default' });
  });

  it('routes runtime messages to onMessage listeners and JSON-serializes them', async () => {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      sendResponse({ echo: message, url: new URL('http://localhost:8080/nuxeo'), from: sender.id });
      return false;
    });
    const response = await chrome.runtime.sendMessage({ hello: 'world' });
    expect(response).toEqual({
      echo: { hello: 'world' },
      url: 'http://localhost:8080/nuxeo',
      from: chrome.runtime.id,
    });
  });

  it('keeps the message channel open when a listener returns true', async () => {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      setTimeout(() => sendResponse('later'), 0);
      return true;
    });
    await expect(chrome.runtime.sendMessage({})).resolves.toBe('later');
  });

  it('resolves undefined when no listener answers, and reports the closed port to a callback, as Chrome does', async () => {
    chrome.runtime.onMessage.addListener(() => undefined);
    await expect(chrome.runtime.sendMessage({})).resolves.toBeUndefined();
    const lastError = await new Promise((resolve) => {
      chrome.runtime.sendMessage({}, () => resolve(chrome.runtime.lastError));
    });
    expect(lastError.message).toBe('The message port closed before a response was received.');
  });

  it('reports a missing receiver when nothing listens', async () => {
    const lastError = await new Promise((resolve) => {
      chrome.runtime.sendMessage({}, () => resolve(chrome.runtime.lastError));
    });
    expect(lastError.message).toBe('Could not establish connection. Receiving end does not exist.');
  });

  it('rejects duplicate session rule ids like Chrome', async () => {
    const rule = { id: 5, condition: { urlFilter: '*' }, action: { type: 'block' } };
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: [rule] });
    await expect(chrome.declarativeNetRequest.updateSessionRules({ addRules: [rule] }))
      .rejects.toThrow('Rule with id 5 does not have a unique ID.');
  });

  it('validates notification options like Chrome', async () => {
    expect(() => chrome.notifications.create('x', { type: 'basic', unknown: true }))
      .toThrow('Unexpected property: \'unknown\'');
    await expect(chrome.notifications.create('x', { type: 'basic', iconUrl: 'i.png', title: 'T' }))
      .rejects.toThrow('Some of the required properties are missing');
    await expect(chrome.notifications.create('x', {
      type: 'basic', iconUrl: 'i.png', title: 'T', message: 'M',
    })).resolves.toBe('x');
  });

  it('starts every test with fresh state', async () => {
    expect(chrome.__fake.storage.local.dump()).toEqual({});
    expect(chrome.__fake.tabs.list()).toEqual([]);
  });
});

describe('fake chrome API: dropped rejections', () => {
  it('reports a rejected Promise that the caller drops as an unhandled rejection, as Chrome does', async () => {
    chrome.__fake.failNext('tabs.reload', 'No tab with id: 7.');
    const reasons = await captureUnhandledRejections(async () => {
      chrome.tabs.reload(7);
    });
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toBeInstanceOf(Error);
    expect(reasons[0].message).toBe('No tab with id: 7.');
  });

  it.each([
    ['await', async (promise) => { await promise.catch(() => undefined); }],
    ['try/await', async (promise) => {
      try { await promise; } catch (error) { /* handled */ }
    }],
    ['then(_, onRejected)', (promise) => promise.then(undefined, () => undefined)],
    ['catch', (promise) => promise.catch(() => undefined)],
    ['finally then catch', (promise) => promise.finally(() => undefined).catch(() => undefined)],
    ['Promise.all', (promise) => Promise.all([promise]).catch(() => undefined)],
    ['Promise.allSettled', (promise) => Promise.allSettled([promise])],
    ['returned from a then callback', (promise) => Promise.resolve().then(() => promise).catch(() => undefined)],
    ['returned from an async function', (promise) => (async () => promise)().catch(() => undefined)],
  ])('does not report a rejection the caller consumes (%s)', async (_, consume) => {
    chrome.__fake.failNext('tabs.reload', 'No tab with id: 7.');
    const reasons = await captureUnhandledRejections(() => consume(chrome.tabs.reload(7)));
    expect(reasons).toEqual([]);
  });

  it('does not report a dropped Promise that resolves, nor a failing callback call', async () => {
    chrome.__fake.tabs.set([{ id: 7, url: 'http://localhost:8080/nuxeo/' }]);
    chrome.__fake.failNext('storage.local.set', 'QUOTA_BYTES quota exceeded');
    const reasons = await captureUnhandledRejections(async () => {
      chrome.tabs.reload(7);
      chrome.storage.local.set({ a: 1 }, () => undefined);
    });
    expect(reasons).toEqual([]);
  });

  it('keeps the spy records of the returned Promise', async () => {
    chrome.__fake.failNext('tabs.query', 'boom');
    await chrome.tabs.query({}).catch(() => undefined);
    await chrome.tabs.query({});
    expect(chrome.tabs.query).toHaveBeenCalledTimes(2);
    expect(chrome.tabs.query.mock.settledResults.map(({ type }) => type)).toEqual(['rejected', 'fulfilled']);
  });
});

describe('fake chrome API: permissions', () => {
  it('starts with the permissions and host permissions the manifest grants at install', async () => {
    await expect(chrome.permissions.contains({ permissions: ['cookies', 'tabs', 'storage'] })).resolves.toBe(true);
    await expect(chrome.permissions.contains({ origins: ['https://connect.nuxeo.com/*'] })).resolves.toBe(true);
    await expect(chrome.permissions.contains({ origins: ['https://nos-preprod-connect.nuxeocloud.com/*'] }))
      .resolves.toBe(true);
  });

  it('does not grant optional host permissions until they are requested and accepted', async () => {
    const request = { origins: ['http://localhost:8080/*'] };
    await expect(chrome.permissions.contains(request)).resolves.toBe(false);
    await expect(chrome.permissions.request(request)).resolves.toBe(false);
    await expect(chrome.permissions.contains(request)).resolves.toBe(false);
    chrome.__fake.permissions.answerRequestsWith(true);
    await expect(chrome.permissions.request(request)).resolves.toBe(true);
    await expect(chrome.permissions.contains(request)).resolves.toBe(true);
  });

  it('matches origins as Chrome match patterns, ignoring their path', async () => {
    const contains = (origin) => chrome.permissions.contains({ origins: [origin] });
    await expect(contains('https://connect.nuxeo.com/nuxeo/site/*')).resolves.toBe(true);
    await expect(contains('https://connect.nuxeo.com/nuxeo/site//*')).resolves.toBe(true);
    await expect(contains('http://connect.nuxeo.com/*')).resolves.toBe(false);
    await expect(contains('https://www.connect.nuxeo.com/*')).resolves.toBe(false);
    await expect(contains('https://connect.nuxeo.com:8443/*')).resolves.toBe(true);
    chrome.__fake.permissions.grant({ origins: ['https://*.example.com/*'] });
    await expect(contains('https://example.com/a/*')).resolves.toBe(true);
    await expect(contains('https://studio.example.com/*')).resolves.toBe(true);
    await expect(contains('http://studio.example.com/*')).resolves.toBe(false);
    await expect(contains('https://example.org/*')).resolves.toBe(false);
    await expect(contains('not a pattern')).rejects.toThrow('Invalid url pattern \'not a pattern\'');
  });

  it('lets a test withdraw grants, as a user restricting the site access does', async () => {
    chrome.__fake.permissions.revoke({ origins: ['https://connect.nuxeo.com/*'] });
    await expect(chrome.permissions.contains({ origins: ['https://connect.nuxeo.com/*'] })).resolves.toBe(false);
    await expect(chrome.permissions.contains({ permissions: ['cookies'] })).resolves.toBe(true);
    chrome.__fake.permissions.revoke();
    expect(chrome.__fake.permissions.granted()).toEqual({ origins: [], permissions: [] });
  });
});

describe('fake chrome API: tabs, as the service worker sees them', () => {
  it('treats lastFocusedWindow like currentWindow, which is the same window for a service worker', async () => {
    chrome.__fake.tabs.setActive({ id: 7, url: 'http://localhost:8080/nuxeo/ui/' });
    const viaCurrent = await chrome.tabs.query({ active: true, currentWindow: true });
    const viaLastFocused = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    expect(viaLastFocused).toEqual(viaCurrent);
    expect(viaLastFocused.map(({ id }) => id)).toEqual([7]);
  });

  it('resolves a relative url against the extension root, where the worker script is', async () => {
    const tab = await chrome.tabs.create({ url: 'json/index.html' });
    expect(tab.url).toBe(`chrome-extension://${chrome.runtime.id}/json/index.html`);
    const absolute = await chrome.tabs.create({ url: 'http://localhost:8080/nuxeo/ui/' });
    expect(absolute.url).toBe('http://localhost:8080/nuxeo/ui/');
  });

  it('makes tab and action calls for a closed tab fail as Chrome does', async () => {
    chrome.__fake.tabs.set([{ id: 7, url: 'http://localhost:8080/nuxeo/ui/' }]);
    const removed = vi.fn();
    chrome.tabs.onRemoved.addListener(removed);
    chrome.__fake.tabs.close(7);
    expect(removed).toHaveBeenCalledWith(7, { windowId: 1, isWindowClosing: false });
    expect(chrome.__fake.tabs.list()).toEqual([]);
    await expect(chrome.action.disable(7)).rejects.toThrow('No tab with id: 7.');
    await expect(chrome.action.setBadgeText({ tabId: 7, text: '' })).rejects.toThrow('No tab with id: 7.');
    await expect(chrome.tabs.reload(7)).rejects.toThrow('No tab with id: 7.');
    // Ids the test never added stay usable with chrome.action, as before.
    await expect(chrome.action.enable(8)).resolves.toBeUndefined();
  });

  it('reports the badge colour of a tab as Chrome does, for the hex, rgb() and array spellings', async () => {
    const colourOf = async (color) => {
      await chrome.action.setBadgeBackgroundColor({ tabId: 7, color });
      return chrome.__fake.action.stateOf(7).badgeBackgroundColor;
    };
    const LIGHT_RED = [255, 127, 127, 255];
    await expect(colourOf('#FF7F7F')).resolves.toEqual(LIGHT_RED);
    await expect(colourOf('#ff7f7f')).resolves.toEqual(LIGHT_RED);
    await expect(colourOf('#FF7F7FFF')).resolves.toEqual(LIGHT_RED);
    await expect(colourOf('rgb(255, 127, 127)')).resolves.toEqual(LIGHT_RED);
    await expect(colourOf('rgba(255, 127, 127, 1)')).resolves.toEqual(LIGHT_RED);
    await expect(colourOf([255, 127, 127, 255])).resolves.toEqual(LIGHT_RED);
    await expect(colourOf('#F008')).resolves.toEqual([255, 0, 0, 136]);
    await expect(colourOf('#F00')).resolves.toEqual([255, 0, 0, 255]);
    await chrome.action.disable(7);
    await chrome.action.setBadgeText({ tabId: 7, text: 'D' });
    expect(chrome.__fake.action.stateOf(7)).toEqual({ enabled: false, badgeText: 'D', badgeBackgroundColor: [255, 0, 0, 255] });
  });
});

describe('fake chrome API: cookies follow the host permissions', () => {
  const COOKIES = [
    {
      name: 'JSESSIONID', value: 'studio', domain: 'connect.nuxeo.com', path: '/', secure: true, httpOnly: true, hostOnly: true,
    },
    {
      name: 'nxlang', value: 'en', domain: 'connect.nuxeo.com', path: '/', secure: false, httpOnly: false, hostOnly: true,
    },
    {
      name: 'JSESSIONID', value: 'server', domain: 'localhost', path: '/nuxeo', secure: false, httpOnly: true, hostOnly: true,
    },
  ];
  const namesOf = (list) => list.map(({ name, value }) => `${name}=${value}`);

  it('returns only the cookies whose host the extension may access (https for a Secure cookie, http otherwise)', async () => {
    chrome.__fake.cookies.set(COOKIES);
    // Only https://connect.nuxeo.com/* and https://nos-preprod-connect.nuxeocloud.com/* are granted at install.
    expect(namesOf(await chrome.cookies.getAll({}))).toEqual(['JSESSIONID=studio']);
    chrome.__fake.permissions.grant({ origins: ['http://*/*'] });
    expect(namesOf(await chrome.cookies.getAll({}))).toEqual(['JSESSIONID=studio', 'nxlang=en', 'JSESSIONID=server']);
    expect(namesOf(await chrome.cookies.getAll({ domain: 'localhost' }))).toEqual(['JSESSIONID=server']);
  });

  it('keeps, for a url, the cookies Chrome would send to it: host, path, Secure, cookieable scheme', async () => {
    chrome.__fake.cookies.set([...COOKIES, {
      name: 'session', value: 'local', domain: 'localhost', path: '/', secure: true, httpOnly: true, hostOnly: true,
    }]);
    chrome.__fake.permissions.grant({ origins: ['http://*/*', 'https://*/*'] });
    const namesAt = async (url) => namesOf(await chrome.cookies.getAll({ url }));
    await expect(namesAt('https://connect.nuxeo.com/nuxeo/site/')).resolves.toEqual(['JSESSIONID=studio', 'nxlang=en']);
    // Secure cookies only over https or wss, or to localhost, which Chrome trusts.
    await expect(namesAt('http://connect.nuxeo.com/')).resolves.toEqual(['nxlang=en']);
    await expect(namesAt('wss://connect.nuxeo.com/')).resolves.toEqual(['JSESSIONID=studio', 'nxlang=en']);
    await expect(namesAt('http://localhost:8080/nuxeo/ui/')).resolves.toEqual(['JSESSIONID=server', 'session=local']);
    // The cookie path matches on a '/' boundary.
    await expect(namesAt('http://localhost:8080/nuxeo')).resolves.toEqual(['JSESSIONID=server', 'session=local']);
    await expect(namesAt('http://localhost:8080/nuxeo2/ui/')).resolves.toEqual(['session=local']);
    // Only http, https, ws and wss carry cookies.
    await expect(namesAt('ftp://connect.nuxeo.com/pub/')).resolves.toEqual([]);
  });

  it('does not reject a url without host permission: it returns the cookies whose own host is granted', async () => {
    chrome.__fake.cookies.set([...COOKIES, {
      name: 'nxlb', value: 'node1', domain: '.connect.nuxeo.com', path: '/', secure: true, httpOnly: false, hostOnly: false,
    }]);
    // http://localhost is not granted, so JSESSIONID=server is left out.
    await expect(chrome.cookies.getAll({ url: 'http://localhost:8080/nuxeo/ui/' })).resolves.toEqual([]);
    // studio.connect.nuxeo.com is not granted, but the domain cookie of connect.nuxeo.com is.
    expect(namesOf(await chrome.cookies.getAll({ url: 'https://studio.connect.nuxeo.com/' }))).toEqual(['nxlb=node1']);
    await expect(chrome.cookies.getAll({ url: 'not a url' })).rejects.toThrow('Invalid url: "not a url".');
  });
});

describe('fake chrome API: what Chrome refuses', () => {
  it('refuses to request what the manifest does not declare, and lets no test grant it', async () => {
    const NOT_DECLARED = 'Only permissions specified in the manifest may be requested.';
    chrome.__fake.permissions.answerRequestsWith(true);
    // The manifest declares http and https origins (optional) and its API permissions, nothing else.
    // Each requested pattern must be covered by one declared pattern: *:// spans both http and https.
    await expect(chrome.permissions.request({ origins: ['*://*.example.com/*'] })).rejects.toThrow(NOT_DECLARED);
    await expect(chrome.permissions.request({ origins: ['<all_urls>'] })).rejects.toThrow(NOT_DECLARED);
    await expect(chrome.permissions.request({ permissions: ['history'] })).rejects.toThrow(NOT_DECLARED);
    expect(() => chrome.__fake.permissions.grant({ origins: ['*://*.example.com/*'] })).toThrow('the manifest does not declare');
    expect(() => chrome.__fake.permissions.grant({ permissions: ['history'] })).toThrow('the manifest does not declare');
    await expect(chrome.permissions.contains({ origins: ['*://*.example.com/*'] })).resolves.toBe(false);
    // A declared optional origin, even narrower than the declared pattern, can be requested.
    await expect(chrome.permissions.request({ origins: ['http://localhost:8080/*'] })).resolves.toBe(true);
  });

  it('grants a request for what the extension already holds at once, without asking the user', async () => {
    chrome.__fake.permissions.answerRequestsWith(false);
    await expect(chrome.permissions.request({ origins: ['https://connect.nuxeo.com/*'], permissions: ['cookies'] }))
      .resolves.toBe(true);
  });

  // With this manifest nothing can be removed: the API permissions and the Connect hosts are required, and
  // Chrome also counts the origins the content scripts match (every http and https page) as required.
  it('refuses to remove required permissions, origins the content scripts match, and what is not declared', async () => {
    const REQUIRED = 'You cannot remove required permissions.';
    await expect(chrome.permissions.remove({ permissions: ['cookies'] })).rejects.toThrow(REQUIRED);
    await expect(chrome.permissions.remove({ origins: ['https://connect.nuxeo.com/nuxeo/site/*'] })).rejects.toThrow(REQUIRED);
    chrome.__fake.permissions.grant({ origins: ['http://localhost:8080/*'] });
    await expect(chrome.permissions.remove({ origins: ['http://localhost:8080/*'] })).rejects.toThrow(REQUIRED);
    await expect(chrome.permissions.contains({ origins: ['http://localhost:8080/*'] })).resolves.toBe(true);
    const NOT_DECLARED = 'Only permissions specified in the manifest may be requested.';
    await expect(chrome.permissions.remove({ origins: ['*://*.example.com/*'] })).rejects.toThrow(NOT_DECLARED);
    await expect(chrome.permissions.remove({ permissions: ['history'] })).rejects.toThrow(NOT_DECLARED);
  });

  it.each([
    ['a priority below 1', { priority: 0 }, 'must have a positive priority'],
    ['an unknown action type', { action: { type: 'rewrite' } }, 'has an invalid action type'],
    ['a header set without a value', {
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Cookie', operation: 'set' }] },
    }, 'must provide a value for a header to be set'],
    ['a header appended without a value', {
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Cookie', operation: 'append' }] },
    }, 'must provide a value for a header to be appended'],
    ['a header removed with a value', {
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Cookie', operation: 'remove', value: 'x' }] },
    }, 'must not provide a header value for a header to be removed'],
    ['header rules without headers', { action: { type: 'modifyHeaders' } }, 'does not specify the value for "action.requestHeaders"'],
    ['a redirect without a target', { action: { type: 'redirect', redirect: {} } }, 'does not provide a valid value for "action.redirect"'],
    ['both a urlFilter and a regexFilter', { condition: { urlFilter: '*', regexFilter: '.*' } }, 'cannot specify both'],
    ['an empty urlFilter', { condition: { urlFilter: '' } }, 'has an empty value for "condition.urlFilter"'],
    ['an id below 1', { id: 0 }, 'does not have a valid ID'],
    ['no condition', { condition: undefined }, 'is invalid'],
    ['a header without a name', {
      action: { type: 'modifyHeaders', requestHeaders: [{ header: '', operation: 'set', value: 'x' }] },
    }, 'must specify a non-empty header name'],
    ['an unknown header operation', {
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Cookie', operation: 'replace', value: 'x' }] },
    }, 'has an invalid header operation'],
  ])('rejects a session rule with %s', async (_, change, message) => {
    const rule = {
      id: 3, priority: 1, condition: { urlFilter: '*://connect.nuxeo.com/*' }, action: { type: 'block' }, ...change,
    };
    await expect(chrome.declarativeNetRequest.updateSessionRules({ addRules: [rule] })).rejects.toThrow(message);
    expect(chrome.__fake.declarativeNetRequest.rules()).toEqual([]);
  });

  it('accepts the header and redirect rules live preview builds', async () => {
    await expect(chrome.declarativeNetRequest.updateSessionRules({
      addRules: [{
        id: 4,
        priority: 1,
        condition: { urlFilter: '*://connect.nuxeo.com/*' },
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Cookie', operation: 'set', value: 'a=b' }] },
      }, {
        id: 5,
        condition: { urlFilter: 'http://localhost:8080/nuxeo/ui//nuxeo-home.html' },
        action: { type: 'redirect', redirect: { transform: { scheme: 'https', host: 'connect.nuxeo.com', port: '' } } },
      }],
    })).resolves.toBeUndefined();
    expect(chrome.__fake.declarativeNetRequest.rules().map(({ id }) => id)).toEqual([4, 5]);
  });

  it('closes the channels that listeners kept open without answering, as Chrome does', async () => {
    chrome.runtime.onMessage.addListener(() => true);
    const pending = chrome.runtime.sendMessage({ hello: 'world' });
    await flushPromises();
    expect(chrome.__fake.runtime.closeOpenChannels()).toBe(1);
    await expect(pending).rejects.toThrow('A listener indicated an asynchronous response by returning true, '
      + 'but the message channel closed before a response was received');
    expect(chrome.__fake.runtime.closeOpenChannels()).toBe(0);
  });

  it('records call arguments as they were when the call was made', async () => {
    const query = { active: true };
    await chrome.tabs.query(query);
    query.active = false;
    expect(chrome.__fake.calls('tabs.query')[0].args).toEqual([{ active: true }]);
  });
});

describe('network guard', () => {
  it('blocks fetch unless a test stubs it', async () => {
    await expect(fetch('https://example.com')).rejects.toThrow('Network access is disabled');
  });

  it('reports a blocked fetch whose rejection the code drops', async () => {
    const reasons = await captureUnhandledRejections(async () => { fetch('https://example.com'); });
    expect(reasons.map((reason) => reason.message)).toEqual([expect.stringContaining('Network access is disabled')]);
    expect(fetch).toHaveBeenCalledWith('https://example.com');
  });
});

describe('fake nuxeo client', () => {
  it('replaces the real client module everywhere', () => {
    expect(Nuxeo.name).toBe('FakeNuxeo');
  });

  it('builds HTTP errors with a real fetch Response', async () => {
    const error = httpError(401, { message: 'denied' });
    expect(error.response).toBeInstanceOf(Response);
    expect(error.response.status).toBe(401);
    await expect(error.response.json()).resolves.toEqual({ message: 'denied' });
  });

  it('lets a worker connect through the active tab', async () => {
    const worker = createWorker();
    nuxeoServer.scripts['installed-addons'] = () => ['nuxeo-web-ui'];
    nuxeoServer.scripts['connect-registration'] = () => ({ connectUrl: 'https://connect.nuxeo.com/nuxeo/site/' });
    const nuxeo = await connectWorker(worker);
    await flushPromises();
    expect(nuxeo.connected).toBe(true);
    expect(String(nuxeo._baseURL)).toBe('http://localhost:8080/nuxeo');
    expect(worker.serverConnector.runtimeInfo.installedAddons).toEqual(['nuxeo-web-ui']);
  });

  it('has the shapes of the nuxeo 4.0.5 client once connected', async () => {
    const nuxeo = await new Nuxeo({ baseURL: new URL(SERVER_URL) }).connect();
    expect(nuxeo.serverVersion).toBeInstanceOf(ServerVersion);
    expect(nuxeo.serverVersion.version).toBe('2023.10');
    expect(nuxeo.serverVersion.lte('2021.1')).toBe(false);
    expect(nuxeo.nuxeoVersion).toBe('2023.10');
    // The user is the REST user entity: its login is the id, and there is no top-level username.
    expect(nuxeo.user).toEqual({ id: 'Administrator', isAdministrator: true, properties: { username: 'Administrator' } });
    expect('username' in nuxeo.user).toBe(false);
  });

  it('looks users up by id, as GET user/<id> does', async () => {
    const users = new Nuxeo({ baseURL: new URL(SERVER_URL) }).users();
    await expect(users.fetch('Administrator')).resolves.toMatchObject({ id: 'Administrator' });
    const error = await users.fetch(undefined).catch((reason) => reason);
    expect(error.response.status).toBe(404);
  });

  it('serializes the client without its private fields, like Base.toJSON()', async () => {
    const nuxeo = await new Nuxeo({ baseURL: new URL(SERVER_URL) }).connect();
    expect(JSON.parse(JSON.stringify(nuxeo))).toEqual({
      connected: true,
      nuxeoVersion: '2023.10',
      serverVersion: {
        major: 2023, minor: 10, hotfix: -1, version: '2023.10',
      },
      user: { id: 'Administrator', isAdministrator: true, properties: { username: 'Administrator' } },
    });
  });

  it('stops an endless reconnection loop instead of letting it exhaust the memory', async () => {
    const nuxeo = new Nuxeo({ baseURL: new URL(SERVER_URL) });
    const connectForever = () => nuxeo.connect().then(connectForever);
    const loop = outcomeOf(connectForever(), 20);
    await expect(loop).resolves.toEqual({ status: 'pending' });
    expect(nuxeoServer.connects).toBe(MAX_CONNECTS_PER_TEST + 1);
    expect(nuxeoServer.connectLoop).toMatch(/more than 100 connect\(\) calls in one test/);
    // setup.js fails the test after it ends when connectLoop is set; this test expects it.
    nuxeoServer.connectLoop = undefined;
  });
});

describe('shared helpers', () => {
  it('lists the component names componentInventory.list answers', async () => {
    await activatedWorker();
    await expect(sendToWorker('componentInventory', 'list')).resolves.toEqual([...COMPONENT_NAMES]);
  });

  it('builds requests as the bridge sends them', () => {
    expect(requestOf('buildInfo', 'developer')).toEqual({
      extension: 'nuxeo-web-extension', component: 'buildInfo', action: 'developer', params: [],
    });
  });

  it('resolves NO_ANSWER when a request is never answered', async () => {
    chrome.runtime.onMessage.addListener(() => true);
    await expect(sendToWorker('buildInfo', 'developer')).resolves.toBe(NO_ANSWER);
  });

  it('reports how a promise settles without leaving a rejection unhandled', async () => {
    const failure = new Error('boom');
    await expect(settled(Promise.reject(failure))).resolves.toEqual({ status: 'rejected', reason: failure });
    await expect(outcomeOf(Promise.resolve(1))).resolves.toEqual({ status: 'fulfilled', value: 1 });
    await expect(outcomeOf(new Promise(() => {}))).resolves.toEqual({ status: 'pending' });
    let resolve;
    const outcome = track(new Promise((done) => { resolve = done; }));
    expect(outcome).toEqual({ status: 'pending' });
    resolve('later');
    await flushPromises();
    expect(outcome).toEqual({ status: 'fulfilled', value: 'later' });
  });

  it('matches error answers on the given fields only, whatever the stack', () => {
    const answer = { error: { message: 'Invalid action', stack: 'Error: Invalid action\n    at handle' } };
    expect(answer).toEqual(errorResponse({ message: 'Invalid action' }));
    expect({ error: { message: 'Invalid action' } }).toEqual(errorResponse({ message: 'Invalid action' }));
    expect(answer).not.toEqual(errorResponse({ message: 'Other' }));
    expect({ answer: 1 }).not.toEqual(errorResponse());
  });

  it('matches the unavailable proxy message by its <Class>.<member> prefix', async () => {
    const worker = createWorker();
    const proxy = await worker.developmentMode.asPromise();
    await expect(proxy.toggle()).rejects.toEqual(unavailableError('DevelopmentMode.toggle'));
    await expect(proxy.toggle()).rejects.toThrow(unavailableError('DevelopmentMode.toggle'));
    expect('DevelopmentMode.toggle unavailable').toEqual(unavailableMessage('DevelopmentMode.toggle'));
    expect('DevelopmentMode.toggled unavailable').not.toEqual(unavailableMessage('DevelopmentMode.toggle'));
  });

  it('opens a UI page bridge that reaches the worker through runtime messaging', async () => {
    const entrypoint = vi.fn();
    const bridge = await openBridge(createWorker(), { entrypoint });
    expect(entrypoint).toHaveBeenCalledTimes(1);
    await expect(bridge.buildInfo.developer()).resolves.toBe('NOS Team <nuxeo>');
    expect(window.nuxeoWebExtension).toBeUndefined();
    const developmentBridge = await openBridge(createWorker({ developmentMode: true }));
    expect(window.nuxeoWebExtension === developmentBridge).toBe(true);
  });

  it('connects a worker to a registered development server through the server tab', async () => {
    const worker = await connectedWorker();
    expect(String(worker.serverConnector.serverUrl)).toBe(SERVER_URL);
    expect(worker.serverConnector.runtimeInfo.connectRegistration.connectUrl).toBe('https://connect.nuxeo.com/nuxeo/site/');
  });

  it('fails fast when a UI page bridge cannot bootstrap', async () => {
    chrome.runtime.onMessage.addListener(() => true);
    await expect(openBridge(createWorker(), { activate: false }))
      .rejects.toThrow('openBridge(): the ServiceWorkerBridge bootstrap was not answered');
  });

  it('builds fetch Responses', async () => {
    const json = jsonResponse({ a: 1 }, { url: 'http://localhost:8080/nuxeo/runningstatus' });
    expect(json.headers.get('content-type')).toBe('application/json');
    expect(json.url).toBe('http://localhost:8080/nuxeo/runningstatus');
    await expect(json.json()).resolves.toEqual({ a: 1 });
    const text = jsonResponse('Ok', { contentType: 'text/plain', status: 503 });
    expect(text.status).toBe(503);
    await expect(text.text()).resolves.toBe('Ok');
    expect(jsonResponse(null, { status: 204, contentType: null }).headers.has('content-type')).toBe(false);
    expect(jsonResponse('{"a":1}', { contentType: null }).headers.has('content-type')).toBe(false);
  });
});

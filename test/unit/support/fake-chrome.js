/*
 * In-memory fake of the chrome.* extension APIs that src/ uses (Manifest V3).
 *
 * It follows the documented Chrome behaviour that the extension code relies on:
 * - Every asynchronous method accepts an optional trailing callback. Without a
 *   callback it returns a Promise, as MV3 Chrome does.
 * - A failure sets chrome.runtime.lastError only while the callback runs, or
 *   rejects the Promise when no callback was given. Callbacks always run
 *   asynchronously.
 * - chrome.storage serializes values the way Chrome does: undefined values are
 *   skipped, Date/RegExp become strings, and class instances (URL, Map, ...)
 *   keep only their own enumerable properties, so a URL is stored as {}.
 * - Runtime messaging JSON-serializes messages and responses, so toJSON() is
 *   honoured (a URL becomes its href), as Chrome's messaging does. A message
 *   that no listener answers or keeps open resolves undefined (with a callback:
 *   runtime.lastError 'The message port closed before a response was
 *   received.'); one whose channel was kept open and then closed rejects.
 * - declarativeNetRequest.updateSessionRules rejects duplicate or invalid rule
 *   ids, and notifications.create validates its options, like Chrome.
 * - A rejected Promise that the caller drops is reported as an unhandled
 *   rejection, as Chrome reports "Uncaught (in promise)" (see ChromePromise).
 * - chrome.permissions starts with what the manifest grants at install
 *   (permissions and host_permissions of src/main/manifest-chrome.json) and
 *   matches origins as Chrome match patterns, ignoring their path. Only what
 *   the manifest declares as host or optional host permissions can be
 *   requested or granted, so removing a declaration from the manifest is
 *   visible. Requesting what is already granted resolves true at once.
 *   Required permissions cannot be removed, and neither can an origin that the
 *   content scripts match (Chrome counts those as required).
 * - chrome.cookies.getAll returns only the cookies of hosts the extension has
 *   host permissions for, as Chrome does (http for a cookie that is not Secure).
 *   Given a url, it also keeps only the cookies Chrome would send to it, and a
 *   url without host permission is not an error.
 * - chrome.__fake.action.stateOf() reports the badge colour as Chrome's
 *   getBadgeBackgroundColor does, an [r, g, b, a] array, for a ColorArray and
 *   for the hex, rgb() and rgba() spellings ('#FF7F7F', '#ff7f7f',
 *   'rgb(255, 127, 127)' and [255, 127, 127, 255] are the same colour).
 * - In the service worker, tabs.query treats lastFocusedWindow like
 *   currentWindow, and tabs.create resolves a relative url against the
 *   extension root, where the worker script lives (main.js in the source
 *   manifest, main-chrome.js once built).
 * - A closed tab (chrome.__fake.tabs.close(id)) makes chrome.tabs and
 *   chrome.action calls for its id fail with 'No tab with id: <id>.'.
 *
 * Not modelled: the user gesture that permissions.request needs; an origin
 * that only the content scripts match, which Chrome treats as already granted
 * to scripts on request and the fake refuses; and the reset of a tab's action
 * state (enabled, badge) that Chrome does when the tab loads another page. The
 * fake keeps that state until the extension changes it or the tab is closed.
 *
 * Test-only controls live on the non-enumerable `chrome.__fake` property.
 */
import { vi } from 'vitest';

import manifestChrome from '../../../src/main/manifest-chrome.json';

export const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';

const CONSUMED = Symbol('consumed');

/**
 * The Promise the fake API returns when no callback is given.
 *
 * Every fake method is a vi.fn spy, and a spy attaches its own handlers to the
 * Promise it returns (to record mock.settledResults). Those handlers would make
 * a rejection that src/ drops look handled, so a ChromePromise does not count
 * the first then() call (the spy's) as a consumer. Every way of consuming it
 * (then, catch, finally, await, Promise.all, returning it from a callback) goes
 * through then(), because it is not a plain Promise.
 */
class ChromePromise extends Promise {
  // then(), catch() and finally() return plain Promises.
  static get [Symbol.species]() {
    return Promise;
  }

  then(onFulfilled, onRejected) {
    if (this[CONSUMED]) this[CONSUMED]();
    return super.then(onFulfilled, onRejected);
  }
}

/**
 * Wraps `outcome` for the caller of a fake method. When it rejects and only the
 * spy handled it, a shadow promise rejects unhandled with the same reason, so
 * Vitest reports it (and captureUnhandledRejections() collects it) with the
 * timing of a real unhandled rejection.
 */
const forCaller = (outcome) => {
  const promise = new ChromePromise((resolve, reject) => { outcome.then(resolve, reject); });
  const shadow = outcome.then(() => undefined);
  let spyHandlerSeen = false;
  let consumed = false;
  promise[CONSUMED] = () => {
    if (!spyHandlerSeen) {
      spyHandlerSeen = true;
      return;
    }
    if (consumed) return;
    consumed = true;
    shadow.catch(() => undefined);
  };
  return promise;
};

/**
 * For a vi.fn spy that stands in for a browser API: wraps the promise the spy
 * returns, so that a rejection the caller drops is still reported as unhandled
 * (see ChromePromise). setup.js uses it for the blocked fetch.
 */
export const reportingDroppedRejections = (promise) => forCaller(Promise.resolve(promise));

// The colour Chrome's action.getBadgeBackgroundColor reports, an [r, g, b, a]
// array, for a ColorArray or for a CSS colour string in one of the forms Chrome
// parses: #RGB, #RGBA, #RRGGBB, #RRGGBBAA, rgb() and rgba() (alpha 0-1). Other
// forms Chrome also accepts (hsl(), hsla(), colour names) are kept as given.
const colorArrayOf = (color) => {
  if (Array.isArray(color)) return color.slice();
  if (typeof color !== 'string') return color;
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(color);
  if (hex) {
    const digits = hex[1].length <= 4 ? [...hex[1]].map((digit) => digit + digit).join('') : hex[1];
    const [r, g, b, a = 255] = digits.match(/../g).map((pair) => parseInt(pair, 16));
    return [r, g, b, a];
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(color);
  if (rgb) {
    const [, r, g, b, alpha] = rgb;
    return [Number(r), Number(g), Number(b), alpha === undefined ? 255 : Math.round(Number(alpha) * 255)];
  }
  return color;
};

const MATCH_PATTERN = /^(\*|https?|wss?|ftp|file|urn):\/\/(\*|\*\.[^/*:]+|[^/*:]+)?(?::(\*|\d+))?(\/.*)$/;

const parseMatchPattern = (pattern) => {
  if (pattern === '<all_urls>') return { all: true };
  const match = MATCH_PATTERN.exec(pattern);
  if (!match) throw new Error(`Invalid url pattern '${pattern}'`);
  const [, scheme, host = '', port = '*'] = match;
  return { scheme, host, port };
};

// Whether the host permission `granted` covers the origin pattern `requested`.
// As Chrome does for host permissions, the path of both patterns is ignored.
const covers = (granted, requested) => {
  if (granted.all) return true;
  if (requested.all) return false;
  // In a match pattern, the scheme * stands for http or https only.
  const schemeCovered = granted.scheme === requested.scheme
    || (granted.scheme === '*' && ['http', 'https'].includes(requested.scheme));
  const domainOf = (host) => host.replace(/^\*\./, '');
  const hostCovered = granted.host === '*'
    || granted.host === requested.host
    || (granted.host.startsWith('*.') && requested.host !== '*'
      && (domainOf(requested.host) === domainOf(granted.host)
        || domainOf(requested.host).endsWith(`.${domainOf(granted.host)}`)));
  const portCovered = granted.port === '*' || granted.port === requested.port;
  return schemeCovered && hostCovered && portCovered;
};

const OMIT = Symbol('omit');

const clone = (value) => (value === undefined ? undefined : structuredClone(value));

const jsonClone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// Mirrors how Chrome converts a V8 value before it is written to chrome.storage.
export function toStorageValue(value, seen = new Set()) {
  if (value === undefined || typeof value === 'symbol' || typeof value === 'bigint') return OMIT;
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
  if (typeof value === 'function') return {};
  if (value instanceof Date || value instanceof RegExp) return String(value);
  if (seen.has(value)) return OMIT;
  seen.add(value);
  let converted;
  if (Array.isArray(value)) {
    converted = value.map((item) => {
      const result = toStorageValue(item, seen);
      return result === OMIT ? null : result;
    });
  } else {
    converted = {};
    Object.keys(value).forEach((key) => {
      const result = toStorageValue(value[key], seen);
      if (result !== OMIT) converted[key] = result;
    });
  }
  seen.delete(value);
  return converted;
}

function createEvent(name) {
  const listeners = [];
  return {
    addListener: vi.fn((listener) => {
      if (!listeners.includes(listener)) listeners.push(listener);
    }),
    removeListener: vi.fn((listener) => {
      const index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    }),
    hasListener: vi.fn((listener) => listeners.includes(listener)),
    hasListeners: vi.fn(() => listeners.length > 0),
    // Test helpers, not part of the Chrome API.
    dispatch: (...args) => listeners.slice().map((listener) => listener(...args)),
    listeners: () => listeners.slice(),
    eventName: name,
  };
}

// Records call arguments as they were when the call was made.
const snapshot = (value) => {
  try {
    return structuredClone(value);
  } catch (error) {
    return value;
  }
};

const RULE_ACTION_TYPES = ['block', 'redirect', 'allow', 'upgradeScheme', 'modifyHeaders', 'allowAllRequests'];
const HEADER_OPERATIONS = ['append', 'set', 'remove'];

// The checks Chrome makes on a session rule that the extension code could get
// wrong. Applied to the JSON form of the rule, as Chrome's bindings drop
// undefined values.
const validateRule = (rule) => {
  const { id } = rule;
  if (!Number.isInteger(id) || id < 1) throw new Error(`Rule with id ${id} does not have a valid ID.`);
  if (rule.priority !== undefined && (!Number.isInteger(rule.priority) || rule.priority < 1)) {
    throw new Error(`Rule with id ${id} must have a positive priority.`);
  }
  if (!rule.action || !rule.action.type || !rule.condition) throw new Error(`Rule with id ${id} is invalid.`);
  if (!RULE_ACTION_TYPES.includes(rule.action.type)) throw new Error(`Rule with id ${id} has an invalid action type.`);
  const { urlFilter, regexFilter } = rule.condition;
  if (urlFilter !== undefined && regexFilter !== undefined) {
    throw new Error(`Rule with id ${id} cannot specify both "condition.urlFilter" and "condition.regexFilter" keys.`);
  }
  if (urlFilter === '') throw new Error(`Rule with id ${id} has an empty value for "condition.urlFilter" key.`);
  if (rule.action.type === 'redirect') {
    const redirect = rule.action.redirect || {};
    const kinds = ['url', 'extensionPath', 'transform', 'regexSubstitution'].filter((key) => redirect[key] !== undefined);
    if (kinds.length !== 1) throw new Error(`Rule with id ${id} does not provide a valid value for "action.redirect" key.`);
  }
  if (rule.action.type === 'modifyHeaders') {
    const headers = [...(rule.action.requestHeaders || []), ...(rule.action.responseHeaders || [])];
    if (headers.length === 0) {
      throw new Error(`Rule with id ${id} does not specify the value for "action.requestHeaders" or "action.responseHeaders" key.`);
    }
    headers.forEach(({ header, operation, value }) => {
      if (!header) throw new Error(`Rule with id ${id} must specify a non-empty header name.`);
      if (!HEADER_OPERATIONS.includes(operation)) throw new Error(`Rule with id ${id} has an invalid header operation.`);
      if (operation !== 'remove' && value === undefined) {
        throw new Error(`Rule with id ${id} must provide a value for a header to be ${operation === 'set' ? 'set' : 'appended'}.`);
      }
      if (operation === 'remove' && value !== undefined) {
        throw new Error(`Rule with id ${id} must not provide a header value for a header to be removed.`);
      }
    });
  }
};

const NOTIFICATION_OPTION_KEYS = [
  'appIconMaskUrl', 'buttons', 'contextMessage', 'eventTime', 'iconUrl', 'imageUrl', 'isClickable',
  'items', 'message', 'priority', 'progress', 'requireInteraction', 'silent', 'title', 'type',
];

export function createFakeChrome() {
  let lastError;
  const failures = new Map();
  const calls = [];

  const takeFailure = (path) => {
    const queue = failures.get(path);
    if (!queue || queue.length === 0) return undefined;
    return queue.shift();
  };

  const invokeCallback = (callback, args, errorMessage) => {
    lastError = errorMessage ? { message: errorMessage } : undefined;
    try {
      callback(...args);
    } finally {
      lastError = undefined;
    }
  };

  // Runs `compute` asynchronously and delivers the result through the callback
  // (with runtime.lastError on failure) or through the returned Promise.
  const settle = (path, args, compute) => {
    const callback = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : undefined;
    calls.push({ path, args: args.filter((arg) => typeof arg !== 'function').map(snapshot) });
    const failure = takeFailure(path);
    const outcome = failure !== undefined
      ? Promise.reject(new Error(failure))
      : Promise.resolve().then(compute);
    if (!callback) return forCaller(outcome);
    outcome.then(
      (value) => invokeCallback(callback, value === undefined ? [] : [value], undefined),
      (error) => invokeCallback(callback, [], error.message),
    );
    return undefined;
  };

  // ---------------------------------------------------------------- storage
  const createStorageArea = (areaName, onChanged) => {
    const data = new Map();
    const notify = (changes) => {
      if (Object.keys(changes).length > 0) onChanged.dispatch(changes, areaName);
    };
    const area = {
      get: vi.fn((...args) => settle(`storage.${areaName}.get`, args, () => {
        const keys = typeof args[0] === 'function' ? undefined : args[0];
        const result = {};
        if (keys === undefined || keys === null) {
          data.forEach((value, key) => { result[key] = clone(value); });
          return result;
        }
        if (typeof keys === 'string' || Array.isArray(keys)) {
          [].concat(keys).forEach((key) => {
            if (data.has(key)) result[key] = clone(data.get(key));
          });
          return result;
        }
        Object.keys(keys).forEach((key) => {
          if (data.has(key)) {
            result[key] = clone(data.get(key));
          } else {
            const fallback = toStorageValue(keys[key]);
            if (fallback !== OMIT) result[key] = fallback;
          }
        });
        return result;
      })),
      set: vi.fn((...args) => settle(`storage.${areaName}.set`, args, () => {
        const items = args[0] || {};
        const changes = {};
        Object.keys(items).forEach((key) => {
          const value = toStorageValue(items[key]);
          if (value === OMIT) return;
          changes[key] = { oldValue: clone(data.get(key)), newValue: clone(value) };
          data.set(key, clone(value));
        });
        notify(changes);
      })),
      remove: vi.fn((...args) => settle(`storage.${areaName}.remove`, args, () => {
        const changes = {};
        [].concat(args[0]).forEach((key) => {
          if (data.has(key)) {
            changes[key] = { oldValue: clone(data.get(key)) };
            data.delete(key);
          }
        });
        notify(changes);
      })),
      clear: vi.fn((...args) => settle(`storage.${areaName}.clear`, args, () => {
        const changes = {};
        data.forEach((value, key) => { changes[key] = { oldValue: clone(value) }; });
        data.clear();
        notify(changes);
      })),
    };
    const controls = {
      dump: () => Object.fromEntries([...data.entries()].map(([key, value]) => [key, clone(value)])),
      seed: (items) => {
        Object.keys(items).forEach((key) => {
          const value = toStorageValue(items[key]);
          if (value !== OMIT) data.set(key, clone(value));
        });
      },
      clear: () => data.clear(),
    };
    return { area, controls };
  };

  const storageOnChanged = createEvent('storage.onChanged');
  const localStorage = createStorageArea('local', storageOnChanged);
  const sessionStorage = createStorageArea('session', storageOnChanged);

  // ---------------------------------------------------------------- runtime
  let manifest = {
    manifest_version: 3,
    name: 'Nuxeo Dev Tools',
    version: '0.0.0',
    version_name: '0.0.0-dev',
  };
  let sender = {
    id: EXTENSION_ID,
    url: `chrome-extension://${EXTENSION_ID}/popup/index.html`,
    origin: `chrome-extension://${EXTENSION_ID}`,
  };
  const onMessage = createEvent('runtime.onMessage');
  // Requests whose listener returned true and that are not answered yet.
  const openChannels = new Set();

  // When no listener answers and none keeps the channel open, the Promise form
  // resolves undefined, while a callback gets runtime.lastError 'The message port
  // closed before a response was received.' (Chrome since 2022, crbug 1304272).
  const deliverMessage = (message, viaCallback) => {
    const listeners = onMessage.listeners();
    if (listeners.length === 0) {
      return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
    }
    return new Promise((resolve, reject) => {
      let responded = false;
      let keepOpen = false;
      const channel = {
        close: () => {
          if (responded) return;
          responded = true;
          reject(new Error('A listener indicated an asynchronous response by returning true, '
            + 'but the message channel closed before a response was received'));
        },
      };
      const sendResponse = (response) => {
        if (responded) return;
        responded = true;
        openChannels.delete(channel);
        try {
          resolve(jsonClone(response));
        } catch (error) {
          reject(error);
        }
      };
      listeners.forEach((listener) => {
        if (listener(jsonClone(message), clone(sender), sendResponse) === true) keepOpen = true;
      });
      if (!responded && !keepOpen) {
        responded = true;
        if (viaCallback) reject(new Error('The message port closed before a response was received.'));
        else resolve(undefined);
      } else if (!responded) {
        openChannels.add(channel);
      }
    });
  };

  const runtime = {
    id: EXTENSION_ID,
    getURL: vi.fn((path = '') => `chrome-extension://${EXTENSION_ID}/${String(path).replace(/^\//, '')}`),
    getManifest: vi.fn(() => clone(manifest)),
    reload: vi.fn(),
    onMessage,
    onInstalled: createEvent('runtime.onInstalled'),
    onStartup: createEvent('runtime.onStartup'),
    sendMessage: vi.fn((...args) => {
      const plain = args.filter((arg) => typeof arg !== 'function');
      const message = typeof plain[0] === 'string' && plain.length > 1 ? plain[1] : plain[0];
      // Chrome rejects a message it cannot serialize when the call is made.
      JSON.stringify(message);
      const viaCallback = typeof args[args.length - 1] === 'function';
      return settle('runtime.sendMessage', args, () => deliverMessage(message, viaCallback));
    }),
  };
  Object.defineProperty(runtime, 'lastError', { get: () => lastError, enumerable: true });

  // ------------------------------------------------------------------- tabs
  let tabs = [];
  let nextTabId = 100;
  const closedTabIds = new Set();
  const tabById = (tabId) => {
    const tab = tabs.find((candidate) => candidate.id === tabId);
    if (!tab) throw new Error(`No tab with id: ${tabId}.`);
    return tab;
  };
  // chrome.action accepts any tab id the test never added, but not a closed tab.
  const checkNotClosed = (tabId) => {
    if (closedTabIds.has(tabId)) throw new Error(`No tab with id: ${tabId}.`);
  };
  // A worker has no window of its own: its current window is the last focused one.
  const QUERY_KEY_OF = { lastFocusedWindow: 'currentWindow' };
  // Chrome resolves a relative url against the calling script, the worker, at the extension root.
  const absoluteUrlOf = (url) => (url === undefined || /^[a-z][a-z0-9+.-]*:/i.test(url)
    ? url
    : `chrome-extension://${EXTENSION_ID}/${String(url).replace(/^\//, '')}`);
  const reloads = [];
  const tabsApi = {
    query: vi.fn((...args) => settle('tabs.query', args, () => {
      const queryInfo = args[0] || {};
      return tabs
        .filter((tab) => Object.keys(queryInfo).every((key) => tab[QUERY_KEY_OF[key] || key] === queryInfo[key]))
        .map(clone);
    })),
    get: vi.fn((...args) => settle('tabs.get', args, () => clone(tabById(args[0])))),
    create: vi.fn((...args) => settle('tabs.create', args, () => {
      const properties = args[0] || {};
      const tab = {
        id: nextTabId,
        windowId: 1,
        active: properties.active !== undefined ? properties.active : properties.selected !== false,
        currentWindow: true,
        ...properties,
        url: absoluteUrlOf(properties.url),
      };
      if (tab.url === undefined) delete tab.url;
      nextTabId += 1;
      tabs.push(tab);
      return clone(tab);
    })),
    update: vi.fn((...args) => settle('tabs.update', args, () => {
      const [tabId, properties] = typeof args[0] === 'number' ? args : [undefined, args[0]];
      const tab = tabId === undefined ? tabs.find((candidate) => candidate.active) : tabById(tabId);
      if (!tab) throw new Error('No active tab.');
      Object.assign(tab, properties);
      return clone(tab);
    })),
    reload: vi.fn((...args) => settle('tabs.reload', args, () => {
      const [tabId, properties] = typeof args[0] === 'number' ? args : [undefined, args[0]];
      if (tabId !== undefined) tabById(tabId);
      reloads.push({ tabId, properties: clone(properties) });
    })),
    onRemoved: createEvent('tabs.onRemoved'),
  };

  // ----------------------------------------------------------------- action
  const actionState = new Map();
  const stateOf = (tabId) => {
    if (!actionState.has(tabId)) actionState.set(tabId, { enabled: true, badgeText: '', badgeBackgroundColor: undefined });
    return actionState.get(tabId);
  };
  const action = {
    enable: vi.fn((...args) => settle('action.enable', args, () => {
      checkNotClosed(args[0]);
      stateOf(args[0]).enabled = true;
    })),
    disable: vi.fn((...args) => settle('action.disable', args, () => {
      checkNotClosed(args[0]);
      stateOf(args[0]).enabled = false;
    })),
    setBadgeText: vi.fn((...args) => settle('action.setBadgeText', args, () => {
      checkNotClosed(args[0].tabId);
      stateOf(args[0].tabId).badgeText = args[0].text;
    })),
    setBadgeBackgroundColor: vi.fn((...args) => settle('action.setBadgeBackgroundColor', args, () => {
      checkNotClosed(args[0].tabId);
      stateOf(args[0].tabId).badgeBackgroundColor = colorArrayOf(args[0].color);
    })),
  };

  // ---------------------------------------------------------- notifications
  const notificationsShown = new Map();
  let nextNotificationId = 1;
  const notifications = {
    create: vi.fn((...args) => {
      const plain = args.filter((arg) => typeof arg !== 'function');
      const [notificationId, options] = typeof plain[0] === 'string' || plain[0] === undefined
        ? [plain[0], plain[1]]
        : [undefined, plain[0]];
      // Chrome validates argument types when the call is made.
      if (options === null || typeof options !== 'object') {
        throw new TypeError('Error in invocation of notifications.create: options must be an object.');
      }
      const unexpected = Object.keys(options).find((key) => !NOTIFICATION_OPTION_KEYS.includes(key));
      if (unexpected) {
        throw new TypeError(`Error in invocation of notifications.create: Unexpected property: '${unexpected}'.`);
      }
      return settle('notifications.create', args, () => {
        if (!options.type || !options.iconUrl || !options.title || !options.message) {
          throw new Error('Some of the required properties are missing: type, iconUrl, title and message.');
        }
        if (options.type === 'list' && !Array.isArray(options.items)) {
          throw new Error('List items provided for notification type != list');
        }
        const id = notificationId || `generated-${nextNotificationId}`;
        nextNotificationId += 1;
        notificationsShown.set(id, clone(options));
        return id;
      });
    }),
    clear: vi.fn((...args) => settle('notifications.clear', args, () => notificationsShown.delete(args[0]))),
    getAll: vi.fn((...args) => settle('notifications.getAll', args, () => Object.fromEntries(
      [...notificationsShown.keys()].map((id) => [id, true]),
    ))),
    onClicked: createEvent('notifications.onClicked'),
    onClosed: createEvent('notifications.onClosed'),
    onButtonClicked: createEvent('notifications.onButtonClicked'),
  };

  // ---------------------------------------------------------------- cookies
  let cookieJar = [];
  const hostOf = (cookie) => cookie.domain.replace(/^\./, '');
  // The URL Chrome checks host permissions against for a cookie.
  const permissionUrlOf = (cookie) => `${cookie.secure ? 'https' : 'http'}://${hostOf(cookie)}/`;
  const COOKIEABLE_SCHEMES = ['http:', 'https:', 'ws:', 'wss:'];
  // Chrome sends Secure cookies over https and wss, and to localhost, which it trusts.
  const isTrustworthy = (url) => ['https:', 'wss:'].includes(url.protocol) || url.hostname === 'localhost'
    || url.hostname.endsWith('.localhost') || /^127\./.test(url.hostname) || url.hostname === '[::1]';
  // The cookies Chrome would send to `url`: host, path on a '/' boundary, Secure, cookieable scheme.
  const matchesUrl = (cookie, url) => {
    if (!COOKIEABLE_SCHEMES.includes(url.protocol)) return false;
    const host = url.hostname;
    const domainMatch = cookie.hostOnly === false || cookie.domain.startsWith('.')
      ? host === hostOf(cookie) || host.endsWith(`.${hostOf(cookie)}`)
      : host === cookie.domain;
    const cookiePath = cookie.path || '/';
    const pathMatch = url.pathname === cookiePath || (url.pathname.startsWith(cookiePath)
      && (cookiePath.endsWith('/') || url.pathname[cookiePath.length] === '/'));
    return domainMatch && pathMatch && (!cookie.secure || isTrustworthy(url));
  };
  const cookies = {
    getAll: vi.fn((...args) => settle('cookies.getAll', args, () => {
      const details = args[0] || {};
      let url;
      // Unlike get, set and remove, getAll does not check the url against the host
      // permissions: it leaves out each cookie whose host the extension may not access.
      if (details.url !== undefined) {
        try {
          url = new URL(details.url);
        } catch {
          throw new Error(`Invalid url: "${details.url}".`);
        }
      }
      return cookieJar
        .filter((cookie) => originGranted(`${permissionUrlOf(cookie)}*`))
        .filter((cookie) => {
          if (!details.domain) return true;
          const domain = hostOf(cookie);
          return domain === details.domain || domain.endsWith(`.${details.domain}`);
        })
        .filter((cookie) => !url || matchesUrl(cookie, url))
        .filter((cookie) => !details.name || cookie.name === details.name)
        .map(clone);
    })),
  };

  // ------------------------------------------------------------ permissions
  // Chrome grants the permissions and host_permissions of the manifest at install.
  let grantedOrigins = [...manifestChrome.host_permissions];
  let grantedPermissions = [...manifestChrome.permissions];
  let requestAnswer = false;
  const originGranted = (origin) => {
    const requested = parseMatchPattern(origin);
    return grantedOrigins.some((pattern) => covers(parseMatchPattern(pattern), requested));
  };
  const permissionsGranted = (request = {}) => (request.origins || []).every(originGranted)
    && (request.permissions || []).every((permission) => grantedPermissions.includes(permission));
  // An extension can only ever hold what its manifest declares, as required or optional.
  const NOT_DECLARED = 'Only permissions specified in the manifest may be requested.';
  const coveredBy = (patterns, origin) => patterns
    .some((pattern) => covers(parseMatchPattern(pattern), parseMatchPattern(origin)));
  const declaredOrigins = [...manifestChrome.host_permissions, ...(manifestChrome.optional_host_permissions || [])];
  const declaredPermissions = [...manifestChrome.permissions, ...(manifestChrome.optional_permissions || [])];
  // Chrome also counts the hosts the content scripts match as required (scriptable hosts).
  const scriptableOrigins = (manifestChrome.content_scripts || []).flatMap((script) => script.matches || []);
  const declared = ({ origins = [], permissions: names = [] } = {}) => origins
    .every((origin) => coveredBy(declaredOrigins, origin))
    && names.every((name) => declaredPermissions.includes(name));
  const permissions = {
    contains: vi.fn((...args) => settle('permissions.contains', args, () => permissionsGranted(args[0]))),
    request: vi.fn((...args) => settle('permissions.request', args, () => {
      // Unlike Chrome, which treats an origin that only the content scripts match as
      // already granted (to scripts, without host access), the fake refuses it, so
      // that removing an optional host permission from the manifest stays visible.
      if (!declared(args[0])) throw new Error(NOT_DECLARED);
      if (permissionsGranted(args[0])) return true;
      if (requestAnswer) {
        grantedOrigins = [...new Set([...grantedOrigins, ...(args[0].origins || [])])];
        grantedPermissions = [...new Set([...grantedPermissions, ...(args[0].permissions || [])])];
      }
      return requestAnswer;
    })),
    remove: vi.fn((...args) => settle('permissions.remove', args, () => {
      const request = args[0] || {};
      const overlaps = (a, b) => covers(parseMatchPattern(a), parseMatchPattern(b))
        || covers(parseMatchPattern(b), parseMatchPattern(a));
      const listed = (origin) => coveredBy(declaredOrigins, origin) || coveredBy(scriptableOrigins, origin);
      if (!(request.origins || []).every(listed)
        || !(request.permissions || []).every((name) => declaredPermissions.includes(name))) {
        throw new Error(NOT_DECLARED);
      }
      const requiredPermission = (permission) => manifestChrome.permissions.includes(permission);
      const requiredOrigin = (origin) => manifestChrome.host_permissions.some((required) => overlaps(required, origin))
        || coveredBy(scriptableOrigins, origin);
      if ((request.permissions || []).some(requiredPermission) || (request.origins || []).some(requiredOrigin)) {
        throw new Error('You cannot remove required permissions.');
      }
      grantedOrigins = grantedOrigins.filter((origin) => !(request.origins || []).includes(origin));
      grantedPermissions = grantedPermissions.filter((permission) => !(request.permissions || []).includes(permission));
      return true;
    })),
  };

  // ---------------------------------------------------- declarativeNetRequest
  let sessionRules = new Map();
  const declarativeNetRequest = {
    updateSessionRules: vi.fn((...args) => settle('declarativeNetRequest.updateSessionRules', args, () => {
      const { addRules = [], removeRuleIds = [] } = args[0] || {};
      const next = new Map(sessionRules);
      removeRuleIds.forEach((id) => next.delete(id));
      addRules.forEach((given) => {
        const rule = jsonClone(given);
        if (!Number.isInteger(rule.id) || rule.id < 1) {
          throw new Error(`Rule with id ${rule.id} does not have a valid ID.`);
        }
        if (next.has(rule.id)) {
          throw new Error(`Rule with id ${rule.id} does not have a unique ID.`);
        }
        validateRule(rule);
        next.set(rule.id, rule);
      });
      sessionRules = next;
    })),
    getSessionRules: vi.fn((...args) => settle('declarativeNetRequest.getSessionRules', args, () => [...sessionRules.values()].map(clone))),
    onRuleMatchedDebug: createEvent('declarativeNetRequest.onRuleMatchedDebug'),
  };

  // ---------------------------------------------------------------- omnibox
  const omnibox = {
    setDefaultSuggestion: vi.fn(),
    onInputEntered: createEvent('omnibox.onInputEntered'),
    onInputChanged: createEvent('omnibox.onInputChanged'),
    onInputStarted: createEvent('omnibox.onInputStarted'),
    onInputCancelled: createEvent('omnibox.onInputCancelled'),
  };

  const chrome = {
    runtime,
    storage: { local: localStorage.area, session: sessionStorage.area, onChanged: storageOnChanged },
    tabs: tabsApi,
    action,
    notifications,
    cookies,
    permissions,
    declarativeNetRequest,
    omnibox,
  };

  const controller = {
    /** Makes the next call(s) to `path` (e.g. 'storage.local.set') fail with `message`. */
    failNext(path, message = `${path} failed`, times = 1) {
      const queue = failures.get(path) || [];
      for (let i = 0; i < times; i += 1) queue.push(message);
      failures.set(path, queue);
    },
    /** Every asynchronous call made so far, as { path, args }. */
    calls: (path) => (path ? calls.filter((call) => call.path === path) : calls.slice()),
    storage: { local: localStorage.controls, session: sessionStorage.controls },
    runtime: {
      setManifest: (value) => { manifest = { ...manifest, ...value }; },
      setSender: (value) => { sender = { ...sender, ...value }; },
      /**
       * Closes the channels that listeners kept open (by returning true) without
       * answering, as Chrome does when the receiving side goes away: each pending
       * sendMessage rejects. Returns how many were closed.
       */
      closeOpenChannels: () => {
        const open = [...openChannels];
        openChannels.clear();
        open.forEach((channel) => channel.close());
        return open.length;
      },
    },
    tabs: {
      set: (list) => {
        tabs = list.map((tab) => ({
          windowId: 1, currentWindow: true, active: false, ...tab
        }));
      },
      /** Replaces the tabs with one active tab in the current window. */
      setActive: (tab) => {
        tabs = [{
          id: 1, windowId: 1, currentWindow: true, active: true, ...tab
        }];
      },
      list: () => tabs.map(clone),
      reloads: () => reloads.map(clone),
      /**
       * Closes a tab, as the user does: it leaves the tab list, tabs.onRemoved
       * fires, and later chrome.tabs and chrome.action calls for its id fail with
       * 'No tab with id: <id>.'.
       */
      close: (tabId) => {
        const tab = tabs.find((candidate) => candidate.id === tabId);
        tabs = tabs.filter((candidate) => candidate.id !== tabId);
        closedTabIds.add(tabId);
        tabsApi.onRemoved.dispatch(tabId, { windowId: tab ? tab.windowId : 1, isWindowClosing: false });
      },
    },
    action: { stateOf: (tabId) => clone(stateOf(tabId)) },
    notifications: {
      shown: () => Object.fromEntries([...notificationsShown.entries()].map(([id, options]) => [id, clone(options)])),
      click: (id) => notifications.onClicked.dispatch(id),
    },
    cookies: { set: (list) => { cookieJar = list.map(clone); } },
    permissions: {
      /**
       * Grants permissions, as a user accepting a request does. Like Chrome, it
       * grants only what the manifest declares, and throws for anything else.
       */
      grant: ({ origins = [], permissions: names = [] } = {}) => {
        if (!declared({ origins, permissions: names })) {
          throw new Error(`chrome.__fake.permissions.grant(): the manifest does not declare all of ${JSON.stringify({ origins, permissions: names })}, so Chrome cannot grant it.`);
        }
        grantedOrigins = [...new Set([...grantedOrigins, ...origins])];
        grantedPermissions = [...new Set([...grantedPermissions, ...names])];
      },
      /**
       * Withdraws grants, as a user does by restricting the site access of the
       * extension. Origins are removed as given (the patterns granted, e.g.
       * 'https://connect.nuxeo.com/*'); with no argument everything is withdrawn.
       */
      revoke: (grants) => {
        const { origins = [], permissions: names = [] } = grants || {};
        grantedOrigins = grants ? grantedOrigins.filter((origin) => !origins.includes(origin)) : [];
        grantedPermissions = grants ? grantedPermissions.filter((name) => !names.includes(name)) : [];
      },
      /** The granted origin patterns and permissions. */
      granted: () => ({ origins: grantedOrigins.slice(), permissions: grantedPermissions.slice() }),
      answerRequestsWith: (value) => { requestAnswer = value; },
    },
    declarativeNetRequest: {
      rules: () => [...sessionRules.values()].map(clone),
      seed: (rules) => { sessionRules = new Map(rules.map((rule) => [rule.id, clone(rule)])); },
      removeDebugEvent: () => { delete declarativeNetRequest.onRuleMatchedDebug; },
    },
  };
  Object.defineProperty(chrome, '__fake', { value: controller, enumerable: false });

  return chrome;
}

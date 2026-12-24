// Unit tests for src/main/declarative-net-engine.js: the declarativeNetRequest
// rule classes and the DeclarativeNetEngine that queues and flushes them. Designer
// live preview builds its Cookie, Authorization, Cache-Control and redirect rules
// with these classes, and the service worker resets the engine when it activates.
import {
  describe, expect, it,
} from 'vitest';

import DeclarativeNetComponents from '../../../src/main/declarative-net-engine';
import {
  activatedWorker, captureUnhandledRejections, createWorker, createWorkerScope, flushPromises,
} from '../support/helpers';

const {
  BasicAuthenticationHeaderRule, CacheControlHeaderRule, CookieHeaderRule, RedirectRule,
} = DeclarativeNetComponents;

// A Studio resource as designer live preview handles it: served by Connect, and
// redirected to from the Nuxeo server (live preview inserts '/' after '/ui').
const RESOURCE_PATH = '/nuxeo/site/studio/v2/project/my-project/workspace/ws.resources/nuxeo.war/ui/i18n/messages.json';
const CONNECT_RESOURCE = new URL(`https://connect.nuxeo.com${RESOURCE_PATH}`);
const NUXEO_RESOURCE = new URL('http://localhost:8080/nuxeo/ui//i18n/messages.json');
const NO_CACHE = 'no-cache, no-store, must-revalidate';
// Built like ConnectLocator builds them, btoa('<user>:<token>'); this one ends with '=' padding.
const CREDENTIALS = btoa('jdoe:not-a-real-token-1');
const COOKIE = 'JSESSIONID=0123456789ABCDEF0123456789ABCDEF';

// Rule ids computed once from the keys below (see 'derives the id ...').
const COOKIE_ID = 848267186;
const AUTH_ID = 983567849;
const CACHE_ID = 104676892;
const REDIRECT_ID = 647889880;

const cookieRule = (cookie = COOKIE) => new CookieHeaderRule('connect.nuxeo.com', cookie);
const authRule = () => new BasicAuthenticationHeaderRule(CONNECT_RESOURCE, CREDENTIALS);
const cacheRule = () => new CacheControlHeaderRule(CONNECT_RESOURCE, NO_CACHE);
const redirectRule = () => new RedirectRule(NUXEO_RESOURCE, CONNECT_RESOURCE);

const cookieRuleJson = (value = COOKIE) => ({
  id: COOKIE_ID,
  priority: 1,
  condition: { urlFilter: '*://connect.nuxeo.com/*' },
  action: {
    type: 'modifyHeaders',
    requestHeaders: [{ header: 'Cookie', operation: 'set', value }],
  },
});
const COOKIE_RULE_JSON = cookieRuleJson();
const AUTH_RULE_JSON = {
  id: AUTH_ID,
  priority: 1,
  condition: { urlFilter: `https://connect.nuxeo.com${RESOURCE_PATH}` },
  action: {
    type: 'modifyHeaders',
    requestHeaders: [{ header: 'Authorization', operation: 'set', value: `Basic ${CREDENTIALS}` }],
  },
};
const CACHE_RULE_JSON = {
  id: CACHE_ID,
  priority: 1,
  condition: { urlFilter: `https://connect.nuxeo.com${RESOURCE_PATH}` },
  action: {
    type: 'modifyHeaders',
    requestHeaders: [{ header: 'Cache-Control', operation: 'set', value: NO_CACHE }],
  },
};
const REDIRECT_RULE_JSON = {
  id: REDIRECT_ID,
  priority: 1,
  condition: { urlFilter: 'http://localhost:8080/nuxeo/ui//i18n/messages.json' },
  action: {
    type: 'redirect',
    redirect: {
      transform: {
        scheme: 'https', host: 'connect.nuxeo.com', port: '', path: RESOURCE_PATH,
      },
    },
  },
};

// What pending() resolves when the queue is empty.
const NOTHING_PENDING = { addRules: [], removeRuleIds: [] };

// Session rules in id order: Chrome documents no order for getSessionRules(),
// and nothing reads it.
const byId = (rules) => [...rules].sort((a, b) => a.id - b.id);
const sessionRules = () => byId(chrome.__fake.declarativeNetRequest.rules());

// The tests assert the session rules Chrome ends up with and the rules a flush
// adds, not the rest of the update request. Nothing reads removeRuleIds next to
// added rules, and a fix that also lists the added ids there (Chrome applies
// removals first) installs the same session rules. Removals are checked through
// the session rules, or with arrayContaining, where removing is the behaviour
// under test.
const sessionRuleUpdates = () => chrome.__fake
  .calls('declarativeNetRequest.updateSessionRules')
  .map(({ args }) => args[0]);

// Independent implementation of the documented id: Java's String.hashCode() of
// the rule key, made positive.
const positiveStringHashOf = (key) => {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    // eslint-disable-next-line no-bitwise
    hash = (Math.imul(hash, 31) + key.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
};

// push() files rules under rule.keyOf, which no rule defines (KD-07). Known-defect
// tests aimed at another defect give the rule the key a fix would use, its key(),
// so that they keep failing because of that other defect only.
const keyedByItsKey = (rule) => {
  if (rule.keyOf === undefined) Object.defineProperty(rule, 'keyOf', { value: rule.key() });
  return rule;
};

// Holds chrome.declarativeNetRequest.updateSessionRules calls until the returned
// function is called (the fake answers immediately; Chrome answers asynchronously).
const holdSessionRuleUpdates = () => {
  const update = chrome.declarativeNetRequest.updateSessionRules;
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  chrome.declarativeNetRequest.updateSessionRules = (...args) => released.then(() => update(...args));
  return release;
};

describe('declarative net rules', () => {
  describe('CookieHeaderRule', () => {
    it('sets the Cookie request header on every URL of its domain', () => {
      expect(cookieRule().toJson()).toStrictEqual(COOKIE_RULE_JSON);
    });

    it('targets connect.nuxeo.com when no domain is given', () => {
      const rule = new CookieHeaderRule(undefined, COOKIE);
      expect(rule.key()).toBe('cookieHeader-connect.nuxeo.com');
      expect(rule.toJson()).toStrictEqual(COOKIE_RULE_JSON);
    });

    it('keys the rule by domain, so the id does not depend on the cookie value', () => {
      expect(cookieRule('JSESSIONID=first').toJson().id).toBe(COOKIE_ID);
      expect(cookieRule('JSESSIONID=second').toJson().id).toBe(COOKIE_ID);
      const preprod = new CookieHeaderRule('nos-preprod-connect.nuxeocloud.com', COOKIE).toJson();
      expect(preprod.id).toBe(791518085);
      expect(preprod.condition).toStrictEqual({ urlFilter: '*://nos-preprod-connect.nuxeocloud.com/*' });
    });
  });

  describe('BasicAuthenticationHeaderRule', () => {
    it('sets a Basic Authorization header on its URL', () => {
      expect(authRule().toJson()).toStrictEqual(AUTH_RULE_JSON);
    });

    it('keys the rule by URL, so the id does not depend on the credentials', () => {
      const other = new BasicAuthenticationHeaderRule(CONNECT_RESOURCE, btoa('asmith:another-fake-token'));
      expect(other.toJson().id).toBe(AUTH_ID);
    });
  });

  describe('CacheControlHeaderRule', () => {
    it('sets the Cache-Control request header on its URL', () => {
      expect(cacheRule().toJson()).toStrictEqual(CACHE_RULE_JSON);
    });
  });

  describe('RedirectRule', () => {
    it('redirects its source URL to the scheme, host and path of the target, clearing the port of a default-port target', () => {
      expect(redirectRule().toJson()).toStrictEqual(REDIRECT_RULE_JSON);
    });

    it('keeps the explicit port of the target', () => {
      const rule = new RedirectRule(NUXEO_RESOURCE, new URL(`http://localhost:8090${RESOURCE_PATH}`));
      // transform.host is URL.host, which also carries the port; that case is not pinned here.
      expect(rule.toJson().action.redirect.transform).toMatchObject({
        scheme: 'http', port: '8090', path: RESOURCE_PATH,
      });
    });

    it('keys the rule by source URL, so the id does not depend on the target', () => {
      const rule = new RedirectRule(NUXEO_RESOURCE, new URL(`https://nos-preprod-connect.nuxeocloud.com${RESOURCE_PATH}`));
      expect(rule.toJson().id).toBe(REDIRECT_ID);
    });
  });

  describe('every rule', () => {
    it.each([
      ['CookieHeaderRule', cookieRule, 'cookieHeader-connect.nuxeo.com', COOKIE_ID],
      ['BasicAuthenticationHeaderRule', authRule, `authHeader-https://connect.nuxeo.com${RESOURCE_PATH}`, AUTH_ID],
      ['CacheControlHeaderRule', cacheRule, `cacheControlHeader-https://connect.nuxeo.com${RESOURCE_PATH}`, CACHE_ID],
      ['RedirectRule', redirectRule, 'redirection-http://localhost:8080/nuxeo/ui//i18n/messages.json', REDIRECT_ID],
      [
        'RedirectRule of a key with a positive hash',
        () => new RedirectRule(new URL('http://localhost:8080/nuxeo/ui//document/nuxeo-document-page.html'), CONNECT_RESOURCE),
        'redirection-http://localhost:8080/nuxeo/ui//document/nuxeo-document-page.html',
        1576097039,
      ],
    ])('%s derives the id from the positive 32-bit string hash of its key()', (name, create, key, id) => {
      const rule = create();
      expect(rule.key()).toBe(key);
      expect(positiveStringHashOf(key)).toBe(id);
      expect(rule.hashCode()).toBe(id);
      expect(rule.toJson().id).toBe(id);
    });

    it.each([
      ['CookieHeaderRule', cookieRule],
      ['BasicAuthenticationHeaderRule', authRule],
      ['CacheControlHeaderRule', cacheRule],
      ['RedirectRule', redirectRule],
    ])('%s uses priority 1 unless toJson() is given another one', (name, create) => {
      const rule = create();
      expect(rule.toJson().priority).toBe(1);
      expect(rule.toJson(5)).toStrictEqual({ ...rule.toJson(), priority: 5 });
    });
  });
});

describe('DeclarativeNetEngine', () => {
  describe('push() and pending()', () => {
    it('has nothing pending at first', async () => {
      await expect(createWorker().declarativeNetEngine.pending()).resolves.toEqual(NOTHING_PENDING);
    });

    it('resolves the pushed rule and queues it without calling Chrome', async () => {
      const engine = createWorker().declarativeNetEngine;
      const rule = cookieRule();
      await expect(engine.push(rule)).resolves.toBe(rule);
      await expect(engine.pending()).resolves.toEqual(expect.objectContaining({ addRules: [COOKIE_RULE_JSON] }));
      expect(chrome.__fake.calls()).toEqual([]);
      expect(sessionRules()).toEqual([]);
    });

    it('lists the pending rules in push order', async () => {
      const engine = createWorker().declarativeNetEngine;
      await engine.push(cookieRule());
      await engine.push(cacheRule());
      await engine.push(redirectRule());
      await engine.push(authRule());
      await expect(engine.pending()).resolves.toEqual(expect.objectContaining({
        addRules: [COOKIE_RULE_JSON, CACHE_RULE_JSON, REDIRECT_RULE_JSON, AUTH_RULE_JSON],
      }));
    });

    // The same defect as 'KD-40: succeeds when retried after the rules could not
    // be installed' in designer-live-preview.test.js, where live preview reaches
    // it; a fix that de-duplicates pending rules by key flips the three KD-40 tests.
    it.fails('KD-40: pushing a rule whose key is already pending replaces it, so flush() succeeds', async () => {
      const engine = createWorker().declarativeNetEngine;
      await engine.push(cookieRule('JSESSIONID=first'));
      await engine.push(cookieRule('JSESSIONID=second'));
      await expect(engine.flush()).resolves.toBeTypeOf('function');
      expect(sessionRules()).toEqual([cookieRuleJson('JSESSIONID=second')]);
    });
  });

  describe('flush()', () => {
    it.each([false, true])('sends the pending rules in one session rule update and clears them (development mode %s)', async (developmentMode) => {
      const engine = createWorker({ developmentMode }).declarativeNetEngine;
      await engine.push(cookieRule());
      await engine.push(cacheRule());
      await engine.push(redirectRule());
      await engine.push(authRule());
      await engine.flush();
      expect(sessionRuleUpdates()).toEqual([expect.objectContaining({
        addRules: [COOKIE_RULE_JSON, CACHE_RULE_JSON, REDIRECT_RULE_JSON, AUTH_RULE_JSON],
      })]);
      expect(sessionRules()).toEqual(byId([COOKIE_RULE_JSON, CACHE_RULE_JSON, REDIRECT_RULE_JSON, AUTH_RULE_JSON]));
      await expect(engine.pending()).resolves.toEqual(NOTHING_PENDING);
    });

    it('resolves an undo function that removes the rules it installed', async () => {
      const engine = createWorker().declarativeNetEngine;
      await engine.push(cookieRule());
      await engine.push(redirectRule());
      const undo = await engine.flush();
      expect(undo).toBeTypeOf('function');
      await undo();
      expect(sessionRules()).toEqual([]);
    });

    it('keeps each undo function to the rules of its own flush', async () => {
      chrome.__fake.declarativeNetRequest.seed([AUTH_RULE_JSON]);
      const engine = createWorker().declarativeNetEngine;
      await engine.push(cookieRule());
      const undoCookie = await engine.flush();
      await engine.push(cacheRule());
      await engine.flush();
      await undoCookie();
      expect(sessionRules()).toEqual(byId([AUTH_RULE_JSON, CACHE_RULE_JSON]));
    });

    it('installs the same rules again once their flush was undone, as when live preview is toggled off and on', async () => {
      const engine = createWorker().declarativeNetEngine;
      await engine.push(cookieRule());
      await engine.push(redirectRule());
      const undo = await engine.flush();
      await undo();
      await engine.push(cookieRule('JSESSIONID=renewed'));
      await engine.push(redirectRule());
      await expect(engine.flush()).resolves.toBeTypeOf('function');
      expect(sessionRules()).toEqual(byId([cookieRuleJson('JSESSIONID=renewed'), REDIRECT_RULE_JSON]));
    });

    it('rejects the undo with the Chrome error when the undo update fails', async () => {
      const engine = createWorker().declarativeNetEngine;
      await engine.push(cookieRule());
      const undo = await engine.flush();
      chrome.__fake.failNext('declarativeNetRequest.updateSessionRules', 'Internal error.');
      await expect(undo()).rejects.toThrow('Internal error.');
      expect(sessionRules()).toEqual([COOKIE_RULE_JSON]);
    });

    it('leaves the installed rules as they are when nothing is pending, and so does its undo', async () => {
      const engine = createWorker().declarativeNetEngine;
      await engine.push(cookieRule());
      await engine.flush();
      const undo = await engine.flush();
      expect(sessionRules()).toEqual([COOKIE_RULE_JSON]);
      expect(undo).toBeTypeOf('function');
      await undo();
      expect(sessionRules()).toEqual([COOKIE_RULE_JSON]);
    });

    // Pins today's retry semantics. A KD-40 fix that drops the queue of a failed
    // flush, instead of de-duplicating it, would change this test on purpose.
    it('rejects with the Chrome error and keeps the pending rules, so a later flush installs them', async () => {
      const engine = createWorker().declarativeNetEngine;
      chrome.__fake.failNext('declarativeNetRequest.updateSessionRules', 'Internal error.');
      await engine.push(cookieRule());
      await expect(engine.flush()).rejects.toThrow('Internal error.');
      expect(sessionRules()).toEqual([]);
      await expect(engine.pending()).resolves.toEqual(expect.objectContaining({ addRules: [COOKIE_RULE_JSON] }));
      await engine.flush();
      expect(sessionRules()).toEqual([COOKIE_RULE_JSON]);
      await expect(engine.pending()).resolves.toEqual(NOTHING_PENDING);
    });

    it.fails('KD-40: rules pushed again after a failed flush are installed by the next flush', async () => {
      const engine = createWorker().declarativeNetEngine;
      chrome.__fake.failNext('declarativeNetRequest.updateSessionRules', 'Internal error.');
      await engine.push(cookieRule());
      await expect(engine.flush()).rejects.toThrow('Internal error.');
      // A caller that retries (designer live preview toggled again) pushes the same rules again.
      await engine.push(cookieRule());
      await expect(engine.flush()).resolves.toBeTypeOf('function');
      expect(sessionRules()).toEqual([COOKIE_RULE_JSON]);
    });

    it.fails('KD-43: a rule pushed while a flush is in flight stays pending for the next flush', async () => {
      const engine = createWorker().declarativeNetEngine;
      const release = holdSessionRuleUpdates();
      await engine.push(cookieRule());
      const flushing = engine.flush();
      await engine.push(cacheRule());
      release();
      await flushing;
      // The update in flight was built before the second push.
      expect(sessionRuleUpdates()).toEqual([expect.objectContaining({ addRules: [COOKIE_RULE_JSON] })]);
      await expect(engine.pending()).resolves.toEqual(expect.objectContaining({ addRules: [CACHE_RULE_JSON] }));
      await engine.flush();
      expect(sessionRules()).toEqual(byId([COOKIE_RULE_JSON, CACHE_RULE_JSON]));
    });
  });

  describe('flushed()', () => {
    it('resolves the session rules as Chrome reports them, including rules it did not install', async () => {
      chrome.__fake.declarativeNetRequest.seed([REDIRECT_RULE_JSON]);
      const engine = createWorker().declarativeNetEngine;
      await engine.push(cookieRule());
      await engine.flush();
      const flushed = await engine.flushed();
      expect(flushed).toEqual(chrome.__fake.declarativeNetRequest.rules());
      expect(byId(flushed)).toEqual(byId([REDIRECT_RULE_JSON, COOKIE_RULE_JSON]));
    });

    it('rejects with the Chrome error when the session rules cannot be read', async () => {
      chrome.__fake.failNext('declarativeNetRequest.getSessionRules', 'Internal error.');
      await expect(createWorker().declarativeNetEngine.flushed()).rejects.toThrow('Internal error.');
    });
  });

  describe('undo()', () => {
    it('applies the given update request to the session rules', async () => {
      chrome.__fake.declarativeNetRequest.seed([COOKIE_RULE_JSON]);
      const engine = createWorker().declarativeNetEngine;
      await engine.undo({ addRules: [CACHE_RULE_JSON], removeRuleIds: [COOKIE_ID] });
      expect(sessionRules()).toEqual([CACHE_RULE_JSON]);
    });

    it('rejects with the Chrome error when the update fails', async () => {
      chrome.__fake.declarativeNetRequest.seed([COOKIE_RULE_JSON]);
      chrome.__fake.failNext('declarativeNetRequest.updateSessionRules', 'Internal error.');
      const engine = createWorker().declarativeNetEngine;
      await expect(engine.undo({ removeRuleIds: [COOKIE_ID] })).rejects.toThrow('Internal error.');
      expect(sessionRules()).toEqual([COOKIE_RULE_JSON]);
    });
  });

  describe('pop()', () => {
    it.fails('KD-08: pop(key) resolves the rule pushed under key and queues its removal', async () => {
      const engine = createWorker().declarativeNetEngine;
      const rule = keyedByItsKey(cookieRule());
      await engine.push(rule);
      await engine.flush();
      let popped;
      // The broken pop() also leaks a TypeError from its logging chain.
      const leaked = await captureUnhandledRejections(async () => {
        popped = await engine.pop(rule.key());
      });
      expect(popped).toBe(rule);
      expect(leaked).toEqual([]);
      await expect(engine.pending()).resolves.toEqual(expect.objectContaining({
        removeRuleIds: expect.arrayContaining([COOKIE_ID]),
      }));
      await engine.flush();
      expect(sessionRules()).toEqual([]);
    });
  });

  describe('clear()', () => {
    it('removes a flushed rule from the session rules and resolves an undo function that restores it', async () => {
      const engine = createWorker().declarativeNetEngine;
      await engine.push(cookieRule());
      await engine.flush();
      const undo = await engine.clear();
      expect(sessionRules()).toEqual([]);
      await undo();
      expect(sessionRules()).toEqual([COOKIE_RULE_JSON]);
    });

    it.fails('KD-07: clear() removes every rule flushed since the last reset, not only the last one pushed', async () => {
      const engine = createWorker().declarativeNetEngine;
      await engine.push(cookieRule());
      await engine.push(cacheRule());
      await engine.flush();
      await engine.clear();
      expect(sessionRules()).toEqual([]);
    });

    it.fails('KD-42: clear() drops the rules still pending, so they are never installed', async () => {
      const engine = createWorker().declarativeNetEngine;
      await engine.push(cookieRule());
      await engine.clear();
      expect(sessionRules()).toEqual([]);
    });
  });

  describe('reset()', () => {
    // ServiceWorker.activate() does not wait for reset() and drops its promise,
    // so reset() must resolve whatever Chrome answers; its value is not read.
    it('removes every session rule, including those of a previous run, and forgets the pending rules', async () => {
      chrome.__fake.declarativeNetRequest.seed([REDIRECT_RULE_JSON, AUTH_RULE_JSON]);
      const engine = createWorker().declarativeNetEngine;
      await engine.push(cookieRule());
      await engine.reset();
      expect(sessionRules()).toEqual([]);
      await expect(engine.pending()).resolves.toEqual(NOTHING_PENDING);
    });

    it('resolves and still forgets the pending rules when Chrome cannot read the session rules', async () => {
      chrome.__fake.declarativeNetRequest.seed([REDIRECT_RULE_JSON]);
      const engine = createWorker().declarativeNetEngine;
      await engine.push(cookieRule());
      chrome.__fake.failNext('declarativeNetRequest.getSessionRules', 'Internal error.');
      await engine.reset();
      expect(sessionRules()).toEqual([REDIRECT_RULE_JSON]);
      await expect(engine.pending()).resolves.toEqual(NOTHING_PENDING);
    });

    it('resolves when Chrome fails to remove the session rules', async () => {
      chrome.__fake.declarativeNetRequest.seed([REDIRECT_RULE_JSON]);
      chrome.__fake.failNext('declarativeNetRequest.updateSessionRules', 'Internal error.');
      const engine = createWorker().declarativeNetEngine;
      await engine.reset();
      expect(sessionRules()).toEqual([REDIRECT_RULE_JSON]);
    });
  });

  describe('setCookieHeader()', () => {
    it('installs the Cookie header rule of the domain and resolves an undo function that removes it', async () => {
      const engine = createWorker().declarativeNetEngine;
      const undo = await engine.setCookieHeader({ domain: 'connect.nuxeo.com', cookie: COOKIE });
      expect(sessionRules()).toEqual([COOKIE_RULE_JSON]);
      await undo();
      expect(sessionRules()).toEqual([]);
    });

    it('targets connect.nuxeo.com when no domain is given', async () => {
      await createWorker().declarativeNetEngine.setCookieHeader({ cookie: COOKIE });
      expect(sessionRules()).toEqual([COOKIE_RULE_JSON]);
    });

    // A generic engine fix of KD-41, removeRuleIds that also lists the ids of the
    // added rules (Chrome applies removals first), also flips 'KD-53: replaces the
    // rules it installed when the project is already enabled' in
    // designer-live-preview.test.js (verified in a copy).
    it.fails('KD-41: setCookieHeader() replaces the installed Cookie header rule of the domain', async () => {
      const engine = createWorker().declarativeNetEngine;
      await engine.setCookieHeader({ domain: 'connect.nuxeo.com', cookie: 'JSESSIONID=first' });
      await engine.setCookieHeader({ domain: 'connect.nuxeo.com', cookie: 'JSESSIONID=second' });
      expect(sessionRules()).toEqual([cookieRuleJson('JSESSIONID=second')]);
    });
  });

  describe('redirectRulesFrom()', () => {
    it('returns an empty list when no rule was pushed', () => {
      expect(createWorker().declarativeNetEngine.redirectRulesFrom('http://localhost:8080/nuxeo/')).toEqual([]);
    });

    it.fails('KD-09: redirectRulesFrom() returns the pushed redirect rules and leaves the other rules out', async () => {
      const engine = createWorker().declarativeNetEngine;
      const redirect = keyedByItsKey(redirectRule());
      await engine.push(redirect);
      await engine.push(keyedByItsKey(cookieRule()));
      // Every key starts with '', so this does not depend on how rules are keyed.
      expect(engine.redirectRulesFrom('')).toEqual([redirect]);
    });
  });

  // The onRuleMatchedDebug listener is a development aid: commit 7b64089 moved it
  // under asDevelopmentMode() on purpose. But asDevelopmentMode() resolves whatever
  // the mode (KD-31, ratified), so production installs the listener too. The
  // passing tests therefore check the listener with a development mode worker only.
  describe('activate()', () => {
    it('registers a listener on onRuleMatchedDebug in development mode', async () => {
      const engine = createWorker({ developmentMode: true }).declarativeNetEngine;
      await engine.activate(createWorkerScope());
      await flushPromises();
      const listeners = chrome.declarativeNetRequest.onRuleMatchedDebug.listeners();
      expect(listeners).toHaveLength(1);
      expect(() => listeners[0]({
        request: { url: 'http://localhost:8080/nuxeo/ui//i18n/messages.json' },
        rule: { ruleId: REDIRECT_ID, rulesetId: '_session' },
      })).not.toThrow();
    });

    it.fails('KD-31: installs no onRuleMatchedDebug listener while development mode is off', async () => {
      const engine = createWorker({ developmentMode: false }).declarativeNetEngine;
      await engine.activate(createWorkerScope());
      await flushPromises();
      expect(chrome.declarativeNetRequest.onRuleMatchedDebug.listeners()).toEqual([]);
    });

    // Holds today and once KD-31 is fixed. Activation must not leak a TypeError:
    // Vitest fails the run on unhandled rejections, and activate() drops the
    // chain that would throw (KD-39), so no assertion could see it.
    it.each([false, true])('activates without a listener when onRuleMatchedDebug is unavailable, as in a packed build (development mode %s)', async (developmentMode) => {
      chrome.__fake.declarativeNetRequest.removeDebugEvent();
      const engine = createWorker({ developmentMode }).declarativeNetEngine;
      await engine.activate(createWorkerScope());
      await flushPromises();
      await engine.setCookieHeader({ domain: 'connect.nuxeo.com', cookie: COOKIE });
      expect(sessionRules()).toEqual([COOKIE_RULE_JSON]);
    });

    // In development mode, so that the listener exists whether or not KD-31 is fixed.
    it.fails('KD-39: activate() resolves a clean-up function that removes the onRuleMatchedDebug listener', async () => {
      const engine = createWorker({ developmentMode: true }).declarativeNetEngine;
      const cleanup = await engine.activate(createWorkerScope());
      await flushPromises();
      expect(chrome.declarativeNetRequest.onRuleMatchedDebug.listeners()).toHaveLength(1);
      expect(cleanup).toBeTypeOf('function');
      await cleanup();
      expect(chrome.declarativeNetRequest.onRuleMatchedDebug.listeners()).toEqual([]);
    });
  });

  describe('service worker activation', () => {
    // In development mode: in production the debug listener is a defect (KD-31).
    it('removes the session rules left by a previous run and, in development mode, registers the debug listener', async () => {
      chrome.__fake.declarativeNetRequest.seed([REDIRECT_RULE_JSON, COOKIE_RULE_JSON]);
      await activatedWorker({ developmentMode: true });
      expect(sessionRules()).toEqual([]);
      expect(chrome.declarativeNetRequest.onRuleMatchedDebug.listeners()).toHaveLength(1);
    });

    it('lets the rules of a previous run be installed again once the worker is active', async () => {
      // Session rules outlive a service worker restart; without the reset Chrome would reject their ids.
      chrome.__fake.declarativeNetRequest.seed([COOKIE_RULE_JSON, REDIRECT_RULE_JSON]);
      const { worker } = await activatedWorker();
      await worker.declarativeNetEngine.push(cookieRule('JSESSIONID=renewed'));
      await worker.declarativeNetEngine.push(redirectRule());
      await worker.declarativeNetEngine.flush();
      expect(sessionRules()).toEqual(byId([cookieRuleJson('JSESSIONID=renewed'), REDIRECT_RULE_JSON]));
    });
  });
});

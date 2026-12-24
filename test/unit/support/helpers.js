/*
 * Shared helpers for unit tests. Prefer these to local copies, so that a change
 * of the worker or of the bridge protocol means editing one place.
 */
import { expect, vi } from 'vitest';

import ServiceWorker from '../../../src/main/service-worker';
import ServiceWorkerBridge from '../../../src/service-worker-bridge';
import { nuxeoServer } from './fake-nuxeo';

/**
 * The components componentInventory.list answers, in creation order: the popup
 * builds one bridge proxy per name. RuntimeBuildInfo creates developmentMode
 * while it is constructed, so developmentMode comes before buildInfo.
 */
export const COMPONENT_NAMES = Object.freeze([
  'developmentMode',
  'buildInfo',
  'browserStore',
  'cookieManager',
  'componentInventory',
  'connectLocator',
  'declarativeNetEngine',
  'designerLivePreview',
  'desktopNotifier',
  'documentBrowser',
  'jsonHighlighter',
  'repositoryIndexer',
  'serverConnector',
  'studioHotReloader',
  'tabNavigationHandler',
]);

/** The Nuxeo server tab that connectWorker() uses unless told otherwise, and its server. */
export const SERVER_TAB = Object.freeze({ id: 7, url: 'http://localhost:8080/nuxeo/ui/#!/home' });
export const SERVER_URL = 'http://localhost:8080/nuxeo';

/**
 * Configures the fake server like a typical development server registered to
 * a Studio project, as the Groovy scripts would report it. Returns the values,
 * so tests can assert against them.
 */
export function useRealisticServer({
  installedAddons = ['nuxeo-web-ui', 'nuxeo-api-playground'],
  connectRegistration = {
    nx: 'cap-2023.10',
    clid: { CLID: '0123456789abcdef--fedcba9876543210' },
    connectUrl: 'https://connect.nuxeo.com/nuxeo/site/',
    connectSubscription: { contractStatus: 'active', errorMessage: null },
    developmentMode: true,
    match: true,
    package: { name: 'my-project-0.0.0-SNAPSHOT', studioDistrib: ['cap-2023.10'], deps: [] },
  },
} = {}) {
  nuxeoServer.scripts['installed-addons'] = () => installedAddons;
  nuxeoServer.scripts['connect-registration'] = () => connectRegistration;
  return { installedAddons, connectRegistration };
}

// Captured at load time, so fake timers installed later by a test do not affect it.
const realSetImmediate = globalThis.setImmediate;
const realSetTimeout = globalThis.setTimeout;

/** Waits until pending promise callbacks (and queued macrotasks) have run. */
export async function flushPromises(rounds = 3) {
  for (let i = 0; i < rounds; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { realSetImmediate(resolve); });
  }
}

/**
 * Creates the real service worker object graph, the same way main-chrome.js does.
 * No chrome API is called while constructing it.
 */
export function createWorker({
  developmentMode = false,
  buildTime = '1700000000000',
  buildVersion = '1.2.3',
  browserVendor = 'chrome',
} = {}) {
  return new ServiceWorker(developmentMode, buildTime, buildVersion, browserVendor);
}

/** A stand-in for the service worker global scope (`self`) passed to activate(). */
export function createWorkerScope() {
  return { addEventListener: vi.fn(), removeEventListener: vi.fn() };
}

/** Creates and activates a worker, as main-chrome.js does, so that runtime messages reach it. */
export async function activatedWorker(options) {
  const worker = createWorker(options);
  const scope = createWorkerScope();
  await worker.activate(scope);
  await flushPromises();
  return { worker, scope };
}

/**
 * Connects the worker's ServerConnector to the fake Nuxeo server, through the
 * same path the popup uses: the active tab's URL is detected as a Nuxeo server.
 * Returns the connected nuxeo client fake.
 */
export async function connectWorker(worker, {
  tab = SERVER_TAB,
  options,
} = {}) {
  chrome.__fake.tabs.setActive({ ...tab });
  const nuxeo = await worker.serverConnector.asNuxeo(options);
  await flushPromises();
  return nuxeo;
}

/**
 * A worker connected, as the popup leaves it, to the fake server configured by
 * useRealisticServer(server), through the server tab `tab` (SERVER_TAB).
 */
export async function connectedWorker({
  developmentMode = false, server, tab, options,
} = {}) {
  useRealisticServer(server);
  const worker = createWorker({ developmentMode });
  await connectWorker(worker, { tab, options });
  return worker;
}

/**
 * Opens a UI page the way popup/index.js does: activates `worker` (unless
 * `activate` is false), gives the page a `window` global (Node has none) and
 * bootstraps a ServiceWorkerBridge, so that every request and answer goes
 * through the JSON-serializing runtime messaging. Resolves the bridge; with
 * development mode on, bootstrap() also exposes it as window.nuxeoWebExtension.
 * Rejects at once, instead of waiting for the test timeout, when the bootstrap
 * is not answered (for example when the worker is not activated).
 */
export async function openBridge(worker, {
  name = 'popup', entrypoint = () => undefined, activate = true,
} = {}) {
  if (activate) {
    await worker.activate(createWorkerScope());
    await flushPromises();
  }
  vi.stubGlobal('window', {});
  const bridge = await answerOf(new ServiceWorkerBridge().bootstrap({ name, entrypoint }), 200);
  if (bridge === NO_ANSWER) {
    throw new Error('openBridge(): the ServiceWorkerBridge bootstrap was not answered. Is the worker activated?');
  }
  return bridge;
}

/** A request as ServiceWorkerBridge sends it for bridge.<component>.<action>(...params). */
export const requestOf = (component, action, params = []) => ({
  extension: 'nuxeo-web-extension', component, action, params,
});

/** The message of a chrome.runtime.sendMessage call, whether or not an extension id is passed first. */
export const messageOf = (args) => (typeof args[0] === 'string' && args.length > 1 ? args[1] : args[0]);

/** What answerOf() and sendToWorker() resolve when nobody answers. */
export const NO_ANSWER = 'no answer';

/**
 * Settles like `pending`, or resolves NO_ANSWER once `rounds` turns of the real
 * event loop ran without it settling. The fake delivers messages in microtasks,
 * so a request not answered by then never will be (Chrome would close the port
 * much later).
 */
export const answerOf = (pending, rounds = 50) => Promise.race([
  pending,
  flushPromises(rounds).then(() => NO_ANSWER),
]);

/**
 * Sends what ServiceWorkerBridge sends for bridge.<component>.<action>(...params)
 * to an activated worker; resolves NO_ANSWER instead of hanging.
 */
export const sendToWorker = (component, action, params = []) => answerOf(
  chrome.runtime.sendMessage(requestOf(component, action, params)),
);

/**
 * How `promise` settles, like one entry of Promise.allSettled():
 * { status: 'fulfilled', value } or { status: 'rejected', reason }.
 */
export const settled = (promise) => promise.then(
  (value) => ({ status: 'fulfilled', value }),
  (reason) => ({ status: 'rejected', reason }),
);

/**
 * How `promise` settled after `rounds` turns of the real event loop, as settled()
 * reports it, or { status: 'pending' }. Never leaves a rejection unhandled.
 */
export const outcomeOf = (promise, rounds = 10) => Promise.race([
  settled(promise),
  flushPromises(rounds).then(() => ({ status: 'pending' })),
]);

/**
 * Records how `promise` settles in the returned object ({ status: 'pending' }
 * until then), which a test can read while fake timers hold the promise back.
 * Never leaves a rejection unhandled.
 */
export function track(promise) {
  const outcome = { status: 'pending' };
  settled(promise).then((result) => Object.assign(outcome, result));
  return outcome;
}

/**
 * Matches the answer the worker sends for a failed request, { error: { ... } },
 * checking only the given fields, e.g. { message } or { message, notification }.
 * The stack that error answers carry today is deliberately not matched: no UI
 * page reads it, and a fix that stops sending it (as a CodeQL stack trace
 * exposure fix would) must not fail tests. One test in service-worker.test.js
 * documents the stack.
 */
export const errorResponse = (fields = {}) => ({ error: expect.objectContaining(fields) });

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Matches the message an unavailable component proxy rejects with, today
 * '<Class>.<member> unavailale' (sic), by its '<Class>.<member> ' prefix only:
 * nothing reads the wording, and its typo may be fixed. One test in
 * service-worker-component.test.js pins the current wording.
 */
export const unavailableMessage = (member) => expect.stringMatching(new RegExp(`^${escapeRegExp(member)} `));

/** Matches the Error an unavailable component proxy rejects with (see unavailableMessage()). */
export const unavailableError = (member) => expect.objectContaining({ message: unavailableMessage(member) });

/**
 * A fetch Response. An object body is sent as JSON; a string or null body as it
 * is. A null or empty `contentType` gives a response without Content-Type (the
 * Response constructor would otherwise add text/plain for a string body).
 * `url` sets Response.url, which a real response has (a constructed one has '').
 */
export function jsonResponse(body, { status = 200, contentType = 'application/json', url } = {}) {
  const content = typeof body === 'string' || body === null ? body : JSON.stringify(body);
  const headers = contentType ? { 'content-type': contentType } : {};
  const response = new Response(content, { status, headers });
  if (!contentType) response.headers.delete('content-type');
  if (url) Object.defineProperty(response, 'url', { value: url });
  return response;
}

/**
 * Runs `run` while collecting unhandled promise rejections instead of letting
 * them fail the test run. Only use it in tests for known defects whose code
 * leaks a rejection from a promise chain that nobody awaits, and assert what
 * was collected, so that any other leak still fails the test. Two other uses:
 * harness/harness.test.js, which tests the capture itself, and a passing test
 * whose scenario cannot avoid a known leak (importing main-firefox.js leaks
 * KD-34, disabling a closed server tab leaks KD-58, free text entered in the
 * omnibox leaks KD-62), which may capture it and must then check the capture
 * with expectOnlyKnownLeaks().
 * Returns the collected rejection reasons.
 */
export async function captureUnhandledRejections(run) {
  const captured = [];
  const original = process.listeners('unhandledRejection');
  const listener = (reason) => { captured.push(reason); };
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', listener);
  try {
    await run();
    await flushPromises(5);
    await new Promise((resolve) => { realSetTimeout(resolve, 0); });
  } finally {
    process.removeListener('unhandledRejection', listener);
    original.forEach((handler) => process.on('unhandledRejection', handler));
  }
  return captured;
}

/**
 * Checks what captureUnhandledRejections() collected in a passing test whose
 * scenario cannot avoid the leak of a known defect (see rule 5 in
 * test/README.md): every reason must be that leak (`isKnown(reason)`), and
 * there may be at most `max` of them. Nothing leaking at all, as once the
 * defect is fixed, also passes.
 */
export function expectOnlyKnownLeaks(leaked, { kd, isKnown, max }) {
  const others = leaked.filter((reason) => !isKnown(reason));
  expect(others.map(String), `rejections other than the ${kd} ones`).toEqual([]);
  expect(leaked.length, `${kd} rejections`).toBeLessThanOrEqual(max);
}

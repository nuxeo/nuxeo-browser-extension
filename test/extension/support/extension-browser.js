/*
 * Runs the built extension (dist/chrome) in headless Chrome for Testing with
 * Puppeteer, for the smoke test and the popup functional tests.
 *
 * launchExtension() starts a fresh browser, installs the extension and waits
 * for its service worker. Before the extension is installed, it auto-attaches
 * to every new target (service worker, pages, popup) and holds it until error
 * reporting is on, so that `errors` holds every uncaught exception, unhandled
 * rejection, console.error and failed resource load from the first line on.
 *
 * Only 127.0.0.1 resolves: any other host name fails to resolve, so nothing a
 * test opens (for example a link to an outside site) leaves the machine.
 *
 * Chrome for Testing is used because branded Chrome no longer loads unpacked
 * extensions from the command line (Chrome 137+). Puppeteer downloads it when
 * it is installed; `pnpm exec puppeteer browsers install chrome` does it again.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import puppeteer from 'puppeteer';

export const REPOSITORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
// The unpacked extension to test: dist/chrome, or EXTENSION_DIR (for example an unzipped release).
export const DIST = process.env.EXTENSION_DIR
  ? path.resolve(process.env.EXTENSION_DIR)
  : path.join(REPOSITORY, 'dist/chrome');

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Polls `condition` (a Node-side function) until it is true, or fails naming `description`. */
export async function waitUntil(condition, description, timeout = 10000) {
  const deadline = Date.now() + timeout;
  // eslint-disable-next-line no-await-in-loop
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeout} ms waiting until ${description}`);
    // eslint-disable-next-line no-await-in-loop
    await sleep(100);
  }
}

/**
 * Records the errors that the browser reports, by target. An entry is
 * { kind, text, source, target: { type, url }, details }: kind is 'exception'
 * (uncaught error or unhandled rejection), 'console' (console.error) or 'log'
 * (a browser log error, such as a resource that failed to load); source is the
 * URL of the code or resource the error comes from, when the browser gives one.
 */
class ErrorLog {
  constructor() {
    this.entries = [];
    this.targets = new Map();
  }

  targetOf(targetId) {
    return { ...(this.targets.get(targetId) || { type: 'unknown', url: '' }) };
  }

  add(targetId, entry) {
    this.entries.push({ ...entry, target: this.targetOf(targetId) });
  }

  /** The entries whose target or source is a page or script of the extension. */
  ofExtension(extensionId) {
    const origin = `chrome-extension://${extensionId}/`;
    return this.entries.filter((entry) => entry.target.url.startsWith(origin)
      || (entry.source || '').startsWith(origin));
  }

  clear() {
    this.entries.length = 0;
  }
}

/** One line describing a reported error, for readable failure messages. */
export const describeError = ({
  kind, text, source, target,
}) => `${target.type} ${target.url}: ${kind}: ${String(text).split('\n')[0]}${source ? ` (at ${source})` : ''}`;

const textOf = (args = []) => args
  .map((arg) => (arg.value !== undefined ? String(arg.value) : arg.description || arg.type))
  .join(' ');

const sourceOf = (stackTrace, fallback) => (stackTrace && stackTrace.callFrames && stackTrace.callFrames[0]
  ? stackTrace.callFrames[0].url
  : fallback);

// Reads the accessors of the bridge's ComponentError, so that a known defect can be told apart.
const COMPONENT_ERROR_DETAILS = `function () {
  try {
    if (typeof this.component !== 'function') return undefined;
    return JSON.stringify({ component: this.component(), request: this.request(), json: this.json() });
  } catch (error) {
    return undefined;
  }
}`;

async function reportErrors(browser, errors) {
  const root = await browser.target().createCDPSession();
  const connection = root.connection();
  root.on('Target.targetCreated', ({ targetInfo }) => errors.targets.set(targetInfo.targetId, targetInfo));
  root.on('Target.targetInfoChanged', ({ targetInfo }) => errors.targets.set(targetInfo.targetId, targetInfo));
  root.on('Target.attachedToTarget', async ({ sessionId, targetInfo, waitingForDebugger }) => {
    const { targetId } = targetInfo;
    if (!errors.targets.has(targetId)) errors.targets.set(targetId, targetInfo);
    const session = connection.session(sessionId);
    if (!session) return;
    session.on('Runtime.consoleAPICalled', ({ type, args, stackTrace }) => {
      if (type !== 'error' && type !== 'assert') return;
      errors.add(targetId, { kind: 'console', text: textOf(args), source: sourceOf(stackTrace) });
    });
    session.on('Runtime.exceptionThrown', async ({ exceptionDetails }) => {
      const {
        exception, text, url, stackTrace,
      } = exceptionDetails;
      const entry = {
        kind: 'exception',
        text: (exception && exception.description) || text,
        source: sourceOf(stackTrace, url),
      };
      if (exception && exception.objectId) {
        const result = await session.send('Runtime.callFunctionOn', {
          objectId: exception.objectId, functionDeclaration: COMPONENT_ERROR_DETAILS, returnByValue: true,
        }).catch(() => undefined);
        entry.details = result && result.result.value;
      }
      errors.add(targetId, entry);
    });
    session.on('Log.entryAdded', ({ entry }) => {
      if (entry.level !== 'error') return;
      errors.add(targetId, { kind: 'log', text: entry.text, source: entry.url });
    });
    await Promise.all([session.send('Runtime.enable'), session.send('Log.enable')]).catch(() => undefined);
    if (waitingForDebugger) await session.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
  });
  await root.send('Target.setDiscoverTargets', { discover: true });
  await root.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
}

/**
 * Closes the browser. Chrome sometimes does not answer the close request (for
 * example with a tab still loading in the background): its process is then
 * killed, so that a test never hangs on it.
 */
async function closeBrowser(browser) {
  const closed = await Promise.race([
    browser.close().then(() => true, () => false),
    sleep(10000).then(() => false),
  ]);
  if (!closed && browser.process()) browser.process().kill('SIGKILL');
}

/**
 * Launches headless Chrome for Testing with the built extension installed.
 * @param {object} [options]
 * @param {string} [options.extensionPath] the unpacked extension (dist/chrome)
 * @param {boolean} [options.headless] false to watch the browser (or HEADLESS=false)
 * @returns {Promise<object>} { browser, extensionId, worker, reloadRequests(), errors, tabs(),
 *   createdTabs(), notifications(),
 *   sessionRules(), storage(), urlOf(), openPage(),
 *   openExtensionPage(), openPopup(), sendRuntimeMessage(), developmentMode(), waitFor(),
 *   settle(), close() }
 */
export async function launchExtension({ extensionPath = DIST, headless = process.env.HEADLESS !== 'false' } = {}) {
  if (!fs.existsSync(path.join(extensionPath, 'manifest.json'))) {
    throw new Error(`No built extension in ${extensionPath}. Build it first: pnpm build:chrome`);
  }
  const browser = await puppeteer.launch({
    headless,
    enableExtensions: true,
    pipe: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'],
  });
  const errors = new ErrorLog();
  try {
    await reportErrors(browser, errors);
    const extension = await browser.installExtension(extensionPath);
    const extensionId = typeof extension === 'string' ? extension : extension.id;
    const origin = `chrome-extension://${extensionId}/`;
    const workerTarget = await browser.waitForTarget(
      (target) => target.type() === 'service_worker' && target.url().startsWith(origin),
      { timeout: 10000 },
    );
    const worker = await workerTarget.worker();
    // Records the desktop notifications the worker creates (Chrome shows them
    // outside any page), the tabs it opens and its requests to reload itself.
    await worker.evaluate(() => {
      const createNotification = chrome.notifications.create.bind(chrome.notifications);
      globalThis.createdNotifications = [];
      chrome.notifications.create = (...args) => {
        const [id, options] = args.filter((arg) => typeof arg !== 'function');
        globalThis.createdNotifications.push({ id, options });
        return createNotification(...args);
      };
      // The tabs the worker asks Chrome to open, with the URL as requested
      // (Chrome may then upgrade an http URL to https).
      const createTab = chrome.tabs.create.bind(chrome.tabs);
      globalThis.createdTabs = [];
      chrome.tabs.create = (...args) => {
        globalThis.createdTabs.push(args[0]);
        return createTab(...args);
      };
      // An extension that Puppeteer loaded does not come back after it reloads
      // itself, so the reload is recorded instead of done.
      globalThis.reloadRequests = 0;
      chrome.runtime.reload = () => { globalThis.reloadRequests += 1; };
    });

    const urlOf = (pagePath) => `${origin}${pagePath.replace(/^\//, '')}`;

    /** Opens a web page in a new tab, which becomes the active tab. */
    const openPage = async (url) => {
      const page = await browser.newPage();
      await page.goto(url, { waitUntil: 'load' });
      return page;
    };

    /** Opens a page of the extension (e.g. 'about/index.html') in a new tab. */
    const openExtensionPage = (pagePath) => openPage(urlOf(pagePath));

    /** Opens the action popup over the active tab, as a click on the toolbar icon does. */
    const openPopup = async () => {
      await worker.evaluate(() => chrome.action.openPopup());
      const target = await browser.waitForTarget(
        (candidate) => candidate.type() === 'page' && candidate.url() === urlOf('popup/index.html'),
        { timeout: 10000 },
      );
      return target.asPage();
    };

    /**
     * Sends a runtime message from an extension page, as the UI pages' bridge
     * does, and resolves the worker's answer.
     */
    const sendRuntimeMessage = async (message, fromPage = 'es-reindex/index.html') => {
      const page = await openExtensionPage(fromPage);
      try {
        return await page.evaluate((request) => chrome.runtime.sendMessage(request), message);
      } finally {
        await page.close();
      }
    };

    /**
     * Whether the build runs in development mode (VITE_DEVELOPMENT_MODE), or null
     * when the worker did not activate (it then exposes no self.nuxeoWebExtension).
     */
    const developmentMode = () => worker.evaluate(() => (globalThis.nuxeoWebExtension
      ? globalThis.nuxeoWebExtension.developmentMode.isEnabled()
      : null));

    /**
     * Waits until `predicate` (run in `page` with `args`) is true. On timeout, the
     * error lists what the extension reported, which usually tells why.
     */
    const waitFor = async (page, description, predicate, ...args) => {
      try {
        // Interval polling: animation frames do not run in a background tab.
        await page.waitForFunction(predicate, { timeout: 20000, polling: 100 }, ...args);
      } catch (error) {
        const reported = errors.ofExtension(extensionId).map(describeError);
        throw new Error(`Timed out waiting until ${description}. The extension reported:\n${
          reported.length ? reported.map((line) => `  - ${line}`).join('\n') : '  (no error)'}`);
      }
    };

    /** The tabs, as { id, url, active }, url being the pending URL of a tab still loading. */
    const tabs = () => worker.evaluate(async () => (await chrome.tabs.query({}))
      .map(({
        id, url, pendingUrl, active
      }) => ({ id, url: pendingUrl || url, active })));

    return {
      browser,
      extensionId,
      worker,
      /** How many times the worker asked Chrome to reload the extension (chrome.runtime.reload). */
      reloadRequests: () => worker.evaluate(() => globalThis.reloadRequests),
      tabs,
      /** The tabs the worker asked Chrome to open, as the properties passed to chrome.tabs.create. */
      createdTabs: () => worker.evaluate(() => globalThis.createdTabs),
      /** The desktop notifications the worker created, as { id, options }. */
      notifications: () => worker.evaluate(() => globalThis.createdNotifications),
      /** The declarativeNetRequest session rules installed. */
      sessionRules: () => worker.evaluate(() => chrome.declarativeNetRequest.getSessionRules()),
      /** The extension's chrome.storage.local content. */
      storage: () => worker.evaluate(() => chrome.storage.local.get(null)),
      errors,
      urlOf,
      openPage,
      openExtensionPage,
      openPopup,
      sendRuntimeMessage,
      developmentMode,
      waitFor,
      /** Waits for late asynchronous errors to be reported. */
      settle: (ms = 500) => sleep(ms),
      close: () => closeBrowser(browser),
    };
  } catch (error) {
    await closeBrowser(browser);
    throw error;
  }
}

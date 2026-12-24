# Tests

The repository has two test suites.

| Suite | Location | How to run | What it needs |
|---|---|---|---|
| Unit tests (Vitest) | `test/unit/` | `pnpm test` at the repository root | Node (the version in `.nvmrc`, 22; Vitest 3 supports Node 18, 20 and 22 or later) and `pnpm install`. No Nuxeo server, network, credentials or browser. |
| Smoke test of the built extension (Vitest + Puppeteer) | `test/extension/smoke.test.js` | `pnpm test:smoke` at the repository root | The same, plus Chrome for Testing, which Puppeteer downloads during `pnpm install`. No Nuxeo server, network or credentials. |
| Popup functional tests (Vitest + Puppeteer) | `test/extension/popup.test.js` | `pnpm test:popup` at the repository root | The same as the smoke test. |
| End-to-end tests (WebdriverIO + Cucumber) | `test/features/`, `test/wdio.conf.mjs` (separate package) | `cd test && pnpm install`, then WebdriverIO | A browser and a Nuxeo server. These tests do not pass today (see the last section). |

## Unit tests

### Why they exist

The unit tests record what the extension does **today**, so that a Dependabot bump or a CodeQL fix that changes behaviour by accident fails a test. They are not a specification. Where the current code is broken, the tests document the defect (see [Known defects at baseline](#known-defects-at-baseline)) and do not treat it as working. Fixing those defects is out of scope.

### Running them

```bash
pnpm test
```

This runs every `test/unit/**/*.test.js` file once with coverage. The text summary prints in the terminal and the HTML report goes to `coverage/unit/index.html`. The run fails if coverage drops below the thresholds in `vitest.config.js`: 90% for the whole layer (statements, branches, functions and lines; today it is about 95%), and 5 points below its baseline for each file, so losing the tests of one module fails the run. That does not hold for `main/messaging.integration.test.js` and `harness/harness.test.js`: other files run the same code, so losing them goes unnoticed.

```bash
pnpm test:watch
```

This reruns the affected tests on every change.

```bash
pnpm exec vitest run test/unit/main/browser-store.test.js
```

This runs one file. Add `-t "<part of a test name>"` to run one test.

### What they cover

| Area | Source | Tests |
|---|---|---|
| Service worker wiring, message routing, component proxies | `src/main/service-worker.js`, `service-worker-component.js`, `runtime-build-info.js`, `main-chrome.js`, `main-firefox.js` | `main/service-worker.test.js`, `main/service-worker-component.test.js`, `main/runtime-build-info.test.js`, `main/main-chrome.test.js` |
| UI-to-worker bridge, content scripts | `src/service-worker-bridge.js`, `src/main/content-script.js`, `src/content/main.js` | `service-worker-bridge.test.js`, `main/messaging.integration.test.js`, `main/content-script.test.js`, `content/main.test.js` |
| Storage and Connect credentials | `browser-store.js`, `connect-locator.js` | `main/browser-store.test.js`, `main/connect-locator.test.js` |
| Network rules and cookies | `declarative-net-engine.js`, `cookie-manager.js` | `main/declarative-net-engine.test.js`, `main/cookie-manager.test.js` |
| Server connection and operations | `server-connector.js`, `groovy/*.js` | `main/server-connector.connection.test.js`, `main/server-connector.operations.test.js`, `main/groovy.test.js` |
| Studio hot reload, re-indexing, notifications, JSON viewer | `studio-hot-reloader.js`, `repository-indexer.js`, `desktop-notifier.js`, `json-highlighter.js` | `main/studio-hot-reloader.test.js`, `main/repository-indexer.test.js`, `main/desktop-notifier.test.js`, `main/json-highlighter.test.js` |
| Tabs, omnibox | `tab-navigation-handler.js`, `document-browser.js` | `main/tab-navigation-handler.test.js`, `main/document-browser.test.js` |
| Designer live preview | `designer-live-preview.js` | `main/designer-live-preview.test.js` |

Calls that a UI page makes are also tested through a real `ServiceWorkerBridge` over the fake runtime messaging. That messaging JSON-serializes requests and answers the way Chrome does, so the tests see what the popup actually receives.

Two areas are not covered here:
- **The UI pages** (`src/popup`, `src/json`, `src/about`, `src/options`). The [popup functional tests](#popup-functional-tests) cover them, in the built extension.
- **The built bundle**: the manifest, the Vite output, minification. The [smoke test](#smoke-test-of-the-built-extension) covers it. Unit tests run the unbundled source, so they cannot catch a build change, for example a Vite or terser bump that stops keeping the class names that `ServiceWorkerBridge.isComponentError()` and the `'<Class>.<member>'` availability messages rely on.

### Test support (`test/unit/support/`)

| File | What it provides |
|---|---|
| `setup.js` | Runs before every test file. It mocks the `nuxeo` package with the fake client, installs a fresh fake `chrome` before each test, and blocks `fetch` until a test stubs it. A blocked request whose rejection the code drops is reported as an unhandled rejection. |
| `fake-chrome.js` | An in-memory MV3 `chrome.*`: `storage`, `runtime` messaging, `tabs`, `action`, `notifications`, `cookies`, `permissions`, `declarativeNetRequest`, `omnibox`. Test controls live on `chrome.__fake`. Behaviour it shares with Chrome, which the extension relies on, is listed below the table. |
| `fake-nuxeo.js` | A fake of the `nuxeo` 4.0.5 client. Configure the server through `nuxeoServer`: operations, Groovy scripts, queries, documents, users, the connect error. It mirrors the real client's shapes: the REST user entity, `ServerVersion`, a `toJSON()` without the private fields, and HTTP errors that carry a fetch `Response`. |
| `helpers.js` | Shared helpers. Use them instead of local copies (list below). |

How `fake-chrome.js` behaves like Chrome:
- Callbacks run asynchronously, and `runtime.lastError` is set only while a failing callback runs.
- `storage` serializes values as Chrome does.
- Messages and answers are JSON-serialized. A message that no listener answers or keeps open resolves `undefined`, as Chrome's promise form does; with a callback, `runtime.lastError` is `The message port closed before a response was received.` A listener that returns `true` keeps the channel open; `chrome.__fake.runtime.closeOpenChannels()` closes the open channels, as Chrome does when the receiving side goes away, and their requests reject.
- `updateSessionRules` rejects duplicate or invalid rule ids, and rules Chrome would refuse, for example a bad priority, an unknown action type, a header set without a value or a redirect without a target. `harness/harness.test.js` lists every refusal.
- `notifications.create` validates its options.
- `permissions` starts with the manifest's grants and matches origins as match patterns, ignoring their path. Like Chrome, `permissions.request` refuses anything the manifest does not declare as a host, optional host or API permission (`Only permissions specified in the manifest may be requested.`), and `chrome.__fake.permissions.grant()` throws for it. So removing a declaration from the manifest, such as the optional `http://*/*`, fails the tests that need it. Requesting what the extension already holds resolves `true` at once. Required permissions cannot be removed, and neither can an origin that the content scripts match, which Chrome counts as required: with this manifest, nothing can be removed.
- `cookies.getAll` returns only the cookies of hosts the extension has host permissions for: https for a `Secure` cookie, http otherwise. With `url`, it keeps only the cookies Chrome would send to that url: host, path (on a `/` boundary), `Secure` cookies only over https or wss or to localhost, and none for a scheme other than http, https, ws or wss. A url without host permission is not an error: getAll returns those of its cookies whose own host the extension may access.
- `chrome.__fake.action.stateOf(tabId)` reports the badge colour as Chrome's `getBadgeBackgroundColor` does, an `[r, g, b, a]` array, for a ColorArray and for the hex, `rgb()` and `rgba()` spellings: `'#FF7F7F'`, `'#ff7f7f'`, `'rgb(255, 127, 127)'` and `[255, 127, 127, 255]` are the same colour. Other spellings Chrome accepts (`hsl()`, colour names) are kept as given.
- `tabs.query` treats `lastFocusedWindow` like `currentWindow` (the same window for a service worker), and `tabs.create` resolves a relative URL against the extension root.
- After `chrome.__fake.tabs.close(id)`, `chrome.tabs` and `chrome.action` calls for that id fail with `No tab with id: <id>.`, as for a tab the user closed.
- A rejected promise that the code drops is reported as an unhandled rejection.

Not modelled:
- The user gesture that `permissions.request` needs.
- An origin that only the content scripts match. Chrome treats a request for it as already granted (to scripts, without host access); the fake refuses it instead, so that removing an optional host permission from the manifest stays visible.
- The reset of a tab's action state (enabled, badge) that Chrome does when the tab loads another page (confirmed in Chrome 160 with the smoke test's harness). The fake keeps that state until the extension changes it or the tab is closed.

Helpers in `helpers.js`:
- **Workers:** `createWorker`, `createWorkerScope` (a stand-in for `self`), `activatedWorker`, `connectWorker`, `connectedWorker`, `useRealisticServer`.
- **UI pages and messaging:** `openBridge` (a UI page with its bridge), `sendToWorker` / `requestOf` / `NO_ANSWER` / `answerOf` (raw messages, as the bridge sends them), `messageOf` (the message of a recorded `sendMessage` call).
- **Promises:** `outcomeOf`, `settled`, `track`, `flushPromises`.
- **Matchers:** `errorResponse`, `unavailableMessage`, `unavailableError`.
- **Fetch:** `jsonResponse`.
- **Leaks:** `captureUnhandledRejections`, `expectOnlyKnownLeaks`.
- **Fixtures:** `COMPONENT_NAMES`, `SERVER_TAB`, `SERVER_URL`.

`harness/harness.test.js` checks that the fakes and the helpers behave as described.

### Rules for writing unit tests

1. **Test what works today, as the UI or Chrome sees it.** Go through the public API and, for anything a UI page calls, through the bridge as well.
2. **Never assert broken behaviour as working.** A known broken path gets a known-failure test: `it.fails('KD-xx: <what it should do>', ...)`. Vitest passes it while the defect exists and fails it once the behaviour changes. Run as a plain `it`, it must fail because of that defect. Add the defect to the table below.
3. **Load-bearing defects are pinned.** Some defects keep a feature working. KD-01 lets the popup bootstrap before it connects; KD-33 activates the worker on restarts. Their tests are named `KD-xx (load-bearing): ...` and must keep passing until the dependency on the defect is removed.
4. **Do not pin incidental details.** Leave out what no UI page or Chrome reads: error stacks, request shapes nothing depends on, exact wording nobody reads. Pin such a detail in at most one test that is named as documenting it. That way a deliberate change, such as removing stacks from error answers for a CodeQL "stack trace exposure" alert, means updating one test. `errorResponse()` and `unavailableError()` follow this rule.
5. **Unhandled rejections fail the run.** That includes a rejected `chrome.*` promise, or a blocked `fetch`, that the code drops. Use `captureUnhandledRejections()` only in known-defect tests, and always assert what it captured. There are two exceptions: `harness/harness.test.js`, which tests the capture itself, and a passing test whose scenario cannot avoid a known leak: importing `main-firefox.js` leaks KD-34, disabling a closed server tab leaks KD-58, and free text entered in the omnibox leaks KD-62. Such a test may capture the leak, and checks the capture with `expectOnlyKnownLeaks()`, which fails on any other rejection and on more than the known number. Do not replace a `chrome.*` method with a `vi.fn` that returns a plain promise: Vitest marks that promise as handled, which hides a dropped rejection. The same is true of a test's own `vi.fn` stub of `fetch` that returns a rejected promise; today every `fetch` in `src` is awaited or chained.
6. **Use benign inputs for security-sensitive code.** This covers credentials, cookies, URLs and Groovy script parameters. Tests check current behaviour with ordinary values; they do not probe for attacks.
7. **Keep tests deterministic.** Use no network and no real waits, and do not depend on test order. Use fake timers where the code waits.

ESLint covers `test/unit` (`test/unit/.eslintrc.cjs`), `test/extension` (`test/extension/.eslintrc.cjs`) and both Vitest configurations. Run `pnpm exec eslint test/unit test/extension vitest.config.js vitest.extension.config.js`.

### When a test fails after a dependency bump or a security fix

- **A normal test fails.** Behaviour changed. If the change was not intended, it is a regression. If it was intended, update the test and say why in the commit.
- **A `KD-xx` known-failure test fails ("expected to fail" but passed).** The change fixed or altered that defect. Check the new behaviour, turn the test into a normal `it`, and update the table below. Read the defect's row first: some known-failure tests also flip when another defect is fixed, because that fix removes their trigger or answers their request: KD-53 with a generic KD-41 fix; KD-61 with a KD-04 or KD-32 fix, or with a KD-63 fix that also answers disconnect requests while no server tab is known (which flips KD-04 too); KD-58 with a KD-63 fix that ignores pages in other tabs; KD-30 with a KD-32 fix that answers from the final `.catch`. Such a test needs a new trigger, not a plain `it`, if its own defect remains.
- **"Unhandled Rejection" or "Unhandled Error" is reported.** A promise chain now leaks. Find the test Vitest names, or rerun one file at a time.
- **`ERROR: Coverage for ... does not meet ... threshold`.** A change added code that no test runs, or tests were lost. Add tests for the new code. If the drop is intended, lower that file's floor in `vitest.config.js` and say why in the commit. (The branch count of a file can differ by one between runs, a quirk of V8 coverage; the floors leave room for it.)
- **The run never ends and the worker runs out of memory.** A promise loop that never yields is the usual cause, for example a component walk that follows the `worker` back-reference. Test timeouts cannot stop such a loop, so `vitest.config.js` caps the worker heap to make it fail fast. `fake-nuxeo.js` also stops runaway reconnection loops after 100 `connect()` calls in one test.

## Smoke test of the built extension

### What it checks

`pnpm test:smoke` builds the extension the way releases are built (`NODE_ENV=production`: minified, development mode off). It then loads `dist/chrome` in headless Chrome for Testing with Puppeteer, against a mock Nuxeo server on `127.0.0.1`, and checks that:
- the extension installs (Chrome refuses one whose manifest names a missing file, such as `content-script.js`) and its service worker starts without an error;
- the bundle keeps the class names that the code compares at run time;
- the worker answers the component inventory request that a UI page sends first;
- the content script runs in web pages;
- the popup, opened over a mock Nuxeo tab, connects and shows the server, its version and the Studio project, with no error dialog, and the tab's toolbar action stays enabled;
- the popup, about, json and es-reindex pages log no uncaught error, unhandled rejection, console error or failed resource load, except the errors of catalogued defects.

It takes about 20 seconds, build included. It does not test features in depth: the unit tests and the popup functional tests do.

### Running it

```bash
pnpm test:smoke
```

- `pnpm test:smoke:dev` does the same with a development build (`pnpm build:chrome`). Both commands overwrite `dist/chrome`.
- `EXTENSION_DIR=<folder> pnpm exec vitest run --config vitest.extension.config.js test/extension/smoke.test.js` tests another unpacked build without building, for example an unzipped release.
- `HEADLESS=false` shows the browser.
- Puppeteer downloads Chrome for Testing into `~/.cache/puppeteer` during `pnpm install`. If it is missing, run `pnpm exec puppeteer browsers install chrome`. Branded Chrome cannot be used: since Chrome 137 it does not load unpacked extensions from the command line.

### Test support (`test/extension/support/`)

| File | What it provides |
|---|---|
| `mock-nuxeo-server.js` | `startMockNuxeo()` answers what the extension asks a Nuxeo 2023 server through the `nuxeo` client: `/json/cmis`, login, the user, the Groovy scripts (recognised by their file name), automation operations (hot reload, Elasticsearch, traces), NXQL search, documents by path or id, icons and `/runningstatus`. It also serves Web UI and `/site/` pages, and a minimal Studio under `/connect/`, so the Connect URL of the registration stays local. Like a real server, it sends no CORS headers. Every request is recorded in `requests`, with its query and its operation parameters and input. A test changes the answers through `user` (`MEMBER` is not an administrator), `scripts`, `operations`, `searchResults` and `documents` (`documentEntity()` builds one). `startWebsite()` starts a site that is not a Nuxeo server. |
| `extension-browser.js` | `launchExtension()` starts a fresh browser with the extension installed and returns its service worker, the `errors` reported by every page and the worker from their first line, and helpers: `openPage`, `openExtensionPage`, `openPopup` (over the active tab, as a toolbar click does), `sendRuntimeMessage`, `waitFor` (which lists the reported errors when it times out), `developmentMode`, and what the worker did: `notifications()`, `createdTabs()` (the URLs as requested), `sessionRules()`, `storage()`, `reloadRequests()`. Only `127.0.0.1` resolves, so no test reaches an outside site. An extension that Puppeteer loaded does not survive its own `chrome.runtime.reload()`, so the reload is recorded instead of done. `waitUntil()` polls a Node-side condition. |
| `known-errors.js` | The errors that catalogued defects make a page log today (`KNOWN_ERRORS`), and `unexpectedErrors()`, the reported errors they do not explain. |
| `global-setup.js` | Loads the build once. The run stops at once with Chrome's message when the extension does not load; otherwise the tests learn whether it is a development or production build. |

The popup functional tests use them too.

### Known defects in the smoke test

An error caused by a catalogued defect is listed in `KNOWN_ERRORS` (`support/known-errors.js`) and left out of its page's health check. A known-failure test, `it.fails('KD-xx: ...')`, asserts that the page logs nothing at all, so it fails once the defect is fixed. Today KD-64 (production builds) and KD-68 (the settings form of development builds) are listed.

### When it fails

- **The run stops before any test, with a message from Chrome** (for example `Could not load JavaScript 'content-script.js' for script.`): the build is broken, and the extension would not load for users either.
- **"installs, and the service worker ... starts without an error" fails**: the worker throws or rejects at startup. The failure lists the error.
- **A "page logs no error" test fails**: the listed errors name the page, the file and the error.
- **"Timed out waiting until ..."**: a page did not reach its state. The message lists what the extension reported.
- **"keeps the class names that the worker compares at run time" fails**: the bundler renames classes (terser `keep_classnames`), which the code relies on.
- **A `KD-xx` known-failure test fails ("expected to fail" but passed)**: as for the unit tests, check the new behaviour and update the test and the table below.

## Popup functional tests

### What they check

`pnpm test:popup` builds a development build (the Connect settings form exists only there) and runs `test/extension/popup.test.js` against it, with the smoke test's harness. Each test opens the real popup over a mock Nuxeo tab, drives one feature as a user does (clicks, typing, dialogs), and checks the outcome: what the popup shows, the request the mock server received, the tab the worker opened and the notification it created. After every passing test, the extension must have reported no error other than those of catalogued defects.

| Area | What is checked |
|---|---|
| Connection and state | Server URL, platform version and Studio project; no associated Studio project (text and notification); a user who is not an administrator (actions hidden, message shown, no administrator script run); a server not in development mode (message, and its SweetAlert2 explanation); the Bootstrap stylesheet applied. |
| Search | The full-text NXQL sent; results with title, version, parent folder and icon; titles with HTML-like text and quotes shown as text; a quote escaped; an NXQL query sent as typed; the term shown, sanitised by DOMPurify, when nothing matches; a result opened in Web UI; the JSON view, highlighted by highlight.js, from a result, a typed path, and the document of the server tab. |
| Studio and developer actions | Hot reload (the operation sent, the success and failure notifications, the server tab reloaded); designer live preview on and off (the cookie rule installed and removed); automation call tracing on and off. |
| Server actions | Restart, at once on a server in development mode and after a confirmation otherwise; Elasticsearch re-index of the whole repository, a document or an NXQL query (the confirmation, the operation and its input, the notification), and a cancelled re-index. |
| Settings and navigation | Saving the Connect URL and its credentials (the storage keys, the reload); every useful link (the URL each opens); the about page, opened from the popup. |

Flows that a catalogued defect breaks are known failures: KD-13, KD-16, KD-26, KD-65, KD-66, KD-67, KD-68 and KD-69.

It takes about two minutes. On a production build (`NODE_ENV=production pnpm build:chrome`, then `pnpm exec vitest run --config vitest.extension.config.js test/extension/popup.test.js`), the settings tests are skipped.

### Not covered, and why

- **The lock button** of the settings form (Connect cookie permission): granting asks the user in a Chrome prompt that a test cannot answer. Its candidate defect stays unconfirmed.
- **The forbidden-domain alert** (KD-27): it needs a server on `connect.nuxeo.com` at its default port.
- **The buttons of the dependency-mismatch dialog** (Force Hot Reload, Cancel; KD-15, KD-25): the dialog never shows (KD-65).
- **Firefox**, and the hidden keyboard animation of the popup.

When a test fails, the guidance for the smoke test applies.

## Known defects at baseline

These defects were found while writing the unit tests, the smoke test and the popup functional tests. The behaviour was recorded on master at commit 0316231. None are fixed by these tests. Each one has known-failure tests (`it.fails`) named after its id, except where a note says otherwise. Line numbers refer to that commit.

**Legend:** **LB** means load-bearing (pinned, see rule 3). **Code reading** means it cannot be reproduced while another defect masks it.

### Service worker core

| Id | Location | Defect and symptom | Tests |
|---|---|---|---|
| KD-01 **LB** | `service-worker.js:37-44` | `withConnectedWorker` tests the Promise returned by `isConnected()`, which is always truthy, so requests are routed before any server connection exists. The popup's bootstrap (`componentInventory.list`) and its first `asNuxeo` call rely on this. | `service-worker.test.js`, `messaging.integration.test.js`, `server-connector.connection.test.js` |
| KD-02 | `service-worker.js:184-198` | `activate()` filters out the component activation promises, so their clean-ups are never registered. `deactivate()` leaves the omnibox listeners (and the debug listener, see KD-39) installed. | `service-worker.test.js` |
| KD-03 | `service-worker.js:201,206` | `activate()` sets `self.nuxeoWebExtension`, but the undo clears `self['nuxeo-web-extension']`. | `service-worker.test.js` |
| KD-05 | `runtime-build-info.js:89-95` | `buildTime()` and `buildVersion()` resolve `undefined`. They read `_buildtime` and `_version`, but the constructor stores `_buildTime` and `_buildVersion`. | `runtime-build-info.test.js` |
| KD-28 | `service-worker-component.js:36-47`, `:82-92` | A recursive component walk, `componentInventory.list(true)`, also lists the proxies cached by `asPromise()` (`developmentMode._proxy`, ...). Outside development mode it leaks 12 unhandled rejections. No UI page calls `list(true)`. | `service-worker-component.test.js`, `service-worker.test.js` |
| KD-29 | `service-worker-component.js:120-139` | Assigning through an unavailable proxy is refused, but leaks an unhandled rejection whose message names the value instead of the key. Latent: nothing in `src` assigns through a proxy. | `service-worker-component.test.js` |
| KD-30 | `runtime-build-info.js:57-59`, `service-worker.js:62-79` | An action that rejects without a reason is never answered: `errorResponseOf` calls `Object.getOwnPropertyNames(undefined)`. This is reachable through `developmentMode.asExecutor()` in development mode; no UI page calls it. | `service-worker.test.js` |
| KD-31 | `service-worker-component.js:144-146`, effect in `declarative-net-engine.js:219-239` | `asDevelopmentMode()` resolves even while development mode is disabled, so code chained on it runs in production. `DeclarativeNetEngine` installs its `onRuleMatchedDebug` listener in an unpacked build with development mode off. Commit 7b64089 moved that listener under `asDevelopmentMode()` on purpose. The bridge's own `asDevelopmentMode()` does reject in production. | `service-worker-component.test.js`, `declarative-net-engine.test.js` |
| KD-32 | `service-worker.js:50-56,100-103` | A request for an unknown component or action is never answered. The error is logged, and the channel that the listener kept open (it returned `true`) gets no response, so the bridge waits forever. This is also the "never answered" half of KD-04. A fix that answers from the final `.catch` also answers KD-30's requests, and so flips the KD-30 test, while `errorResponseOf` still throws for an undefined reason. | `service-worker.test.js`, `messaging.integration.test.js` |
| KD-33 **LB** | `main-chrome.js:25-31` | The activation Promise is passed as the `activate` listener instead of a function. Activation actually happens when the script is evaluated. That is the right MV3 behaviour, because a restarted worker gets no `activate` event, and it is pinned. | `main-chrome.test.js` |
| KD-34 | `main-firefox.js:31` | `activate()` is called without the global scope, so activation rejects (unhandled) with `TypeError: Cannot set properties of undefined (setting 'nuxeoWebExtension')`. | `main-chrome.test.js` |
| KD-35 | `main-firefox.js:23` | `VITE_DEVELOPMENT_MODE` is passed as the raw string, so `'false'` (what `vite.env.js` writes for production builds) turns development mode on. | `main-chrome.test.js` |

### Bridge and content scripts

| Id | Location | Defect and symptom | Tests |
|---|---|---|---|
| KD-36 | `service-worker-bridge.js:32-38` | `bootstrap()` runs the page's entrypoint a second time when the entrypoint fails while development mode is available (`.catch(() => entrypoint(worker))` also catches the entrypoint's own failure). | `service-worker-bridge.test.js` |
| KD-37 | `service-worker-bridge.js:81-83` | `bridge.asConsole()` proxies `developmentMode.asConsole` over messaging. In development mode it resolves the JSON form of the worker's console (`{}`), which has no `log` method. No UI page calls it. | `messaging.integration.test.js` |
| KD-38 | `src/content/main.js:42-46` | `ContentMessageHandler` looks up `this.content[request.service]`, which is undefined, so every `{ service: 'content' }` request throws. The `src/content` entry appears unused: the manifest injects only `content-script.js`. | `content/main.test.js` |
| KD-61 | `src/main/content-script.js:14-20` | The content script awaits its disconnect request in an async function with no `catch`, so a failed request leaks an unhandled rejection in the content script. Chrome then lists it in the extension's errors. Because of KD-04 and KD-32, the worker never answers the request of a page that is not a Nuxeo server before the popup's first connection; when Chrome closes that channel, the rejection leaks. A fix of KD-04 or KD-32, or a KD-63 fix that also answers disconnect requests while no server tab is known, removes this trigger and also flips the test, although KD-61 remains; the test then needs a request that fails another way, such as `Extension context invalidated.` | `content-script.test.js` |

### Storage and Connect credentials

| Id | Location | Defect and symptom | Tests |
|---|---|---|---|
| KD-06 | `browser-store.js:57` | `get()` with an **array** of keys iterates the array indices, so it never returns stored values. `src/content/main.js` calls `get(['server'])`. Its stray write of `'<namespace>0'` carries `undefined`, which Chrome drops, so storage is unaffected. | `browser-store.test.js`, `content/main.test.js` |

### Network rules

| Id | Location | Defect and symptom | Tests |
|---|---|---|---|
| KD-07 | `declarative-net-engine.js:245` | `push()` stores rules under `rule.keyOf`, which is undefined, so the rule map keeps only the last rule and `clear()` removes only that one. | `declarative-net-engine.test.js`, `designer-live-preview.test.js` |
| KD-08 | `declarative-net-engine.js:261` | `pop()` reads `this.rules[k]` on a Map. It does not reject: it resolves `undefined`, leaks a `TypeError` (reading `'toJson'`), and queues `undefined`, so the next flush throws (reading `'hashCode'`). | `declarative-net-engine.test.js`, `designer-live-preview.test.js` |
| KD-09 | `declarative-net-engine.js:337` | `redirectRulesFrom()` filters on `rule.type`, which no rule has, so it always returns `[]`. | `declarative-net-engine.test.js` |
| KD-39 | `declarative-net-engine.js:219-240` | `activate()` resolves `undefined` instead of the clean-up that removes the `onRuleMatchedDebug` listener, so fixing KD-02 alone would leave that listener installed. | `declarative-net-engine.test.js`, `service-worker.test.js` |
| KD-40 | `declarative-net-engine.js:242-300` | A rule pushed again under a key that is still pending is queued twice. Chrome then rejects the whole flush ("Rule with id N does not have a unique ID."), and because a failed flush keeps its queue, every retry fails the same way until `reset()`. Live preview stays unusable after one failed install. | `declarative-net-engine.test.js`, `designer-live-preview.test.js` |
| KD-41 | `declarative-net-engine.js:364-368` | Pushing again a key whose rule is already installed fails. For example, a second `setCookieHeader()` for the same domain rejects instead of replacing the rule. A generic fix also fixes KD-53. | `declarative-net-engine.test.js` |
| KD-42 | `declarative-net-engine.js:341-345` | `clear()` queues removals but keeps the pending additions, so the next flush installs rules that were meant to be dropped. | `declarative-net-engine.test.js` |
| KD-43 | `declarative-net-engine.js:290-293` | `flush()` empties both queues after Chrome answers, so a rule pushed while the update is in flight is silently lost. | `declarative-net-engine.test.js` |

### Server connection and operations

| Id | Location | Defect and symptom | Tests |
|---|---|---|---|
| KD-04 | `server-connector.js:31,39` + `service-worker.js:54-55,103` | `disconnect` is `this.noop`, which is undefined because `noop` is static. Before the first connection, the content script's disconnect request is therefore an invalid action and is never answered. | `server-connector.connection.test.js`, `content-script.test.js` |
| KD-10 | `server-connector.js:151-164` | `isConnected()` stays `true` after `disconnect()`. | `server-connector.connection.test.js` |
| KD-11 | `server-connector.js:124-133` | `connect()` failure handling is broken. An error without an HTTP response makes `notifyError` throw a `TypeError`. An HTTP error is swallowed, so `connect()` and `asNuxeo()` resolve `undefined`. | `server-connector.connection.test.js` |
| KD-12 | `server-connector.js:394-399` | `executeOperation()` resolves the notification object on an HTTP error instead of rejecting. This is seen through hot reload and re-indexing too. The user-visible notifications themselves work and are pinned. | `server-connector.operations.test.js`, `studio-hot-reloader.test.js`, `repository-indexer.test.js` |
| KD-13 | `server-connector.js:230` | `registerDevelopedStudioProject()` calls the missing `registeredStudioProject()`, so saving a Studio package from the popup fails. The popup cannot reach it either way: KD-69 leaves the select box empty, so the popup test adds the option itself. | `server-connector.operations.test.js`, `extension/popup.test.js` |
| KD-14 | `server-connector.js:406-413` | The default NXQL of `query()` ends with a stray `"`, and `query()` with no input throws. | `server-connector.operations.test.js` |
| KD-44 | `server-connector.js:172` | `checkLiveConnection()` fetches the user `nuxeo.user.username`, which the real client's user entity does not have, so it requests `user/undefined`. No UI page calls it. | `server-connector.connection.test.js` |
| KD-45 | `server-connector.js:130-131` | For a refused connection, `connect()` starts `notifyError()` and drops the promise. When Chrome cannot show the notification, the failure becomes an unhandled rejection. | `server-connector.connection.test.js` |
| KD-46 | `server-connector.js:209-221` | `asDevelopedStudioProjects()` flags every project whose live preview is off with `inError`, even when the status check succeeded. No UI code reads `inError` today. | `server-connector.operations.test.js` |
| KD-58 | `tab-navigation-handler.js:38-40`, `server-connector.js:151-156` | `disableTabExtension()` fires its three `chrome.action` calls without awaiting or catching them, and the disconnect drops its promise too. The worker has no `tabs.onRemoved` listener, so after the user closes the server tab, every page load that the content script reports as not Nuxeo leaks three `No tab with id: <id>.` rejections. Because of KD-10, that repeats on every later page load. Today such a page is in another tab (KD-63), so a KD-63 fix that ignores pages in other tabs also flips the test. After a KD-63 fix that checks the sender only while a server tab is known, the leak stays reachable through KD-10: the server tab leaves the server (a real disconnect), is closed, and then a page in another tab disconnects again. Use that as the new trigger. The test checks only the leak, so a `tabs.onRemoved` fix flips it too. | `server-connector.connection.test.js` |
| KD-63 | `src/main/content-script.js:14-21`, `service-worker.js:32-106`, `server-connector.js:151-156` | The content script of every page whose origin does not answer `/nuxeo/json/cmis` with JSON and an OK status (any site that is not a Nuxeo server; see also the open question on context paths), in any tab, sends `serverConnector.disconnect`, and the worker disconnects without checking which tab sent it. So once the popup has connected, opening any other site in another tab disconnects the worker and disables the server tab's action (light red `D` badge); a disabled action does not open its popup. The content script only seems meant to notice the server tab leaving the server; the product owner should confirm. Confirmed in Chrome 160 with the smoke test's harness: the server tab's action stays disabled until the tab loads a page again (reload or full navigation), which resets it; the worker stays disconnected until the popup connects again. | `content-script.test.js` |

### Studio hot reload, re-indexing, notifications, JSON viewer

| Id | Location | Defect and symptom | Tests |
|---|---|---|---|
| KD-15 | `studio-hot-reloader.js:40` | `reset()` uses `this.browserStore`, which is undefined, so the popup's Cancel button never clears the stored dependency mismatch. The popup cannot reach that button: the dialog never shows (KD-65). | `studio-hot-reloader.test.js` |
| KD-16 | `studio-hot-reloader.js:108,111-188` | The legacy error handling reads `nuxeo.version`, which is undefined, and calls the missing `serverConnector.handleErrors`. Every hot reload failure therefore rejects with `TypeError: Cannot read properties of undefined (reading 'lte')`. | `studio-hot-reloader.test.js`, `extension/popup.test.js` |
| KD-23 | `json-highlighter.js:23` | `input()` checks `this.input` (the method) instead of `this._input`, so it never rejects. | `json-highlighter.test.js` |
| KD-24 | `json-highlighter.js:31` | `withEnabled(false)` reads the setting instead of storing `false`. | `json-highlighter.test.js` |
| KD-47 | `studio-hot-reloader.js:46,58-68` | A hot reload answered with 204 No Content never reaches the 204 branch: `executeOperation` returns the string `'{}'`, so `reload()` rejects. | `studio-hot-reloader.test.js` |
| KD-48 | `studio-hot-reloader.js:46-107` | A hot-reload status the extension does not know makes `notify(null)` throw, so `reload()` rejects. Current servers send only the known statuses. | `studio-hot-reloader.test.js` |
| KD-49 | `repository-indexer.js:44,58-68` | `waitForIndexing()` never recovers from a failed wait. The rejected promise stays cached, so later re-index requests reuse it, and its rejection leaks. | `repository-indexer.test.js` |
| KD-50 | `desktop-notifier.js:78-84` | The click listener of a `requireInteraction` notification is never removed. Only the unreachable legacy branch uses it today. | `desktop-notifier.test.js` |
| KD-51 | `desktop-notifier.js:68-74` | A notification shown again under the same id is cleared by the previous one's 10 s timer, after only part of its own 10 s. | `desktop-notifier.test.js` |

### Tabs and omnibox

| Id | Location | Defect and symptom | Tests |
|---|---|---|---|
| KD-17 | `document-browser.js:40` | `onWebUI()` reads `serverConnector._nuxeo` (the field is `nuxeo`), so it throws reading `_baseURL`. | `document-browser.test.js` |
| KD-18 | `document-browser.js:47,59,87-93` | Opening a document from the omnibox is broken: `openDoc` is missing, `this.tabNavigationHandler` is undefined (its error is swallowed), and `pathOf` uses an unbound `this`. | `document-browser.test.js` |
| KD-19 | `document-browser.js:129,139,150` | Omnibox NXQL suggestions use `this.nuxeo` (undefined) and `DOMPurify.sanitize`, which does not exist without a DOM (the service worker has none). | `document-browser.test.js` |
| KD-52 | `tab-navigation-handler.js:75-86` | When the server's running status keeps answering "not ok", `reloadServerTab()` waits twice as long as configured before rejecting: 8 s instead of 4 s by default. | `tab-navigation-handler.test.js` |
| KD-59 | `tab-navigation-handler.js:82`, `server-connector.js:264-272` | `reloadServerTab()` fires `chrome.tabs.reload` without handling its rejection. When the popup is opened on another tab of the same server, `asNuxeo()` reuses the connection and keeps the first tab as the server tab. If that tab was closed, the hot reload and live preview reload a closed tab: the call leaks a rejection, reports success, and the visible tab is not reloaded. For example, these fixes flip the test: chaining the reload, so that the popup gets the error; making the popup's tab the server tab when `asNuxeo()` reuses the connection; or a `tabs.onRemoved` listener that forgets the closed server tab. Catching the rejection alone does not flip it, because the popup still reports success. | `tab-navigation-handler.test.js` |
| KD-60 | `tab-navigation-handler.js:29-30` | `enableTabExtension()` fires `chrome.action.enable` and `setBadgeText` without awaiting or catching them. This only matters if the server tab is closed while the connection is being made, which then leaks two rejections. | `tab-navigation-handler.test.js` |
| KD-62 | `document-browser.js:44-65` | For text that is neither a document id nor a path, the omnibox `onInputEntered` listener rejects with `Invalid input <text>`. Chrome ignores the value a listener returns, so every such entry leaves an unhandled rejection in the extension's errors; nothing else happens. | `document-browser.test.js` |

### Designer live preview

| Id | Location | Defect and symptom | Tests |
|---|---|---|---|
| KD-20 | `designer-live-preview.js:97-113` | `addRedirectionsOf()` uses the missing `this.serverUrl` and `this.flush`. It is dead code in MV3, with no caller. | `designer-live-preview.test.js` |
| KD-21 | `designer-live-preview.js:142-150` | `popRedirection()` calls `modifyUrlForUIPath()`, which was inlined into `pushRedirection()` in BDE-237 (1622c3c). | `designer-live-preview.test.js` |
| KD-22 | `designer-live-preview.js:208` | `enable()` passes `byPassCache` (typo), so the server tab reload does not bypass the cache. | `designer-live-preview.test.js` |
| KD-53 | `designer-live-preview.js:204` | `enable()` calls `this.disable()` without the project name, so enabling an already enabled project fails with a duplicate rule id. The popup avoids this by checking `isEnabled()` first. | `designer-live-preview.test.js` |
| KD-54 | `designer-live-preview.js:214-223` | `disable()` drops the undo promise: it resolves `false` and forgets the project even when Chrome could not remove its rules, and the rejection leaks. | `designer-live-preview.test.js` |
| KD-55 | `designer-live-preview.js:208` | `enable()` fires `reloadServerTab()` without handling its rejection. When the server never reports itself running, the rejection leaks after the KD-52 wait. | `designer-live-preview.test.js` |
| KD-56 (code reading) | `designer-live-preview.js:115-123` | `removeRedirectionsOf()` calls the missing `this.flush` and looks the redirect up by its Connect URL, although redirects are keyed by the server URL. KD-21 fails first, so this cannot be isolated. | `designer-live-preview.test.js` (with KD-21) |
| KD-57 | `designer-live-preview.js:84` | For a resource that Studio lists with an `http://` Connect URL, the no-cache header is set on the listed URL, not on the `https://` URL the request is redirected to. The realistic `https` case works and is pinned. | `designer-live-preview.test.js` |

### UI pages

| Id | Location | Defect and symptom | Tests |
|---|---|---|---|
| KD-25 (code reading) | `src/popup/index.js:153` | `hideDependencyError()` empties `$('deps-list')` (missing `#`), so the dependency-mismatch list would never be cleared and would grow each time it is shown. KD-65 hides the dialog first. | none (behind KD-65) |
| KD-26 | `src/about/index.js:28-50` | The about page reads `worker.tabActivator`, a component that does not exist. The Apache licence and Feedback links throw, and their click handlers are bound twice. | `extension/popup.test.js` |
| KD-27 | `src/popup/index.js:116` | The forbidden-domain alert passes `onClose` to SweetAlert2, which v11 no longer supports (`didClose`/`willClose`), so the popup does not close when the alert is dismissed. | none (needs `connect.nuxeo.com` at its default port) |
| KD-64 | `src/popup/index.js:434-439` | Production builds only (development mode off). The popup calls `worker.asDevelopmentMode()` without handling its rejection, so every time it opens it logs `Uncaught (in promise) ComponentError` for `DevelopmentMode.asPromise unavailale` (sic). Nothing visible breaks. | `extension/smoke.test.js` |
| KD-65 | `src/popup/index.js:134-154` | The dependency-mismatch dialog never shows. `showDependencyError()` shows `div.deps-mismatch` while the dialog is `#deps-mismatch`, writes the `nuxeoctl` command into `div.nuxeoctl-command` while the dialog has `div.shade-nuxeoctl-command`, and reads the height of a missing `.deps-popup`, which throws. So after a hot reload that reported missing dependencies, the next popup is covered by the shade and shows "Oops... An internal error comes up while loading the popup!". | `extension/popup.test.js` |
| KD-66 | `src/popup/index.js:807-819` | A search that fails on the server is never reported. The handler reads `error.response`, which the bridge's `ComponentError` does not have, so it throws; behind that, it calls `desktopNotifier.notify('error', code, message, icon)`, which does not match `notify(id, options)`. The loading indicator stays, and nothing tells the user. | `extension/popup.test.js` |
| KD-67 | `src/popup/index.js:996-1001` | The full-text search escapes only the first double quote and the first single quote of the term (`replace` with a string), so a term with two quotes sends invalid NXQL, and the search fails (KD-66). | `extension/popup.test.js` |
| KD-68 | `vite.config.d/css-patch-plugin.js:23` | The Font Awesome fonts never load. The built CSS refers to them as `url(/fa-...)`, at the extension root, while they are in the page's folder: the patch plugin only rewrites the quoted form `url("/...")`. The lock icon of the settings form (development builds) shows nothing, and the popup logs two failed loads. | `extension/popup.test.js` |
| KD-69 | `src/popup/index.js:525-550` | The Studio project select box of the settings form never lists the projects. `isAdministrator ? asDevelopedStudioProjects() : Promise.resolve([]).then(fill)` binds the filling to the non-administrator branch, so an administrator's projects are fetched and dropped. Saving with a Studio project (KD-13) cannot be reached from the popup. | `extension/popup.test.js` |
| (candidate) | `src/popup/index.js:410-418` | `worker.buildInfo.browserVendor()` returns a Promise through the bridge, but the popup compares it synchronously with `'Firefox'` and `'Chrome'`. The worker answers `'chrome'` in lower case anyway. The Firefox storage-button adjustment and the Chrome < 72 live-preview notice never run. Nothing visible in current Chrome. | none |
| (candidate) | `src/popup/index.js:384-404` | The lock button (`#grant`) revokes by calling `permissions.remove` with the required `cookies` permission (and the Connect origin, which is required or matched by the content scripts). Chrome always refuses that (`You cannot remove required permissions.`); the error is only logged, so the lock never closes again. | none (a Chrome prompt) |

### Open questions (recorded as current behaviour, not filed)

- **Connect cookies that are not `Secure`.** At install, the extension may read cookies only for `https://connect.nuxeo.com` and `https://nos-preprod-connect.nuxeocloud.com`. So Chrome hides the cookies of those hosts that are not `Secure` unless the user grants the optional `http://*/*` host permission. The live preview tests use `Secure` Connect session cookies, as a site served over https sets them. Which cookies Connect really sets has not been checked.
- **Omnibox selection while typing.** `suggestDocument` opens a document tab while an id or path is still being typed, as its comments say it should. The KD-18 tests follow that intent; the product owner should confirm it.
- **Live preview while Studio is unreachable.** `isEnabled()` and `toggle()` reject while Studio is unreachable or the Studio session has expired, so an enabled project cannot be disabled from the popup. (In MV2, `isEnabled()` was answered locally.) This is a product decision.
- **Cookie header format.** Since the MV3 migration (049e20c), the `Cookie` header that live preview sends repeats `; Secure`, `; HttpOnly` and `; SameSite=<v>` after each pair. Those are `Set-Cookie` attributes, not RFC 6265 cookie-pair syntax, but it works with Connect today. One test in `cookie-manager.test.js` documents the format; the others check only names, values and order.
- **HTTP 204 answers.** `executeOperation()` resolves the string `'{}'` for 204, although the code comment says "empty object". The test accepts both, so a fix of KD-47 is not blocked.
- **The `ui//` redirect variant.** Since BDE-237, live preview redirects the `ui//<file>` form of a Web UI URL only. Whether Web UI requests `ui/<file>` or `ui//<file>` needs a check in a browser.
- **Ports in redirect targets.** A redirect target on a non-default port puts `host:port` into `transform.host` next to `port`. How Chrome handles this has not been verified.
- **Saving Connect options again.** The popup sends the stored location without credentials on every save, and `asRegistration(url)` then replaces the saved credentials with `null` (to check with the popup functional tests).
- **Percent-encoded credentials.** Credentials typed into the Connect URL are percent-encoded by `URL`, and `decodeBasicAuth` returns them still encoded. Whether real Connect logins or tokens contain such characters is unknown.
- **Context paths other than `/nuxeo`.** The popup connects to a server under any context path (`serverUrlOf`), but the content script checks only `/nuxeo/json/cmis`. So every full page load of such a server, in its own tab too, disconnects the worker. Whether such servers are supported is a product decision.
- **Firefox.** `main-firefox.js` is tested on the Chrome-like fake. Real Firefox has a different manifest, for example no `declarativeNetRequest` permission.

## End-to-end tests (`test/features`)

The WebdriverIO 8 + Cucumber suite in `test/` is a separate package. It does not pass today, for these reasons:
- Its step definitions use the synchronous API that WebdriverIO 8 removed.
- It never opens the extension popup.
- It depends on `sinon-chrome` stubs that were deleted.
- It never enables chai's `should`.
- It fails to load as ESM.

The [smoke test](#smoke-test-of-the-built-extension) and the [popup functional tests](#popup-functional-tests) replace it.

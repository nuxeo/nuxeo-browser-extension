// Unit tests for DocumentBrowser (BDE-361): the document JSON export used by the
// popup, and the omnibox ("nx" keyword) integration. Working behaviour is pinned;
// the omnibox paths that are currently broken are known failures citing their defect.
import {
  describe, expect, it, vi,
} from 'vitest';

import { httpError, nuxeoServer } from '../support/fake-nuxeo';
import {
  SERVER_URL, activatedWorker, captureUnhandledRejections, connectedWorker, createWorker, createWorkerScope,
  expectOnlyKnownLeaks, flushPromises, jsonResponse, openBridge,
} from '../support/helpers';

const DOC_UID = '5f2a8a5e-7a4b-4c1d-9e2f-0123456789ab';
const DOC_PATH = '/default-domain/workspaces/finance/invoice-2023';

// The document as the popup JSON export shows it: every schema, its ACLs and permissions.
const documentJson = () => ({
  'entity-type': 'document',
  repository: 'default',
  uid: DOC_UID,
  path: DOC_PATH,
  type: 'File',
  state: 'project',
  title: 'Invoice 2023',
  properties: { 'dc:title': 'Invoice 2023', 'dc:creator': 'Administrator' },
  contextParameters: {
    acls: [{ name: 'inherited', aces: [{ username: 'members', permission: 'Read', granted: true }] }],
    permissions: ['Read', 'Write', 'Everything'],
  },
});

// Answers a document request as the server and the real client (nuxeo 4.0.5) do: the
// contextParameters hold only the document enrichers asked for, and the client resolves
// the fetch Response only with resolveWithFullResponse; otherwise it resolves the
// unmarshalled document, which has no json().
function documentAnswer({ enrichers, options }) {
  const asked = (enrichers && enrichers.document) || [];
  const { contextParameters, ...document } = documentJson();
  const body = {
    ...document,
    contextParameters: Object.fromEntries(Object.entries(contextParameters).filter(([name]) => asked.includes(name))),
  };
  return options && options.resolveWithFullResponse ? jsonResponse(body) : body;
}

// A search result as the omnibox suggestions read it.
const searchEntry = (n) => ({
  'entity-type': 'document',
  uid: `5f2a8a5e-7a4b-4c1d-9e2f-00000000000${n}`,
  path: `/default-domain/workspaces/finance/invoice-${n}`,
  title: `Invoice ${n}`,
  type: 'File',
});

const createdTabs = () => chrome.__fake.calls('tabs.create').map(({ args }) => args[0]);

// What Chrome does when the user enters text after the omnibox keyword: it calls the
// onInputEntered listeners and ignores what they return.
const enterInOmnibox = (text) => { chrome.omnibox.onInputEntered.dispatch(text, 'currentTab'); };

// KD-62: for free text, the onInputEntered listener rejects with 'Invalid input <text>',
// which Chrome leaves unhandled. A passing test that enters free text cannot avoid that
// leak, so it captures it and checks that nothing else leaked (and nothing once it is fixed).
const expectNoLeakButKd62 = (leaked) => expectOnlyKnownLeaks(leaked, {
  kd: 'KD-62',
  isKnown: (reason) => reason instanceof Error && /^Invalid input /.test(reason.message),
  max: 1,
});

// Serves the document by id and by path (with or without the doubled slash the
// path lookup currently builds), for the omnibox open-document known failures.
function serveDocument() {
  nuxeoServer.requests[`/id/${DOC_UID}`] = documentAnswer;
  nuxeoServer.requests[`/path${DOC_PATH}`] = documentAnswer;
  nuxeoServer.requests[`/path/${DOC_PATH}`] = documentAnswer;
}

// What opening the document should do: a new tab on its page, next to the server
// tab. The server tab is on Web UI (ui/#!/home, nuxeo-web-ui installed), so the
// intended page is the Web UI one, as the popup picks for its search results;
// the JSF view_documents page is meant for servers browsed with JSF.
function expectDocumentTabOpened() {
  const created = createdTabs();
  expect(created).toHaveLength(1);
  expect(created[0]).toMatchObject({ url: `${SERVER_URL}/ui/#!/doc/${DOC_UID}`, openerTabId: 7 });
}

describe('DocumentBrowser', () => {
  describe('jsonOf', () => {
    it('resolves the JSON of a document fetched by id, with its ACLs and permissions', async () => {
      const worker = await connectedWorker();
      nuxeoServer.requests[`/repo/default/id/${DOC_UID}`] = documentAnswer;

      await expect(worker.documentBrowser.jsonOf('default', `id/${DOC_UID}`)).resolves.toEqual(documentJson());
    });

    it('requests /repo/<repository>/<path>, for a document path as the popup export builds it', async () => {
      const worker = await connectedWorker();
      // popup/index.js: doGetJson(`path/${decodeURIComponent(input)}`)
      const path = `path/${DOC_PATH}`;
      nuxeoServer.requests[`/repo/archives/${path}`] = documentAnswer;

      await expect(worker.documentBrowser.jsonOf('archives', path)).resolves.toEqual(documentJson());
      expect(nuxeoServer.callsOf('request').map((call) => call.path)).toEqual([
        '/repo/archives/path//default-domain/workspaces/finance/invoice-2023',
      ]);
    });

    it('hands a path holding spaces to the client as it is, since the client encodes the request path itself', async () => {
      const worker = await connectedWorker();
      // popup/index.js decodes the path of the current page (decodeURIComponent) before the export
      const path = 'path//default-domain/workspaces/Finance Reports/invoice-2023';
      nuxeoServer.requests[`/repo/default/${path}`] = documentAnswer;

      await expect(worker.documentBrowser.jsonOf('default', path)).resolves.toEqual(documentJson());
      expect(nuxeoServer.callsOf('request').map((call) => call.path)).toEqual([
        '/repo/default/path//default-domain/workspaces/Finance Reports/invoice-2023',
      ]);
    });

    it('rejects with the client error when the document cannot be fetched', async () => {
      const worker = await connectedWorker();
      const notFound = httpError(404, {
        'entity-type': 'exception', status: 404, message: `Failed to get document ${DOC_PATH}`,
      });
      nuxeoServer.requests[`/repo/default/path/${DOC_PATH}`] = () => { throw notFound; };

      await expect(worker.documentBrowser.jsonOf('default', `path/${DOC_PATH}`)).rejects.toBe(notFound);
    });

    it('resolves the document JSON through the service worker bridge, as the popup JSON export does', async () => {
      const worker = await connectedWorker();
      nuxeoServer.requests[`/repo/default/id/${DOC_UID}`] = documentAnswer;
      const popup = await openBridge(worker);

      await expect(popup.documentBrowser.jsonOf('default', `id/${DOC_UID}`)).resolves.toEqual(documentJson());
    });

    // The schemas and enrichers are what the server is asked for; nothing reads the request itself, so it is
    // pinned here only, and a deliberate change (for example schemas(['*'])) means editing this one test.
    it('documents the current client request: every schema (*), the acls and permissions enrichers, the full response', async () => {
      const worker = await connectedWorker();
      nuxeoServer.requests[`/repo/default/id/${DOC_UID}`] = documentAnswer;

      await worker.documentBrowser.jsonOf('default', `id/${DOC_UID}`);

      expect(nuxeoServer.callsOf('request')).toEqual([{
        kind: 'request',
        path: `/repo/default/id/${DOC_UID}`,
        schemas: '*',
        enrichers: { document: ['acls', 'permissions'] },
        options: { resolveWithFullResponse: true },
      }]);
    });
  });

  describe('activate', () => {
    it('listens to the omnibox and resolves an undo that stops listening', async () => {
      const { documentBrowser } = createWorker();

      const undo = await documentBrowser.activate(createWorkerScope());

      expect(chrome.omnibox.onInputEntered.listeners()).toEqual([documentBrowser.openDocument]);
      expect(chrome.omnibox.onInputChanged.listeners()).toEqual([documentBrowser.suggestDocument]);
      undo();
      expect(chrome.omnibox.onInputEntered.listeners()).toEqual([]);
      expect(chrome.omnibox.onInputChanged.listeners()).toEqual([]);
    });

    it('is activated with the service worker', async () => {
      const { worker } = await activatedWorker();

      expect(chrome.omnibox.onInputEntered.listeners()).toEqual([worker.documentBrowser.openDocument]);
      expect(chrome.omnibox.onInputChanged.listeners()).toEqual([worker.documentBrowser.suggestDocument]);
    });
  });

  describe('openDocument', () => {
    // Only a whole id, or text starting with a slash, is a document reference; other text opens nothing. Today
    // the listener rejects such text with 'Invalid input <text>', which Chrome leaves unhandled (KD-62), so these
    // tests capture that one rejection. Text taken as a document reference leaks another error (KD-18).
    it.each([
      ['invoice 2023'],
      ['SELECT * FROM Document WHERE ecm:isTrashed = 0'],
      ['invoices 2023/2024'],
      [`copy of ${DOC_UID}`],
    ])('opens nothing for "%s" entered in the omnibox, which is neither a document id nor a path', async (text) => {
      const { documentBrowser } = createWorker();
      await documentBrowser.activate(createWorkerScope());

      const leaked = await captureUnhandledRejections(async () => { enterInOmnibox(text); });

      expect(createdTabs()).toEqual([]);
      expect(nuxeoServer.calls).toEqual([]);
      expectNoLeakButKd62(leaked);
    });

    it.fails('KD-62: leaves no unhandled rejection for free text entered in the omnibox', async () => {
      const { documentBrowser } = createWorker();
      await documentBrowser.activate(createWorkerScope());

      const leaked = await captureUnhandledRejections(async () => { enterInOmnibox('invoice 2023'); });

      expect(leaked).toEqual([]);
    });

    it.fails('KD-18: opens the document whose id is entered in the omnibox in a new tab next to the server tab', async () => {
      const worker = await connectedWorker();
      serveDocument();
      await worker.documentBrowser.activate(createWorkerScope());

      await Promise.all(chrome.omnibox.onInputEntered.dispatch(DOC_UID, 'currentTab'));
      await flushPromises();

      expectDocumentTabOpened();
    });

    it.fails('KD-18: opens the document whose path is entered in the omnibox in a new tab next to the server tab', async () => {
      const worker = await connectedWorker();
      serveDocument();
      await worker.documentBrowser.activate(createWorkerScope());

      await Promise.all(chrome.omnibox.onInputEntered.dispatch(DOC_PATH, 'currentTab'));
      await flushPromises();

      expectDocumentTabOpened();
    });
  });

  describe('openDocFromId and openDocFromPath', () => {
    it.fails('KD-18: openDocFromId() opens the document in a new tab next to the server tab', async () => {
      const worker = await connectedWorker();
      serveDocument();

      await worker.documentBrowser.openDocFromId(DOC_UID);
      await flushPromises();

      expectDocumentTabOpened();
    });

    it.fails('KD-18: openDocFromPath() opens the document in a new tab next to the server tab', async () => {
      const worker = await connectedWorker();
      serveDocument();

      await worker.documentBrowser.openDocFromPath(DOC_PATH);
      await flushPromises();

      expectDocumentTabOpened();
    });
  });

  describe('onWebUI', () => {
    it.fails('KD-17: matches the Web UI route against the connected client base URL instead of throwing', async () => {
      const worker = await connectedWorker();

      // The client base URL is the server root (http://localhost:8080/nuxeo), which
      // holds no Web UI route, so the match is null.
      await expect(Promise.resolve().then(() => worker.documentBrowser.onWebUI())).resolves.toBeNull();
    });
  });

  describe('suggestDocument', () => {
    // The query the server is asked for: what the suggestions depend on.
    const queriesAsked = () => nuxeoServer.callsOf('query').map(({ input, schemas }) => ({ input, schemas }));

    // A typed id or path is a "document selection" in suggestDocument(): it goes
    // through openDocFromId/openDocFromPath, like the entered text does.
    it.fails('KD-18: selects the document whose id is typed in the omnibox, opening it in a new tab next to the server tab', async () => {
      const worker = await connectedWorker();
      serveDocument();
      await worker.documentBrowser.activate(createWorkerScope());

      await Promise.all(chrome.omnibox.onInputChanged.dispatch(DOC_UID, vi.fn()));
      await flushPromises();

      expectDocumentTabOpened();
    });

    it.fails('KD-18: selects the document whose path is typed in the omnibox, opening it in a new tab next to the server tab', async () => {
      const worker = await connectedWorker();
      serveDocument();
      await worker.documentBrowser.activate(createWorkerScope());

      await Promise.all(chrome.omnibox.onInputChanged.dispatch(DOC_PATH, vi.fn()));
      await flushPromises();

      expectDocumentTabOpened();
    });

    it.fails('KD-19: suggests the documents matching the text typed in the omnibox', async () => {
      const worker = await connectedWorker();
      nuxeoServer.query = () => ({ entries: [searchEntry(1), searchEntry(2)] });
      await worker.documentBrowser.activate(createWorkerScope());
      const suggest = vi.fn();

      await Promise.all(chrome.omnibox.onInputChanged.dispatch('invoice', suggest));

      expect(suggest.mock.calls).toEqual([[[
        {
          content: '5f2a8a5e-7a4b-4c1d-9e2f-000000000001',
          description: '<match>Invoice 1</match> <dim>/default-domain/workspaces/finance/invoice-1</dim>',
        },
        {
          content: '5f2a8a5e-7a4b-4c1d-9e2f-000000000002',
          description: '<match>Invoice 2</match> <dim>/default-domain/workspaces/finance/invoice-2</dim>',
        },
      ]]]);
      expect(chrome.omnibox.setDefaultSuggestion).not.toHaveBeenCalled();
    });

    it.fails('KD-19: runs a fulltext query for the typed text, sorted by modification date', async () => {
      const worker = await connectedWorker();
      const suggest = vi.fn();

      await worker.documentBrowser.suggestDocument('invoice', suggest);

      expect(queriesAsked()).toEqual([{
        input: { query: 'SELECT * FROM Document WHERE ecm:fulltext = "invoice"', sortBy: 'dc:modified' },
        schemas: ['dublincore', 'common', 'uid'],
      }]);
      expect(suggest.mock.calls).toEqual([[[]]]);
    });

    it.fails('KD-19: runs an NXQL query typed in the omnibox as it is', async () => {
      const worker = await connectedWorker();
      const query = 'SELECT * FROM Document WHERE ecm:isTrashed = 0';

      await worker.documentBrowser.suggestDocument(query, vi.fn());

      expect(queriesAsked().map(({ input }) => input)).toEqual([{ query, sortBy: 'dc:modified' }]);
    });

    it.fails('KD-19: points to the fulltext search box when more than five documents match', async () => {
      const worker = await connectedWorker();
      nuxeoServer.query = () => ({ entries: [1, 2, 3, 4, 5, 6].map(searchEntry) });
      const suggest = vi.fn();

      await worker.documentBrowser.suggestDocument('invoice', suggest);

      expect(suggest).toHaveBeenCalledTimes(1);
      expect(suggest.mock.calls[0][0].map((suggestion) => suggestion.content))
        .toEqual([1, 2, 3, 4, 5, 6].map((n) => searchEntry(n).uid));
      expect(chrome.omnibox.setDefaultSuggestion.mock.calls).toEqual([[{
        description: '<dim>Want more results? Try the</dim> <match>fulltext searchbox</match> <dim>from the Nuxeo Dev Tools extension window.</dim>',
      }]]);
    });
  });
});

// Unit tests for RepositoryIndexer (src/main/repository-indexer.js): the popup's
// Elasticsearch re-index action (Elasticsearch.Index, then a wait on
// Elasticsearch.WaitForIndexing while the user is told the index is rebuilding).
import {
  beforeEach, describe, expect, it, vi,
} from 'vitest';

import { httpError, nuxeoServer } from '../support/fake-nuxeo';
import {
  captureUnhandledRejections, connectedWorker, flushPromises, jsonResponse, openBridge,
} from '../support/helpers';

const NOTIFICATION_ID = 'nuxeo-web-extension-repository-reindexing';
const ALL_DOCUMENTS_MESSAGE = 'Your repository index is rebuilding (all documents).';
const QUERY = 'SELECT * FROM Document WHERE ecm:isVersion = 0';
const QUERY_MESSAGE = 'Your repository index is rebuilding ("SELECT * FROM Document WHERE ecm:isVersion = 0").';
const DOCUMENT_ID = '2c8d4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';

const indexingNotification = (message) => ({
  type: 'basic',
  requireInteraction: false,
  iconUrl: '../images/nuxeo-128.png',
  title: 'Indexing!',
  message,
});

const operationCalls = (id) => nuxeoServer.callsOf('operation')
  .filter((call) => call.id === id)
  .map(({ params, input }) => ({ params, input }));

// connectedWorker(), with a server whose Elasticsearch.Index answers 204 No Content
// (the client then resolves the raw Response) and whose Elasticsearch.WaitForIndexing
// answers at once.
function elasticsearchWorker() {
  nuxeoServer.operations['Elasticsearch.Index'] = () => jsonResponse(null, { status: 204, contentType: null });
  nuxeoServer.operations['Elasticsearch.WaitForIndexing'] = () => true;
  return connectedWorker();
}

// Makes Elasticsearch.WaitForIndexing answer only when the test says so.
function deferIndexing() {
  const waits = [];
  nuxeoServer.operations['Elasticsearch.WaitForIndexing'] = () => new Promise((resolve, reject) => {
    waits.push({ resolve, reject });
  });
  return {
    finish: () => waits.shift().resolve(true),
    fail: (error) => waits.shift().reject(error),
    pending: () => waits.length,
  };
}

describe('RepositoryIndexer', () => {
  beforeEach(() => {
    // Notifications auto-clear after 10 s outside development mode; keep that timer under test control.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  describe('reindex()', () => {
    it('re-indexes all documents, tells the user the index is rebuilding and resolves true', async () => {
      const worker = await elasticsearchWorker();
      deferIndexing();

      await expect(worker.repositoryIndexer.reindex()).resolves.toBe(true);

      expect(operationCalls('Elasticsearch.Index')).toEqual([{ params: {}, input: undefined }]);
      expect(chrome.__fake.notifications.shown()).toEqual({
        [NOTIFICATION_ID]: indexingNotification('Your repository index is rebuilding (all documents).'),
      });
    });

    it('re-indexes the documents of an NXQL query and quotes the query in the message', async () => {
      const worker = await elasticsearchWorker();
      deferIndexing();

      await expect(worker.repositoryIndexer.reindex(QUERY)).resolves.toBe(true);

      expect(operationCalls('Elasticsearch.Index')).toEqual([{ params: {}, input: QUERY }]);
      expect(chrome.__fake.notifications.shown()).toEqual({
        [NOTIFICATION_ID]: indexingNotification(QUERY_MESSAGE),
      });
    });

    it('re-indexes a single document given by its id', async () => {
      const worker = await elasticsearchWorker();
      deferIndexing();

      await expect(worker.repositoryIndexer.reindex(DOCUMENT_ID)).resolves.toBe(true);

      expect(operationCalls('Elasticsearch.Index')).toEqual([{ params: {}, input: DOCUMENT_ID }]);
      expect(chrome.__fake.notifications.shown()[NOTIFICATION_ID].message)
        .toBe('Your repository index is rebuilding ("2c8d4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e").');
    });

    it('waits for Elasticsearch.WaitForIndexing and then cancels the notification', async () => {
      const worker = await elasticsearchWorker();
      const indexing = deferIndexing();

      await worker.repositoryIndexer.reindex();
      await flushPromises();

      expect(operationCalls('Elasticsearch.WaitForIndexing')).toEqual([{ params: {}, input: undefined }]);
      expect(Object.keys(chrome.__fake.notifications.shown())).toEqual([NOTIFICATION_ID]);
      expect(chrome.__fake.calls('notifications.clear')).toEqual([]);

      indexing.finish();
      await flushPromises();

      expect(chrome.__fake.notifications.shown()).toEqual({});
      expect(chrome.__fake.calls('notifications.clear'))
        .toEqual([{ path: 'notifications.clear', args: [NOTIFICATION_ID] }]);
    });

    it('rejects with the failure, shows no indexing notification and does not wait when Elasticsearch.Index cannot be reached', async () => {
      const worker = await elasticsearchWorker();
      deferIndexing();
      const failure = new TypeError('Failed to fetch');
      nuxeoServer.operations['Elasticsearch.Index'] = () => { throw failure; };

      await expect(worker.repositoryIndexer.reindex()).rejects.toBe(failure);
      await flushPromises();

      // Only the indexing notification is checked: the pre-MV3 code showed an error notification here.
      expect(chrome.__fake.notifications.shown()).not.toHaveProperty([NOTIFICATION_ID]);
      expect(operationCalls('Elasticsearch.WaitForIndexing')).toEqual([]);
    });

    it('rejects with an IndexingError carrying the cause when the notification cannot be shown', async () => {
      const worker = await elasticsearchWorker();
      chrome.__fake.failNext('notifications.create', 'Notifications are disabled.');

      const error = await worker.repositoryIndexer.reindex().catch((cause) => cause);
      await flushPromises();

      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe(ALL_DOCUMENTS_MESSAGE);
      expect(error.cause).toBeInstanceOf(Error);
      expect(error.cause.message).toBe('Failed to create notification');
      expect(error.cause.cause).toEqual({ message: 'Notifications are disabled.' });
      expect(operationCalls('Elasticsearch.Index')).toEqual([{ params: {}, input: undefined }]);
      expect(operationCalls('Elasticsearch.WaitForIndexing')).toEqual([]);
    });

    it('shows the server error notification when Elasticsearch.Index answers with an HTTP error', async () => {
      const worker = await elasticsearchWorker();
      deferIndexing();
      nuxeoServer.operations['Elasticsearch.Index'] = () => {
        throw httpError(500, { message: 'Elasticsearch is not available' });
      };

      // Whether reindex() resolves or rejects is not pinned: it resolves true today (KD-12).
      await worker.repositoryIndexer.reindex().catch(() => {});
      await flushPromises();

      expect(chrome.__fake.notifications.shown()['nuxeo-web-extension-server_error']).toEqual({
        type: 'basic',
        requireInteraction: false,
        iconUrl: '../images/access_denied.png',
        title: 'Server Error',
        message: 'Please ensure that Dev Mode is activated.',
      });
    });

    it.fails('KD-12: rejects and shows no indexing notification when Elasticsearch.Index answers with an HTTP error', async () => {
      const worker = await elasticsearchWorker();
      // Indexing never ends here, so an indexing notification shown by mistake would stay visible.
      deferIndexing();
      nuxeoServer.operations['Elasticsearch.Index'] = () => {
        throw httpError(500, { message: 'Elasticsearch is not available' });
      };

      await expect(worker.repositoryIndexer.reindex()).rejects.toThrow();
      await flushPromises();

      expect(chrome.__fake.notifications.shown()).not.toHaveProperty([NOTIFICATION_ID]);
    });
  });

  describe('waitForIndexing()', () => {
    it('shares one pending wait between callers', async () => {
      const worker = await elasticsearchWorker();
      const indexing = deferIndexing();

      const first = worker.repositoryIndexer.waitForIndexing();
      const second = worker.repositoryIndexer.waitForIndexing();
      await flushPromises();

      expect(indexing.pending()).toBe(1);
      expect(operationCalls('Elasticsearch.WaitForIndexing')).toHaveLength(1);

      // A single answer from the server ends both waits.
      indexing.finish();
      await Promise.all([first, second]);
      expect(chrome.__fake.calls('notifications.clear'))
        .toEqual([{ path: 'notifications.clear', args: [NOTIFICATION_ID] }]);
    });

    it('cancels the indexing notification once indexing is done', async () => {
      const worker = await elasticsearchWorker();
      await worker.desktopNotifier.notify('repository-reindexing', indexingNotification(ALL_DOCUMENTS_MESSAGE));

      await worker.repositoryIndexer.waitForIndexing();

      expect(chrome.__fake.notifications.shown()).toEqual({});
      expect(chrome.__fake.calls('notifications.clear'))
        .toEqual([{ path: 'notifications.clear', args: [NOTIFICATION_ID] }]);
    });

    it('reuses the pending wait when the repository is re-indexed again before indexing is done', async () => {
      const worker = await elasticsearchWorker();
      const indexing = deferIndexing();

      await worker.repositoryIndexer.reindex();
      await flushPromises();
      await worker.repositoryIndexer.reindex(QUERY);
      await flushPromises();

      expect(operationCalls('Elasticsearch.Index')).toEqual([
        { params: {}, input: undefined },
        { params: {}, input: QUERY },
      ]);
      expect(operationCalls('Elasticsearch.WaitForIndexing')).toHaveLength(1);

      indexing.finish();
      await flushPromises();
      expect(chrome.__fake.notifications.shown()).toEqual({});
    });

    it('starts a new wait once the previous one is done', async () => {
      const worker = await elasticsearchWorker();
      const indexing = deferIndexing();

      const first = worker.repositoryIndexer.waitForIndexing();
      await flushPromises();
      indexing.finish();
      await first;

      const second = worker.repositoryIndexer.waitForIndexing();
      await flushPromises();

      expect(operationCalls('Elasticsearch.WaitForIndexing')).toHaveLength(2);
      indexing.finish();
      await second;
    });

    it('keeps waiting for a long indexing after its notification timed out, then accepts a new re-index', async () => {
      const worker = await elasticsearchWorker();
      const indexing = deferIndexing();
      await worker.repositoryIndexer.reindex();
      await flushPromises();

      // Outside development mode the notification disappears after 10 s, indexing goes on.
      await vi.advanceTimersByTimeAsync(10000);
      await flushPromises();
      expect(chrome.__fake.notifications.shown()).toEqual({});

      indexing.finish();
      await flushPromises();
      await worker.repositoryIndexer.reindex(QUERY);
      await flushPromises();

      expect(operationCalls('Elasticsearch.WaitForIndexing')).toHaveLength(2);
      expect(chrome.__fake.notifications.shown()).toEqual({
        [NOTIFICATION_ID]: indexingNotification(QUERY_MESSAGE),
      });
    });

    it.fails('KD-49: waits for indexing again after a wait that failed', async () => {
      const worker = await elasticsearchWorker();
      const indexing = deferIndexing();
      await worker.repositoryIndexer.reindex();
      // The wait started by reindex(), which nobody else awaits; settled here so it does not leak.
      const failedWait = worker.repositoryIndexer.waitForIndexing();
      await flushPromises();
      indexing.fail(new TypeError('Failed to fetch'));
      await failedWait.catch(() => {});

      await worker.repositoryIndexer.reindex();
      await flushPromises();

      expect(operationCalls('Elasticsearch.WaitForIndexing')).toHaveLength(2);
    });

    it.fails('KD-49: handles the failure of the wait that reindex() started', async () => {
      const worker = await elasticsearchWorker();
      const indexing = deferIndexing();

      const leaked = await captureUnhandledRejections(async () => {
        await worker.repositoryIndexer.reindex();
        await flushPromises();
        indexing.fail(new TypeError('Failed to fetch'));
      });

      expect(leaked).toEqual([]);
    });
  });

  describe('through the service worker messaging', () => {
    it('re-indexes all documents or an NXQL query from the popup', async () => {
      const worker = await elasticsearchWorker();
      const popup = await openBridge(worker);

      await expect(popup.repositoryIndexer.reindex()).resolves.toBe(true);
      await flushPromises();
      await expect(popup.repositoryIndexer.reindex(QUERY)).resolves.toBe(true);
      await flushPromises();

      expect(operationCalls('Elasticsearch.Index')).toEqual([
        { params: {}, input: undefined },
        { params: {}, input: QUERY },
      ]);
      expect(operationCalls('Elasticsearch.WaitForIndexing')).toHaveLength(2);
      expect(chrome.__fake.notifications.shown()).toEqual({});
    });
  });
});

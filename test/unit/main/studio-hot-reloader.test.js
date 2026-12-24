// Unit tests for StudioHotReloader (src/main/studio-hot-reloader.js): the popup's
// Studio hot reload (Service.HotReloadStudioSnapshot), the 'hot_reload' desktop
// notification and the stored dependency mismatch behind the popup's dialog.
// connectedWorker() connects, as the popup leaves it, to a 2023.10 development
// server registered to a Studio project.
import {
  beforeEach, describe, expect, it, vi,
} from 'vitest';

import { httpError, nuxeoServer } from '../support/fake-nuxeo';
import {
  connectedWorker, createWorker, jsonResponse, openBridge,
} from '../support/helpers';

const HOT_RELOAD = 'Service.HotReloadStudioSnapshot';
const NOTIFICATION_ID = 'nuxeo-web-extension-hot_reload';
const MISMATCH_KEY = 'nuxeo-browser-extension.studioDependenciesMismatch';
const NUXEO_ICON = '../images/nuxeo-128.png';
const ACCESS_DENIED_ICON = '../images/access_denied.png';

// Status entries as Service.HotReloadStudioSnapshot reports them.
const success = { status: 'success', message: 'Studio package installed.' };
const failure = { status: 'error', message: 'No snapshot package was found.' };
const updateInProgress = { status: 'updateInProgress', message: 'Update in progress.' };
const mismatch = {
  status: 'DEPENDENCY_MISMATCH',
  message: 'Some dependencies of the Studio package are not installed.',
  deps: ['nuxeo-web-ui', 'nuxeo-drive'],
};

const notificationOf = (title, message, iconUrl) => ({
  type: 'basic',
  requireInteraction: false,
  iconUrl,
  title,
  message,
});

// The server answers the hot reload with a list holding one status entry. Each
// answer is a fresh copy, so a resolved value never aliases the expected entry.
const answerHotReload = (entry) => {
  nuxeoServer.operations[HOT_RELOAD] = () => [structuredClone(entry)];
};

const hotReloadCalls = () => nuxeoServer.callsOf('operation')
  .filter((call) => call.id === HOT_RELOAD)
  .map(({ params, input }) => ({ params, input }));

const storedMismatch = () => chrome.__fake.storage.local.dump()[MISMATCH_KEY];

describe('StudioHotReloader', () => {
  beforeEach(() => {
    // Notifications auto-clear after 10 s outside development mode; keep that timer under test control.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  describe('reload()', () => {
    it('runs Service.HotReloadStudioSnapshot with validation by default', async () => {
      const worker = await connectedWorker();
      answerHotReload(success);

      await worker.studioHotReloader.reload();

      expect(hotReloadCalls()).toEqual([{ params: { validate: true }, input: undefined }]);
    });

    it('runs Service.HotReloadStudioSnapshot without validation for a forced hot reload', async () => {
      const worker = await connectedWorker();
      answerHotReload(success);

      await worker.studioHotReloader.reload(false);

      expect(hotReloadCalls()).toEqual([{ params: { validate: false }, input: undefined }]);
    });

    it('notifies a successful hot reload with the server message and resolves the status entry', async () => {
      const worker = await connectedWorker();
      answerHotReload(success);

      await expect(worker.studioHotReloader.reload())
        .resolves.toEqual({ response: success, dependenciesMismatch: [] });

      expect(chrome.__fake.notifications.shown()).toEqual({
        [NOTIFICATION_ID]: notificationOf('Success!', 'Studio package installed.', NUXEO_ICON),
      });
      expect(storedMismatch()).toEqual([]);
    });

    it('notifies an error status with the server message and the access denied icon', async () => {
      const worker = await connectedWorker();
      answerHotReload(failure);

      await expect(worker.studioHotReloader.reload())
        .resolves.toEqual({ response: failure, dependenciesMismatch: [] });

      expect(chrome.__fake.notifications.shown()).toEqual({
        [NOTIFICATION_ID]: notificationOf('Error', 'No snapshot package was found.', ACCESS_DENIED_ICON),
      });
      expect(storedMismatch()).toEqual([]);
    });

    it('notifies a hot reload already in progress as an error', async () => {
      const worker = await connectedWorker();
      answerHotReload(updateInProgress);

      await expect(worker.studioHotReloader.reload())
        .resolves.toEqual({ response: updateInProgress, dependenciesMismatch: [] });

      expect(chrome.__fake.notifications.shown()).toEqual({
        [NOTIFICATION_ID]: notificationOf('Error', 'Update in progress.', ACCESS_DENIED_ICON),
      });
    });

    it('notifies a dependency mismatch, stores the missing dependencies and resolves them', async () => {
      const worker = await connectedWorker();
      answerHotReload(mismatch);

      await expect(worker.studioHotReloader.reload())
        .resolves.toEqual({ response: mismatch, dependenciesMismatch: ['nuxeo-web-ui', 'nuxeo-drive'] });

      expect(chrome.__fake.notifications.shown()).toEqual({
        [NOTIFICATION_ID]: notificationOf(
          'Dependency Mismatch',
          'Some dependencies of the Studio package are not installed.',
          ACCESS_DENIED_ICON,
        ),
      });
      expect(storedMismatch()).toEqual(['nuxeo-web-ui', 'nuxeo-drive']);
      await expect(worker.studioHotReloader.dependenciesMismatch()).resolves.toEqual(['nuxeo-web-ui', 'nuxeo-drive']);
    });

    it('clears the stored dependency mismatch once a forced hot reload succeeds', async () => {
      const worker = await connectedWorker();
      answerHotReload(mismatch);
      await worker.studioHotReloader.reload();

      answerHotReload(success);
      await worker.studioHotReloader.reload(false);

      expect(hotReloadCalls()).toEqual([
        { params: { validate: true }, input: undefined },
        { params: { validate: false }, input: undefined },
      ]);
      expect(storedMismatch()).toEqual([]);
      await expect(worker.studioHotReloader.dependenciesMismatch()).resolves.toEqual([]);
    });

    it('shows the access denied notification, rejects and keeps the stored mismatch when the server answers HTTP 401', async () => {
      const worker = await connectedWorker();
      chrome.__fake.storage.local.seed({ [MISMATCH_KEY]: ['nuxeo-web-ui'] });
      nuxeoServer.operations[HOT_RELOAD] = () => { throw httpError(401, { message: 'Unauthorized' }); };

      // The rejection reason is not pinned: today it is a TypeError (KD-12, KD-16).
      await expect(worker.studioHotReloader.reload()).rejects.toThrow();

      expect(chrome.__fake.notifications.shown()).toEqual({
        'nuxeo-web-extension-access_denied': notificationOf(
          'Access denied!',
          'You should login to interact with the nuxeo web extension.',
          ACCESS_DENIED_ICON,
        ),
      });
      expect(storedMismatch()).toEqual(['nuxeo-web-ui']);
    });

    it('rejects with the "Not connected to Nuxeo" error and its server error notification when no Nuxeo tab is active', async () => {
      chrome.__fake.storage.local.seed({ [MISMATCH_KEY]: ['nuxeo-web-ui'] });
      const worker = createWorker();
      answerHotReload(success);
      chrome.__fake.tabs.setActive({ id: 3, url: 'chrome://extensions/' });

      // The error comes from serverConnector.asRuntimeInfo(), which the hot reload error
      // handling calls before anything else; the popup shows its notification in its alert.
      const error = await worker.studioHotReloader.reload().catch((cause) => cause);

      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('Not connected to Nuxeo');
      // The popup alert reads the id and the title, message and icon of the notification.
      expect(error.notification).toMatchObject({
        id: 'server_error',
        options: {
          title: 'Server Error',
          message: 'Please ensure that Dev Mode is activated.',
          iconUrl: ACCESS_DENIED_ICON,
        },
      });
      expect(hotReloadCalls()).toEqual([]);
      expect(chrome.__fake.notifications.shown()).toEqual({});
      expect(storedMismatch()).toEqual(['nuxeo-web-ui']);
    });

    // The client reports the server version as serverVersion (a ServerVersion); the
    // error handling reads nuxeo.version, which the client does not have (KD-16).
    it.fails('KD-16: rejects with the original failure when the hot reload request fails', async () => {
      const worker = await connectedWorker();
      const unreachable = new TypeError('Failed to fetch');
      nuxeoServer.operations[HOT_RELOAD] = () => { throw unreachable; };

      await expect(worker.studioHotReloader.reload()).rejects.toBe(unreachable);
    });

    it.fails('KD-16: rejects with the notification failure when the hot reload result cannot be shown', async () => {
      const worker = await connectedWorker();
      answerHotReload(success);
      chrome.__fake.failNext('notifications.create', 'Notifications are disabled.');

      await expect(worker.studioHotReloader.reload()).rejects.toThrow('Failed to create notification');
    });

    it.fails('KD-12, KD-16: rejects with the HTTP error when the server refuses the hot reload', async () => {
      const worker = await connectedWorker();
      nuxeoServer.operations[HOT_RELOAD] = () => { throw httpError(401, { message: 'Unauthorized' }); };

      await expect(worker.studioHotReloader.reload())
        .rejects.toSatisfy((error) => error.response instanceof Response && error.response.status === 401);
    });

    // Servers whose hot reload answers 204 No Content (the repository README: "Nuxeo 8.2 +") get '{}' from
    // executeOperation, but reload() looks for a 204 in the first list entry, which no
    // server sends; that entry branch is part of this defect and is not pinned.
    it.fails('KD-47: notifies a completed hot reload when the server answers 204 No Content', async () => {
      const worker = await connectedWorker();
      nuxeoServer.operations[HOT_RELOAD] = () => jsonResponse(null, { status: 204, contentType: null });

      await expect(worker.studioHotReloader.reload()).resolves.toMatchObject({ dependenciesMismatch: [] });

      expect(chrome.__fake.notifications.shown()).toEqual({
        [NOTIFICATION_ID]: notificationOf('Success!', 'A Hot Reload has successfully been completed.', NUXEO_ICON),
      });
    });

    // Whether such a status deserves a notification is left open; resolving is the intended part.
    it.fails('KD-48: resolves the status entry for a status it does not know', async () => {
      const worker = await connectedWorker();
      const unknown = { status: 'warning', message: 'Studio package installed with warnings.' };
      answerHotReload(unknown);

      await expect(worker.studioHotReloader.reload())
        .resolves.toEqual({ response: unknown, dependenciesMismatch: [] });
    });
  });

  describe('dependenciesMismatch()', () => {
    it('resolves an empty list when no hot reload reported a mismatch', async () => {
      const worker = createWorker();

      await expect(worker.studioHotReloader.dependenciesMismatch()).resolves.toEqual([]);
    });

    it('resolves the mismatch stored before the service worker restarted', async () => {
      chrome.__fake.storage.local.seed({ [MISMATCH_KEY]: ['nuxeo-web-ui', 'nuxeo-drive'] });
      const worker = createWorker();

      await expect(worker.studioHotReloader.dependenciesMismatch()).resolves.toEqual(['nuxeo-web-ui', 'nuxeo-drive']);
    });
  });

  describe('reset()', () => {
    it.fails('KD-15: clears the stored dependency mismatch', async () => {
      chrome.__fake.storage.local.seed({ [MISMATCH_KEY]: ['nuxeo-web-ui', 'nuxeo-drive'] });
      const worker = createWorker();

      await Promise.resolve().then(() => worker.studioHotReloader.reset());

      expect(storedMismatch()).toEqual([]);
      await expect(worker.studioHotReloader.dependenciesMismatch()).resolves.toEqual([]);
    });
  });

  describe('through the service worker messaging', () => {
    it('serves the popup hot reload button and its dependency mismatch dialog', async () => {
      const worker = await connectedWorker();
      const popup = await openBridge(worker);

      answerHotReload(mismatch);
      await expect(popup.studioHotReloader.reload())
        .resolves.toEqual({ response: mismatch, dependenciesMismatch: ['nuxeo-web-ui', 'nuxeo-drive'] });
      await expect(popup.studioHotReloader.dependenciesMismatch()).resolves.toEqual(['nuxeo-web-ui', 'nuxeo-drive']);

      answerHotReload(success);
      await expect(popup.studioHotReloader.reload(false))
        .resolves.toEqual({ response: success, dependenciesMismatch: [] });
      await expect(popup.studioHotReloader.dependenciesMismatch()).resolves.toEqual([]);

      expect(hotReloadCalls()).toEqual([
        { params: { validate: true }, input: undefined },
        { params: { validate: false }, input: undefined },
      ]);
    });
  });
});

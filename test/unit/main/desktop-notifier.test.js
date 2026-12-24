// Unit tests for DesktopNotifier (src/main/desktop-notifier.js): the desktop
// notifications that the popup and the other components show through
// chrome.notifications.
import {
  beforeEach, describe, expect, it, vi,
} from 'vitest';

import {
  connectedWorker, createWorker, flushPromises, openBridge,
} from '../support/helpers';

const DEFAULT_ICON = '../images/nuxeo-128.png';
const ACCESS_DENIED_ICON = '../images/access_denied.png';

// What the popup shows when the server is not associated with a Studio project.
const noStudioProject = {
  title: 'No associated Studio project',
  message: 'If you\'d like to use this function, please associate your Nuxeo server with a studio project',
  iconUrl: ACCESS_DENIED_ICON,
};

const hotReloadSuccess = {
  title: 'Success!',
  message: 'Studio package installed.',
};

const hotReloadInProgress = {
  title: 'Error',
  message: 'Update in progress.',
  iconUrl: ACCESS_DENIED_ICON,
};

const dependencyCheck = {
  title: 'Check Dependencies',
  message: 'Please check that the following dependencies are installed:',
  requireInteraction: true,
};

const shownIds = () => Object.keys(chrome.__fake.notifications.shown());

describe('DesktopNotifier', () => {
  beforeEach(() => {
    // notify() schedules a 10 s auto-clear outside development mode; keep that timer under test control.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  describe('notify()', () => {
    it('shows a basic notification under a namespaced id with the default icon and resolves it', async () => {
      const { desktopNotifier } = createWorker();
      const options = {
        type: 'basic',
        requireInteraction: false,
        iconUrl: DEFAULT_ICON,
        title: 'Success!',
        message: 'Studio package installed.',
      };

      await expect(desktopNotifier.notify('hot_reload', hotReloadSuccess))
        .resolves.toEqual({ id: 'nuxeo-web-extension-hot_reload', options });
      expect(chrome.__fake.notifications.shown()).toEqual({ 'nuxeo-web-extension-hot_reload': options });
    });

    it('keeps the icon given by the caller', async () => {
      const { desktopNotifier } = createWorker();

      await desktopNotifier.notify('no_studio_project', noStudioProject);

      expect(chrome.__fake.notifications.shown()).toEqual({
        'nuxeo-web-extension-no_studio_project': {
          type: 'basic',
          requireInteraction: false,
          iconUrl: ACCESS_DENIED_ICON,
          title: 'No associated Studio project',
          message: 'If you\'d like to use this function, please associate your Nuxeo server with a studio project',
        },
      });
    });

    it('shows an image notification when an image is given', async () => {
      const { desktopNotifier } = createWorker();

      const { options } = await desktopNotifier.notify('json', {
        title: 'JSON',
        message: 'Document JSON',
        imageUrl: '../images/json-exp.png',
      });

      expect(options).toEqual({
        type: 'image',
        requireInteraction: false,
        iconUrl: DEFAULT_ICON,
        title: 'JSON',
        message: 'Document JSON',
        imageUrl: '../images/json-exp.png',
      });
      expect(chrome.__fake.notifications.shown()['nuxeo-web-extension-json']).toEqual(options);
    });

    it('replaces the notification shown under the same id', async () => {
      const { desktopNotifier } = createWorker();

      await desktopNotifier.notify('hot_reload', hotReloadSuccess);
      await desktopNotifier.notify('hot_reload', hotReloadInProgress);

      expect(chrome.__fake.notifications.shown()).toEqual({
        'nuxeo-web-extension-hot_reload': {
          type: 'basic',
          requireInteraction: false,
          iconUrl: ACCESS_DENIED_ICON,
          title: 'Error',
          message: 'Update in progress.',
        },
      });
    });
  });

  describe('automatic clearing', () => {
    it('clears the notification 10 seconds after showing it outside development mode', async () => {
      const { desktopNotifier } = createWorker();
      await desktopNotifier.notify('hot_reload', hotReloadSuccess);

      await vi.advanceTimersByTimeAsync(9999);
      await flushPromises();
      expect(shownIds()).toEqual(['nuxeo-web-extension-hot_reload']);

      await vi.advanceTimersByTimeAsync(1);
      await flushPromises();
      expect(shownIds()).toEqual([]);
      expect(chrome.__fake.calls('notifications.clear'))
        .toEqual([{ path: 'notifications.clear', args: ['nuxeo-web-extension-hot_reload'] }]);
    });

    it('never clears the notification in development mode', async () => {
      const { desktopNotifier } = createWorker({ developmentMode: true });
      await desktopNotifier.notify('hot_reload', hotReloadSuccess);

      await vi.advanceTimersByTimeAsync(60000);
      await flushPromises();

      expect(shownIds()).toEqual(['nuxeo-web-extension-hot_reload']);
      expect(chrome.__fake.calls('notifications.clear')).toEqual([]);
    });

    it('clears the notification after the timeout given as third argument', async () => {
      const { desktopNotifier } = createWorker();
      await desktopNotifier.notify('hot_reload', hotReloadSuccess, 2000);

      await vi.advanceTimersByTimeAsync(1999);
      await flushPromises();
      expect(shownIds()).toEqual(['nuxeo-web-extension-hot_reload']);

      await vi.advanceTimersByTimeAsync(1);
      await flushPromises();
      expect(shownIds()).toEqual([]);
    });

    it.fails('KD-51: keeps a notification shown again under the same id for its own 10 seconds', async () => {
      const { desktopNotifier } = createWorker();
      await desktopNotifier.notify('hot_reload', hotReloadSuccess);
      await vi.advanceTimersByTimeAsync(5000);
      await desktopNotifier.notify('hot_reload', hotReloadInProgress);

      await vi.advanceTimersByTimeAsync(5000);
      await flushPromises();
      expect(shownIds()).toEqual(['nuxeo-web-extension-hot_reload']);

      await vi.advanceTimersByTimeAsync(5000);
      await flushPromises();
      expect(shownIds()).toEqual([]);
    });
  });

  describe('notifications requiring interaction', () => {
    it('resolves only once the user clicks that notification', async () => {
      const { desktopNotifier } = createWorker();
      let acknowledged;
      const pending = desktopNotifier.notify('dependency-check', dependencyCheck)
        .then((notification) => { acknowledged = notification; });
      await flushPromises();
      expect(shownIds()).toEqual(['nuxeo-web-extension-dependency-check']);
      expect(acknowledged).toBeUndefined();

      chrome.__fake.notifications.click('nuxeo-web-extension-hot_reload');
      await flushPromises();
      expect(acknowledged).toBeUndefined();

      chrome.__fake.notifications.click('nuxeo-web-extension-dependency-check');
      await pending;
      expect(acknowledged).toEqual({
        id: 'nuxeo-web-extension-dependency-check',
        options: {
          type: 'basic',
          requireInteraction: true,
          iconUrl: DEFAULT_ICON,
          title: 'Check Dependencies',
          message: 'Please check that the following dependencies are installed:',
        },
      });
    });

    it('never clears a notification that requires interaction', async () => {
      const { desktopNotifier } = createWorker();
      desktopNotifier.notify('dependency-check', dependencyCheck);
      await flushPromises();

      await vi.advanceTimersByTimeAsync(60000);
      await flushPromises();

      expect(shownIds()).toEqual(['nuxeo-web-extension-dependency-check']);
      expect(chrome.__fake.calls('notifications.clear')).toEqual([]);
    });

    it.fails('KD-50: stops listening for clicks once the notification was clicked', async () => {
      const { desktopNotifier } = createWorker();
      const pending = desktopNotifier.notify('dependency-check', dependencyCheck);
      await flushPromises();

      chrome.__fake.notifications.click('nuxeo-web-extension-dependency-check');
      await pending;

      expect(chrome.notifications.onClicked.listeners()).toEqual([]);
    });
  });

  describe('notification failures', () => {
    it('rejects with "Failed to create notification", carrying the chrome error and the notification', async () => {
      const { desktopNotifier } = createWorker();
      chrome.__fake.failNext('notifications.create', 'Notifications are disabled.');

      const error = await desktopNotifier.notify('hot_reload', hotReloadSuccess).catch((cause) => cause);

      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('Failed to create notification');
      expect(error.cause).toEqual({ message: 'Notifications are disabled.' });
      expect(error.info.options).toEqual({
        type: 'basic',
        requireInteraction: false,
        iconUrl: DEFAULT_ICON,
        title: 'Success!',
        message: 'Studio package installed.',
      });
      expect(shownIds()).toEqual([]);
    });
  });

  describe('cancel()', () => {
    it('clears the namespaced notification and resolves true', async () => {
      const { desktopNotifier } = createWorker();
      await desktopNotifier.notify('no_studio_project', noStudioProject);

      await expect(desktopNotifier.cancel('no_studio_project')).resolves.toBe(true);

      expect(shownIds()).toEqual([]);
      expect(chrome.__fake.calls('notifications.clear'))
        .toEqual([{ path: 'notifications.clear', args: ['nuxeo-web-extension-no_studio_project'] }]);
    });

    it('resolves false when that notification is not shown', async () => {
      const { desktopNotifier } = createWorker();

      await expect(desktopNotifier.cancel('no_studio_project')).resolves.toBe(false);
    });

    it('rejects with the chrome error when the notification cannot be cleared', async () => {
      const { desktopNotifier } = createWorker();
      chrome.__fake.failNext('notifications.clear', 'Cannot clear the notification.');

      await expect(desktopNotifier.cancel('no_studio_project'))
        .rejects.toMatchObject({ message: 'Cannot clear the notification.' });
    });
  });

  describe('through the service worker messaging', () => {
    it('shows and cancels the popup notification for a server without Studio project', async () => {
      const popup = await openBridge(await connectedWorker());
      const options = {
        type: 'basic',
        requireInteraction: false,
        iconUrl: ACCESS_DENIED_ICON,
        title: 'No associated Studio project',
        message: 'If you\'d like to use this function, please associate your Nuxeo server with a studio project',
      };

      await expect(popup.desktopNotifier.notify('no_studio_project', noStudioProject))
        .resolves.toEqual({ id: 'nuxeo-web-extension-no_studio_project', options });
      expect(chrome.__fake.notifications.shown()).toEqual({ 'nuxeo-web-extension-no_studio_project': options });

      await expect(popup.desktopNotifier.cancel('no_studio_project')).resolves.toBe(true);
      expect(shownIds()).toEqual([]);
    });
  });
});

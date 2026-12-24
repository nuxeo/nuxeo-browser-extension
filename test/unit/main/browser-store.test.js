// BrowserStore (src/main/browser-store.js): the namespaced chrome.storage.local
// wrapper behind the popup options (highlight), StudioHotReloader, JsonHighlighter,
// ConnectLocator, the content script and componentInventory.reset().
import {
  describe, expect, it, vi,
} from 'vitest';

import { createWorker, openBridge } from '../support/helpers';

const local = () => chrome.__fake.storage.local;

describe('BrowserStore', () => {
  describe('set()', () => {
    it('stores each entry under the nuxeo-browser-extension. namespace', async () => {
      const { browserStore } = createWorker();
      await browserStore.set({ highlight: false, studioDependenciesMismatch: ['nuxeo-web-ui-2023.2.0'] });
      expect(local().dump()).toEqual({
        'nuxeo-browser-extension.highlight': false,
        'nuxeo-browser-extension.studioDependenciesMismatch': ['nuxeo-web-ui-2023.2.0'],
      });
    });

    it('resolves the entries it was given', async () => {
      const { browserStore } = createWorker();
      await expect(browserStore.set({ highlight: true, studioDependenciesMismatch: [] }))
        .resolves.toEqual({ highlight: true, studioDependenciesMismatch: [] });
    });

    it('replaces the stored value of its keys and leaves the other keys untouched', async () => {
      local().seed({
        'nuxeo-browser-extension.highlight': true,
        'nuxeo-browser-extension.studioDependenciesMismatch': ['nuxeo-web-ui-2023.2.0'],
        'unrelated-key': 'kept',
      });
      const { browserStore } = createWorker();
      await browserStore.set({ highlight: false });
      expect(local().dump()).toEqual({
        'nuxeo-browser-extension.highlight': false,
        'nuxeo-browser-extension.studioDependenciesMismatch': ['nuxeo-web-ui-2023.2.0'],
        'unrelated-key': 'kept',
      });
    });

    it('rejects with the runtime.lastError message and stores nothing when Chrome fails to write', async () => {
      chrome.__fake.failNext('storage.local.set', 'QUOTA_BYTES quota exceeded');
      const { browserStore } = createWorker();
      await expect(browserStore.set({ highlight: false })).rejects.toThrow('QUOTA_BYTES quota exceeded');
      expect(local().dump()).toEqual({});
    });
  });

  describe('get() with an object of defaults', () => {
    it('resolves the stored value of each key and leaves the stored values unchanged', async () => {
      const stored = {
        'nuxeo-browser-extension.highlight': false,
        'nuxeo-browser-extension.studioDependenciesMismatch': ['nuxeo-web-ui-2023.2.0'],
      };
      local().seed(stored);
      const { browserStore } = createWorker();
      await expect(browserStore.get({ highlight: true, studioDependenciesMismatch: [] }))
        .resolves.toEqual({ highlight: false, studioDependenciesMismatch: ['nuxeo-web-ui-2023.2.0'] });
      expect(local().dump()).toEqual(stored);
    });

    it('resolves the default of a missing key and stores it', async () => {
      const { browserStore } = createWorker();
      await expect(browserStore.get({ highlight: true })).resolves.toEqual({ highlight: true });
      expect(local().dump()).toEqual({ 'nuxeo-browser-extension.highlight': true });
    });

    it('stores only the defaults of the missing keys', async () => {
      local().seed({ 'nuxeo-browser-extension.highlight': false });
      const { browserStore } = createWorker();
      await expect(browserStore.get({ highlight: true, studioDependenciesMismatch: [] }))
        .resolves.toEqual({ highlight: false, studioDependenciesMismatch: [] });
      expect(local().dump()).toEqual({
        'nuxeo-browser-extension.highlight': false,
        'nuxeo-browser-extension.studioDependenciesMismatch': [],
      });
    });

    it('calls a function default only when its key is missing, and stores its result', async () => {
      const { browserStore } = createWorker();
      const firstDefault = vi.fn(() => 'generated-id');
      await expect(browserStore.get({ installationId: firstDefault }))
        .resolves.toEqual({ installationId: 'generated-id' });
      expect(firstDefault).toHaveBeenCalledTimes(1);
      expect(firstDefault).toHaveBeenCalledWith();
      expect(local().dump()).toEqual({ 'nuxeo-browser-extension.installationId': 'generated-id' });

      const secondDefault = vi.fn(() => 'another-id');
      await expect(browserStore.get({ installationId: secondDefault }))
        .resolves.toEqual({ installationId: 'generated-id' });
      expect(secondDefault).not.toHaveBeenCalled();
    });

    it('resolves an undefined default without storing it, as Chrome skips undefined values', async () => {
      const { browserStore } = createWorker();
      await expect(browserStore.get({ credentials: undefined })).resolves.toEqual({ credentials: undefined });
      expect(local().dump()).toEqual({});
    });

    it('resolves a stored null instead of the default', async () => {
      local().seed({ 'nuxeo-browser-extension.credentials': null });
      const { browserStore } = createWorker();
      await expect(browserStore.get({ credentials: 'default' })).resolves.toEqual({ credentials: null });
      expect(local().dump()).toEqual({ 'nuxeo-browser-extension.credentials': null });
    });

    it('ignores a value stored under the same key outside its namespace', async () => {
      local().seed({ highlight: false });
      const { browserStore } = createWorker();
      await expect(browserStore.get({ highlight: true })).resolves.toEqual({ highlight: true });
      expect(local().dump()).toEqual({ highlight: false, 'nuxeo-browser-extension.highlight': true });
    });

    it('rejects with the storage error and stores nothing when Chrome fails to read', async () => {
      chrome.__fake.failNext('storage.local.get', 'IO error: database is locked');
      const { browserStore } = createWorker();
      await expect(browserStore.get({ highlight: true })).rejects.toThrow('IO error: database is locked');
      expect(local().dump()).toEqual({});
    });

    it('rejects with the storage error when Chrome fails to store a missing default', async () => {
      chrome.__fake.failNext('storage.local.set', 'QUOTA_BYTES quota exceeded');
      const { browserStore } = createWorker();
      await expect(browserStore.get({ highlight: true })).rejects.toThrow('QUOTA_BYTES quota exceeded');
      expect(local().dump()).toEqual({});
    });
  });

  describe('get() with an array of keys, as src/content/main.js calls it', () => {
    // KD-06: get() walks Object.keys(['server']), i.e. the index '0', so it resolves
    // { 0: undefined }. Its write of '<namespace>0' carries an undefined value, which
    // Chrome drops, so storage stays unchanged (pinned by the next test).
    it.fails('KD-06: resolves the stored value of each requested key', async () => {
      local().seed({ 'nuxeo-browser-extension.server': 'http://localhost:8080/nuxeo' });
      const { browserStore } = createWorker();
      await expect(browserStore.get(['server'])).resolves.toEqual({ server: 'http://localhost:8080/nuxeo' });
    });

    it('leaves storage unchanged', async () => {
      local().seed({ 'nuxeo-browser-extension.server': 'http://localhost:8080/nuxeo' });
      const { browserStore } = createWorker();
      await browserStore.get(['server', 'highlight']);
      expect(local().dump()).toEqual({ 'nuxeo-browser-extension.server': 'http://localhost:8080/nuxeo' });
    });
  });

  describe('remove()', () => {
    it('removes the namespaced keys and resolves their values without the namespace', async () => {
      local().seed({
        'nuxeo-browser-extension.highlight': false,
        'nuxeo-browser-extension.studioDependenciesMismatch': ['nuxeo-web-ui-2023.2.0'],
        'nuxeo-browser-extension.json-highlighter-enabled': true,
        'unrelated-key': 'kept',
      });
      const { browserStore } = createWorker();
      await expect(browserStore.remove(['highlight', 'studioDependenciesMismatch']))
        .resolves.toEqual({ highlight: false, studioDependenciesMismatch: ['nuxeo-web-ui-2023.2.0'] });
      expect(local().dump()).toEqual({
        'nuxeo-browser-extension.json-highlighter-enabled': true,
        'unrelated-key': 'kept',
      });
    });

    it('accepts an object whose keys name the entries to remove', async () => {
      local().seed({ 'nuxeo-browser-extension.highlight': false });
      const { browserStore } = createWorker();
      await expect(browserStore.remove({ highlight: true })).resolves.toEqual({ highlight: false });
      expect(local().dump()).toEqual({});
    });

    it('leaves the keys that are not stored out of the result', async () => {
      local().seed({ 'nuxeo-browser-extension.highlight': false });
      const { browserStore } = createWorker();
      await expect(browserStore.remove(['highlight', 'server'])).resolves.toStrictEqual({ highlight: false });
    });

    it('rejects with the runtime.lastError message and keeps the entries when Chrome fails to read them', async () => {
      local().seed({ 'nuxeo-browser-extension.highlight': false });
      chrome.__fake.failNext('storage.local.get', 'IO error: database is locked');
      const { browserStore } = createWorker();
      await expect(browserStore.remove(['highlight'])).rejects.toThrow('IO error: database is locked');
      expect(local().dump()).toEqual({ 'nuxeo-browser-extension.highlight': false });
    });

    it('rejects with the runtime.lastError message and keeps the entries when Chrome fails to remove them', async () => {
      local().seed({ 'nuxeo-browser-extension.highlight': false });
      chrome.__fake.failNext('storage.local.remove', 'IO error: database is locked');
      const { browserStore } = createWorker();
      await expect(browserStore.remove(['highlight'])).rejects.toThrow('IO error: database is locked');
      expect(local().dump()).toEqual({ 'nuxeo-browser-extension.highlight': false });
    });
  });

  describe('clear()', () => {
    it('empties chrome.storage.local, including the keys outside its namespace', async () => {
      local().seed({ 'nuxeo-browser-extension.highlight': false, 'unrelated-key': 'removed too' });
      const { browserStore } = createWorker();
      await expect(browserStore.clear()).resolves.toBeUndefined();
      expect(local().dump()).toEqual({});
    });

    it('rejects with the runtime.lastError message and keeps the entries when Chrome fails to clear', async () => {
      local().seed({ 'nuxeo-browser-extension.highlight': false });
      chrome.__fake.failNext('storage.local.clear', 'IO error: database is locked');
      const { browserStore } = createWorker();
      await expect(browserStore.clear()).rejects.toThrow('IO error: database is locked');
      expect(local().dump()).toEqual({ 'nuxeo-browser-extension.highlight': false });
    });
  });

  describe('list()', () => {
    it('resolves every namespaced entry without the namespace and skips the other keys', async () => {
      local().seed({
        'nuxeo-browser-extension.highlight': false,
        'nuxeo-browser-extension.connect-locator.nuxeo.0123abcd': 'https://connect.nuxeo.com/nuxeo/site/',
        'unrelated-key': 'skipped',
      });
      const { browserStore } = createWorker();
      await expect(browserStore.list()).resolves.toEqual({
        highlight: false,
        'connect-locator.nuxeo.0123abcd': 'https://connect.nuxeo.com/nuxeo/site/',
      });
    });

    it('resolves an empty object when nothing is stored in its namespace', async () => {
      local().seed({ 'unrelated-key': 'skipped' });
      const { browserStore } = createWorker();
      await expect(browserStore.list()).resolves.toEqual({});
    });

    it('rejects with the runtime.lastError message when Chrome fails to read', async () => {
      chrome.__fake.failNext('storage.local.get', 'IO error: database is locked');
      const { browserStore } = createWorker();
      await expect(browserStore.list()).rejects.toThrow('IO error: database is locked');
    });
  });

  describe('through the service worker bridge', () => {
    it('reads the popup highlight option default, saves the option and reads it back', async () => {
      const popup = await openBridge(createWorker());
      await expect(popup.browserStore.get({ highlight: true })).resolves.toStrictEqual({ highlight: true });
      expect(local().dump()).toEqual({ 'nuxeo-browser-extension.highlight': true });

      await expect(popup.browserStore.set({ highlight: false })).resolves.toStrictEqual({ highlight: false });
      await expect(popup.browserStore.get({ highlight: true })).resolves.toStrictEqual({ highlight: false });
      expect(local().dump()).toEqual({ 'nuxeo-browser-extension.highlight': false });
    });
  });
});

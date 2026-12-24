// Unit tests for JsonHighlighter (src/main/json-highlighter.js): it hands the
// document JSON from the popup to the JSON page (json/index.html), and keeps the
// "JSON highlighter enabled" setting.
import { describe, expect, it } from 'vitest';

import { connectedWorker, createWorker, openBridge } from '../support/helpers';

const ENABLED_KEY = 'nuxeo-browser-extension.json-highlighter-enabled';

// What the popup passes: a document JSON pretty-printed with JSON.stringify(document, undefined, 2).
const documentJson = JSON.stringify({
  'entity-type': 'document',
  repository: 'default',
  uid: '2c8d4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e',
  path: '/default-domain/workspaces/projects',
  type: 'Workspace',
  title: 'Projects',
  properties: { 'dc:title': 'Projects', 'uid:major_version': 0, 'uid:minor_version': 1 },
}, undefined, 2);

const otherDocumentJson = JSON.stringify({
  'entity-type': 'document',
  repository: 'default',
  uid: '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
  path: '/default-domain/workspaces/projects/roadmap',
  type: 'File',
  title: 'Roadmap',
}, undefined, 2);

describe('JsonHighlighter', () => {
  describe('input()', () => {
    it('stores the JSON text and resolves it', async () => {
      const { jsonHighlighter } = createWorker();

      await expect(jsonHighlighter.input(documentJson)).resolves.toBe(documentJson);
    });

    it('resolves the stored JSON text when called without text', async () => {
      const { jsonHighlighter } = createWorker();
      await jsonHighlighter.input(documentJson);

      await expect(jsonHighlighter.input()).resolves.toBe(documentJson);
      await expect(jsonHighlighter.input()).resolves.toBe(documentJson);
    });

    it('replaces the stored JSON text with the next one', async () => {
      const { jsonHighlighter } = createWorker();
      await jsonHighlighter.input(documentJson);

      await expect(jsonHighlighter.input(otherDocumentJson)).resolves.toBe(otherDocumentJson);
      await expect(jsonHighlighter.input()).resolves.toBe(otherDocumentJson);
    });

    it.fails('KD-23: rejects with "No json input text provided" when no JSON text was stored', async () => {
      const { jsonHighlighter } = createWorker();

      await expect(jsonHighlighter.input()).rejects.toThrow('No json input text provided');
    });
  });

  describe('withEnabled()', () => {
    it('stores the enabled setting and resolves true for withEnabled(true)', async () => {
      // Start from a stored false: reading the setting (default true) would not change it.
      chrome.__fake.storage.local.seed({ [ENABLED_KEY]: false });
      const { jsonHighlighter } = createWorker();

      await expect(jsonHighlighter.withEnabled(true)).resolves.toBe(true);

      expect(chrome.__fake.storage.local.dump()).toEqual({ [ENABLED_KEY]: true });
      await expect(jsonHighlighter.withEnabled()).resolves.toBe(true);
    });

    it('resolves true when the setting was never stored', async () => {
      const { jsonHighlighter } = createWorker();

      await expect(jsonHighlighter.withEnabled()).resolves.toBe(true);
    });

    it('resolves the stored setting when called without a value', async () => {
      chrome.__fake.storage.local.seed({ [ENABLED_KEY]: false });
      const { jsonHighlighter } = createWorker();

      await expect(jsonHighlighter.withEnabled()).resolves.toBe(false);
      expect(chrome.__fake.storage.local.dump()).toEqual({ [ENABLED_KEY]: false });
    });

    it.fails('KD-24: withEnabled(false) stores false and resolves false', async () => {
      const { jsonHighlighter } = createWorker();
      await jsonHighlighter.withEnabled(true);

      await expect(jsonHighlighter.withEnabled(false)).resolves.toBe(false);
      expect(chrome.__fake.storage.local.dump()).toEqual({ [ENABLED_KEY]: false });
    });
  });

  describe('through the service worker messaging', () => {
    it('hands the JSON text from the popup to the JSON page', async () => {
      const worker = await connectedWorker();
      const popup = await openBridge(worker);
      await expect(popup.jsonHighlighter.input(documentJson)).resolves.toBe(documentJson);

      // The JSON page (src/json/index.js) reads the text in its entrypoint.
      let shown;
      await openBridge(worker, {
        name: 'json',
        activate: false,
        entrypoint: (jsonPage) => jsonPage.jsonHighlighter.input().then((text) => { shown = text; }),
      });
      expect(shown).toBe(documentJson);
    });
  });
});

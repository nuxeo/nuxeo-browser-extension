// ConnectLocator (src/main/connect-locator.js): keeps, per Nuxeo server, the
// Nuxeo Connect (Studio) location and its credentials. The popup reads and saves
// them, and shows cookiesGranted on its lock button; ServerConnector and
// DesignerLivePreview read them.
import { createHash } from 'node:crypto';
import {
  describe, expect, it,
} from 'vitest';

import { nuxeoServer } from '../support/fake-nuxeo';
import {
  SERVER_URL, connectWorker, connectedWorker, createWorker, openBridge, useRealisticServer,
} from '../support/helpers';

const sha512 = (text) => createHash('sha512').update(text, 'utf8').digest('hex');

// SERVER_URL ('http://localhost:8080/nuxeo') is the server of the default connectWorker() tab.
const OTHER_NUXEO_TAB = { id: 8, url: 'https://nuxeo.example.com/nuxeo/ui/#!/home' };
const OTHER_NUXEO_URL = 'https://nuxeo.example.com/nuxeo';
// The Connect URL useRealisticServer() reports, and the preproduction one. The
// manifest grants site access to both hosts at install (host_permissions).
const CONNECT_URL = 'https://connect.nuxeo.com/nuxeo/site/';
const PREPROD_URL = 'https://nos-preprod-connect.nuxeocloud.com/nuxeo/site/';
// A Connect location typed in the popup whose host the manifest does not grant.
const CUSTOM_URL = 'https://connect.example.com/nuxeo/site/';
const JDOE_CREDENTIALS = 'amRvZTpzZWNyZXQ='; // base64 of 'jdoe:secret'

// SHA512 hex digests computed once with node:crypto, pinned as literals.
const NUXEO_URL_SHA512 = '55107bfd2d1d85bed3ac5e2b7c845400c4346c590a48ebdfdc4dfda02b2434ce'
  + 'ee3efaee43f22e4cf910f7744d5dd1b50d5971e9ab0bd92eb1e5c74b8eb478b1';
const CONNECT_URL_SHA512 = 'e04d588fbf6fef4b0a0581e70727212b34a2e1ce5998e8fa114b3ab0bb187fc1'
  + 'a5e0e776e4a79c096bcd7b20fe383aeac9363f63b34108664c3c07d608b93fc1';
const PREPROD_URL_SHA512 = 'b195cb27ab3f594736220a566a9c9dc1080f20fc5ff2463ad37e77f868ee14d0'
  + '34dec787f9b8dca2e0aad5767e6b3dd5b3a1799fba39bc1414dfd63fe31637ae';

// chrome.storage.local keys, as BrowserStore writes them.
const storedLocationKey = (nuxeoUrl) => `nuxeo-browser-extension.connect-locator.nuxeo.${sha512(nuxeoUrl)}`;
const storedCredentialsKey = (location) => `nuxeo-browser-extension.connect-locator.credentials.${sha512(location)}`;

const NOT_REGISTERED = { location: 'about:blank', credentials: undefined, cookiesGranted: false };

const local = () => chrome.__fake.storage.local;

// The 4.0.5 REST user entity of a user who is not an administrator: ServerConnector
// then reads no Connect registration.
function useNonAdministrator() {
  nuxeoServer.user = { id: 'jdoe', isAdministrator: false, properties: { username: 'jdoe' } };
}

// As a user does who restricts the extension's site access in Chrome, e.g. to
// "On specific sites" without that host.
const withholdSiteAccess = (host) => chrome.__fake.permissions.revoke({ origins: [`https://${host}/*`] });

// What the popup's lock button does for a location without access: it requests
// the cookies permission for the origin of the location, and the user accepts.
async function grantFromPopup(location) {
  chrome.__fake.permissions.answerRequestsWith(true);
  await expect(chrome.permissions.request({ origins: [`${new URL(location).origin}/*`], permissions: ['cookies'] }))
    .resolves.toBe(true);
}

describe('ConnectLocator', () => {
  describe('nuxeoKeyOf()', () => {
    it('derives connect-locator.nuxeo.<SHA512 hex of the Nuxeo URL>', () => {
      const { connectLocator } = createWorker();
      expect(connectLocator.nuxeoKeyOf(new URL(SERVER_URL))).toBe(`connect-locator.nuxeo.${sha512(SERVER_URL)}`);
      expect(connectLocator.nuxeoKeyOf(new URL('http://localhost:8080/nuxeo')))
        .toBe(`connect-locator.nuxeo.${NUXEO_URL_SHA512}`);
    });

    it('gives a URL and its string the same key', () => {
      const { connectLocator } = createWorker();
      expect(connectLocator.nuxeoKeyOf(SERVER_URL)).toBe(connectLocator.nuxeoKeyOf(new URL(SERVER_URL)));
    });
  });

  describe('credentialsKeyOf()', () => {
    it('derives connect-locator.credentials.<SHA512 hex of the location>', () => {
      const { connectLocator } = createWorker();
      expect(connectLocator.credentialsKeyOf(CONNECT_URL)).toBe(`connect-locator.credentials.${sha512(CONNECT_URL)}`);
      expect(connectLocator.credentialsKeyOf(CONNECT_URL)).toBe(`connect-locator.credentials.${CONNECT_URL_SHA512}`);
    });

    it('gives a URL and its string the same key', () => {
      const { connectLocator } = createWorker();
      expect(connectLocator.credentialsKeyOf(new URL(PREPROD_URL))).toBe(connectLocator.credentialsKeyOf(PREPROD_URL));
    });
  });

  describe('decodeBasicAuth()', () => {
    it('splits base64 "login:token" credentials into [login, token]', () => {
      const { connectLocator } = createWorker();
      expect(connectLocator.decodeBasicAuth(JDOE_CREDENTIALS)).toEqual(['jdoe', 'secret']);
    });
  });

  describe('extractCredentialsAndCleanUrl()', () => {
    it('returns a clean Connect URL unchanged, with null credentials', () => {
      const { connectLocator } = createWorker();
      expect(connectLocator.extractCredentialsAndCleanUrl(CONNECT_URL))
        .toEqual({ location: CONNECT_URL, credentials: null });
    });

    it('appends a trailing slash to the path', () => {
      const { connectLocator } = createWorker();
      expect(connectLocator.extractCredentialsAndCleanUrl('https://connect.nuxeo.com/nuxeo/site'))
        .toEqual({ location: CONNECT_URL, credentials: null });
      expect(connectLocator.extractCredentialsAndCleanUrl('https://connect.nuxeo.com'))
        .toEqual({ location: 'https://connect.nuxeo.com/', credentials: null });
    });

    it('lowercases the path', () => {
      const { connectLocator } = createWorker();
      expect(connectLocator.extractCredentialsAndCleanUrl('https://connect.nuxeo.com/Nuxeo/Site/'))
        .toEqual({ location: CONNECT_URL, credentials: null });
    });

    it('moves the user and password out of the URL into base64 "user:password" credentials', () => {
      const { connectLocator } = createWorker();
      expect(connectLocator.extractCredentialsAndCleanUrl('https://jdoe:secret@connect.nuxeo.com/nuxeo/site/'))
        .toEqual({ location: CONNECT_URL, credentials: JDOE_CREDENTIALS });
    });

    it('encodes a user without a password as "user:"', () => {
      const { connectLocator } = createWorker();
      expect(connectLocator.extractCredentialsAndCleanUrl('https://jdoe@connect.nuxeo.com/nuxeo/site/'))
        .toEqual({ location: CONNECT_URL, credentials: 'amRvZTo=' }); // base64 of 'jdoe:'
    });

    it('accepts a URL object', () => {
      const { connectLocator } = createWorker();
      expect(connectLocator.extractCredentialsAndCleanUrl(new URL('https://jdoe:secret@connect.nuxeo.com/nuxeo/site')))
        .toEqual({ location: CONNECT_URL, credentials: JDOE_CREDENTIALS });
    });

    it('produces credentials that decodeBasicAuth() turns back into login and token', () => {
      const { connectLocator } = createWorker();
      const { credentials } = connectLocator
        .extractCredentialsAndCleanUrl('https://jdoe:secret@connect.nuxeo.com/nuxeo/site/');
      expect(connectLocator.decodeBasicAuth(credentials)).toEqual(['jdoe', 'secret']);
    });

    it('fails with a TypeError on text that is not an absolute URL', async () => {
      const { connectLocator } = createWorker();
      await expect(Promise.resolve().then(() => connectLocator.extractCredentialsAndCleanUrl('connect.nuxeo.com/nuxeo/site')))
        .rejects.toThrow(TypeError);
    });
  });

  describe('asRegistration()', () => {
    it('rejects with "Not connected to Nuxeo" before the popup connects to a server', async () => {
      const { connectLocator } = createWorker();
      await expect(connectLocator.asRegistration()).rejects.toThrow('Not connected to Nuxeo');
      expect(local().dump()).toEqual({});
    });

    it('rejects with "Not connected to Nuxeo" once the server connection is closed', async () => {
      const worker = await connectedWorker();
      worker.serverConnector.disconnect();
      await expect(worker.connectLocator.asRegistration()).rejects.toThrow('Not connected to Nuxeo');
    });

    it('resolves about:blank without credentials or cookies for a non-administrator, as no Connect registration is reported', async () => {
      useNonAdministrator();
      const worker = await connectedWorker();
      await expect(worker.connectLocator.asRegistration()).resolves.toEqual(NOT_REGISTERED);
      expect(local().dump()).toEqual({});
    });

    it('resolves about:blank when the Connect registration of the server could not be read', async () => {
      useRealisticServer();
      nuxeoServer.scripts['connect-registration'] = () => { throw new TypeError('Failed to fetch'); };
      const worker = createWorker();
      await connectWorker(worker);
      await expect(worker.connectLocator.asRegistration()).resolves.toEqual(NOT_REGISTERED);
      expect(local().dump()).toEqual({});
    });

    it('defaults to the Connect URL the server reports and stores it as the location of that Nuxeo server', async () => {
      const worker = await connectedWorker();
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: CONNECT_URL, credentials: undefined, cookiesGranted: true });
      expect(local().dump()).toEqual({ [storedLocationKey(SERVER_URL)]: CONNECT_URL });
    });

    it('prefers the location stored for the Nuxeo server over the Connect URL the server reports', async () => {
      local().seed({ [storedLocationKey(SERVER_URL)]: PREPROD_URL });
      const worker = await connectedWorker();
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: PREPROD_URL, credentials: undefined, cookiesGranted: true });
    });

    it('resolves the credentials stored for its location', async () => {
      local().seed({ [storedCredentialsKey(CONNECT_URL)]: JDOE_CREDENTIALS });
      const worker = await connectedWorker();
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: CONNECT_URL, credentials: JDOE_CREDENTIALS, cookiesGranted: true });
    });

    it('reads a registration already stored under its literal SHA512 storage keys', async () => {
      local().seed({
        [`nuxeo-browser-extension.connect-locator.nuxeo.${NUXEO_URL_SHA512}`]: PREPROD_URL,
        [`nuxeo-browser-extension.connect-locator.credentials.${PREPROD_URL_SHA512}`]: JDOE_CREDENTIALS,
      });
      const worker = await connectedWorker();
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: PREPROD_URL, credentials: JDOE_CREDENTIALS, cookiesGranted: true });
    });

    it('reports cookiesGranted true out of the box for the Connect hosts the manifest grants', async () => {
      const worker = await connectedWorker();
      await expect(worker.connectLocator.asRegistration())
        .resolves.toMatchObject({ location: CONNECT_URL, cookiesGranted: true });

      await worker.connectLocator.asRegistration(PREPROD_URL);
      await expect(worker.connectLocator.asRegistration())
        .resolves.toMatchObject({ location: PREPROD_URL, cookiesGranted: true });
    });

    it('reports cookiesGranted false while the user withholds site access to the Connect host', async () => {
      withholdSiteAccess('connect.nuxeo.com');
      const worker = await connectedWorker();
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: CONNECT_URL, credentials: undefined, cookiesGranted: false });
    });

    it('reports cookiesGranted false for a location without site access, then true once the popup grant is accepted', async () => {
      local().seed({ [storedLocationKey(SERVER_URL)]: CUSTOM_URL });
      const worker = await connectedWorker();
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: CUSTOM_URL, credentials: undefined, cookiesGranted: false });

      // The popup asks for '<origin>/*'; the check of '<location>/*' counts it, as Chrome ignores the path.
      await grantFromPopup(CUSTOM_URL);
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: CUSTOM_URL, credentials: undefined, cookiesGranted: true });
    });

    it('checks the site access of the stored location, not of the Connect URL the server reports', async () => {
      local().seed({ [storedLocationKey(SERVER_URL)]: PREPROD_URL });
      withholdSiteAccess('connect.nuxeo.com');
      const worker = await connectedWorker();
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: PREPROD_URL, credentials: undefined, cookiesGranted: true });

      withholdSiteAccess('nos-preprod-connect.nuxeocloud.com');
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: PREPROD_URL, credentials: undefined, cookiesGranted: false });
    });

    it('rejects with the storage error when the stored location cannot be read', async () => {
      const worker = await connectedWorker();
      chrome.__fake.failNext('storage.local.get', 'IO error: database is locked');
      await expect(worker.connectLocator.asRegistration()).rejects.toThrow('IO error: database is locked');
    });

    it('rejects with the permissions error when the cookies permission cannot be checked', async () => {
      const worker = await connectedWorker();
      chrome.__fake.failNext('permissions.contains', 'Invalid origin pattern');
      await expect(worker.connectLocator.asRegistration()).rejects.toThrow('Invalid origin pattern');
    });
  });

  describe('asRegistration(url)', () => {
    it('stores the cleaned location for the Nuxeo server and the credentials for that location', async () => {
      const worker = await connectedWorker();
      await worker.connectLocator.asRegistration('https://jdoe:secret@nos-preprod-connect.nuxeocloud.com/Nuxeo/Site');
      expect(local().dump()).toEqual({
        [storedLocationKey(SERVER_URL)]: PREPROD_URL,
        [storedCredentialsKey(PREPROD_URL)]: JDOE_CREDENTIALS,
      });
    });

    it('resolves the registration it stored', async () => {
      const worker = await connectedWorker();
      await expect(worker.connectLocator.asRegistration('https://jdoe:secret@nos-preprod-connect.nuxeocloud.com/nuxeo/site'))
        .resolves.toEqual({ location: PREPROD_URL, credentials: JDOE_CREDENTIALS, cookiesGranted: true });
    });

    it('resolves whether the extension has site access to the location it saved', async () => {
      const worker = await connectedWorker();
      await expect(worker.connectLocator.asRegistration(CUSTOM_URL))
        .resolves.toEqual({ location: CUSTOM_URL, credentials: null, cookiesGranted: false });
      await expect(worker.connectLocator.asRegistration('https://jdoe:secret@nos-preprod-connect.nuxeocloud.com/nuxeo/site/'))
        .resolves.toEqual({ location: PREPROD_URL, credentials: JDOE_CREDENTIALS, cookiesGranted: true });
    });

    it('stores and resolves null credentials for a URL without user and password', async () => {
      const worker = await connectedWorker();
      await expect(worker.connectLocator.asRegistration(PREPROD_URL))
        .resolves.toEqual({ location: PREPROD_URL, credentials: null, cookiesGranted: true });
      expect(local().dump()).toEqual({
        [storedLocationKey(SERVER_URL)]: PREPROD_URL,
        [storedCredentialsKey(PREPROD_URL)]: null,
      });
    });

    it('makes later calls without a URL resolve the saved location and credentials', async () => {
      const worker = await connectedWorker();
      await worker.connectLocator.asRegistration('https://jdoe:secret@nos-preprod-connect.nuxeocloud.com/nuxeo/site/');
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: PREPROD_URL, credentials: JDOE_CREDENTIALS, cookiesGranted: true });
    });

    it('clears the saved credentials when the location is saved again without credentials', async () => {
      const worker = await connectedWorker();
      await worker.connectLocator.asRegistration('https://jdoe:secret@nos-preprod-connect.nuxeocloud.com/nuxeo/site/');
      await worker.connectLocator.asRegistration(PREPROD_URL);
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: PREPROD_URL, credentials: null, cookiesGranted: true });
    });

    it('keeps a separate location for each Nuxeo server', async () => {
      const worker = await connectedWorker();
      await worker.connectLocator.asRegistration(PREPROD_URL);

      await connectWorker(worker, { tab: OTHER_NUXEO_TAB });
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: CONNECT_URL, credentials: undefined, cookiesGranted: true });

      await connectWorker(worker);
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: PREPROD_URL, credentials: null, cookiesGranted: true });
      expect(local().dump()).toEqual({
        [storedLocationKey(SERVER_URL)]: PREPROD_URL,
        [storedCredentialsKey(PREPROD_URL)]: null,
        [storedLocationKey(OTHER_NUXEO_URL)]: CONNECT_URL,
      });
    });

    it('shares the credentials saved for a location with every Nuxeo server that uses it', async () => {
      const worker = await connectedWorker();
      await worker.connectLocator.asRegistration('https://jdoe:secret@connect.nuxeo.com/nuxeo/site/');

      await connectWorker(worker, { tab: OTHER_NUXEO_TAB });
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: CONNECT_URL, credentials: JDOE_CREDENTIALS, cookiesGranted: true });
    });

    it('ignores the URL and stores nothing when the server reports no Connect URL', async () => {
      useNonAdministrator();
      const worker = await connectedWorker();
      await expect(worker.connectLocator.asRegistration('https://jdoe:secret@nos-preprod-connect.nuxeocloud.com/nuxeo/site/'))
        .resolves.toEqual(NOT_REGISTERED);
      expect(local().dump()).toEqual({});
    });

    it('rejects text that is not an absolute URL with a TypeError and keeps the stored location', async () => {
      local().seed({ [storedLocationKey(SERVER_URL)]: PREPROD_URL });
      const worker = await connectedWorker();
      await expect(worker.connectLocator.asRegistration('connect.nuxeo.com/nuxeo/site')).rejects.toThrow(TypeError);
      expect(local().dump()).toEqual({ [storedLocationKey(SERVER_URL)]: PREPROD_URL });
      await expect(worker.connectLocator.asRegistration())
        .resolves.toEqual({ location: PREPROD_URL, credentials: undefined, cookiesGranted: true });
    });

    it('rejects with the runtime.lastError message and stores nothing when Chrome fails to write', async () => {
      const worker = await connectedWorker();
      chrome.__fake.failNext('storage.local.set', 'QUOTA_BYTES quota exceeded');
      await expect(worker.connectLocator.asRegistration('https://jdoe:secret@nos-preprod-connect.nuxeocloud.com/nuxeo/site/'))
        .rejects.toThrow('QUOTA_BYTES quota exceeded');
      expect(local().dump()).toEqual({});
    });
  });

  describe('list()', () => {
    it('resolves the stored connect-locator entries without the storage namespace', async () => {
      local().seed({
        'nuxeo-browser-extension.highlight': true,
        'connect-locator.outside-the-namespace': 'skipped',
      });
      const worker = await connectedWorker();
      await worker.connectLocator.asRegistration('https://jdoe:secret@nos-preprod-connect.nuxeocloud.com/nuxeo/site/');
      await expect(worker.connectLocator.list()).resolves.toEqual({
        [`connect-locator.nuxeo.${sha512(SERVER_URL)}`]: PREPROD_URL,
        [`connect-locator.credentials.${sha512(PREPROD_URL)}`]: JDOE_CREDENTIALS,
      });
    });

    it('resolves an empty object, without a server connection, when no registration is stored', async () => {
      local().seed({ 'nuxeo-browser-extension.highlight': true });
      const { connectLocator } = createWorker();
      await expect(connectLocator.list()).resolves.toEqual({});
    });

    it('rejects with the runtime.lastError message when Chrome fails to read', async () => {
      chrome.__fake.failNext('storage.local.get', 'IO error: database is locked');
      const { connectLocator } = createWorker();
      await expect(connectLocator.list()).rejects.toThrow('IO error: database is locked');
    });
  });

  describe('through the service worker bridge', () => {
    it('serves the popup: reads the default location, then saves the URL typed in', async () => {
      const worker = await connectedWorker();
      const popup = await openBridge(worker);
      // Responses are JSON-serialized, so the undefined credentials do not reach the popup.
      await expect(popup.connectLocator.asRegistration())
        .resolves.toStrictEqual({ location: CONNECT_URL, cookiesGranted: true });
      await expect(popup.connectLocator.asRegistration('https://jdoe:secret@nos-preprod-connect.nuxeocloud.com/nuxeo/site'))
        .resolves.toStrictEqual({ location: PREPROD_URL, credentials: JDOE_CREDENTIALS, cookiesGranted: true });
      expect(local().dump()).toEqual({
        [storedLocationKey(SERVER_URL)]: PREPROD_URL,
        [storedCredentialsKey(PREPROD_URL)]: JDOE_CREDENTIALS,
      });
    });
  });
});

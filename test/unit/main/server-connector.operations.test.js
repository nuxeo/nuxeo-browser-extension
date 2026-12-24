/*
 * ServerConnector, operations side: automation operations, Groovy scripts, Connect
 * registration, developed Studio projects, document search and server restart, as
 * the popup, the Studio hot reloader and the repository indexer use them.
 *
 * The connection side (connect, asNuxeo, isConnected, disconnect, ...) and the
 * helpers it shares with the operations (notifyError, desktopNotify,
 * desktopCancelNotification, registrationKeyOf) are tested directly in
 * server-connector.connection.test.js; here they are only reached through the
 * operations. Values interpolated into Groovy scripts are benign on purpose.
 */
import {
  describe, expect, it, vi,
} from 'vitest';
import Nuxeo from 'nuxeo';

import scripts from '../../../src/main/groovy';
import { httpError, nuxeoServer } from '../support/fake-nuxeo';
import {
  NO_ANSWER, SERVER_TAB, SERVER_URL, activatedWorker, connectWorker, connectedWorker, createWorker,
  errorResponse, flushPromises, jsonResponse, sendToWorker, settled, useRealisticServer,
} from '../support/helpers';

const CONNECT_URL = 'https://connect.nuxeo.com/nuxeo/site/';
const PROJECT = 'my-project-0.0.0-SNAPSHOT';
const NXQL = 'SELECT * FROM Document WHERE ecm:isVersion = 0';
const LOGIN = 'jdoe';
const TOKEN = 'a1b2c3d4e5f6';
const CLID = '0123456789abcdef--fedcba9876543210';

/** What the connect-registration script reports for a development server registered to a Studio project. */
const REGISTRATION = {
  nx: 'cap-2023.10',
  clid: { CLID },
  connectUrl: CONNECT_URL,
  connectSubscription: { contractStatus: 'active', errorMessage: null },
  developmentMode: true,
  match: true,
  package: { name: PROJECT, studioDistrib: ['cap-2023.10'], deps: [] },
};

/** A logged-in user who is not an administrator, as nuxeo 4.0.5 gives it: the login is the id. */
const NON_ADMINISTRATOR = { id: LOGIN, isAdministrator: false, properties: { username: LOGIN } };

/**
 * connectedWorker() of helpers.js (a worker connected to the fake server as the
 * popup leaves it), with `user` as the logged-in user and `server` passed to
 * useRealisticServer(). It then forgets the server calls made while connecting,
 * so that tests only see their own calls.
 */
async function connectedWorkerWithServer({ user, server } = {}) {
  if (user) nuxeoServer.user = user;
  const worker = await connectedWorker({ server });
  nuxeoServer.calls.splice(0);
  return worker;
}

/**
 * A worker that Chrome started (activated as main-chrome.js does, so that UI pages
 * reach it through runtime messages) and that the popup then connected to the fake
 * server. Forgets the server calls made so far.
 */
async function activatedConnectedWorker({ server } = {}) {
  useRealisticServer(server);
  const { worker } = await activatedWorker();
  await connectWorker(worker);
  nuxeoServer.calls.splice(0);
  return worker;
}

const operationCalls = () => nuxeoServer.callsOf('operation');
const scriptCalls = () => operationCalls().filter((call) => call.id === 'RunInputScript');

/**
 * The connections and the operations sent to the fake server, in order, as short
 * labels. The Groovy scripts that connect() runs for an administrator are left out:
 * server-connector.connection.test.js covers them.
 */
const connectionsAndOperations = () => nuxeoServer.calls
  .filter((call) => call.kind === 'connect' || (call.kind === 'operation' && call.id !== 'RunInputScript'))
  .map((call) => (call.kind === 'connect' ? `connect ${call.baseURL}` : `operation ${call.id}`));

const networkFailure = () => new TypeError('Failed to fetch');

/** What DesktopNotifier shows for a notification ServerConnector raises with these texts. */
const shownNotification = ({ title, message, iconUrl = '../images/access_denied.png' }) => ({
  type: 'basic', requireInteraction: false, iconUrl, title, message,
});

/**
 * The ids of the desktop notifications shown. The texts of the notifications that
 * notifyError() raises are pinned by its own tests, in server-connector.connection.test.js.
 */
const shownNotificationIds = () => Object.keys(chrome.__fake.notifications.shown());

describe('ServerConnector.executeOperation', () => {
  it('sends the operation id and params to the connected server and resolves its result', async () => {
    const worker = await connectedWorkerWithServer();
    nuxeoServer.operations['Traces.ToggleRecording'] = () => ({ 'entity-type': 'boolean', value: true });

    await expect(worker.serverConnector.executeOperation('Traces.ToggleRecording', { readOnly: true }))
      .resolves.toEqual({ 'entity-type': 'boolean', value: true });

    expect(operationCalls()).toEqual([
      expect.objectContaining({ id: 'Traces.ToggleRecording', params: { readOnly: true }, input: undefined }),
    ]);
    expect(nuxeoServer.callsOf('connect')).toEqual([]);
  });

  it('sends the given input with the operation', async () => {
    const worker = await connectedWorkerWithServer();
    const documentId = 'b2e9c0de-0001-4000-8000-000000000001';
    nuxeoServer.operations['Elasticsearch.Index'] = () => jsonResponse(null, { status: 204, contentType: null });

    await worker.serverConnector.executeOperation('Elasticsearch.Index', {}, documentId);

    expect(operationCalls()).toEqual([
      expect.objectContaining({ id: 'Elasticsearch.Index', params: {}, input: documentId }),
    ]);
  });

  it('sends empty params and no input by default', async () => {
    const worker = await connectedWorkerWithServer();
    nuxeoServer.operations['Elasticsearch.WaitForIndexing'] = () => ({ 'entity-type': 'boolean', value: true });

    await worker.serverConnector.executeOperation('Elasticsearch.WaitForIndexing');

    expect(operationCalls()).toEqual([
      expect.objectContaining({ id: 'Elasticsearch.WaitForIndexing', params: {}, input: undefined }),
    ]);
  });

  it('resolves the result the client unmarshalled as is', async () => {
    const worker = await connectedWorkerWithServer();
    const documents = { 'entity-type': 'documents', entries: [{ uid: 'b2e9c0de-0001-4000-8000-000000000001' }] };
    nuxeoServer.operations['Repository.Query'] = () => documents;

    await expect(worker.serverConnector.executeOperation('Repository.Query', { query: NXQL }))
      .resolves.toBe(documents);
  });

  it('resolves an empty result when the server answers 204 No Content', async () => {
    const worker = await connectedWorkerWithServer();
    // The real client hands back the raw response of a 204, which has no content type.
    nuxeoServer.operations['Elasticsearch.Index'] = () => jsonResponse(null, { status: 204, contentType: null });

    const result = await worker.serverConnector.executeOperation('Elasticsearch.Index');

    // Today the string '{}', although the code comment says "return empty object".
    // StudioHotReloader.reload() reads result[0], where the two values differ (the
    // KD-47 path), so a fix of KD-47 may return {} instead: both values are accepted.
    // Parsing the empty body (which rejects) or resolving anything else still fails.
    expect(['{}', {}]).toContainEqual(result);
  });

  it('parses the JSON body when the client hands back the raw response', async () => {
    const worker = await connectedWorkerWithServer();
    nuxeoServer.operations['Traces.ToggleRecording'] = () => jsonResponse({ value: false }, { contentType: 'text/plain' });

    await expect(worker.serverConnector.executeOperation('Traces.ToggleRecording', { readOnly: true }))
      .resolves.toEqual({ value: false });
  });

  it('resolves the raw response unread when the caller expects another output type', async () => {
    const worker = await connectedWorkerWithServer();
    const response = jsonResponse('file content', { contentType: 'text/plain' });
    nuxeoServer.operations['Document.GetBlob'] = () => response;

    await expect(worker.serverConnector.executeOperation('Document.GetBlob', {}, '/default-domain', 'text/plain'))
      .resolves.toBe(response);
    expect(response.bodyUsed).toBe(false);
  });

  it('rejects with the original error when the request fails without an HTTP response', async () => {
    const worker = await connectedWorkerWithServer();
    const failure = networkFailure();
    nuxeoServer.operations['Traces.ToggleRecording'] = () => { throw failure; };

    await expect(worker.serverConnector.executeOperation('Traces.ToggleRecording', { readOnly: true }))
      .rejects.toBe(failure);
    expect(chrome.__fake.notifications.shown()).toEqual({});
  });

  it('connects through the active tab first when the worker has no connection yet', async () => {
    const worker = createWorker();
    useRealisticServer();
    chrome.__fake.tabs.setActive({ ...SERVER_TAB });
    nuxeoServer.operations['Traces.ToggleRecording'] = () => ({ 'entity-type': 'boolean', value: false });

    await expect(worker.serverConnector.executeOperation('Traces.ToggleRecording', { readOnly: true }))
      .resolves.toEqual({ 'entity-type': 'boolean', value: false });

    expect(connectionsAndOperations()).toEqual([`connect ${SERVER_URL}`, 'operation Traces.ToggleRecording']);
  });

  it('targets the server of the active tab after the user switched to another server', async () => {
    const worker = await connectedWorkerWithServer();
    chrome.__fake.tabs.setActive({ id: 8, url: 'https://nuxeo.example.com/nuxeo/ui/#!/browse' });
    nuxeoServer.operations['Traces.ToggleRecording'] = () => ({ 'entity-type': 'boolean', value: true });

    await expect(worker.serverConnector.executeOperation('Traces.ToggleRecording', { readOnly: true }))
      .resolves.toEqual({ 'entity-type': 'boolean', value: true });

    expect(connectionsAndOperations()).toEqual(['connect https://nuxeo.example.com/nuxeo', 'operation Traces.ToggleRecording']);
    expect(String(worker.serverConnector.serverUrl)).toBe('https://nuxeo.example.com/nuxeo');
  });

  it('rejects without calling any server when the active tab is not a Nuxeo page', async () => {
    const worker = createWorker();
    useRealisticServer();
    chrome.__fake.tabs.setActive({ id: 3, url: 'https://www.example.com/' });

    await expect(worker.serverConnector.executeOperation('Traces.ToggleRecording', { readOnly: true }))
      .rejects.toThrow();
    expect(nuxeoServer.calls).toEqual([]);
  });

  // An HTTP error of an operation (the popup, the repository indexer, the Studio hot
  // reloader) goes to notifyError(), which picks the notification. Its own tests, in
  // server-connector.connection.test.js, pin the texts; these pin the routing.
  describe('when the server answers with an HTTP error', () => {
    it.each([
      [401, 'access_denied'],
      [403, 'bad_login'],
      [404, 'bad_login'],
      [500, 'server_error'],
      [503, 'server_error'],
    ])('shows a desktop notification for status %i (%s)', async (status, id) => {
      vi.useFakeTimers();
      const worker = await connectedWorkerWithServer();
      nuxeoServer.operations['Elasticsearch.Index'] = () => { throw httpError(status); };

      // Resolves today (KD-12); either outcome is accepted here.
      await settled(worker.serverConnector.executeOperation('Elasticsearch.Index'));

      expect(shownNotificationIds()).toEqual([`nuxeo-web-extension-${id}`]);
    });

    it('shows the hot reload notification when the error body has a null message', async () => {
      vi.useFakeTimers();
      const worker = await connectedWorkerWithServer();
      nuxeoServer.operations['Service.HotReloadStudioSnapshot'] = () => { throw httpError(404, { message: null }); };

      await settled(worker.serverConnector.executeOperation('Service.HotReloadStudioSnapshot', { validate: true }));

      expect(shownNotificationIds()).toEqual(['nuxeo-web-extension-no_hot_reload']);
    });

    it('reads an error body that is not JSON as text', async () => {
      vi.useFakeTimers();
      const worker = await connectedWorkerWithServer();
      nuxeoServer.operations['Elasticsearch.Index'] = () => { throw httpError(502, 'Bad Gateway', 'text/plain'); };

      await settled(worker.serverConnector.executeOperation('Elasticsearch.Index'));

      expect(shownNotificationIds()).toEqual(['nuxeo-web-extension-server_error']);
    });

    it('shows the notification of the status when the JSON error body has no message', async () => {
      vi.useFakeTimers();
      const worker = await connectedWorkerWithServer();
      nuxeoServer.operations['Elasticsearch.Index'] = () => {
        throw httpError(503, { 'entity-type': 'exception', status: 503 });
      };

      await settled(worker.serverConnector.executeOperation('Elasticsearch.Index'));

      expect(shownNotificationIds()).toEqual(['nuxeo-web-extension-server_error']);
    });

    it('reads a JSON error body that declares a charset as JSON', async () => {
      vi.useFakeTimers();
      const worker = await connectedWorkerWithServer();
      nuxeoServer.operations['Service.HotReloadStudioSnapshot'] = () => {
        throw httpError(404, { message: null }, 'application/json; charset=UTF-8');
      };

      await settled(worker.serverConnector.executeOperation('Service.HotReloadStudioSnapshot', { validate: true }));

      expect(shownNotificationIds()).toEqual(['nuxeo-web-extension-no_hot_reload']);
    });

    it.fails('KD-12: executeOperation shows the notification and rejects when the server answers with an HTTP error', async () => {
      vi.useFakeTimers();
      const worker = await connectedWorkerWithServer();
      nuxeoServer.operations['Elasticsearch.Index'] = () => { throw httpError(500); };

      await expect(worker.serverConnector.executeOperation('Elasticsearch.Index')).rejects.toBeInstanceOf(Error);
      expect(shownNotificationIds()).toEqual(['nuxeo-web-extension-server_error']);
    });
  });
});

describe('ServerConnector.executeScript', () => {
  it('runs the named template on the server as a Groovy RunInputScript', async () => {
    const worker = await connectedWorkerWithServer();
    const addons = ['nuxeo-web-ui', 'nuxeo-api-playground', PROJECT];
    nuxeoServer.scripts['installed-addons'] = () => addons;

    await expect(worker.serverConnector.executeScript('installed-addons')).resolves.toEqual(addons);

    expect(operationCalls()).toHaveLength(1);
    const [call] = operationCalls();
    expect(call.id).toBe('RunInputScript');
    expect(call.params).toEqual({ type: 'groovy' });
    expect(call.input).toBeInstanceOf(Nuxeo.Blob);
    expect(call.input.name).toBe('installed-addons');
    expect(call.input.content).toBeInstanceOf(Blob);
    expect(call.input.content.type).toBe('text/plain');
    expect(call.script).toBe(scripts['installed-addons']());
  });

  it('interpolates the parameters into the template', async () => {
    const worker = await connectedWorkerWithServer();
    nuxeoServer.scripts['developed-studio-projects'] = () => ({ developmentMode: true, projects: [] });

    await expect(worker.serverConnector.executeScript('developed-studio-projects', [LOGIN, TOKEN]))
      .resolves.toEqual({ developmentMode: true, projects: [] });

    expect(scriptCalls().map((call) => call.script)).toEqual([scripts['developed-studio-projects'](LOGIN, TOKEN)]);
  });

  it('uses the template defaults when no parameters are given', async () => {
    const worker = await connectedWorkerWithServer();
    nuxeoServer.scripts['developed-studio-projects'] = () => ({ developmentMode: false, projects: [] });

    await worker.serverConnector.executeScript('developed-studio-projects');

    expect(scriptCalls().map((call) => call.script)).toEqual([scripts['developed-studio-projects']('', '')]);
  });

  it('documents the current detail: an unknown script fails with "Script <name> does not exist", which nothing reads, and calls nothing', async () => {
    const worker = await connectedWorkerWithServer();

    await expect(Promise.resolve().then(() => worker.serverConnector.executeScript('unknown-script')))
      .rejects.toThrow('Script unknown-script does not exist');
    expect(nuxeoServer.calls).toEqual([]);
  });

  it('parses the script output the client hands back as a raw response', async () => {
    const worker = await connectedWorkerWithServer();
    nuxeoServer.scripts['installed-addons'] = () => jsonResponse(['nuxeo-web-ui'], { contentType: 'text/plain' });

    await expect(worker.serverConnector.executeScript('installed-addons')).resolves.toEqual(['nuxeo-web-ui']);
  });

  it('resolves the raw response when another output type is asked for', async () => {
    const worker = await connectedWorkerWithServer();
    const response = jsonResponse(CONNECT_URL, { contentType: 'text/plain' });
    nuxeoServer.scripts['connect-location'] = () => response;

    await expect(worker.serverConnector.executeScript('connect-location', [], 'text/plain')).resolves.toBe(response);
  });

  it('rejects with the original error when the script cannot be sent', async () => {
    const worker = await connectedWorkerWithServer();
    const failure = networkFailure();
    nuxeoServer.scripts['installed-addons'] = () => { throw failure; };

    await expect(worker.serverConnector.executeScript('installed-addons')).rejects.toBe(failure);
  });
});

describe('ServerConnector.executeScriptBody', () => {
  const body = [
    'import org.nuxeo.ecm.core.api.Blobs',
    'println Blobs.createJSONBlobFromValue([1, 2, 3]).getString()',
  ].join('\n');

  it('runs the given Groovy text on the server under the given name', async () => {
    const worker = await connectedWorkerWithServer();
    nuxeoServer.scripts['list-numbers'] = () => [1, 2, 3];

    await expect(worker.serverConnector.executeScriptBody('list-numbers', body)).resolves.toEqual([1, 2, 3]);

    expect(scriptCalls()).toHaveLength(1);
    const [call] = scriptCalls();
    expect(call.params).toEqual({ type: 'groovy' });
    expect(call.input).toBeInstanceOf(Nuxeo.Blob);
    expect(call.input.name).toBe('list-numbers');
    expect(call.input.content.type).toBe('text/plain');
    expect(call.script).toBe(body);
  });

  it('parses the script output as JSON by default when the client hands back the raw response', async () => {
    const worker = await connectedWorkerWithServer();
    nuxeoServer.scripts['list-numbers'] = () => jsonResponse([1, 2, 3], { contentType: 'text/plain' });

    await expect(worker.serverConnector.executeScriptBody('list-numbers', body)).resolves.toEqual([1, 2, 3]);
  });
});

describe('ServerConnector.asConnectLocation', () => {
  it('resolves the Connect URL the server is configured with', async () => {
    const worker = await connectedWorkerWithServer();
    nuxeoServer.scripts['connect-location'] = () => CONNECT_URL;

    await expect(worker.serverConnector.asConnectLocation()).resolves.toBe(CONNECT_URL);

    expect(scriptCalls().map((call) => call.input.name)).toEqual(['connect-location']);
    expect(scriptCalls()[0].script).toBe(scripts['connect-location']());
  });
});

describe('ServerConnector.asInstalledAddons', () => {
  it('resolves the names of the packages installed on the server', async () => {
    const addons = ['nuxeo-web-ui', 'nuxeo-api-playground', PROJECT];
    const worker = await connectedWorkerWithServer({ server: { installedAddons: addons } });

    await expect(worker.serverConnector.asInstalledAddons()).resolves.toEqual(addons);

    expect(scriptCalls().map((call) => call.input.name)).toEqual(['installed-addons']);
    expect(scriptCalls()[0].script).toBe(scripts['installed-addons']());
  });
});

describe('ServerConnector.asConnectRegistration', () => {
  it('resolves the registration the server reports, with the connected server URL', async () => {
    const worker = await connectedWorkerWithServer({ server: { connectRegistration: REGISTRATION } });

    await expect(worker.serverConnector.asConnectRegistration())
      .resolves.toEqual({ ...REGISTRATION, serverUrl: new URL(SERVER_URL) });

    expect(scriptCalls().map((call) => call.input.name)).toEqual(['connect-registration']);
    expect(scriptCalls()[0].script).toBe(scripts['connect-registration']());
  });

  it('resolves the failure and the server URL instead of rejecting when the script cannot be sent', async () => {
    const worker = await connectedWorkerWithServer();
    nuxeoServer.scripts['connect-registration'] = () => { throw networkFailure(); };

    await expect(worker.serverConnector.asConnectRegistration())
      .resolves.toEqual({ cause: networkFailure(), serverUrl: new URL(SERVER_URL) });
  });

  it.fails('KD-12: asConnectRegistration resolves the failure and the server URL when the script fails with an HTTP error', async () => {
    vi.useFakeTimers();
    const worker = await connectedWorkerWithServer();
    nuxeoServer.scripts['connect-registration'] = () => { throw httpError(500); };

    await expect(worker.serverConnector.asConnectRegistration())
      .resolves.toEqual({ cause: expect.any(Error), serverUrl: new URL(SERVER_URL) });
  });
});

const workspaceUrlOf = (projectName) => `${CONNECT_URL}studio/v2/project/${projectName}/workspace/ws.resources`;

/**
 * Stubs fetch like a browser with a Connect session: the Studio workspace of any
 * project (read by the designer live preview status check) answers `workspaceStatus`,
 * and the running status page of the server (polled when live preview reloads the
 * server tab) answers OK.
 */
function stubFetch({ workspaceStatus = 200 } = {}) {
  const fetchStub = vi.fn(async (input) => {
    const url = String(input);
    if (url.startsWith(`${CONNECT_URL}studio/v2/project/`)) return jsonResponse({}, { status: workspaceStatus, url });
    if (url === `${SERVER_URL}/runningstatus`) return jsonResponse('Ok', { contentType: 'text/plain', url });
    throw new TypeError(`Failed to fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchStub);
  return fetchStub;
}

describe('ServerConnector.asDevelopedStudioProjects', () => {
  it('lists the projects with an empty Connect login and token when no credentials are stored', async () => {
    const worker = await connectedWorkerWithServer();
    nuxeoServer.scripts['developed-studio-projects'] = () => ({ developmentMode: true, projects: [] });

    await expect(worker.serverConnector.asDevelopedStudioProjects()).resolves.toEqual([]);

    expect(scriptCalls().map((call) => call.script)).toEqual([scripts['developed-studio-projects']('', '')]);
  });

  it('lists the projects with an empty Connect login and token when the saved Connect URL has no credentials', async () => {
    const worker = await connectedWorkerWithServer();
    // What the popup does when the user saves a Connect URL without credentials.
    await worker.connectLocator.asRegistration(CONNECT_URL);
    nuxeoServer.scripts['developed-studio-projects'] = () => ({ developmentMode: true, projects: [] });

    await expect(worker.serverConnector.asDevelopedStudioProjects()).resolves.toEqual([]);

    expect(scriptCalls().map((call) => call.script)).toEqual([scripts['developed-studio-projects']('', '')]);
  });

  it('decodes the stored Connect credentials into the login and token of the script', async () => {
    const worker = await connectedWorkerWithServer();
    // What the popup does when the user saves a Connect URL holding credentials.
    await worker.connectLocator.asRegistration(`https://${LOGIN}:${TOKEN}@connect.nuxeo.com/nuxeo/site/`);
    nuxeoServer.scripts['developed-studio-projects'] = () => ({ developmentMode: true, projects: [] });

    await worker.serverConnector.asDevelopedStudioProjects();

    expect(scriptCalls().map((call) => call.script)).toEqual([scripts['developed-studio-projects'](LOGIN, TOKEN)]);
  });

  it('reports live preview as off and in error for each project whose status cannot be checked', async () => {
    const worker = await connectedWorkerWithServer();
    const fetchStub = stubFetch({ workspaceStatus: 401 });
    nuxeoServer.scripts['developed-studio-projects'] = () => ({
      developmentMode: true,
      projects: [
        { packageName: PROJECT, isRegistered: true },
        { packageName: 'other-project', isRegistered: false },
      ],
    });

    const checkFailed = {
      isDesignerLivePreviewEnabled: false,
      developmentMode: true,
      serverUrl: new URL(SERVER_URL),
      inError: { message: expect.any(String) },
    };
    await expect(worker.serverConnector.asDevelopedStudioProjects()).resolves.toEqual([
      { packageName: PROJECT, isRegistered: true, ...checkFailed },
      { packageName: 'other-project', isRegistered: false, ...checkFailed },
    ]);
    expect(fetchStub.mock.calls.map(([input]) => String(input)))
      .toEqual([workspaceUrlOf(PROJECT), workspaceUrlOf('other-project')]);
  });

  it('documents the current detail: the inError message of a project whose live preview status cannot be checked, which no page reads', async () => {
    const worker = await connectedWorkerWithServer();
    stubFetch({ workspaceStatus: 401 });
    nuxeoServer.scripts['developed-studio-projects'] = () => ({
      developmentMode: true,
      projects: [{ packageName: PROJECT, isRegistered: true }],
    });

    const [project] = await worker.serverConnector.asDevelopedStudioProjects();

    expect(project.inError).toEqual({ message: 'Failed to check designer live preview status' });
  });

  it('reports live preview as on for a project the user enabled it for', async () => {
    const worker = await connectedWorkerWithServer();
    stubFetch();
    nuxeoServer.scripts['developed-studio-projects'] = () => ({
      developmentMode: true,
      projects: [{ packageName: PROJECT, isRegistered: true }],
    });
    await expect(worker.designerLivePreview.toggle(PROJECT)).resolves.toBe(true);
    await flushPromises();
    // Enabling reloads the server tab without waiting for it; make sure that is over.
    expect(chrome.__fake.tabs.reloads().map(({ tabId }) => tabId)).toEqual([7]);

    await expect(worker.serverConnector.asDevelopedStudioProjects()).resolves.toEqual([{
      packageName: PROJECT,
      isRegistered: true,
      isDesignerLivePreviewEnabled: true,
      developmentMode: true,
      serverUrl: new URL(SERVER_URL),
    }]);
  });

  it('reports live preview as off when its status was checked and it is not enabled', async () => {
    const worker = await connectedWorkerWithServer();
    stubFetch();
    nuxeoServer.scripts['developed-studio-projects'] = () => ({
      developmentMode: false,
      projects: [{ packageName: 'other-project', isRegistered: false }],
    });

    const [{ inError, ...project }] = await worker.serverConnector.asDevelopedStudioProjects();

    // inError is left out: today it is set here too, which is KD-46 (see below).
    expect(project).toEqual({
      packageName: 'other-project',
      isRegistered: false,
      isDesignerLivePreviewEnabled: false,
      developmentMode: false,
      serverUrl: new URL(SERVER_URL),
    });
  });

  it.fails('KD-46: does not flag a project in error when its live preview status was checked and is off', async () => {
    const worker = await connectedWorkerWithServer();
    stubFetch();
    nuxeoServer.scripts['developed-studio-projects'] = () => ({
      developmentMode: false,
      projects: [{ packageName: 'other-project', isRegistered: false }],
    });

    await expect(worker.serverConnector.asDevelopedStudioProjects()).resolves.toEqual([{
      packageName: 'other-project',
      isRegistered: false,
      isDesignerLivePreviewEnabled: false,
      developmentMode: false,
      serverUrl: new URL(SERVER_URL),
    }]);
  });

  it('rejects with the original error when the script cannot be sent', async () => {
    const worker = await connectedWorkerWithServer();
    const failure = networkFailure();
    nuxeoServer.scripts['developed-studio-projects'] = () => { throw failure; };

    await expect(worker.serverConnector.asDevelopedStudioProjects()).rejects.toBe(failure);
  });

  it('rejects without running the script when the worker is not connected to a server', async () => {
    const worker = createWorker();
    useRealisticServer();

    await expect(worker.serverConnector.asDevelopedStudioProjects()).rejects.toBeInstanceOf(Error);
    expect(nuxeoServer.calls).toEqual([]);
  });
});

describe('ServerConnector.registerDevelopedStudioProject', () => {
  it.fails('KD-13: registerDevelopedStudioProject registers the selected Studio project with the CLID of the server', async () => {
    const worker = await connectedWorkerWithServer({ server: { connectRegistration: REGISTRATION } });
    const registered = { CLID };
    nuxeoServer.scripts['register-developed-studio-project'] = () => registered;

    await expect(Promise.resolve().then(() => worker.serverConnector.registerDevelopedStudioProject('other-project')))
      .resolves.toEqual(registered);
    const registrations = scriptCalls().filter((call) => call.input.name === 'register-developed-studio-project');
    expect(registrations).toHaveLength(1);
    expect(registrations[0].script).toContain(`registrations.localRegisterInstance("${CLID}", description)`);
    expect(registrations[0].script).toContain('"other-project"');
  });
});

describe('ServerConnector.query', () => {
  // The one test that pins the whole search request, including that no request
  // options are passed (the real client would then hand back another result shape).
  it('searches with the given NXQL query, the default schemas and the given sort', async () => {
    const worker = await connectedWorkerWithServer();
    const results = {
      'entity-type': 'documents',
      entries: [{
        uid: 'b2e9c0de-0001-4000-8000-000000000001',
        path: '/default-domain/workspaces/invoices',
        properties: { 'dc:title': 'Invoices', 'common:icon': '/icons/workspace.gif' },
      }],
    };
    nuxeoServer.query = () => results;

    await expect(worker.serverConnector.query({ query: NXQL, sortBy: 'dc:modified' })).resolves.toBe(results);

    expect(nuxeoServer.callsOf('query')).toEqual([{
      kind: 'query',
      input: { query: NXQL, sortBy: 'dc:modified' },
      schemas: ['dublincore', 'common', 'uid'],
      options: undefined,
    }]);
  });

  it('sorts by "dc:modified DESC" when no sort is given', async () => {
    const worker = await connectedWorkerWithServer();

    await expect(worker.serverConnector.query({ query: NXQL })).resolves.toEqual({ entries: [] });

    expect(nuxeoServer.callsOf('query').map((call) => call.input)).toEqual([{ query: NXQL, sortBy: 'dc:modified DESC' }]);
  });

  it('uses the schemas the caller asks for', async () => {
    const worker = await connectedWorkerWithServer();

    await worker.serverConnector.query({ query: NXQL, sortBy: 'dc:title' }, ['dublincore', 'file']);

    expect(nuxeoServer.callsOf('query')).toEqual([
      expect.objectContaining({ input: { query: NXQL, sortBy: 'dc:title' }, schemas: ['dublincore', 'file'] }),
    ]);
  });

  it('searches for users who are not administrators too', async () => {
    const worker = await connectedWorkerWithServer({ user: NON_ADMINISTRATOR });

    await expect(worker.serverConnector.query({ query: NXQL, sortBy: 'dc:modified' })).resolves.toEqual({ entries: [] });

    expect(nuxeoServer.callsOf('query')).toHaveLength(1);
  });

  it('rejects with the error of a failed search and shows no notification', async () => {
    const worker = await connectedWorkerWithServer();
    const failure = httpError(400, { message: 'Failed to execute query' });
    nuxeoServer.query = () => { throw failure; };

    await expect(worker.serverConnector.query({ query: NXQL, sortBy: 'dc:modified' })).rejects.toBe(failure);

    expect(chrome.__fake.notifications.shown()).toEqual({});
  });

  it.fails('KD-14: query searches the workspace of the logged-in user when the input has no query', async () => {
    const worker = await connectedWorkerWithServer({ user: NON_ADMINISTRATOR });

    await worker.serverConnector.query({});

    expect(nuxeoServer.callsOf('query').map((call) => call.input)).toEqual([{
      query: `SELECT * FROM Document WHERE ecm:path STARTSWITH "/default-domain/UserWorkspaces/${LOGIN}"`,
      sortBy: 'dc:modified DESC',
    }]);
  });

  it.fails('KD-14: query() without input searches the workspace of the logged-in user', async () => {
    const worker = await connectedWorkerWithServer({ user: NON_ADMINISTRATOR });

    await expect(Promise.resolve().then(() => worker.serverConnector.query())).resolves.toEqual({ entries: [] });

    expect(nuxeoServer.callsOf('query')).toEqual([expect.objectContaining({
      input: expect.objectContaining({
        query: expect.stringContaining(`ecm:path STARTSWITH "/default-domain/UserWorkspaces/${LOGIN}`),
        sortBy: 'dc:modified DESC',
      }),
      schemas: ['dublincore', 'common', 'uid'],
    })]);
  });
});

describe('ServerConnector.restart', () => {
  const restartView = `${SERVER_URL}/site/connectClient/restartView`;

  // What the user sees: the server tab, still the active one, shows the restart view.
  // The tabs.update request itself (active, highlighted) is documented once, in
  // tab-navigation-handler.test.js.
  it('opens the restart view of the connected server in the active tab', async () => {
    const worker = await connectedWorkerWithServer();

    await worker.serverConnector.restart();

    expect(chrome.__fake.tabs.list()).toEqual([expect.objectContaining({ id: 7, url: restartView, active: true })]);
    expect(chrome.__fake.notifications.shown()).toEqual({});
  });

  it('shows an error notification and rejects when the tab cannot be updated', async () => {
    vi.useFakeTimers();
    const worker = await connectedWorkerWithServer();
    chrome.__fake.failNext('tabs.update', 'No tab with id: 7.');

    await expect(worker.serverConnector.restart()).rejects.toBeInstanceOf(Error);

    expect(chrome.__fake.notifications.shown()).toEqual({
      'nuxeo-web-extension-error': shownNotification({
        title: 'Something went wrong...',
        message: `An error occurred (${SERVER_URL}) : No tab with id: 7.`,
      }),
    });
    expect(chrome.__fake.tabs.list()).toEqual([expect.objectContaining({ id: 7, url: SERVER_TAB.url })]);
  });
});

// What the popup's serverConnector calls send (the requests of ServiceWorkerBridge), as
// raw runtime messages; the answers are JSON-serialized, as Chrome's messaging does.
describe('ServerConnector operations requested through runtime messaging', () => {
  it('answers executeOperation with the operation result', async () => {
    await activatedConnectedWorker();
    let recording = false;
    nuxeoServer.operations['Traces.ToggleRecording'] = ({ params }) => {
      if (!params.readOnly) recording = !recording;
      return { 'entity-type': 'boolean', value: recording };
    };

    await expect(sendToWorker('serverConnector', 'executeOperation', ['Traces.ToggleRecording', { readOnly: true }]))
      .resolves.toEqual({ 'entity-type': 'boolean', value: false });
    await expect(sendToWorker('serverConnector', 'executeOperation', ['Traces.ToggleRecording', { readOnly: false }]))
      .resolves.toEqual({ 'entity-type': 'boolean', value: true });
  });

  // Only the fields the popup takes from this answer (src/popup/index.js, Studio package
  // section): the package name, the Connect URL, the subscription error, the development
  // mode and the server URL. The asConnectRegistration tests above pin the whole
  // registration, CLID included.
  it('answers asConnectRegistration with the registration fields the popup reads, and the server URL as a string', async () => {
    await activatedConnectedWorker({ server: { connectRegistration: REGISTRATION } });

    await expect(sendToWorker('serverConnector', 'asConnectRegistration')).resolves.toEqual(expect.objectContaining({
      package: expect.objectContaining({ name: PROJECT }),
      connectUrl: CONNECT_URL,
      connectSubscription: expect.objectContaining({ errorMessage: null }),
      developmentMode: true,
      serverUrl: SERVER_URL,
    }));
  });

  it('answers asDevelopedStudioProjects with plain project entries', async () => {
    await activatedConnectedWorker();
    stubFetch({ workspaceStatus: 401 });
    nuxeoServer.scripts['developed-studio-projects'] = () => ({
      developmentMode: true,
      projects: [{ packageName: PROJECT, isRegistered: true }],
    });

    await expect(sendToWorker('serverConnector', 'asDevelopedStudioProjects')).resolves.toEqual([{
      packageName: PROJECT,
      isRegistered: true,
      isDesignerLivePreviewEnabled: false,
      developmentMode: true,
      serverUrl: SERVER_URL,
      inError: { message: expect.any(String) },
    }]);
  });

  it('answers query with the search results', async () => {
    await activatedConnectedWorker();
    const results = { 'entity-type': 'documents', entries: [{ uid: 'b2e9c0de-0001-4000-8000-000000000001' }] };
    nuxeoServer.query = () => results;

    await expect(sendToWorker('serverConnector', 'query', [{ query: NXQL, sortBy: 'dc:modified' }])).resolves.toEqual(results);
    expect(nuxeoServer.callsOf('query').map((call) => call.input)).toEqual([{ query: NXQL, sortBy: 'dc:modified' }]);
  });

  it('answers restart without an error once the server tab shows the restart view', async () => {
    await activatedConnectedWorker();

    const answer = await sendToWorker('serverConnector', 'restart');

    // The popup closes itself unless the answer is an error; it does not read the value.
    expect(answer).not.toBe(NO_ANSWER);
    expect(answer).not.toEqual(errorResponse());
    expect(chrome.__fake.tabs.list()).toEqual([expect.objectContaining({
      id: 7, url: `${SERVER_URL}/site/connectClient/restartView`, active: true,
    })]);
  });

  it('answers a restart that cannot update the server tab with an error response', async () => {
    await activatedConnectedWorker();
    vi.useFakeTimers();
    chrome.__fake.failNext('tabs.update', 'No tab with id: 7.');

    await expect(sendToWorker('serverConnector', 'restart')).resolves.toEqual(errorResponse({ message: expect.any(String) }));
  });

  it('answers a request for an unknown script with an error response', async () => {
    await activatedConnectedWorker();

    await expect(sendToWorker('serverConnector', 'executeScript', ['unknown-script']))
      .resolves.toEqual(errorResponse({ message: expect.any(String) }));
    expect(nuxeoServer.callsOf('operation')).toEqual([]);
  });
});

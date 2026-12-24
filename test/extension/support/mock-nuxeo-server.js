/*
 * A mock Nuxeo server for the tests that run the built extension in Chrome
 * (the smoke test and the popup functional tests).
 *
 * It answers what the extension asks a Nuxeo server for, over plain HTTP on
 * 127.0.0.1, the way a Nuxeo 2023 development server answers the `nuxeo` 4.0.5
 * client:
 * - GET  <server>/json/cmis                    repository info and server version
 *   (the client's connect(), and the content script's "is this Nuxeo?" check)
 * - POST <server>/api/v1/automation/login      the logged-in user name
 * - GET  <server>/api/v1/user/<name>           the user entity (`user`)
 * - POST <server>/api/v1/automation/RunInputScript
 *                                              the Groovy scripts, recognised by the
 *                                              file name of their multipart input
 * - POST <server>/api/v1/automation/<id>       other automation operations: hot
 *                                              reload, Elasticsearch, traces
 * - GET  <server>/api/v1/search/execute        NXQL search, answering `searchResults`
 * - GET  <server>/api/v1/repo/<repo>/path/<p>  a document of `documents`, by path
 * - GET  <server>/api/v1/repo/<repo>/id/<uid>  a document of `documents`, by id
 * - GET  <server>/runningstatus                "Ok" once the server runs
 * - GET  <server>/icons/...                    document type icons
 * - GET  <server>/ui/..., <server>/site/...    pages to open tabs on
 * It also serves a minimal Studio (Connect) under /connect/, so that the Connect
 * URL of the registration stays on this server and nothing leaves the machine.
 *
 * It sends no CORS headers, like a real Nuxeo server. Every request is recorded
 * in `requests`, with its query parameters and its operation parameters and
 * input. Answers can be changed per test through `user`, `scripts`,
 * `operations`, `searchResults` and `documents`.
 */
import http from 'node:http';

export const PRODUCT_VERSION = '2023.10';
export const STUDIO_PROJECT = 'my-project-0.0.0-SNAPSHOT';

export const ADMINISTRATOR = {
  'entity-type': 'user',
  id: 'Administrator',
  isAdministrator: true,
  isAnonymous: false,
  extendedGroups: [{ name: 'administrators', label: 'Administrators group', url: 'group/administrators' }],
  properties: {
    username: 'Administrator',
    firstName: 'Ada',
    lastName: 'Admin',
    email: 'administrator@example.com',
    company: '',
    groups: ['administrators'],
    tenantId: null,
  },
};

/** A user who is not an administrator. */
export const MEMBER = {
  ...ADMINISTRATOR,
  id: 'jdoe',
  isAdministrator: false,
  extendedGroups: [{ name: 'members', label: 'Members group', url: 'group/members' }],
  properties: {
    ...ADMINISTRATOR.properties, username: 'jdoe', firstName: 'John', lastName: 'Doe', groups: ['members'],
  },
};

/**
 * A document entity as the REST API returns it with the dublincore, common
 * and uid schemas. `title`, `path` and the other fields can be overridden.
 */
export function documentEntity({
  uid, path, title, type = 'File', majorVersion = 0, minorVersion = 0, icon = '/icons/file.gif',
}) {
  return {
    'entity-type': 'document',
    repository: 'default',
    uid,
    path,
    type,
    state: 'project',
    title,
    isCheckedOut: true,
    properties: {
      'dc:title': title,
      'dc:creator': 'Administrator',
      'common:icon': icon,
      'uid:major_version': majorVersion,
      'uid:minor_version': minorVersion,
    },
  };
}

// A 1x1 transparent GIF.
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const json = (body, status = 200) => ({ status, type: 'application/json', body: JSON.stringify(body) });
const text = (body, status = 200, type = 'text/plain') => ({ status, type, body });
const exception = (status, message) => json({ 'entity-type': 'exception', status, message }, status);
const notFound = (path) => exception(404, `${path} not found`);
const noContent = () => ({ status: 204, type: 'text/plain', body: '' });

const page = (title, body = title) => text(`<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title></head>
<body><main>${body}</main></body></html>`, 200, 'text/html; charset=utf-8');

/** The answers of a typical development server registered to a Studio project. */
function defaultScripts(origin) {
  return {
    'installed-addons': () => ['nuxeo-web-ui', 'nuxeo-api-playground'],
    'connect-registration': () => ({
      nx: 'cap-2023.10',
      clid: { CLID: '0123456789abcdef--fedcba9876543210' },
      connectUrl: `${origin}/connect/nuxeo/site/`,
      connectSubscription: { contractStatus: 'active', errorMessage: null },
      developmentMode: true,
      match: true,
      package: { name: STUDIO_PROJECT, studioDistrib: ['cap-2023.10'], deps: [] },
    }),
    'developed-studio-projects': () => ({
      developmentMode: true,
      projects: [{ packageName: STUDIO_PROJECT, isRegistered: true }],
    }),
    'connect-location': () => ({ url: `${origin}/connect/nuxeo/site/` }),
  };
}

function defaultOperations(mock) {
  return {
    // readOnly: true reads the recording state; false toggles it.
    'Traces.ToggleRecording': ({ params }) => {
      if (params && params.readOnly === false) mock.tracesRecording = !mock.tracesRecording;
      return { 'entity-type': 'boolean', value: mock.tracesRecording };
    },
    'Service.HotReloadStudioSnapshot': () => [{ status: 'success', message: 'Studio project hot reloaded.' }],
    'Elasticsearch.Index': () => noContent(),
    'Elasticsearch.WaitForIndexing': () => ({ 'entity-type': 'boolean', value: true }),
  };
}

const readBody = (request) => new Promise((resolve, reject) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  request.on('error', reject);
});

// The script name is the file name of the multipart "input" part (Nuxeo.Blob name).
const scriptNameOf = (body) => (/name="input"; filename="([^"]+)"/.exec(body) || [])[1];

// The automation request: a JSON body, or the "params" part of a multipart body.
// The handler registered under `name`, a name taken from the request: an own
// property that is a function, so that a name such as "constructor" or
// "toString" never reaches a method of Object.prototype.
function handlerOf(handlers, name) {
  if (Object.prototype.hasOwnProperty.call(handlers, name)) {
    const handler = handlers[name];
    if (typeof handler === 'function') return handler;
  }
  return undefined;
}

const parsedJson = (candidate) => {
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch (error) {
    return undefined;
  }
};

function automationRequestOf(body) {
  const multipartParams = (/name="params"[^\r\n]*\r\n(?:[^\r\n]+\r\n)*\r\n([^\r\n]*)/.exec(body) || [])[1];
  return parsedJson(body) || parsedJson(multipartParams) || {};
}

/**
 * Starts the mock server on 127.0.0.1 and an ephemeral port.
 * @param {object} [options]
 * @param {string} [options.contextPath] the server's web context (default 'nuxeo')
 * @param {string} [options.productVersion] what /json/cmis reports
 * @returns {Promise<object>} the server: { origin, serverUrl, webUiUrl, connectUrl,
 *   requests, user, scripts, operations, searchResults, documents, close() }.
 *   Replace `user`, an entry of `scripts` (by script name) or `operations` (by
 *   operation id, called with { params, input }), `searchResults` (documents
 *   any search answers) or `documents` to change an answer. A function may
 *   return { status, type, body } for a raw HTTP answer.
 */
export async function startMockNuxeo({ contextPath = 'nuxeo', productVersion = PRODUCT_VERSION } = {}) {
  const requests = [];
  const mock = {
    requests, user: ADMINISTRATOR, searchResults: [], documents: [], tracesRecording: false,
  };
  const base = `/${contextPath}`;

  const answerOf = (result) => (result && typeof result.status === 'number' && 'body' in result ? result : json(result));

  const documentAt = (repoPath) => {
    const [, kind, ref] = /^(path|id)\/(.*)$/.exec(repoPath) || [];
    const document = mock.documents.find((candidate) => (kind === 'id'
      ? candidate.uid === ref
      : candidate.path === `/${decodeURIComponent(ref)}`.replace(/^\/\//, '/')));
    return document ? json(document) : notFound(repoPath);
  };

  const route = async (request, url, body, record) => {
    const path = url.pathname;
    const { method } = request;
    if (method === 'GET' && path === `${base}/json/cmis`) {
      return json({
        default: {
          repositoryId: 'default',
          repositoryName: 'default',
          productName: 'Nuxeo Platform',
          productVersion,
          vendorName: 'Nuxeo',
        },
      });
    }
    if (method === 'POST' && path === `${base}/api/v1/automation/login`) {
      return json({ 'entity-type': 'login', username: mock.user.id });
    }
    if (method === 'GET' && path === `${base}/api/v1/user/${mock.user.id}`) {
      return json(mock.user);
    }
    if (method === 'POST' && path.startsWith(`${base}/api/v1/automation/`)) {
      const operation = decodeURIComponent(path.slice(`${base}/api/v1/automation/`.length));
      const { params = {}, input } = automationRequestOf(body);
      Object.assign(record, { operation, params, input });
      if (operation === 'RunInputScript') {
        const answer = handlerOf(mock.scripts, record.script);
        return answer ? answerOf(await answer({ params, body })) : exception(500, `Unknown script ${record.script}`);
      }
      const answer = handlerOf(mock.operations, operation);
      return answer ? answerOf(await answer({ params, input })) : notFound(path);
    }
    if (method === 'GET' && path === `${base}/api/v1/search/execute`) {
      return json({
        'entity-type': 'documents',
        isPaginable: true,
        resultsCount: mock.searchResults.length,
        entries: mock.searchResults,
      });
    }
    if (method === 'GET' && path.startsWith(`${base}/api/v1/repo/`)) {
      return documentAt(path.slice(`${base}/api/v1/repo/`.length).replace(/^[^/]+\//, ''));
    }
    if (method === 'GET' && path === `${base}/runningstatus`) return text('Ok');
    // Document type icons, as shown next to search results.
    if (method === 'GET' && path.startsWith(`${base}/icons/`)) return { status: 200, type: 'image/gif', body: GIF };
    if (method === 'GET' && path.startsWith(`${base}/ui`)) return page('Nuxeo Platform', '<nuxeo-app>Mock Nuxeo Web UI</nuxeo-app>');
    if (method === 'GET' && path.startsWith(`${base}/site/`)) return page(path.slice(base.length));
    if (method === 'GET' && /^\/connect\/nuxeo\/site\/studio\/v2\/project\/[^/]+\/workspace\/ws\.resources$/.test(path)) {
      // The Studio workspace of a project, for designer live preview: no resource overridden.
      return json({});
    }
    if (method === 'GET' && path === '/favicon.ico') return noContent();
    return notFound(path);
  };

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const body = request.method === 'POST' ? await readBody(request) : '';
    const record = {
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      origin: request.headers.origin,
      referer: request.headers.referer,
      fetchSite: request.headers['sec-fetch-site'],
      script: url.pathname.endsWith('/RunInputScript') ? scriptNameOf(body) : undefined,
    };
    requests.push(record);
    let answer;
    try {
      answer = await route(request, url, body, record);
    } catch (error) {
      answer = exception(500, String(error));
    }
    record.status = answer.status;
    response.writeHead(answer.status, { 'content-type': answer.type, 'cache-control': 'no-store' });
    response.end(answer.body);
  });

  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  Object.assign(mock, {
    origin,
    serverUrl: `${origin}${base}`,
    webUiUrl: `${origin}${base}/ui/#!/home`,
    connectUrl: `${origin}/connect/nuxeo/site/`,
    scripts: defaultScripts(origin),
    operations: defaultOperations(mock),
    /** The recorded requests for an automation operation (or Groovy script). */
    operationCalls: (operation) => requests.filter((request) => request.operation === operation),
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  });
  return mock;
}

/**
 * Starts a plain website that is not a Nuxeo server: every page is HTML, and
 * /nuxeo/json/cmis answers 404, as most sites do.
 * @returns {Promise<{ origin: string, pageUrl: string, requests: object[], close: Function }>}
 */
export async function startWebsite() {
  const requests = [];
  const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1');
    requests.push({ method: request.method, path: pathname, referer: request.headers.referer });
    let answer = page('Intranet');
    if (pathname.startsWith('/nuxeo/')) answer = notFound(pathname);
    if (pathname === '/favicon.ico') answer = noContent();
    response.writeHead(answer.status, { 'content-type': answer.type });
    response.end(answer.body);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    pageUrl: `${origin}/home`,
    requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

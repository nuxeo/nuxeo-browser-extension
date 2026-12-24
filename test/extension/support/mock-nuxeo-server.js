/*
 * A mock Nuxeo server for the tests that run the built extension in Chrome
 * (BDE-362 smoke test, and the popup functional tests after it).
 *
 * It answers what the extension asks a Nuxeo server for, over plain HTTP on
 * 127.0.0.1, the way a Nuxeo 2023 development server answers the `nuxeo` 4.0.5
 * client:
 * - GET  <server>/json/cmis                    repository info and server version
 *   (the client's connect(), and the content script's "is this Nuxeo?" check)
 * - POST <server>/api/v1/automation/login      the logged-in user name
 * - GET  <server>/api/v1/user/<name>           the user entity
 * - POST <server>/api/v1/automation/RunInputScript
 *                                              the Groovy scripts, recognised by the
 *                                              file name of their multipart input
 * - POST <server>/api/v1/automation/<id>       other automation operations
 * - GET  <server>/runningstatus                "Ok" once the server runs
 * - GET  <server>/ui/...                       a Web UI page to open the popup over
 * It also serves a minimal Studio (Connect) under /connect/, so that the Connect
 * URL of the registration stays on this server and nothing leaves the machine.
 *
 * It sends no CORS headers, like a real Nuxeo server. Every request is recorded
 * in `requests`. Script and operation answers can be replaced per test.
 */
import http from 'node:http';

export const PRODUCT_VERSION = '2023.10';
export const STUDIO_PROJECT = 'my-project-0.0.0-SNAPSHOT';

const ADMINISTRATOR = {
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

const json = (body, status = 200) => ({ status, type: 'application/json', body: JSON.stringify(body) });
const text = (body, status = 200, type = 'text/plain') => ({ status, type, body });
const notFound = (path) => json({
  'entity-type': 'exception', status: 404, message: `${path} not found`,
}, 404);

const webUiPage = (title) => text(`<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title></head>
<body><nuxeo-app>Mock Nuxeo Web UI</nuxeo-app></body></html>`, 200, 'text/html; charset=utf-8');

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

function defaultOperations() {
  return {
    'Traces.ToggleRecording': () => ({ 'entity-type': 'boolean', value: false }),
  };
}

const readBody = (request) => new Promise((resolve, reject) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
  request.on('error', reject);
});

// The script name is the file name of the multipart "input" part (Nuxeo.Blob name).
const scriptNameOf = (body) => (/name="input"; filename="([^"]+)"/.exec(body) || [])[1];

/**
 * Starts the mock server on 127.0.0.1 and an ephemeral port.
 * @param {object} [options]
 * @param {string} [options.contextPath] the server's web context (default 'nuxeo')
 * @param {string} [options.productVersion] what /json/cmis reports
 * @returns {Promise<object>} the server: { origin, serverUrl, webUiUrl, connectUrl,
 *   requests, scripts, operations, close() }. Replace an entry of `scripts`
 *   (by script name) or `operations` (by operation id) to change an answer;
 *   a function may return { status, type, body } for a raw HTTP answer.
 */
export async function startMockNuxeo({ contextPath = 'nuxeo', productVersion = PRODUCT_VERSION } = {}) {
  const requests = [];
  const mock = { requests };
  const base = `/${contextPath}`;

  const answerOf = (result) => (result && typeof result.status === 'number' && 'body' in result ? result : json(result));

  const route = async (request, path, body) => {
    if (request.method === 'GET' && path === `${base}/json/cmis`) {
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
    if (request.method === 'POST' && path === `${base}/api/v1/automation/login`) {
      return json({ 'entity-type': 'login', username: ADMINISTRATOR.id });
    }
    if (request.method === 'GET' && path === `${base}/api/v1/user/${ADMINISTRATOR.id}`) {
      return json(ADMINISTRATOR);
    }
    if (request.method === 'POST' && path.startsWith(`${base}/api/v1/automation/`)) {
      const operation = decodeURIComponent(path.slice(`${base}/api/v1/automation/`.length));
      if (operation === 'RunInputScript') {
        const script = scriptNameOf(body);
        const answer = mock.scripts[script];
        return answer ? answerOf(await answer(body)) : json({
          'entity-type': 'exception', status: 500, message: `Unknown script ${script}`,
        }, 500);
      }
      const answer = mock.operations[operation];
      return answer ? answerOf(await answer(body)) : notFound(path);
    }
    if (request.method === 'GET' && path === `${base}/runningstatus`) return text('Ok');
    if (request.method === 'GET' && path.startsWith(`${base}/ui`)) return webUiPage('Nuxeo Platform');
    if (request.method === 'GET' && /^\/connect\/nuxeo\/site\/studio\/v2\/project\/[^/]+\/workspace\/ws\.resources$/.test(path)) {
      // The Studio workspace of a project, for designer live preview: no resource overridden.
      return json({});
    }
    return notFound(path);
  };

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const body = request.method === 'POST' ? await readBody(request) : '';
    const record = {
      method: request.method,
      path: url.pathname,
      origin: request.headers.origin,
      referer: request.headers.referer,
      fetchSite: request.headers['sec-fetch-site'],
      script: url.pathname.endsWith('/RunInputScript') ? scriptNameOf(body) : undefined,
    };
    requests.push(record);
    let answer;
    try {
      answer = await route(request, url.pathname, body);
    } catch (error) {
      answer = json({ 'entity-type': 'exception', status: 500, message: String(error) }, 500);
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
    operations: defaultOperations(),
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
    const answer = pathname.startsWith('/nuxeo/') ? notFound(pathname) : webUiPage('Intranet');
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

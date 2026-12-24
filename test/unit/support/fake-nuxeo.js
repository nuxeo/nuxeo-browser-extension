/*
 * Fake of the `nuxeo` JS client (4.x) covering what src/ uses. It replaces the
 * real module for every unit test (see setup.js), so no test can reach a real
 * server through the client's own HTTP stack.
 *
 * Configure the fake server through `nuxeoServer`, which setup.js resets
 * before each test:
 *   nuxeoServer.user = { id, isAdministrator, properties: { username } }
 *   nuxeoServer.productVersion = '2023.10'
 *   nuxeoServer.connectError = httpError(401)          // make connect() fail
 *   nuxeoServer.operations['Some.Operation'] = ({ params, input }) => result
 *   nuxeoServer.scripts['installed-addons'] = ({ script, params }) => result
 *   nuxeoServer.query = ({ input, schemas }) => ({ entries: [...] })
 *   nuxeoServer.requests['/id/abc'] = ({ path, schemas, enrichers, options }) => document
 * A handler may return a value, return a Promise, or throw. Every call is
 * recorded in nuxeoServer.calls.
 *
 * Like the real client, a failed HTTP call rejects with an Error whose
 * `response` property is a fetch Response (see httpError()).
 *
 * Shapes follow nuxeo 4.0.5: the connected user is the REST user entity (its
 * login is `id` and `properties.username`; there is no top-level `username`),
 * users().fetch() looks a user up by id, `serverVersion` is a ServerVersion,
 * and JSON.stringify(client) leaves out the private `_` fields (Base.toJSON).
 */
import ServerVersion from 'nuxeo/lib/server-version';

/**
 * An endless reconnection loop runs in microtasks only, so the test timeout
 * could never stop it and the test worker would run out of memory. Past this
 * many connect() calls in one test, connect() never settles (which ends the
 * loop) and setup.js fails the test with a clear message.
 */
export const MAX_CONNECTS_PER_TEST = 100;

/** Builds the error the real client rejects with for an HTTP error status. */
export function httpError(status, body = { message: `HTTP ${status}` }, contentType = 'application/json') {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const response = new Response(text, {
    status,
    statusText: `Status ${status}`,
    headers: { 'content-type': contentType },
  });
  const error = new Error(response.statusText);
  error.response = response;
  return error;
}

const defaultUser = () => ({
  id: 'Administrator',
  isAdministrator: true,
  properties: { username: 'Administrator' },
});

const createServerState = () => ({
  user: defaultUser(),
  productVersion: '2023.10',
  connectError: undefined,
  operations: {},
  scripts: {},
  query: undefined,
  requests: {},
  users: undefined,
  calls: [],
  instances: [],
  connects: 0,
  connectLoop: undefined,
});

export const nuxeoServer = {
  ...createServerState(),
  reset() {
    Object.assign(this, createServerState());
  },
  callsOf(kind) {
    return this.calls.filter((call) => call.kind === kind);
  },
};

const run = (handler, argument, missing) => Promise.resolve().then(() => {
  if (typeof handler !== 'function') {
    if (missing) throw missing();
    return undefined;
  }
  return handler(argument);
});

export class FakeBlob {
  constructor({
    content, name, mimeType, mymeType, size,
  } = {}) {
    this.content = content;
    this.name = name;
    this.mimeType = mimeType;
    this.mymeType = mymeType;
    this.size = size;
  }
}

class FakeOperation {
  constructor(nuxeo, id) {
    this._nuxeo = nuxeo;
    this._id = id;
    this._params = {};
    this._input = undefined;
  }

  params(params) {
    this._params = { ...this._params, ...params };
    return this;
  }

  input(input) {
    this._input = input;
    return this;
  }

  execute(options) {
    const call = {
      kind: 'operation', id: this._id, params: this._params, input: this._input, options,
    };
    nuxeoServer.calls.push(call);
    if (this._id === 'RunInputScript' && !nuxeoServer.operations.RunInputScript) {
      const blob = this._input;
      return Promise.resolve()
        .then(() => (blob && blob.content && typeof blob.content.text === 'function' ? blob.content.text() : undefined))
        .then((script) => {
          call.script = script;
          const name = blob ? blob.name : undefined;
          return run(nuxeoServer.scripts[name], { script, params: this._params, name }, () => httpError(500, {
            message: `No fake response configured for script '${name}'`,
          }));
        });
    }
    const argument = { params: this._params, input: this._input, options };
    return run(nuxeoServer.operations[this._id], argument, () => httpError(404, {
      message: `No fake response configured for operation '${this._id}'`,
    }));
  }
}

class FakeRepository {
  constructor() {
    this._schemas = undefined;
  }

  schemas(schemas) {
    this._schemas = schemas;
    return this;
  }

  query(input, options) {
    nuxeoServer.calls.push({
      kind: 'query', input, schemas: this._schemas, options,
    });
    if (typeof nuxeoServer.query !== 'function') return Promise.resolve({ entries: [] });
    return run(nuxeoServer.query, { input, schemas: this._schemas, options });
  }
}

class FakeUsers {
  // Like the real client: GET user/<id>, so fetch(undefined) asks for 'user/undefined'.
  fetch(username) {
    nuxeoServer.calls.push({ kind: 'users.fetch', username });
    if (typeof nuxeoServer.users === 'function') return run(nuxeoServer.users, { username });
    const { user } = nuxeoServer;
    if (user && user.id === username) return Promise.resolve({ ...user });
    return Promise.reject(httpError(404, { message: `User ${username} not found` }));
  }
}

class FakeRequest {
  constructor(path) {
    this._path = path;
    this._schemas = undefined;
    this._enrichers = undefined;
  }

  schemas(schemas) {
    this._schemas = schemas;
    return this;
  }

  enrichers(enrichers) {
    this._enrichers = enrichers;
    return this;
  }

  get(options) {
    const call = {
      kind: 'request', path: this._path, schemas: this._schemas, enrichers: this._enrichers, options,
    };
    nuxeoServer.calls.push(call);
    return run(nuxeoServer.requests[this._path], call, () => httpError(404, { message: `No fake document at ${this._path}` }));
  }
}

export default class FakeNuxeo {
  static Blob = FakeBlob;

  constructor(options = {}) {
    this._baseURL = options.baseURL;
    this._options = options;
    this.connected = false;
    this.user = undefined;
    nuxeoServer.instances.push(this);
  }

  connect() {
    nuxeoServer.calls.push({ kind: 'connect', baseURL: this._baseURL });
    nuxeoServer.connects += 1;
    if (nuxeoServer.connects > MAX_CONNECTS_PER_TEST) {
      nuxeoServer.connectLoop = nuxeoServer.connectLoop || `fake-nuxeo: more than ${MAX_CONNECTS_PER_TEST} connect() calls in one test.`
        + ' Is there an endless reconnection loop?';
      return new Promise(() => {});
    }
    return Promise.resolve().then(() => {
      if (nuxeoServer.connectError) throw nuxeoServer.connectError;
      if (nuxeoServer.productVersion) {
        this.serverVersion = new ServerVersion(nuxeoServer.productVersion);
        this.nuxeoVersion = nuxeoServer.productVersion;
      }
      this.user = { ...nuxeoServer.user };
      this.connected = true;
      return this;
    });
  }

  operation(id) {
    return new FakeOperation(this, id);
  }

  repository() {
    return new FakeRepository();
  }

  users() {
    return new FakeUsers();
  }

  request(path) {
    return new FakeRequest(path);
  }

  // Like Base.toJSON() in the real client: the private '_' fields are left out.
  toJSON() {
    return Object.fromEntries(Object.entries(this).filter(([key]) => !key.startsWith('_')));
  }
}

// Unit tests for src/main/service-worker-component.js, the base class of every
// service worker component (BDE-361). They lock in the current behaviour that the
// worker graph and the UI pages rely on. How the worker answers UI requests through
// these components is tested in service-worker.test.js and runtime-build-info.test.js.
import {
  describe, expect, it, vi,
} from 'vitest';

import RuntimeBuildComponent from '../../../src/main/runtime-build-info';
import ServiceWorkerComponent from '../../../src/main/service-worker-component';
import {
  COMPONENT_NAMES, activatedWorker, captureUnhandledRejections, connectWorker, createWorker, flushPromises, settled,
  unavailableError, useRealisticServer,
} from '../support/helpers';

const { RuntimeBuildInfo } = RuntimeBuildComponent;

// The classes of the components COMPONENT_NAMES lists, in the same order.
const COMPONENT_CLASS_NAMES = [
  'DevelopmentMode',
  'RuntimeBuildInfo',
  'BrowserStore',
  'CookieManager',
  'ServiceWorkerComponentInventory',
  'ConnectLocator',
  'DeclarativeNetEngine',
  'DesignerLivePreview',
  'DesktopNotifier',
  'DocumentBrowser',
  'JsonHighlighter',
  'RepositoryIndexer',
  'ServerConnector',
  'StudioHotReloader',
  'TabNavigationHandler',
];

// Names components after the worker property that holds them. Tests compare these
// names, identities with === or array lengths instead of handing components or
// proxies to matchers: a failing matcher would format or diff the whole circular
// worker graph (which takes minutes), and formatting a disabled development mode
// proxy reads its members, which leaks rejections.
const namesOf = (worker, components) => components.map((component) => {
  if (component === worker) return '<worker>';
  return COMPONENT_NAMES.find((name) => worker[name] === component) || '<not a worker component>';
});

// Components defined by the tests, for behaviours that the real graph does not
// exercise: nesting, a component that can become unavailable, a throwing method.
class Leaf extends ServiceWorkerComponent {}

class Branch extends ServiceWorkerComponent {
  constructor(worker) {
    super(worker);
    this.leaf = new Leaf(worker);
  }
}

class Gate extends ServiceWorkerComponent {
  constructor(worker) {
    super(worker);
    this.open = true;
    this.label = 'gate';
    this.ready = Promise.resolve('ready');
  }

  isAvailable() {
    return this.open;
  }

  labelled(prefix) {
    return `${prefix}:${this.label}`;
  }

  itself() {
    return this;
  }

  fail() {
    throw new Error('gate failure');
  }
}

// A small tree: root -> branch -> leaf, and root -> sibling, next to values that
// are not components.
const treeOfComponents = () => {
  const root = new Leaf();
  root.branch = new Branch(root);
  root.sibling = new Leaf(root);
  root.label = 'not a component';
  root.settings = { enabled: true };
  root.url = new URL('http://localhost:8080/nuxeo');
  root.ready = Promise.resolve();
  root.callback = () => {};
  return root;
};

describe('ServiceWorkerComponent', () => {
  describe('worker reference', () => {
    it('makes a component built without a worker its own worker, as the ServiceWorker root is', () => {
      const worker = createWorker();
      const standalone = new Leaf();

      expect(worker.worker === worker).toBe(true);
      expect(standalone.worker === standalone).toBe(true);
    });

    it('gives every component of the worker graph the root worker', () => {
      const worker = createWorker();
      const components = worker.componentsOf(worker);

      expect(components.length).toBe(COMPONENT_NAMES.length);
      components.forEach((component) => {
        expect(component.worker === worker).toBe(true);
      });
    });
  });

  describe('componentNamesOf(), componentsOf() and walkComponents()', () => {
    it.each([false, true])('list the components of the worker in construction order (development mode: %s)', (developmentMode) => {
      const worker = createWorker({ developmentMode });

      expect(worker.componentNamesOf(worker)).toEqual(COMPONENT_NAMES);
      expect(worker.componentNamesOf()).toEqual(COMPONENT_NAMES);
    });

    it('return the component instances in the same order as their names', () => {
      const worker = createWorker();

      const components = worker.componentsOf(worker);

      expect(namesOf(worker, components)).toEqual(COMPONENT_NAMES);
      expect(components.map((component) => component.constructor.name)).toEqual(COMPONENT_CLASS_NAMES);
      expect(components.every((component) => component instanceof ServiceWorkerComponent)).toBe(true);
    });

    it('skip the worker back-reference, so a recursive walk of the real graph lists the same components', () => {
      const worker = createWorker();

      expect(worker.componentNamesOf(worker, true)).toEqual(COMPONENT_NAMES);
      expect(namesOf(worker, worker.componentsOf(worker, true))).toEqual(COMPONENT_NAMES);
    });

    it('list the same components once activate() has added its own properties to the worker', async () => {
      const { worker } = await activatedWorker();

      expect(worker.componentNamesOf(worker)).toEqual(COMPONENT_NAMES);
      expect(namesOf(worker, worker.componentsOf(worker))).toEqual(COMPONENT_NAMES);
    });

    it('walk nested components depth first with dotted paths, only when recursive, ignoring other values', () => {
      const root = treeOfComponents();

      expect(root.componentNamesOf(root)).toEqual(['branch', 'sibling']);
      expect(root.componentNamesOf(root, true)).toEqual(['branch', 'branch.leaf', 'sibling']);
      expect(root.componentNamesOf(root.branch)).toEqual(['leaf']);

      const direct = root.componentsOf(root);
      expect(direct).toHaveLength(2);
      expect(direct[0] === root.branch).toBe(true);
      expect(direct[1] === root.sibling).toBe(true);

      const all = root.componentsOf(root, true);
      expect(all).toHaveLength(3);
      expect(all[0] === root.branch).toBe(true);
      expect(all[1] === root.branch.leaf).toBe(true);
      expect(all[2] === root.sibling).toBe(true);
    });

    it('walk the component they are called on by default, not its worker', () => {
      const root = treeOfComponents();

      expect(root.componentNamesOf()).toEqual(['branch', 'sibling']);
      expect(root.branch.componentNamesOf()).toEqual(['leaf']);
      expect(root.branch.componentsOf()).toHaveLength(1);
      expect(root.branch.componentsOf()[0] === root.branch.leaf).toBe(true);
    });

    it('report each component and its path to the walk action, under the given base path', () => {
      const worker = createWorker();
      const action = vi.fn();

      const result = worker.walkComponents(worker, 'worker', false, action);

      expect(result).toBeUndefined();
      expect(action.mock.calls.map(([, path]) => path)).toEqual(COMPONENT_NAMES.map((name) => `worker.${name}`));
      expect(namesOf(worker, action.mock.calls.map(([component]) => component))).toEqual(COMPONENT_NAMES);
    });

    it('walk without side effects when no action is given', () => {
      const worker = createWorker();

      expect(worker.walkComponents()).toBeUndefined();
      expect(worker.walkComponents(worker, '', true)).toBeUndefined();
      expect(worker.componentNamesOf(worker)).toEqual(COMPONENT_NAMES);
    });

    // asPromise() caches its proxy in an own property of the component, and a
    // proxy passes `instanceof ServiceWorkerComponent`, so a recursive walk takes
    // every cached proxy for a sub-component. The popup bootstrap creates such
    // proxies (the worker serves its requests through them). KD-28 is tested here
    // on the walk itself, and in service-worker.test.js through
    // componentInventory.list(true), as a UI page would call it. The nested branch
    // makes these known failures require a recursive walk, so a walk that stops
    // recursing does not make them pass.
    it.fails('KD-28: a recursive walk lists only real sub-components, not the proxies cached by asPromise()', async () => {
      const worker = createWorker({ developmentMode: true });
      worker.branch = new Branch(worker);
      await worker.componentInventory.asPromise();
      await worker.developmentMode.asPromise();

      expect(worker.componentNamesOf(worker, true)).toEqual([...COMPONENT_NAMES, 'branch', 'branch.leaf']);
    });

    // Walking into the cached development mode proxy reads every member through
    // its availability check; each read that is not consumed leaks a rejection.
    it.fails('KD-28: a recursive walk leaves no unhandled rejection while development mode is disabled', async () => {
      const worker = createWorker();
      worker.branch = new Branch(worker);
      await worker.developmentMode.asPromise();
      let names;

      const captured = await captureUnhandledRejections(() => {
        names = worker.componentNamesOf(worker, true);
      });

      expect(captured.map((reason) => reason.message)).toEqual([]);
      expect(names).toEqual(expect.arrayContaining([...COMPONENT_NAMES, 'branch', 'branch.leaf']));
    });
  });

  describe('toJSON()', () => {
    it('serializes the worker and every component as an empty object, despite the circular graph', () => {
      const worker = createWorker();

      expect(worker.toJSON()).toEqual({});
      expect(JSON.stringify(worker)).toBe('{}');
      worker.componentsOf(worker).forEach((component) => {
        expect(JSON.stringify(component)).toBe('{}');
      });
      expect(JSON.stringify({ component: worker.buildInfo, list: [worker.browserStore] }))
        .toBe('{"component":{},"list":[{}]}');
    });

    it('serializes an asPromise() proxy as an empty object too', async () => {
      const buildInfo = await createWorker().buildInfo.asPromise();

      const json = buildInfo.toJSON();

      expect(json).toBeInstanceOf(Promise);
      await expect(json).resolves.toEqual({});
      expect(JSON.stringify(buildInfo)).toBe('{}');
    });

    it('serializes the development mode proxy without an availability check, even while development mode is disabled', async () => {
      const worker = createWorker();
      // asPromise() recognises the development mode by its class name.
      expect(worker.developmentMode.constructor.name).toBe('DevelopmentMode');
      const developmentMode = await worker.developmentMode.asPromise();

      expect(developmentMode.toJSON()).toEqual({});
      expect(JSON.stringify(developmentMode)).toBe('{}');
      expect(JSON.stringify({ developmentMode })).toBe('{"developmentMode":{}}');
      await flushPromises();
    });
  });

  describe('asPromise()', () => {
    it('resolves a proxy of the component, and the same proxy again, as a Promise, on every later call', async () => {
      const component = createWorker().buildInfo;

      const first = component.asPromise();
      const proxy = await first;
      const later = component.asPromise();

      expect(first).toBeInstanceOf(Promise);
      expect(later).toBeInstanceOf(Promise);
      expect(proxy === component).toBe(false);
      expect(await later === proxy).toBe(true);
      expect(await proxy.asPromise() === proxy).toBe(true);
      expect(proxy instanceof RuntimeBuildInfo).toBe(true);
      expect(proxy instanceof ServiceWorkerComponent).toBe(true);
    });

    it('creates one proxy per component', async () => {
      const worker = createWorker();

      const proxies = await Promise.all(worker.componentsOf(worker).map((component) => component.asPromise()));

      expect(new Set(proxies).size).toBe(COMPONENT_NAMES.length);
    });

    it('resolves a proxy that is not a thenable, even while development mode is disabled', async () => {
      const developmentMode = await createWorker().developmentMode.asPromise();

      expect(developmentMode.then).toBeUndefined();
      expect(developmentMode.catch).toBeUndefined();
      expect(developmentMode.finally).toBeUndefined();
      expect(await Promise.resolve(developmentMode) === developmentMode).toBe(true);
    });

    // A component that defined then() would make its proxy a thenable, which
    // asPromise() could never resolve, so only catch and finally are checked.
    it('passes catch and finally defined by a component through, bound to the component', async () => {
      class Settling extends ServiceWorkerComponent {
        catch() {
          return this;
        }

        finally() {
          return this;
        }
      }
      const component = new Settling(createWorker());
      const proxy = await component.asPromise();

      const { catch: detachedCatch, finally: detachedFinally } = proxy;

      expect(detachedCatch() === component).toBe(true);
      expect(detachedFinally() === component).toBe(true);
    });

    it('turns methods into Promise-returning calls on the component itself, with the given arguments', async () => {
      const worker = createWorker();
      const inventory = await worker.componentInventory.asPromise();
      const root = treeOfComponents();

      // list() is not bound: it runs because the proxy applies it to the component.
      const listing = inventory.list();
      const naming = inventory.componentNamesOf(root, true);

      expect(listing).toBeInstanceOf(Promise);
      await expect(listing).resolves.toEqual(COMPONENT_NAMES);
      expect(naming).toBeInstanceOf(Promise);
      await expect(naming).resolves.toEqual(['branch', 'branch.leaf', 'sibling']);
    });

    it('runs proxied methods with the component, not the proxy, as this', async () => {
      const gate = new Gate(createWorker());
      const proxy = await gate.asPromise();

      expect(await proxy.itself() === gate).toBe(true);
      await expect(proxy.labelled('north')).resolves.toBe('north:gate');
    });

    it('turns a synchronous throw of a proxied method into a rejection', async () => {
      const proxy = await new Gate(createWorker()).asPromise();
      let call;

      expect(() => { call = proxy.fail(); }).not.toThrow();
      await expect(call).rejects.toThrow(new Error('gate failure'));
    });

    it('wraps property reads in a Promise of the current value', async () => {
      // TabNavigationHandler.asTabParams() reads serverConnector.serverUrl this way.
      const worker = createWorker();
      const connector = await worker.serverConnector.asPromise();
      const beforeConnection = connector.serverUrl;
      expect(beforeConnection).toBeInstanceOf(Promise);
      await expect(beforeConnection).resolves.toBeUndefined();

      useRealisticServer();
      await connectWorker(worker);

      expect(String(await connector.serverUrl)).toBe('http://localhost:8080/nuxeo');
      await expect(connector.notAProperty).resolves.toBeUndefined();
    });

    it('resolves a property that holds a Promise to its settled value', async () => {
      const proxy = await new Gate(createWorker()).asPromise();

      await expect(proxy.ready).resolves.toBe('ready');
      await expect(proxy.label).resolves.toBe('gate');
    });

    it('rejects members of an unavailable component with an error naming <Class>.<member>, without running them', async () => {
      const gate = new Gate(createWorker());
      const proxy = await gate.asPromise();
      gate.open = false;

      const call = proxy.fail();

      expect(call).toBeInstanceOf(Promise);
      await expect(call).rejects.toThrow(unavailableError('Gate.fail'));
      await expect(proxy.labelled('north')).rejects.toThrow(unavailableError('Gate.labelled'));
      await expect(proxy.label).rejects.toThrow(unavailableError('Gate.label'));
      await expect(proxy.missing).rejects.toThrow(unavailableError('Gate.missing'));
    });

    // The only test of the wording: nothing reads it (the bridge recognises a
    // development mode error by its component, and the popup ignores those), so a
    // fix of the typo changes this test only. The other tests match the
    // '<Class>.<member> ' prefix with unavailableError().
    it('documents a current detail: the availability error reads "<Class>.<member> unavailale" (sic)', async () => {
      const gate = new Gate(createWorker());
      const proxy = await gate.asPromise();
      gate.open = false;

      await expect(proxy.labelled('north')).rejects.toThrow(new Error('Gate.labelled unavailale'));
    });

    it('checks availability again on every access, keeping the same proxy', async () => {
      const gate = new Gate(createWorker());
      const proxy = await gate.asPromise();

      await expect(proxy.labelled('a')).resolves.toBe('a:gate');
      gate.open = false;
      await expect(proxy.labelled('b')).rejects.toThrow(unavailableError('Gate.labelled'));
      gate.open = true;
      await expect(proxy.labelled('c')).resolves.toBe('c:gate');
      expect(await gate.asPromise() === proxy).toBe(true);
    });

    it.each([false, true])('keeps every component but the development mode available (development mode: %s)', (developmentMode) => {
      const worker = createWorker({ developmentMode });

      const availability = worker.componentsOf(worker).map((component) => component.isAvailable());

      expect(availability)
        .toEqual(COMPONENT_NAMES.map((name) => (name === 'developmentMode' ? developmentMode : true)));
    });

    it('accepts and applies an assignment through the proxy of an available component', async () => {
      const gate = new Gate(createWorker());
      const proxy = await gate.asPromise();

      // Test modules are strict: the assignment would throw if the set trap refused it.
      proxy.label = 'renamed';
      await flushPromises();

      expect(gate.label).toBe('renamed');
      await expect(proxy.labelled('x')).resolves.toBe('x:renamed');
    });

    // The set trap checks availability with the assigned value in place of the
    // property key (the reason names 'DevelopmentMode.on'), and nothing handles
    // that rejection.
    it.fails('KD-29: an assignment refused by an unavailable proxy leaves no unhandled rejection', async () => {
      const worker = createWorker();
      const developmentMode = await worker.developmentMode.asPromise();

      const captured = await captureUnhandledRejections(() => {
        try {
          developmentMode.mode = 'on';
        } catch (refusal) {
          // Refusing by throwing would be acceptable too.
        }
      });

      expect('mode' in worker.developmentMode).toBe(false);
      expect(captured.map((reason) => reason.message)).toEqual([]);
    });
  });

  describe('static handler', () => {
    it('makes methods return Promises, passing a returned Promise through unchanged', async () => {
      const worker = createWorker();
      const held = Promise.resolve('settled');
      class Holder extends ServiceWorkerComponent {
        constructor(holderWorker) {
          super(holderWorker);
          this.pending = held;
        }

        wait() {
          return this.pending;
        }
      }
      const developmentMode = new Proxy(worker.developmentMode, ServiceWorkerComponent.handler);
      const holder = new Proxy(new Holder(worker), ServiceWorkerComponent.handler);

      const enabled = developmentMode.isEnabled();

      expect(enabled).toBeInstanceOf(Promise);
      await expect(enabled).resolves.toBe(false);
      expect(holder.wait()).toBe(held);
    });

    it('wraps property reads in Promises, passing a Promise value through unchanged', async () => {
      const worker = createWorker();
      const browserStore = new Proxy(worker.browserStore, ServiceWorkerComponent.handler);
      const gate = new Gate(worker);
      const handledGate = new Proxy(gate, ServiceWorkerComponent.handler);

      const namespace = browserStore.namespace;

      expect(namespace).toBeInstanceOf(Promise);
      await expect(namespace).resolves.toBe('nuxeo-browser-extension.');
      expect(handledGate.ready).toBe(gate.ready);
    });

    it('wraps the worker reference in a new handler proxy on every access', async () => {
      const worker = createWorker();
      const buildInfo = new Proxy(worker.buildInfo, ServiceWorkerComponent.handler);

      const handledWorker = buildInfo.worker;

      expect(handledWorker === worker).toBe(false);
      expect(buildInfo.worker === handledWorker).toBe(false);
      expect(handledWorker instanceof ServiceWorkerComponent).toBe(true);
      expect(await handledWorker.browserStore === worker.browserStore).toBe(true);
      expect(await handledWorker.asPromise() === worker).toBe(true);
      await expect(buildInfo.browserVendor()).resolves.toBe('chrome');
    });
  });

  describe('asDevelopmentMode() and asConsole()', () => {
    it('asDevelopmentMode() resolves the same development mode proxy for every component while development mode is enabled', async () => {
      const worker = createWorker({ developmentMode: true });
      const developmentMode = await worker.developmentMode.asPromise();

      const resolved = await Promise.all(worker.componentsOf(worker).map((component) => component.asDevelopmentMode()));

      expect(resolved.length).toBe(COMPONENT_NAMES.length);
      expect(resolved.every((proxy) => proxy === developmentMode)).toBe(true);
      expect(await worker.asDevelopmentMode() === developmentMode).toBe(true);
      await expect(resolved[1].isEnabled()).resolves.toBe(true);
    });

    // Holds both today (it resolves the gated proxy, whose members reject) and once
    // KD-31 is fixed (it rejects).
    it('asDevelopmentMode() gives no access to development mode members while development mode is disabled', async () => {
      const worker = createWorker();

      const outcomes = await Promise.all(worker.componentsOf(worker).map((component) => settled(component
        .asDevelopmentMode()
        .then((developmentMode) => developmentMode.isEnabled()))));

      expect(outcomes.map(({ status }) => status)).toEqual(COMPONENT_NAMES.map(() => 'rejected'));
    });

    // The bridge's asDevelopmentMode(), which the popup uses as a gate for
    // development-only features, rejects in production: the worker refuses its
    // developmentMode.asPromise request (runtime-build-info.test.js). This one
    // resolves the gated proxy whatever the mode, so code chained on it runs in
    // production too: DeclarativeNetEngine.activate() installs its
    // development-only onRuleMatchedDebug listener (and logs to the real console)
    // that way since commit 7b64089 moved it under asDevelopmentMode().
    it.fails('KD-31: asDevelopmentMode() rejects while development mode is disabled, so chained development-only code does not run', async () => {
      const worker = createWorker();
      let ran = false;

      const outcome = await settled(worker.buildInfo.asDevelopmentMode().then(() => { ran = true; }));

      expect(ran).toBe(false);
      expect(outcome.status).toBe('rejected');
    });

    it('asConsole() resolves the console chosen by the development mode, the same one for every component', async () => {
      const production = createWorker();
      const development = createWorker({ developmentMode: true });
      const quiet = await production.developmentMode.asConsole();

      const quietConsoles = await Promise.all(production.componentsOf(production)
        .map((component) => component.asConsole()));
      const loudConsoles = await Promise.all(development.componentsOf(development)
        .map((component) => component.asConsole()));

      expect(quiet === console).toBe(false);
      expect(quietConsoles).toHaveLength(COMPONENT_NAMES.length);
      quietConsoles.forEach((resolved) => {
        expect(resolved).toBe(quiet);
      });
      await expect(production.asConsole()).resolves.toBe(quiet);
      expect(loudConsoles).toHaveLength(COMPONENT_NAMES.length);
      loudConsoles.forEach((resolved) => {
        expect(resolved).toBe(console);
      });
    });

    it('asConsole({ force: true }) resolves the global console for every component, even while development mode is disabled', async () => {
      const worker = createWorker();

      const forced = await Promise.all(worker.componentsOf(worker)
        .map((component) => component.asConsole({ force: true })));

      expect(forced).toHaveLength(COMPONENT_NAMES.length);
      forced.forEach((resolved) => {
        expect(resolved).toBe(console);
      });
    });
  });
});

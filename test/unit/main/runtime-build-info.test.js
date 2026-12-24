// Unit tests for src/main/runtime-build-info.js (BDE-361): RuntimeBuildInfo, the
// buildInfo component, and DevelopmentMode, the developmentMode component that
// RuntimeBuildInfo creates for the worker. They lock in the current behaviour.
import {
  describe, expect, it,
} from 'vitest';

import RuntimeBuildComponent from '../../../src/main/runtime-build-info';
import ServiceWorkerComponent from '../../../src/main/service-worker-component';
import {
  activatedWorker, createWorker, errorResponse, openBridge, sendToWorker, settled, unavailableError, unavailableMessage,
} from '../support/helpers';

const { DevelopmentMode, RuntimeBuildInfo } = RuntimeBuildComponent;

// Workers and components are compared with === rather than handed to matchers: a
// failing matcher would diff the whole circular worker graph, which takes minutes.
describe('RuntimeBuildInfo', () => {
  it('is the buildInfo component of the worker', () => {
    const worker = createWorker();

    expect(worker.buildInfo instanceof RuntimeBuildInfo).toBe(true);
    expect(worker.buildInfo instanceof ServiceWorkerComponent).toBe(true);
    expect(worker.buildInfo.worker === worker).toBe(true);
  });

  it('developer() resolves the extension developer', async () => {
    await expect(createWorker().buildInfo.developer()).resolves.toBe('NOS Team <nuxeo>');
  });

  it('browserVendor() resolves the browser vendor the worker was built for', async () => {
    await expect(createWorker().buildInfo.browserVendor()).resolves.toBe('chrome');
    await expect(createWorker({ browserVendor: 'firefox' }).buildInfo.browserVendor()).resolves.toBe('firefox');
  });

  it.fails('KD-05: buildTime() resolves the build time given to the worker', async () => {
    const worker = createWorker({ buildTime: '1700000000000' });

    await expect(worker.buildInfo.buildTime()).resolves.toBe('1700000000000');
  });

  it.fails('KD-05: buildVersion() resolves the build version given to the worker', async () => {
    const worker = createWorker({ buildVersion: '1.2.3' });

    await expect(worker.buildInfo.buildVersion()).resolves.toBe('1.2.3');
  });

  it('keeps its methods bound when they are detached', async () => {
    const { developer, browserVendor } = createWorker().buildInfo;

    await expect(developer()).resolves.toBe('NOS Team <nuxeo>');
    await expect(browserVendor()).resolves.toBe('chrome');
  });

  it.each([false, true])('answers through its asPromise() proxy whatever the development mode (enabled: %s)', async (developmentMode) => {
    const buildInfo = await createWorker({ developmentMode }).buildInfo.asPromise();

    await expect(buildInfo.browserVendor()).resolves.toBe('chrome');
    await expect(buildInfo.developer()).resolves.toBe('NOS Team <nuxeo>');
  });

  it('answers the UI pages through the bridge, as the popup asks for the browser vendor', async () => {
    const bridge = await openBridge(createWorker());

    await expect(bridge.buildInfo.browserVendor()).resolves.toBe('chrome');
    await expect(bridge.buildInfo.developer()).resolves.toBe('NOS Team <nuxeo>');
  });

  it('assigns a new development mode, with the given flag, to the worker it is built for', () => {
    const host = new ServiceWorkerComponent();

    const buildInfo = new RuntimeBuildInfo(host, '1700000000000', '1.2.3', 'chrome', true);

    expect(buildInfo.worker === host).toBe(true);
    expect(host.developmentMode instanceof DevelopmentMode).toBe(true);
    expect(host.developmentMode.worker === host).toBe(true);
    expect(host.developmentMode.isEnabled()).toBe(true);
  });
});

describe('DevelopmentMode', () => {
  it.each([false, true])('reports the flag the worker was built with (enabled: %s)', (developmentMode) => {
    const worker = createWorker({ developmentMode });

    expect(worker.developmentMode instanceof DevelopmentMode).toBe(true);
    expect(worker.developmentMode instanceof ServiceWorkerComponent).toBe(true);
    expect(worker.developmentMode.worker === worker).toBe(true);
    expect(worker.developmentMode.isEnabled()).toBe(developmentMode);
    expect(worker.developmentMode.isAvailable()).toBe(developmentMode);
  });

  it('toggle() switches the mode and returns the new state', () => {
    const { developmentMode } = createWorker();

    expect(developmentMode.toggle()).toBe(true);
    expect(developmentMode.isEnabled()).toBe(true);
    expect(developmentMode.toggle()).toBe(false);
    expect(developmentMode.isEnabled()).toBe(false);
  });

  it('isAvailable() follows isEnabled() after toggle()', () => {
    const { developmentMode } = createWorker();

    developmentMode.toggle();
    expect(developmentMode.isAvailable()).toBe(true);
    developmentMode.toggle();
    expect(developmentMode.isAvailable()).toBe(false);
  });

  it.each([false, true])('isEnabled() stays synchronous on the component once its proxy exists, as ServerConnector and DesktopNotifier read it (enabled: %s)', async (developmentMode) => {
    const worker = createWorker({ developmentMode });

    await worker.developmentMode.asPromise();
    await worker.buildInfo.asConsole();

    expect(worker.developmentMode.isEnabled()).toBe(developmentMode);
  });

  it('keeps its methods bound when they are detached', async () => {
    const {
      isEnabled, isAvailable, toggle, setFeatureFlag, isFeatureFlagSet, toggleFeatureFlag, asConsole, asExecutor,
    } = createWorker().developmentMode;

    expect(isEnabled()).toBe(false);
    expect(isAvailable()).toBe(false);
    await expect(asExecutor()).resolves.toBeUndefined();
    expect(toggle()).toBe(true);
    expect(isEnabled()).toBe(true);
    expect(isAvailable()).toBe(true);
    expect(setFeatureFlag('beta', true)).toBe(true);
    expect(isFeatureFlagSet('beta')).toBe(true);
    expect(toggleFeatureFlag('beta')).toBe(false);
    await expect(asConsole({ force: true })).resolves.toBe(console);
  });

  describe('feature flags', () => {
    it('reports an unknown flag as not set', () => {
      expect(createWorker().developmentMode.isFeatureFlagSet('beta')).toBe(false);
    });

    it('setFeatureFlag() stores the value and returns it', () => {
      const { developmentMode } = createWorker();

      expect(developmentMode.setFeatureFlag('beta', true)).toBe(true);
      expect(developmentMode.isFeatureFlagSet('beta')).toBe(true);
      expect(developmentMode.setFeatureFlag('beta', false)).toBe(false);
      expect(developmentMode.isFeatureFlagSet('beta')).toBe(false);
    });

    it('reports a flag set to a falsy value as not set', () => {
      const { developmentMode } = createWorker();

      [0, '', null, undefined].forEach((value) => {
        developmentMode.setFeatureFlag('beta', value);
        expect(developmentMode.isFeatureFlagSet('beta')).toBe(false);
      });
    });

    it('toggleFeatureFlag() turns a flag on, then off, returning the new state', () => {
      const { developmentMode } = createWorker();

      expect(developmentMode.toggleFeatureFlag('beta')).toBe(true);
      expect(developmentMode.isFeatureFlagSet('beta')).toBe(true);
      expect(developmentMode.toggleFeatureFlag('beta')).toBe(false);
      expect(developmentMode.isFeatureFlagSet('beta')).toBe(false);
    });

    it('keeps flags per worker, independent of the mode and of other flags', () => {
      const { developmentMode } = createWorker();

      developmentMode.setFeatureFlag('beta', true);
      developmentMode.toggle();

      expect(developmentMode.isFeatureFlagSet('beta')).toBe(true);
      expect(developmentMode.isFeatureFlagSet('alpha')).toBe(false);
      expect(createWorker().developmentMode.isFeatureFlagSet('beta')).toBe(false);
    });
  });

  describe('asConsole()', () => {
    it('resolves the global console when development mode is enabled', async () => {
      const { developmentMode } = createWorker({ developmentMode: true });

      await expect(developmentMode.asConsole()).resolves.toBe(console);
      await expect(developmentMode.asConsole({ force: false })).resolves.toBe(console);
    });

    it('resolves a no-op console when development mode is disabled', async () => {
      const { developmentMode } = createWorker();

      const quiet = await developmentMode.asConsole();

      expect(quiet).not.toBe(console);
      ['log', 'error', 'warn', 'info'].forEach((method) => {
        expect(typeof quiet[method]).toBe('function');
        expect(quiet[method]).not.toBe(console[method]);
        expect(quiet[method]('ignored')).toBeUndefined();
      });
      await expect(developmentMode.asConsole()).resolves.toBe(quiet);
      await expect(developmentMode.asConsole({ force: false })).resolves.toBe(quiet);
    });

    it('resolves the global console when forced, even while development mode is disabled', async () => {
      await expect(createWorker().developmentMode.asConsole({ force: true })).resolves.toBe(console);
    });
  });

  // asExecutor() rejects without a reason, so a developmentMode.asExecutor request is
  // never answered while development mode is enabled (KD-30, in service-worker.test.js).
  // Only how it settles is checked here, not the missing reason.
  describe('asExecutor()', () => {
    const statusOf = async (promise) => (await settled(promise)).status;

    it('resolves while development mode is disabled', async () => {
      await expect(createWorker().developmentMode.asExecutor()).resolves.toBeUndefined();
    });

    it('rejects while development mode is enabled', async () => {
      await expect(statusOf(createWorker({ developmentMode: true }).developmentMode.asExecutor()))
        .resolves.toBe('rejected');
    });

    it('follows toggle()', async () => {
      const { developmentMode } = createWorker();

      developmentMode.toggle();
      await expect(statusOf(developmentMode.asExecutor())).resolves.toBe('rejected');
      developmentMode.toggle();
      await expect(statusOf(developmentMode.asExecutor())).resolves.toBe('fulfilled');
    });
  });

  describe('asPromise() proxy', () => {
    it('rejects every member while development mode is disabled with an error naming DevelopmentMode.<member>', async () => {
      const worker = createWorker();
      const developmentMode = await worker.developmentMode.asPromise();

      await expect(developmentMode.isEnabled()).rejects.toThrow(unavailableError('DevelopmentMode.isEnabled'));
      await expect(developmentMode.asConsole()).rejects.toThrow(unavailableError('DevelopmentMode.asConsole'));
      await expect(developmentMode.isFeatureFlagSet('beta'))
        .rejects.toThrow(unavailableError('DevelopmentMode.isFeatureFlagSet'));
      await expect(developmentMode.toggle()).rejects.toThrow(unavailableError('DevelopmentMode.toggle'));
      expect(worker.developmentMode.isEnabled()).toBe(false);
    });

    it('answers its members while development mode is enabled', async () => {
      const developmentMode = await createWorker({ developmentMode: true }).developmentMode.asPromise();

      await expect(developmentMode.isEnabled()).resolves.toBe(true);
      await expect(developmentMode.asConsole()).resolves.toBe(console);
      await expect(developmentMode.setFeatureFlag('beta', true)).resolves.toBe(true);
      await expect(developmentMode.isFeatureFlagSet('beta')).resolves.toBe(true);
    });

    it('becomes available and unavailable again as the mode is toggled, keeping the same proxy', async () => {
      const worker = createWorker();
      const developmentMode = await worker.developmentMode.asPromise();

      worker.developmentMode.toggle();

      await expect(developmentMode.isEnabled()).resolves.toBe(true);
      await expect(developmentMode.toggle()).resolves.toBe(false);
      await expect(developmentMode.isEnabled()).rejects.toThrow(unavailableError('DevelopmentMode.isEnabled'));
      expect(await worker.developmentMode.asPromise() === developmentMode).toBe(true);
    });
  });

  // As the UI pages see it. The worker serves every request through the asPromise()
  // proxy of the component, so these requests are refused outside development mode.
  // Requests are routed before any server connection only because of KD-01
  // (load-bearing, service-worker.js).
  describe('requests from the UI pages', () => {
    it('refuses developmentMode requests while development mode is disabled, without running them', async () => {
      const { worker } = await activatedWorker();

      // What the bridge's asDevelopmentMode() sends: the popup then hides its developer tools.
      await expect(sendToWorker('developmentMode', 'asPromise'))
        .resolves.toEqual(errorResponse({ message: unavailableMessage('DevelopmentMode.asPromise') }));
      await expect(sendToWorker('developmentMode', 'toggle'))
        .resolves.toEqual(errorResponse({ message: unavailableMessage('DevelopmentMode.toggle') }));
      expect(worker.developmentMode.isEnabled()).toBe(false);
    });

    it('answers developmentMode requests while development mode is enabled', async () => {
      const { worker } = await activatedWorker({ developmentMode: true });

      await expect(sendToWorker('developmentMode', 'isEnabled')).resolves.toBe(true);
      // The development mode proxy arrives as {}, its JSON form.
      await expect(sendToWorker('developmentMode', 'asPromise')).resolves.toEqual({});
      expect(worker.developmentMode.isEnabled()).toBe(true);
    });
  });
});

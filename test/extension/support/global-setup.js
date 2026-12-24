/*
 * Vitest global setup of the extension tests: loads the built extension once,
 * fails fast with Chrome's own message when it does not load at all (for
 * example a file the manifest names is missing), and tells the test files which
 * build they run against (inject('build')): development or production mode,
 * and the browser version.
 */
import { launchExtension } from './extension-browser';

export default async function setup({ provide }) {
  const extension = await launchExtension();
  try {
    // developmentMode is null when the worker did not activate: the tests then report why.
    provide('build', {
      developmentMode: await extension.developmentMode(),
      browserVersion: await extension.browser.version(),
    });
  } finally {
    await extension.close();
  }
}

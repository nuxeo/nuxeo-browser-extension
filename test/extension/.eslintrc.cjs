// ESLint settings for the tests that run the built extension in Chrome, on top
// of the repository's .eslintrc.
const path = require('path');

module.exports = {
  env: { node: true, es2021: true },
  // test/ is its own package (the end-to-end tests), so Babel does not find the
  // repository's .babelrc for these files.
  parserOptions: { requireConfigFile: false },
  // Functions passed to page.evaluate() and worker.evaluate() run in the browser.
  globals: { chrome: 'readonly', document: 'readonly' },
  rules: {
    // vitest and puppeteer are devDependencies of the repository root, not of test/package.json.
    'import/no-extraneous-dependencies': ['error', { devDependencies: true, packageDir: path.join(__dirname, '../..') }],
    'max-classes-per-file': 'off',
    'class-methods-use-this': 'off',
    'import/prefer-default-export': 'off',
  },
};

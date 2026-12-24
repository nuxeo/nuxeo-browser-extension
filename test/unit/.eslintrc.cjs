// ESLint settings for the Vitest unit tests, on top of the repository's .eslintrc.
const path = require('path');

module.exports = {
  env: { node: true, es2021: true },
  // test/ is its own package (the end-to-end tests), so Babel does not find the
  // repository's .babelrc for these files.
  parserOptions: { requireConfigFile: false },
  rules: {
    // vitest is a devDependency of the repository root, not of test/package.json.
    'import/no-extraneous-dependencies': ['error', { devDependencies: true, packageDir: path.join(__dirname, '../..') }],
    // Test doubles mirror several small classes of the APIs they stand in for.
    'max-classes-per-file': 'off',
    'class-methods-use-this': 'off',
    'import/prefer-default-export': 'off',
  },
};

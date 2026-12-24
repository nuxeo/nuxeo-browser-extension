/*
 * Errors that a catalogued defect makes a page log today (test/README.md,
 * "Known defects at baseline"). Page-health checks leave them out; each one
 * also has a known-failure test that expects no error at all, so that the
 * test fails once the defect is fixed.
 */
export const KNOWN_ERRORS = [
  {
    kd: 'KD-64',
    page: 'popup',
    // In a production build, the popup's unguarded asDevelopmentMode() call rejects unhandled with
    // the bridge's ComponentError for 'DevelopmentMode.asPromise unavailale' (sic). Both names come
    // from class names: if the bundler stops keeping them, this error no longer matches and fails.
    matches: (entry) => entry.kind === 'exception'
      && String(entry.text).startsWith('ComponentError: ')
      && /"message":"DevelopmentMode\.asPromise /.test(entry.details || ''),
  },
  {
    kd: 'KD-68',
    page: 'popup',
    // The popup's CSS loads the Font Awesome fonts from the extension root, where they are not.
    matches: (entry) => entry.kind === 'log' && /^chrome-extension:\/\/[^/]+\/fa-[\w-]+\.(woff2|ttf)$/.test(entry.source || ''),
  },
];

/** The extension page an error comes from ('popup', 'about', ...), or 'worker'. */
export const pageOf = (entry) => (/^chrome-extension:\/\/[^/]+\/([^/]+)\/index\.html/.exec(entry.target.url) || [])[1] || 'worker';

/** Whether `entry`, reported on `page`, is the error of a catalogued defect. */
export const isKnownError = (page, entry) => KNOWN_ERRORS.some((known) => known.page === page && known.matches(entry));

/** The errors the extension reported that no catalogued defect explains. */
export const unexpectedErrors = (extension) => extension.errors.ofExtension(extension.extensionId)
  .filter((entry) => !isKnownError(pageOf(entry), entry));

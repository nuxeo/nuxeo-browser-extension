// Builds the NXQL full-text query for a free-text search term.
// Backslashes are escaped first, then the quotes, so that the backslashes added for the
// quotes are never themselves re-escaped and no input backslash can neutralise them.
// Every occurrence is replaced: a string pattern in String.replace only replaces the
// first match, which left later backslashes and quotes unescaped.
export function escapeSearchTerm(input) {
  return String(input)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/'/g, "\\'")
    .replace(/_/g, '&UNDERSCORE');
}

export default function fulltextQueryOf(input) {
  return `SELECT * FROM Document WHERE ecm:fulltext = "${escapeSearchTerm(input)}"`;
}

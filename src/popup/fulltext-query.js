// Builds the NXQL full-text query for a free-text search term.
// Every occurrence of a special character is escaped (a string pattern in String.replace
// only replaces the first one, which left later quotes and backslashes unescaped).
export function escapeSearchTerm(input) {
  return String(input)
    .replace(/_/g, '&UNDERSCORE')
    .replace(/\\/g, '&BACKSLASH')
    .replace(/"/g, '\\"')
    .replace(/'/g, "\\'");
}

export default function fulltextQueryOf(input) {
  return `SELECT * FROM Document WHERE ecm:fulltext = "${escapeSearchTerm(input)}"`;
}

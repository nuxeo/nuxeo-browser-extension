/*
 * Free-text search in the popup builds an NXQL query from what the user typed.
 * Every occurrence of a special character must be escaped, not only the first
 * (CodeQL js/incomplete-sanitization, alerts #1 to #3).
 */
import { describe, expect, it } from 'vitest';

import fulltextQueryOf, { escapeSearchTerm } from '../../../src/popup/fulltext-query';

// The logic as it was before the fix, to show single occurrences behave the same.
const legacy = (input) => {
  let t = input;
  if (t.indexOf('_') > -1) t = t.replace(/_/g, '&UNDERSCORE');
  if (t.indexOf('\\') > -1) t = t.replace('\\', '&BACKSLASH');
  if (t.indexOf('"') > -1) t = t.replace('"', '\\"');
  if (t.indexOf('\'') > -1) t = t.replace('\'', '\\\'');
  return t;
};

describe('fulltextQueryOf', () => {
  it('leaves a plain term unchanged', () => {
    expect(fulltextQueryOf('invoice')).toBe('SELECT * FROM Document WHERE ecm:fulltext = "invoice"');
  });

  it('cannot be broken out of the quoted string', () => {
    const query = fulltextQueryOf('x" OR 1=1 OR ecm:fulltext = "y" AND "z');
    const inner = query.slice('SELECT * FROM Document WHERE ecm:fulltext = "'.length, -1);
    expect(inner).not.toMatch(/(^|[^\\])"/);
  });
});

describe('escapeSearchTerm', () => {
  it('escapes every double quote (alert #2)', () => {
    expect(escapeSearchTerm('a"b"c"')).toBe('a\\"b\\"c\\"');
  });

  it('escapes every single quote (alert #3)', () => {
    expect(escapeSearchTerm('a\'b\'c')).toBe('a\\\'b\\\'c');
  });

  it('replaces every backslash (alert #1)', () => {
    expect(escapeSearchTerm('a\\b\\c')).toBe('a&BACKSLASHb&BACKSLASHc');
  });

  it('replaces every underscore', () => {
    expect(escapeSearchTerm('a_b_c')).toBe('a&UNDERSCOREb&UNDERSCOREc');
  });

  it.each(['', 'abc', 'a_b', 'a\\b', 'a"b', 'a\'b', 'a_b\\c"d\'e'])(
    'matches the old output when each character occurs once: %j',
    (input) => {
      expect(escapeSearchTerm(input)).toBe(legacy(input));
    },
  );

  it('differs from the old output only when a character repeats', () => {
    expect(legacy('a"b"')).toBe('a\\"b"'); // the second quote was left unescaped
    expect(escapeSearchTerm('a"b"')).toBe('a\\"b\\"');
  });
});

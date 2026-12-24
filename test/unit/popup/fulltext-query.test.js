/*
 * Free-text search in the popup builds an NXQL query from what the user typed.
 * Every occurrence of a special character must be escaped, not only the first
 * (CodeQL js/incomplete-sanitization, alerts #1 to #3).
 */
import { describe, expect, it } from 'vitest';

import fulltextQueryOf, { escapeSearchTerm } from '../../../src/popup/fulltext-query';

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

  it('escapes every backslash with a backslash (alert #1)', () => {
    expect(escapeSearchTerm('a\\b\\c')).toBe('a\\\\b\\\\c');
  });

  it('escapes backslashes before quotes, so a backslash cannot cancel a quote escape', () => {
    // input  : \"   (backslash, quote)   output: \\\"   (escaped backslash, escaped quote)
    expect(escapeSearchTerm('\\"')).toBe('\\\\\\"');
    expect(escapeSearchTerm('\\\'')).toBe('\\\\\\\'');
  });

  it('replaces every underscore', () => {
    expect(escapeSearchTerm('a_b_c')).toBe('a&UNDERSCOREb&UNDERSCOREc');
  });

  it.each([
    ['', ''],
    ['abc', 'abc'],
    ['a_b', 'a&UNDERSCOREb'],
    ['a"b', 'a\\"b'],
    ['a\'b', 'a\\\'b'],
  ])('keeps the output of the previous version for %j when no backslash is involved', (input, expected) => {
    expect(escapeSearchTerm(input)).toBe(expected);
  });

  it('escapes a repeated quote everywhere, not only the first one (the bug)', () => {
    // the previous version returned a\"b" here and left the second quote unescaped
    expect(escapeSearchTerm('a"b"')).toBe('a\\"b\\"');
  });

  it('escapes a backslash instead of replacing it with the text &BACKSLASH (previous version)', () => {
    expect(escapeSearchTerm('a\\b')).toBe('a\\\\b');
  });
});

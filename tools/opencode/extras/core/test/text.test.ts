import { expect, test } from 'bun:test';

import { cells, shorten } from '../src/text.js';

test('cells counts wide characters twice', () => {
  expect(cells('abc')).toBe(3);
  expect(cells('a🚀')).toBe(3);
});

test('shorten', () => {
  expect(shorten('abc', 5)).toBe('abc');
  expect(shorten('abcdef', 4)).toBe('abc…');
  expect(shorten('abcdef', 1)).toBe('…');
  expect(shorten('abc', 0)).toBe('');
  expect(shorten('ab🚀cd', 4)).toBe('ab…');
  expect(shorten('ab🚀cd', 5)).toBe('ab🚀…');
});

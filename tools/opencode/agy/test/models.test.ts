import { expect, test } from 'bun:test';

import { isCatalog, parseModels } from '../src/models.js';

test('folds thinking levels into one model and keeps models without levels', () => {
  const output = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-4-neon-low\tGemini 4 Neon (Low)',
    'gemini-pro-orchestrator\tOrchestrator (Carbon)',
    '',
  ].join('\n');

  expect(parseModels(output)).toEqual([
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high', 'xhigh'] },
    { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', efforts: [] },
  ]);
});

test('isCatalog accepts only what parseModels produces', () => {
  expect(isCatalog([{ id: 'a', name: 'A', efforts: ['low'] }])).toBe(true);
  expect(isCatalog([])).toBe(true);
  expect(isCatalog([{ id: 'a', name: 'A' }])).toBe(false);
  expect(isCatalog([null])).toBe(false);
  expect(isCatalog({ id: 'a' })).toBe(false);
});

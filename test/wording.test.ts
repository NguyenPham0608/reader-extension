// What the page says about "Claude", said about the local model instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relabel, seedAi } from '../src/wording';

test('relabel names the local model instead of Claude', () => {
  assert.equal(relabel('Claude is reading…', 'Qwen3.5 9B'), 'Qwen3.5 9B is reading…');
  assert.equal(relabel('Claude on — formulas and notation are prepared', 'Gemma 4 12B'), 'Gemma 4 12B on — formulas and notation are prepared');
  assert.equal(relabel('Claude off', null), 'Claude off');
});

test("relabel replaces the page's serve.py message", () => {
  assert.equal(relabel('Claude is off: start the reader with “uv run serve.py”.', 'Qwen3.5 9B'), "Ollama isn't running.");
});

test('seedAi sets ai and keeps the rest', () => {
  assert.deepEqual(JSON.parse(seedAi('{"voice":"Miles","ai":true}', false)!), { voice: 'Miles', ai: false });
  assert.equal(seedAi(undefined, true), '{"ai":true}');
  assert.equal(seedAi('{', true), undefined);
});

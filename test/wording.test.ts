// What the page says about "Claude", said about the local model instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relabel, seedAi } from '../src/wording';

test('relabel names the local model instead of Claude', () => {
  assert.equal(relabel('Claude is reading…', 'Qwen3.5 9B'), 'Qwen3.5 9B is reading…');
  assert.equal(relabel('Claude on — formulas and notation are prepared', 'Gemma 4 12B'), 'Gemma 4 12B on — formulas and notation are prepared');
  assert.equal(relabel('Claude off', null), 'Claude off');
});

test("relabel replaces the page's serve.py message with the editor's reason", () => {
  const servePy = 'Claude is off: start the reader with “uv run serve.py”.';
  assert.equal(relabel(servePy, 'Qwen3.5 9B', "Qwen3.5 9B isn't downloaded."), "Qwen3.5 9B isn't downloaded.");
  assert.equal(relabel(servePy, null, 'The AI is off.'), 'The AI is off.');
  assert.equal(relabel(servePy, null), servePy);
});

test("relabel leaves Ollama's own messages alone", () => {
  const msg = "Ollama isn't running. Start it, or choose Claude. Reading the text as written for now.";
  assert.equal(relabel(msg, 'Qwen3.5 9B'), msg);
});

test('seedAi sets ai and keeps the rest', () => {
  assert.deepEqual(JSON.parse(seedAi('{"voice":"Miles","ai":true}', false)!), { voice: 'Miles', ai: false });
  assert.equal(seedAi(undefined, true), '{"ai":true}');
  assert.equal(seedAi('{', true), undefined);
});

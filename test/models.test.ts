// The picker's model list and its wording.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MODELS, detailLine, modelFor, progressText } from '../src/models';

test('detailLine gives the download and memory, and warns on a small computer', () => {
  const m = { tag: 't', label: 'T', sizeGB: 6.6, memoryGB: 16, thinks: true, about: '' };
  assert.equal(detailLine(m, 16), '6.6 GB download · best with 16 GB memory');
  assert.equal(detailLine(m, 8), '6.6 GB download · best with 16 GB memory · may be slow on this computer');
});

test('progressText shows percent and gigabytes', () => {
  assert.equal(progressText('Qwen3.5 9B', { completed: 2.2e9, total: 5.2e9 }), 'Downloading Qwen3.5 9B — 42% (2.2 of 5.2 GB)');
  assert.equal(progressText('Qwen3.5 9B', {}), 'Downloading Qwen3.5 9B…');
});

test('modelFor knows the list, and names other tags by themselves', () => {
  assert.equal(modelFor('qwen3.5:9b').label, 'Qwen3.5 9B');
  const other = modelFor('custom:1b');
  assert.equal(other.label, 'custom:1b');
  assert.equal(other.thinks, false);
});

test('the default model setting is in the list', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const def = pkg.contributes.configuration.properties['reader.localModel'].default;
  assert.ok(MODELS.some((m) => m.tag === def), def);
  assert.deepEqual(pkg.contributes.configuration.properties['reader.ai'].enum, ['claude', 'local', 'off']);
  assert.equal(pkg.contributes.configuration.properties['reader.ollamaHost'].default, 'http://127.0.0.1:11434');
});

test('modelFor knows a model by its Apple-silicon build too', () => {
  const m = modelFor('gemma4:12b-mlx');
  assert.equal(m.label, 'Gemma 4 12B');
  assert.equal(m.tag, 'gemma4:12b-mlx', 'the name Ollama knows it by is kept');
  assert.equal(m.thinks, true);
});

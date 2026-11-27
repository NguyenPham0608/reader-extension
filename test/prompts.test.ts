import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { P, format } from '../src/prompts';

// The prompts are Python format strings: filled in here they must come out as serve.py sends them.
test('format fills prompts exactly as Python str.format does', () => {
  const cases: [keyof typeof P, Record<string, string | number>][] = [
    ['NARRATE', { page: 12, notes: '\nSome notes {x}\n', pieces: '12.0: Hello {world}' }],
    ['LAYOUT', { page: 3, lines: '0 | x=1 y=2 size=9.5 | E = mc^{2}' }],
    ['TRANSLATE', { page: 4, language: 'French', english: 'E', glossary: 'G', context: 'C', pieces: '4.0: x' }],
    ['GLOSSARY', { language: 'German', english: 'E' }],
    ['ASK', { page: 1, context: '', text: 'T', question: 'Q?' }],
  ];
  for (const [name, values] of cases) {
    const python = execFileSync('python3', ['-I', '-c', 'import json,sys; t,v=json.load(sys.stdin); print(t.format(**v), end="")'], {
      input: JSON.stringify([P[name], values]), encoding: 'utf8',
    });
    assert.equal(format(P[name] as string, values), python, name);
  }
});

test('format refuses a field it has no value for', () => {
  assert.throws(() => format('Hi {name}', {}), /No value for \{name\}/);
});

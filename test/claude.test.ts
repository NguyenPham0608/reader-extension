// The port of serve.py's Claude class and /api handlers, against a stand-in for the Anthropic client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { ApiError, Claude, jsonLines } from '../src/claude';
import { handle, Reply } from '../src/api';

type Call = { kind: 'upload' | 'create' | 'stream'; params?: any };

/** A client whose streamed answers come from `answer(task text)`, delivered in small pieces. */
function setup(answer: (task: string) => string, { key = 'sk-test' as string | null } = {}) {
  const calls: Call[] = [];
  const client = {
    files: { upload: async () => { calls.push({ kind: 'upload' }); return { id: 'file_abc' }; } },
    models: { retrieve: async () => ({ id: 'm' }) },
    beta: {
      messages: {
        create: async (params: any) => {
          calls.push({ kind: 'create', params });
          return { usage: { cache_creation_input_tokens: 100, cache_read_input_tokens: 0, input_tokens: 1, output_tokens: 0 } };
        },
        stream: (params: any) => {
          calls.push({ kind: 'stream', params });
          const task = params.messages[0].content.at(-1).text;
          const text = answer(task);
          let onText: ((t: string) => void) | undefined;
          return {
            on(_: string, f: (t: string) => void) { onText = f; return this; },
            async finalMessage() {
              for (let i = 0; i < text.length; i += 7) onText?.(text.slice(i, i + 7));
              return { stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
            },
          };
        },
      },
    },
  } as unknown as Anthropic;
  let saved: string | undefined = key ?? undefined;
  const claude = new Claude({
    root: mkdtempSync(path.join(tmpdir(), 'reader-test-')),
    apiKey: async () => saved,
    saveKey: async (k) => { saved = k; },
    model: () => 'claude-sonnet-5-5',
    log: () => {},
    makeClient: () => client,
  });
  return { claude, calls };
}

/** Run one /api request and collect the reply. */
async function api(claude: Claude, method: string, p: string, body: unknown, { contentType = 'application/json', query = '' } = {}) {
  let status = 0, type = '', text = '', ended = false;
  const reply: Reply = { head: (s, t) => { status = s; type = t; }, write: (t) => { text += t; }, end: () => { ended = true; } };
  await handle(claude, { method, path: p, query, contentType, body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body) }, reply, new AbortController().signal);
  assert.ok(ended, `${p} ended its reply`);
  return { status, type, text, json: () => JSON.parse(text) };
}

const pdf = new TextEncoder().encode('%PDF-1.4 a tiny stand-in');

async function register(claude: Claude) {
  const r = await api(claude, 'POST', '/api/doc', pdf, { contentType: 'application/pdf', query: '?name=paper&force=0' });
  assert.equal(r.status, 200, r.text);
  return r.json().doc as string;
}

test('status says whether there is a key', async () => {
  assert.deepEqual((await api(setup(() => '', { key: null }).claude, 'GET', '/api/status', '')).json().reason, 'no_key');
  const s = (await api(setup(() => '').claude, 'GET', '/api/status', '')).json();
  assert.equal(s.available, true);
  assert.equal(s.phonemes, false);
  assert.match(s.cache, /^\d+\.\d+$/);
});

test('a document is uploaded once, then known by its hash', async () => {
  const { claude, calls } = setup(() => '');
  const a = await register(claude), b = await register(claude);
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(calls.filter((c) => c.kind === 'upload').length, 1);
});

test('layout: the document is cached once, ranges are read, the answer is kept', async () => {
  const { claude, calls } = setup(() => 'Here: {"blocks": [["heading", "0"], ["paragraph", "1-3,5"], ["weird", [4]], ["skip", "99"]]}');
  const doc = await register(claude);
  const lines = [0, 1, 2, 3, 4, 5].map((id) => ({ id, x: 10, y: id * 12, size: 10, text: `line ${id}` }));
  const r = await api(claude, 'POST', '/api/layout', { doc, page: 2, lines });
  assert.deepEqual(r.json(), { blocks: [{ kind: 'heading', lines: [0] }, { kind: 'paragraph', lines: [1, 2, 3, 5] }, { kind: 'other', lines: [4] }] });
  const again = await api(claude, 'POST', '/api/layout', { doc, page: 2, lines });
  assert.deepEqual(again.json(), r.json());
  assert.equal(calls.filter((c) => c.kind === 'create').length, 1, 'one warm-up request');
  assert.equal(calls.filter((c) => c.kind === 'stream').length, 1, 'the second answer came from disk');
  const params = calls.find((c) => c.kind === 'stream')!.params;
  assert.equal(params.fallbacks, 'default');
  assert.deepEqual(params.messages[0].content[0].source, { type: 'file', file_id: 'file_abc' });
});

test('translate streams one line per piece, then done, and keeps what it was told', async () => {
  const { claude, calls } = setup((task) => {
    if (task.includes('settle the wording')) return '{"terms": [{"term": "attention", "say": "l’attention"}]}';
    return '```\n{"id": "1.0", "say": "Bonjour   le monde"}\n{"id": "1.1", "say": "Au revoir"},\n```';
  });
  const doc = await register(claude);
  const body = { doc, page: 1, pieces: [{ id: '1.0', text: 'Hello world' }, { id: '1.1', text: 'Goodbye' }], lang: 'fr', language: 'French', english: 'words' };
  const r = await api(claude, 'POST', '/api/translate', body);
  assert.equal(r.status, 200);
  assert.match(r.type, /ndjson/);
  assert.deepEqual(r.text.trim().split('\n').map((l) => JSON.parse(l)), [
    { id: '1.0', say: 'Bonjour le monde' }, { id: '1.1', say: 'Au revoir' }, { done: true },
  ]);
  const translateTask = calls.filter((c) => c.kind === 'stream').at(-1)!.params.messages[0].content.at(-1).text;
  assert.match(translateTask, /- attention: l’attention/, 'the glossary is used');
  const before = calls.length;
  const again = await api(claude, 'POST', '/api/translate', body);
  assert.equal(again.text, r.text);
  assert.equal(calls.length, before, 'kept: Claude was not asked again');
});

test('translate refuses an unknown language before streaming', async () => {
  const { claude } = setup(() => '');
  const doc = await register(claude);
  const r = await api(claude, 'POST', '/api/translate', { doc, page: 1, pieces: [], lang: 'not a tag', language: 'French' });
  assert.equal(r.status, 400);
  assert.equal(r.json().error, 'bad_request');
});

test('explain streams text and keeps a first answer, not a follow-up', async () => {
  const { claude, calls } = setup(() => 'It says that attention is all you need.');
  const doc = await register(claude);
  const body = { doc, page: 3, text: 'Some paragraph.', before: '', after: '' };
  const r = await api(claude, 'POST', '/api/explain', body);
  assert.equal(r.status, 200);
  assert.equal(r.text, 'It says that attention is all you need.');
  const streams = () => calls.filter((c) => c.kind === 'stream').length;
  const n = streams();
  await api(claude, 'POST', '/api/explain', body);
  assert.equal(streams(), n, 'the first answer came from disk');
  await api(claude, 'POST', '/api/explain', { ...body, question: 'And then?', history: [{ question: '', answer: 'Earlier answer.' }] });
  assert.equal(streams(), n + 1);
  const turns = calls.filter((c) => c.kind === 'stream').at(-1)!.params.messages;
  assert.deepEqual(turns.slice(1).map((t: any) => t.role), ['assistant', 'user']);
});

test('an unknown document asks the page to send it again', async () => {
  const { claude } = setup(() => '');
  const r = await api(claude, 'POST', '/api/narrate', { doc: 'a'.repeat(64), page: 1, pieces: [] });
  assert.equal(r.status, 409);
  assert.equal(r.json().error, 'reupload');
});

test('a rejected key comes back as the page expects', async () => {
  const { claude } = setup(() => '');
  (claude as any).opts.makeClient = () => ({ models: { retrieve: async () => { throw new Anthropic.AuthenticationError(401, {}, 'invalid x-api-key', new Headers()); } } });
  const r = await api(claude, 'POST', '/api/key', { key: 'sk-bad' });
  assert.equal(r.status, 401);
  assert.equal(r.json().error, 'auth');
});

test('the VieNeu phonemizer is reported as off', async () => {
  const r = await api(setup(() => '').claude, 'POST', '/api/phonemize', { texts: ['xin chào'] });
  assert.equal(r.status, 503);
  assert.equal(r.json().error, 'phonemes_off');
});

test('jsonLines passes over what is not an object', () => {
  const seen: unknown[] = [];
  const [feed, end] = jsonLines((o) => seen.push(o));
  feed('```json\n{"a": 1},\nnot json\n{"b"');
  feed(': 2}');
  end();
  assert.deepEqual(seen, [{ a: 1 }, { b: 2 }]);
  assert.ok(new ApiError(400, 'x', 'y') instanceof Error);
});

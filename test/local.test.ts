// The AI features on a local model: each request goes to a stand-in Ollama, and none to Anthropic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { Claude, Engine } from '../src/claude';
import { handle, Reply } from '../src/api';
import { Ollama } from '../src/ollama';

const LOCAL: Engine = { kind: 'local', model: 'qwen3:8b', label: 'Qwen3 8B', thinks: true };

/** Every use of the Anthropic client fails the test. */
const noAnthropic = new Proxy({}, { get: () => { throw new Error('Anthropic was called'); } }) as unknown as Anthropic;

function setupLocal(answer: (task: string) => string, { tags = ['qwen3:8b'], up = true, engine = LOCAL as Engine } = {}) {
  const chats: any[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const p = new URL(String(url)).pathname;
    if (!up) throw new TypeError('fetch failed');
    if (p === '/api/version') return new Response(JSON.stringify({ version: '0.12.0' }));
    if (p === '/api/tags') return new Response(JSON.stringify({ models: tags.map((name) => ({ name })) }));
    if (p === '/api/chat') {
      const body = JSON.parse(String(init.body));
      chats.push(body);
      const text = answer(body.messages.at(-1)?.content ?? '');
      const lines = [];
      for (let i = 0; i < text.length; i += 7) lines.push(JSON.stringify({ message: { content: text.slice(i, i + 7) } }));
      return new Response(lines.join('\n') + '\n' + JSON.stringify({ done: true }));
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  const root = mkdtempSync(path.join(tmpdir(), 'reader-local-'));
  const box = { engine };
  const claude = new Claude({
    root,
    apiKey: async () => 'sk-test',
    saveKey: async () => {},
    model: () => 'claude-sonnet-5-5',
    log: () => {},
    makeClient: () => noAnthropic,
    engine: () => box.engine,
    ollama: new Ollama(() => 'http://ollama.test', fetchFn),
  });
  return { claude, chats, root, box };
}

async function api(claude: Claude, method: string, p: string, body: unknown, { contentType = 'application/json', query = '' } = {}) {
  let status = 0, text = '', ended = false;
  const reply: Reply = { head: (s) => { status = s; }, write: (t) => { text += t; }, end: () => { ended = true; } };
  await handle(claude, { method, path: p, query, contentType, body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body) }, reply, new AbortController().signal);
  assert.ok(ended, `${p} ended its reply`);
  return { status, text, json: () => JSON.parse(text) };
}

const pdf = new TextEncoder().encode('%PDF-1.4 a tiny stand-in');
async function register(claude: Claude) {
  const r = await api(claude, 'POST', '/api/doc', pdf, { contentType: 'application/pdf', query: '?name=paper&force=0' });
  assert.equal(r.status, 200, r.text);
  return r.json().doc as string;
}

test('status is available with a per-model cache', async () => {
  const s = (await api(setupLocal(() => '').claude, 'GET', '/api/status', '')).json();
  assert.equal(s.available, true);
  assert.equal(s.reason, null);
  assert.equal(s.model, 'Qwen3 8B');
  assert.match(s.cache, /^\d+\.\d+\.local\.qwen3:8b$/);
  const missing = (await api(setupLocal(() => '', { tags: [] }).claude, 'GET', '/api/status', '')).json();
  assert.deepEqual([missing.available, missing.reason], [false, 'local_missing']);
  const offline = (await api(setupLocal(() => '', { up: false }).claude, 'GET', '/api/status', '')).json();
  assert.deepEqual([offline.available, offline.reason], [false, 'local_offline']);
});

test('a document registers without uploading, under its own answer store', async () => {
  const { claude, root } = setupLocal(() => '');
  const doc = await register(claude);
  assert.match(doc, /^[0-9a-f]{64}$/);
  assert.ok(existsSync(path.join(root, 'local', 'qwen3_8b', 'docs', doc, 'meta.json')));
  assert.ok(!existsSync(path.join(root, 'docs')), 'nothing in the Claude store');
});

test('layout answers not_found at once', async () => {
  const { claude, chats } = setupLocal(() => '');
  const doc = await register(claude);
  const r = await api(claude, 'POST', '/api/layout', { doc, page: 1, lines: [{ id: 0, x: 0, y: 0, size: 10, text: 'a' }] });
  assert.equal(r.status, 404);
  assert.equal(r.json().error, 'not_found');
  assert.equal(chats.length, 0);
});

test('understand is skipped, and the glossary is empty', async () => {
  const { claude, chats } = setupLocal(() => '');
  const doc = await register(claude);
  const u = await api(claude, 'POST', '/api/understand', { doc });
  assert.equal(u.status, 501);
  assert.equal(u.json().error, 'local_skip');
  const g = await api(claude, 'POST', '/api/glossary', { doc, lang: 'fr', language: 'French', english: 'words' });
  assert.deepEqual(g.json(), { terms: 0 });
  assert.equal(chats.length, 0);
});

test('narrate goes to Ollama as JSON, with no document', async () => {
  const { claude, chats } = setupLocal(() => '{"changes": [{"id": "0.0", "say": "x squared"}], "skip": []}');
  const doc = await register(claude);
  const r = await api(claude, 'POST', '/api/narrate', { doc, page: 2, pieces: [{ id: '0.0', text: 'x^2' }] });
  assert.deepEqual(r.json(), { changes: [{ id: '0.0', say: 'x squared' }], skip: [] });
  assert.equal(chats.length, 1);
  assert.equal(chats[0].format, 'json');
  assert.equal(chats[0].think, false);
  assert.equal(chats[0].messages.length, 2);
  assert.ok(chats[0].messages.every((m: any) => typeof m.content === 'string'));
  assert.match(chats[0].messages[1].content, /0\.0: x\^2/);
});

test('narrate skips a page over 12000 characters', async () => {
  const { claude, chats } = setupLocal(() => '{}');
  const doc = await register(claude);
  const pieces = [0, 1, 2].map((i) => ({ id: `${i}.0`, text: 'w'.repeat(4001) }));
  const r = await api(claude, 'POST', '/api/narrate', { doc, page: 1, pieces });
  assert.deepEqual(r.json(), { changes: [], skip: [] });
  assert.equal(chats.length, 0);
});

test('translate refuses non-urgent requests', async () => {
  const { claude, chats } = setupLocal(() => '');
  const doc = await register(claude);
  const r = await api(claude, 'POST', '/api/translate', { doc, page: 1, pieces: [{ id: '0.0', text: 'Hi' }], lang: 'fr', language: 'French', urgent: false });
  assert.equal(r.status, 429);
  assert.equal(r.json().error, 'limit');
  assert.equal(chats.length, 0);
});

test('urgent translate is batched at 6000 characters', async () => {
  const { claude, chats } = setupLocal((task) => [...task.matchAll(/^(\d\.0): /gm)].map((m) => JSON.stringify({ id: m[1], say: `fr ${m[1]}` })).join('\n'));
  const doc = await register(claude);
  const pieces = [0, 1, 2, 3].map((i) => ({ id: `${i}.0`, text: String(i).repeat(2500) }));
  const r = await api(claude, 'POST', '/api/translate', { doc, page: 1, pieces, lang: 'fr', language: 'French', urgent: true });
  assert.equal(r.status, 200, r.text);
  const lines = r.text.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.id ?? 'done'), ['0.0', '1.0', '2.0', '3.0', 'done']);
  assert.equal(chats.length, 2);
  for (const c of chats) {
    const sent = [...c.messages[1].content.matchAll(/^\d\.0: (.*)$/gm)].reduce((n, m) => n + m[1].length, 0);
    assert.ok(sent <= 6000, `a batch carried ${sent} characters`);
  }
});

test('explain streams from Ollama', async () => {
  const { claude, chats } = setupLocal(() => 'It means the model attends.');
  const doc = await register(claude);
  const r = await api(claude, 'POST', '/api/explain', { doc, page: 3, text: 'Some paragraph.', before: '', after: '' });
  assert.equal(r.status, 200);
  assert.equal(r.text, 'It means the model attends.');
  assert.equal(chats.length, 1);
  assert.ok(!('format' in chats[0]));
});

test('a model without thinking gets no think key', async () => {
  const { claude, chats } = setupLocal(() => 'ok', { engine: { kind: 'local', model: 'gemma3:12b', label: 'Gemma 3 12B', thinks: false }, tags: ['gemma3:12b'] });
  const doc = await register(claude);
  await api(claude, 'POST', '/api/explain', { doc, page: 1, text: 'P.', before: '', after: '' });
  assert.ok(!('think' in chats[0]));
});

test('answers are kept per engine', async () => {
  const { claude, chats, box } = setupLocal(() => '{"changes": [], "skip": []}');
  const doc = await register(claude);
  const body = { doc, page: 1, pieces: [{ id: '0.0', text: 'x^2' }] };
  await api(claude, 'POST', '/api/narrate', body);
  assert.equal(chats.length, 1);
  box.engine = { kind: 'local', model: 'qwen3:4b', label: 'Qwen3 4B', thinks: true };
  await register(claude);
  await api(claude, 'POST', '/api/narrate', body);
  assert.equal(chats.length, 2, 'another model is asked, not served the first one’s answer');
  box.engine = { kind: 'claude' };
  const r = await api(claude, 'POST', '/api/narrate', body);
  assert.equal(r.status, 409, 'Claude has its own store: the document is unknown there');
});

test('a model downloaded only as its MLX build is used by that name', async () => {
  const { claude, chats } = setupLocal(() => 'ok', { engine: { kind: 'local', model: 'gemma4:12b', label: 'Gemma 4 12B', thinks: true }, tags: ['gemma4:12b-mlx'] });
  const s = (await api(claude, 'GET', '/api/status', '')).json();
  assert.equal(s.available, true);
  const doc = await register(claude);
  await api(claude, 'POST', '/api/explain', { doc, page: 1, text: 'P.', before: '', after: '' });
  assert.equal(chats[0].model, 'gemma4:12b-mlx');
});

test('Off: the AI is unavailable and nothing is asked of anyone', async () => {
  const { claude, chats } = setupLocal(() => 'x', { engine: { kind: 'off' } });
  const s = (await api(claude, 'GET', '/api/status', '')).json();
  assert.deepEqual([s.available, s.reason], [false, 'off']);
  const doc = 'a'.repeat(64);
  const ex = await api(claude, 'POST', '/api/explain', { doc, page: 1, text: 'P.', before: '', after: '' });
  assert.deepEqual([ex.status, ex.json().error], [503, 'ai_off']);
  const tr = await api(claude, 'POST', '/api/translate', { doc, page: 1, urgent: true, lang: 'fr', language: 'French', pieces: [{ id: '0.0', text: 'Hi' }] });
  assert.deepEqual([tr.status, tr.json().error], [503, 'ai_off']);
  const reg = await api(claude, 'POST', '/api/doc', pdf, { contentType: 'application/pdf', query: '?name=p' });
  assert.equal(reg.status, 503);
  assert.equal(chats.length, 0);
});

test('the Claude engine reports as before', async () => {
  const s = (await api(setupLocal(() => '', { engine: { kind: 'claude' } }).claude, 'GET', '/api/status', '')).json();
  assert.equal(s.available, true);
  assert.match(s.cache, /^\d+\.\d+$/);
});

test('a request keeps the AI it started with, even if the choice changes meanwhile', async () => {
  let n = 0;
  const { claude, chats, box } = setupLocal((task) => {
    n++;
    if (n === 1) { box.engine = { kind: 'claude' }; return '{"id": "0.0", "say": "Bonjour"}'; } // leaves 0.1 out
    return '{"id": "0.1", "say": "Au revoir"}';
  });
  const doc = await register(claude);
  const r = await api(claude, 'POST', '/api/translate', { doc, page: 1, urgent: true, lang: 'fr', language: 'French',
    pieces: [{ id: '0.0', text: 'Hello' }, { id: '0.1', text: 'Goodbye' }] });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.text.trim().split('\n').map((l) => JSON.parse(l).id ?? 'done'), ['0.0', '0.1', 'done']);
  assert.equal(chats.length, 2, 'the piece left out was asked of the same local model');
});

test('engineChanged stops what Claude is still writing', async () => {
  let seen: AbortSignal | undefined;
  const client = {
    beta: { messages: {
      stream: (_: any, opts: { signal?: AbortSignal } = {}) => {
        seen = opts.signal;
        return {
          on() { return this; },
          finalMessage: () => new Promise((_, reject) => opts.signal?.addEventListener('abort', () => reject(new Anthropic.APIUserAbortError()))),
        };
      },
    } },
  } as unknown as Anthropic;
  const claude = new Claude({
    root: mkdtempSync(path.join(tmpdir(), 'reader-switch-')), apiKey: async () => 'sk-test', saveKey: async () => {},
    model: () => 'm', log: () => {}, makeClient: () => client, engine: () => ({ kind: 'claude' }),
  });
  const pending = claude.run('a'.repeat(64), 'test', 'task', undefined, [], false);
  await new Promise((r) => setImmediate(r));
  assert.ok(seen, 'the stream was handed a signal');
  claude.engineChanged();
  assert.equal(seen!.aborted, true);
  await assert.rejects(pending);
});

test('a one-paragraph narration goes ahead of a page already being prepared', async () => {
  const sent: string[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const p = new URL(String(url)).pathname;
    if (p !== '/api/chat') return new Response(JSON.stringify({ version: '1', models: [{ name: 'qwen3:8b' }] }));
    const body = JSON.parse(String(init.body));
    const task: string = body.messages.at(-1).content;
    const which = task.includes('1.0: ') ? 'page' : 'paragraph';
    sent.push(which);
    if (which === 'page' && sent.filter((s) => s === 'page').length === 1) { // the first try waits until it is stopped
      return new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    }
    return new Response(JSON.stringify({ message: { content: '{"changes": [], "skip": []}' } }) + '\n');
  }) as unknown as typeof fetch;
  const claude = new Claude({
    root: mkdtempSync(path.join(tmpdir(), 'reader-rush-')), apiKey: async () => undefined, saveKey: async () => {},
    model: () => 'm', log: () => {}, makeClient: () => noAnthropic, engine: () => LOCAL, ollama: new Ollama(() => 'http://o.test', fetchFn),
  });
  const doc = await register(claude);
  const page = api(claude, 'POST', '/api/narrate', { doc, page: 1, pieces: [{ id: '0.0', text: 'a^2' }, { id: '1.0', text: 'b^2' }] });
  await new Promise((r) => setTimeout(r, 10));
  const one = await api(claude, 'POST', '/api/narrate', { doc, page: 1, pieces: [{ id: '3.0', text: 'c^2' }] });
  assert.equal(one.status, 200, one.text);
  assert.equal((await page).status, 200);
  assert.deepEqual(sent, ['page', 'paragraph', 'page']);
});

test("Claude's page preparation is finished and kept even if the page stops waiting", async () => {
  let streams = 0;
  const answer = '{"changes": [], "skip": []}';
  const client = {
    files: { upload: async () => ({ id: 'file_x' }) },
    beta: { messages: {
      create: async () => ({ usage: { cache_creation_input_tokens: 0, cache_read_input_tokens: 0, input_tokens: 0, output_tokens: 0 } }),
      stream: (_: any, opts: { signal?: AbortSignal } = {}) => {
        streams++;
        return {
          on() { return this; },
          finalMessage: () => new Promise((resolve, reject) => {
            opts.signal?.addEventListener('abort', () => reject(new Anthropic.APIUserAbortError()));
            setTimeout(() => resolve({ stop_reason: 'end_turn', content: [{ type: 'text', text: answer }], usage: { input_tokens: 0, output_tokens: 0 } }), 20);
          }),
        };
      },
    } },
  } as unknown as Anthropic;
  const claude = new Claude({
    root: mkdtempSync(path.join(tmpdir(), 'reader-keep-')), apiKey: async () => 'sk-test', saveKey: async () => {},
    model: () => 'm', log: () => {}, makeClient: () => client, engine: () => ({ kind: 'claude' }),
  });
  const doc = await register(claude);
  const body = JSON.stringify({ doc, page: 1, pieces: [{ id: '0.0', text: 'x^2' }] });
  const ctl = new AbortController();
  const reply: Reply = { head: () => {}, write: () => {}, end: () => {} };
  const first = handle(claude, { method: 'POST', path: '/api/narrate', query: '', contentType: 'application/json', body }, reply, ctl.signal);
  setTimeout(() => ctl.abort(), 5);
  await first;
  await new Promise((r) => setTimeout(r, 40));
  const again = await api(claude, 'POST', '/api/narrate', JSON.parse(body));
  assert.equal(again.status, 200);
  assert.equal(streams, 1, 'the answer was kept, not paid for twice');
});

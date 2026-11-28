// The Ollama client, against a stand-in fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ollama, installedName } from '../src/ollama';
import { ApiError } from '../src/claude';

type Seen = { url: string; method: string; body: any };

/** A stream of `parts`, each its own chunk; with `fail`, it errors after them. */
function stream(parts: string[], fail = false) {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of parts) c.enqueue(enc.encode(p));
      if (fail) c.error(new TypeError('terminated')); else c.close();
    },
  });
}

/** An Ollama whose replies come from `reply(url, body)`. */
function setup(reply: (url: string, body: any) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    seen.push({ url: String(url), method: init.method ?? 'GET', body });
    return reply(String(url), body);
  }) as unknown as typeof fetch;
  return { ollama: new Ollama(() => 'http://ollama.test', fetchFn), seen };
}

const lines = (...objs: unknown[]) => objs.map((o) => JSON.stringify(o) + '\n');
const ok = (parts: string[], fail = false) => new Response(stream(parts, fail), { status: 200 });

test('chat streams content and sends the fixed options', async () => {
  const { ollama, seen } = setup(() => ok(lines({ message: { content: 'Hel' } }, { message: { content: 'lo' } }, { done: true })));
  const got: string[] = [];
  const text = await ollama.chat({ model: 'qwen3:8b', system: 'Be brief.', messages: [{ role: 'user', content: 'Hi' }], onText: (t) => got.push(t) });
  assert.equal(text, 'Hello');
  assert.deepEqual(got, ['Hel', 'lo']);
  const { url, body } = seen[0];
  assert.equal(url, 'http://ollama.test/api/chat');
  assert.equal(body.stream, true);
  assert.equal(body.keep_alive, '30m');
  assert.deepEqual(body.options, { num_ctx: 16384, temperature: 0.2 });
  assert.deepEqual(body.messages, [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Hi' }]);
});

test('chat sends format json only when asked, and think only when given', async () => {
  const { ollama, seen } = setup(() => ok(lines({ message: { content: '{}' } })));
  const base = { model: 'm', system: 's', messages: [{ role: 'user' as const, content: 'x' }] };
  await ollama.chat(base);
  await ollama.chat({ ...base, json: true, think: false });
  assert.ok(!('format' in seen[0].body));
  assert.ok(!('think' in seen[0].body), 'no think key for a model that does not think');
  assert.equal(seen[1].body.format, 'json');
  assert.equal(seen[1].body.think, false);
});

test('NDJSON lines split across chunks are joined', async () => {
  const { ollama } = setup(() => ok(['{"message":{"con', 'tent":"x"}}\n', '{"message":{"content":"y"}}']));
  assert.equal(await ollama.chat({ model: 'm', system: 's', messages: [] }), 'xy');
});

test('pull reports progress and throws an error line', async () => {
  const { ollama, seen } = setup(() => ok(lines({ status: 'pulling', completed: 1, total: 4 }, { error: 'disk full' })));
  const progress: unknown[] = [];
  await assert.rejects(ollama.pull('qwen3:8b', (p) => progress.push(p)), (e: any) => e instanceof ApiError && e.code === 'api' && /disk full/.test(e.message));
  assert.deepEqual(progress, [{ status: 'pulling', completed: 1, total: 4 }]);
  assert.deepEqual(seen[0].body, { model: 'qwen3:8b', stream: true });
});

test('errors are mapped', async () => {
  const chat = (o: Ollama) => o.chat({ model: 'x', system: 's', messages: [] });
  const offline = setup(() => { throw new TypeError('fetch failed'); }).ollama;
  await assert.rejects(chat(offline), (e: any) => e instanceof ApiError && e.status === 503 && e.code === 'local_offline'
    && e.message === "Ollama isn't running. Start it, or choose Claude.");
  const missing = setup(() => new Response(JSON.stringify({ error: "model 'x' not found" }), { status: 404 })).ollama;
  await assert.rejects(chat(missing), (e: any) => e instanceof ApiError && e.status === 409 && e.code === 'local_missing'
    && e.message === "That model isn't downloaded. Open the AI menu to download it.");
  const midway = setup(() => ok(lines({ message: { content: 'a' } }), true)).ollama;
  await assert.rejects(chat(midway), (e: any) => e instanceof ApiError && e.code === 'local_offline');
  const other = setup(() => new Response(JSON.stringify({ error: 'boom' }), { status: 500 })).ollama;
  await assert.rejects(chat(other), (e: any) => e instanceof ApiError && e.status === 502 && e.code === 'api' && /boom/.test(e.message));
});

test('an abort stays an abort', async () => {
  const ctl = new AbortController();
  const { ollama } = setup(() => { ctl.abort(); throw new DOMException('aborted', 'AbortError'); });
  await assert.rejects(ollama.chat({ model: 'x', system: 's', messages: [], signal: ctl.signal }), (e: any) => !(e instanceof ApiError));
});

test('has accepts :latest', async () => {
  const { ollama } = setup(() => new Response(JSON.stringify({ models: [{ name: 'gemma3:latest' }, { name: 'qwen3:8b' }] })));
  assert.equal(await ollama.has('gemma3'), true);
  assert.equal(await ollama.has('qwen3:8b'), true);
  assert.equal(await ollama.has('qwen3:4b'), false);
  assert.deepEqual(await ollama.tags(), ['gemma3:latest', 'qwen3:8b']);
});

test('version returns null when unreachable', async () => {
  assert.equal(await setup(() => { throw new TypeError('fetch failed'); }).ollama.version(), null);
  assert.equal(await setup(() => new Response(JSON.stringify({ version: '0.12.0' }))).ollama.version(), '0.12.0');
});

test('remove and load call the right endpoints', async () => {
  const { ollama, seen } = setup(() => new Response('{}'));
  await ollama.remove('qwen3:4b');
  await ollama.load('qwen3:4b');
  assert.deepEqual([seen[0].method, seen[0].url, seen[0].body], ['DELETE', 'http://ollama.test/api/delete', { model: 'qwen3:4b' }]);
  // With the same options as every chat: other options would make Ollama load it again.
  assert.deepEqual([seen[1].url, seen[1].body], ['http://ollama.test/api/chat', { model: 'qwen3:4b', messages: [], keep_alive: '30m', options: { num_ctx: 16384, temperature: 0.2 } }]);
});

test('installedName matches as find does', () => {
  assert.equal(installedName(['a:latest', 'b:1b-mlx'], 'a'), 'a:latest');
  assert.equal(installedName(['a:latest', 'b:1b-mlx'], 'b:1b'), 'b:1b-mlx');
  assert.equal(installedName(['a'], 'c'), null);
});

test('find gives the installed name, including the Apple-silicon build', async () => {
  const { ollama } = setup(() => new Response(JSON.stringify({ models: [{ name: 'gemma4:12b-mlx' }, { name: 'qwen3.5:latest' }] })));
  assert.equal(await ollama.find('gemma4:12b'), 'gemma4:12b-mlx');
  assert.equal(await ollama.find('qwen3.5'), 'qwen3.5:latest');
  assert.equal(await ollama.find('qwen3.5:4b'), null);
  assert.equal(await ollama.has('gemma4:12b'), true);
});

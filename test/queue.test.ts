// The local model's queue: one request at a time, the most urgent first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OneAtATime } from '../src/queue';

/** A task that records its start and waits until `release()`. */
function gate(name: string, log: string[]) {
  let release!: (v: string) => void;
  const done = new Promise<string>((r) => { release = r; });
  let signal: AbortSignal | undefined;
  return {
    fn: (s: AbortSignal) => { signal = s; log.push(name); return done; },
    release: () => release(name),
    get signal() { return signal; },
  };
}
const tick = () => new Promise((r) => setImmediate(r));

test('runs one at a time', async () => {
  const q = new OneAtATime(), log: string[] = [];
  const a = gate('a', log), b = gate('b', log);
  const pa = q.run(1, a.fn), pb = q.run(1, b.fn);
  await tick();
  assert.deepEqual(log, ['a']);
  a.release();
  assert.equal(await pa, 'a');
  await tick();
  assert.deepEqual(log, ['a', 'b']);
  b.release();
  assert.equal(await pb, 'b');
});

test('priority 0 jumps waiting priority 1, first in first out within a level', async () => {
  const q = new OneAtATime(), log: string[] = [];
  const g = Object.fromEntries(['a', 'b', 'c', 'd'].map((n) => [n, gate(n, log)]));
  const all = [q.run(1, g.a.fn), q.run(1, g.b.fn), q.run(0, g.c.fn), q.run(0, g.d.fn)];
  for (const n of ['a', 'c', 'd', 'b']) { await tick(); g[n].release(); }
  await Promise.all(all);
  assert.deepEqual(log, ['a', 'c', 'd', 'b']);
});

test('abort while waiting removes it and rejects', async () => {
  const q = new OneAtATime(), log: string[] = [];
  const a = gate('a', log), b = gate('b', log), c = gate('c', log);
  const ctl = new AbortController();
  const pa = q.run(1, a.fn), pb = q.run(1, b.fn, ctl.signal), pc = q.run(1, c.fn);
  await tick();
  assert.equal(q.waiting, 2);
  ctl.abort(new Error('gave up'));
  await assert.rejects(pb, /gave up/);
  assert.equal(q.waiting, 1);
  a.release(); await pa; await tick();
  c.release(); await pc;
  assert.deepEqual(log, ['a', 'c'], "b's task never ran");
});

test('abort while running aborts the signal handed to the task, and the next one starts', async () => {
  const q = new OneAtATime(), log: string[] = [];
  const ctl = new AbortController();
  let seen: AbortSignal | undefined;
  const pa = q.run(1, (s) => { seen = s; log.push('a'); return new Promise((_, rej) => s.addEventListener('abort', () => rej(new Error('stopped')))); }, ctl.signal);
  const b = gate('b', log);
  const pb = q.run(1, b.fn);
  await tick();
  ctl.abort();
  assert.equal(seen?.aborted, true);
  await assert.rejects(pa, /stopped/);
  await tick();
  b.release();
  assert.equal(await pb, 'b');
});

test('an already aborted request never runs', async () => {
  const q = new OneAtATime();
  const ctl = new AbortController(); ctl.abort(new Error('too late'));
  let ran = false;
  await assert.rejects(q.run(0, async () => { ran = true; }, ctl.signal), /too late/);
  assert.equal(ran, false);
});

test("a failing task doesn't stop the queue", async () => {
  const q = new OneAtATime();
  const pa = q.run(1, async () => { throw new Error('bad'); });
  const pb = q.run(1, async () => 'fine');
  await assert.rejects(pa, /bad/);
  assert.equal(await pb, 'fine');
});

test('a priority 0 task pre-empts a running priority 1 task, which runs again after it', async () => {
  const q = new OneAtATime(), log: string[] = [];
  let tries = 0;
  const pa = q.run(1, (s) => {
    log.push('a');
    if (++tries === 1) return new Promise((_, rej) => s.addEventListener('abort', () => rej(new Error('pre-empted'))));
    return Promise.resolve('a');
  });
  await tick();
  const c = gate('c', log);
  const pc = q.run(0, c.fn);
  await tick();
  assert.deepEqual(log, ['a', 'c']);
  c.release();
  assert.equal(await pc, 'c');
  assert.equal(await pa, 'a', 'the pre-empted task was run again, not failed');
  assert.deepEqual(log, ['a', 'c', 'a']);
});

test('a pre-empted task whose caller gave up is not run again', async () => {
  const q = new OneAtATime(), log: string[] = [];
  const ctl = new AbortController();
  const pa = q.run(1, (s) => { log.push('a'); return new Promise((_, rej) => s.addEventListener('abort', () => rej(new Error('stopped')))); }, ctl.signal);
  await tick();
  ctl.abort(new Error('gave up'));
  await assert.rejects(pa);
  const pc = q.run(0, async () => { log.push('c'); return 'c'; });
  assert.equal(await pc, 'c');
  assert.deepEqual(log, ['a', 'c']);
});

// A reader's requests under way, by the page's id for them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Requests } from '../src/requests';

test('ending an old request leaves a newer one with the same id alone', () => {
  const r = new Requests();
  const old = r.start(1);
  r.abortAll(); // the page was rebuilt: its ids start again
  const fresh = r.start(1);
  r.end(1, old); // the old request's handler finishes late
  r.abort(1);
  assert.equal(fresh.signal.aborted, true, 'the new request can still be stopped');
});

test('abortAll stops everything under way', () => {
  const r = new Requests();
  const a = r.start(1), b = r.start(2);
  r.end(2, b);
  r.abortAll();
  assert.equal(a.signal.aborted, true);
  assert.equal(b.signal.aborted, false, 'an ended request is not touched');
});

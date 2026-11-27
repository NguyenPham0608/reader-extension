import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPage } from '../src/html';

const index = readFileSync('media/web/index.html', 'utf8');
const page = buildPage(index, { base: 'https://res.example/web/', bridge: 'https://res.example/bridge.js', styles: 'https://res.example/embed.css', cspSource: 'https://res.example' });

test('the page loads from the extension, with the bridge first', () => {
  const head = page.slice(0, page.indexOf('</head>'));
  assert.match(head, /<base href="https:\/\/res\.example\/web\/">/);
  assert.match(head, /Content-Security-Policy/);
  assert.ok(page.indexOf('bridge.js') < page.indexOf('src="app.js"'), 'bridge.js runs before app.js');
  assert.match(page, /<script type="module" src="app\.js"><\/script>/);
});

test("the editor's styles come after the page's own", () => {
  const head = page.slice(0, page.indexOf('</head>'));
  assert.ok(head.lastIndexOf('</style>') < head.indexOf('embed.css'));
});

test('the inline scripts meant for a plain web host are gone', () => {
  assert.doesNotMatch(page, /serviceWorker/);
  assert.doesNotMatch(page, /location\.protocol === 'file:'/);
  assert.equal((page.match(/<script/g) || []).length, 2); // the bridge and app.js
});

test('the policy lets WebAssembly and workers run', () => {
  const csp = page.match(/content="([^"]*default-src[^"]*)"/)![1];
  assert.match(csp, /'wasm-unsafe-eval'/);
  assert.match(csp, /worker-src https:\/\/res\.example blob:/);
});

test('saved settings reach the page before the bridge reads them', () => {
  const withSettings = buildPage(index, { base: 'b/', bridge: 'x/bridge.js', styles: 's.css', cspSource: 'c', settings: '{"voice":"A \\"B\\" <C>"}' });
  const meta = withSettings.match(/<meta name="reader-settings" content="([^"]*)">/)!;
  assert.ok(withSettings.indexOf(meta[0]) < withSettings.indexOf('x/bridge.js'));
  const decoded = meta[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  assert.deepEqual(JSON.parse(decoded), { voice: 'A "B" <C>' });
});

// Runs in the webview before the reader's own scripts. The reader is the same page the Reader
// website serves; this connects it to the editor:
// - `window.readerHost` makes the page leave its own controls, toasts and key prompt to the editor,
//   and report what its controls would show, for the editor's toolbar and status bar;
// - the editor's buttons and pickers act on the page through `reader.control`;
// - fetch('/api/...') goes to the extension, which talks to Claude (the website's server did);
// - workers whose scripts live in the extension (another origin, to a webview) start from a
//   same-origin blob that imports them.
(() => {
  'use strict';
  const vscode = acquireVsCodeApi();
  const baseOrigin = new URL(document.baseURI).origin;
  const encoder = new TextEncoder();
  const pending = new Map(); // /api request id → its handlers
  let seq = 0;

  // What goes wrong in the page goes to the "Reader" output channel: a webview's console is out of sight.
  const log = (level, text) => vscode.postMessage({ type: 'log', level, text: String(text).slice(0, 2000) });
  window.addEventListener('error', (e) => {
    if (e.target && e.target !== window) log('error', `Could not load ${e.target.src || e.target.href || e.target.tagName}`);
    else log('error', `${e.message} (${e.filename}:${e.lineno})`);
  }, true);
  window.addEventListener('unhandledrejection', (e) => log('error', `Unhandled: ${e.reason?.stack || e.reason}`));
  document.addEventListener('securitypolicyviolation', (e) => log('error', `Blocked by the page's policy (${e.violatedDirective}): ${e.blockedURI}`));
  for (const level of ['error', 'warn']) {
    const original = console[level].bind(console);
    console[level] = (...args) => { original(...args); log(level, args.map((a) => a?.stack || (typeof a === 'object' ? JSON.stringify(a) : a)).join(' ')); };
  }
  log('info', `page loading from ${document.baseURI}`);

  // The reader keeps its settings in localStorage under this name. The extension keeps them too, so
  // they last whatever becomes of the webview's storage, and every Reader tab starts from the same.
  const SETTINGS = 'reader.settings.v2';
  const given = document.querySelector('meta[name="reader-settings"]')?.content;
  try {
    if (given) localStorage.setItem(SETTINGS, given);
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      setItem.call(this, key, value);
      if (this === localStorage && key === SETTINGS) vscode.postMessage({ type: 'settings', value: String(value) });
    };
  } catch (e) {
    log('warn', `Settings can't be kept in this webview: ${e.message}`);
  }

  window.readerHost = {
    state: (state) => vscode.postMessage({ type: 'state', state }),
    toast: (text, ms) => vscode.postMessage({ type: 'toast', text, ms }),
    askKey: () => vscode.postMessage({ type: 'ask-key' }),
  };

  // ── What the editor asks of the page ───────────────────────────────────────

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || typeof m !== 'object') return;
    const control = window.reader?.control;
    if (m.type === 'open') openDocument(m.name, m.url, m.at);
    else if (m.type === 'paper') document.documentElement.dataset.paper = m.value;
    else if (m.type === 'hint') showHint(m.show);
    else if (m.type === 'control') control[m.action]?.(...(m.args || []));
    else if (m.type === 'choices') vscode.postMessage({ type: 'choices', id: m.id, items: control.choices(m.kind) });
    else if (m.type.startsWith('api-')) {
      const req = pending.get(m.id);
      if (!req) return;
      if (m.type === 'api-head') req.head(m.status, m.contentType);
      else if (m.type === 'api-chunk') req.chunk(m.text);
      else if (m.type === 'api-end') req.end();
    }
  });

  /** Open the PDF at `url` and, given `at` ({ page, frac }), go back to that spot in it. */
  async function openDocument(name, url, at) {
    try {
      const res = await nativeFetch(url, { cache: 'no-store' }); // after a change on disk, the new file
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      await window.reader.control.open(bytes, name);
      if (at?.page > 1 || at?.frac > 0) window.reader.control.goTo(at.page, at.frac);
      log('info', `opened ${name} (${bytes.byteLength} bytes)${at ? ` at page ${at.page}` : ''}`);
    } catch (e) {
      log('error', `Could not read ${name}: ${e.message}`);
      vscode.postMessage({ type: 'toast', text: `Couldn’t read ${name}: ${e.message}`, ms: 8000 });
    }
  }

  // ── How to use it, the first few times ─────────────────────────────────────

  let hint = null;
  function showHint(show) {
    if (!show) { hint?.classList.remove('on'); return; }
    if (hint) return;
    const keys = (...k) => k.map((x) => `<kbd>${x}</kbd>`).join('');
    hint = document.createElement('div');
    hint.className = 'rd-hint';
    hint.setAttribute('role', 'note');
    hint.innerHTML = `<span><b>Click a paragraph</b> to listen</span><span><b>Double-click</b> to ask Claude</span>`
      + `<span>${keys('Space')} play/pause</span><span>${keys('←', '→')} move</span><span>${keys('Esc')} stop</span>`
      + '<button type="button" title="Got it" aria-label="Hide these tips">×</button>';
    hint.querySelector('button').addEventListener('click', () => { showHint(false); vscode.postMessage({ type: 'hint-done' }); });
    document.body.append(hint);
    requestAnimationFrame(() => hint.classList.add('on'));
  }

  // The page sets window.reader once it has started: then it can take the document.
  let waited = 0;
  const waitForPage = setInterval(() => {
    if (!window.reader?.control) {
      if (++waited === 330) log('error', 'The reader has not started after 10 seconds (app.js did not run).');
      return;
    }
    clearInterval(waitForPage);
    log('info', 'reader started');
    vscode.postMessage({ type: 'ready' });
  }, 30);

  // ── /api requests ──────────────────────────────────────────────────────────

  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url, document.baseURI);
    if (url.origin === baseOrigin && url.pathname.startsWith('/api/')) return apiFetch(url, init);
    return nativeFetch(input, init);
  };

  function apiFetch(url, init) {
    const id = ++seq;
    const signal = init.signal;
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      let body;
      const stream = new ReadableStream({
        start(c) { body = c; },
        cancel() { forget(true); },
      });
      const forget = (tell) => {
        if (!pending.has(id)) return;
        pending.delete(id);
        if (tell) vscode.postMessage({ type: 'api-abort', id });
      };
      const onAbort = () => {
        forget(true);
        reject(signal.reason);
        try { body.error(signal.reason); } catch {}
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      pending.set(id, {
        head(status, contentType) { resolve(new Response(stream, { status, headers: { 'Content-Type': contentType } })); },
        chunk(text) { try { body.enqueue(encoder.encode(text)); } catch {} },
        end() { forget(false); signal?.removeEventListener('abort', onAbort); try { body.close(); } catch {} },
      });
      const headers = new Headers(init.headers || {});
      vscode.postMessage({
        type: 'api', id, method: (init.method || 'GET').toUpperCase(), path: url.pathname, query: url.search,
        contentType: headers.get('Content-Type') || '', body: init.body ?? null,
      });
    });
  }

  // ── Workers ────────────────────────────────────────────────────────────────

  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(script, options) {
      const url = new URL(String(script), document.baseURI);
      if (url.origin !== location.origin && url.protocol !== 'blob:' && url.protocol !== 'data:') {
        const code = options?.type === 'module' ? `import ${JSON.stringify(url.href)};` : `importScripts(${JSON.stringify(url.href)});`;
        script = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      }
      super(script, options);
    }
  };
})();

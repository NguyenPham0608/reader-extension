// The page's /api requests, answered in the extension instead of by serve.py. The page still
// calls fetch('/api/...'); media/bridge.js carries each request here and the reply back.
import { ApiError, Claude, languageOf } from './claude';
import { P } from './prompts';

export interface ApiRequest {
  method: string;
  path: string;
  query: string; // with its leading '?', or ''
  contentType: string;
  body: unknown; // a string, or the document's bytes in whatever shape postMessage delivered them
}

/** Where a reply goes: a status line, then text written as it comes. */
export interface Reply {
  head(status: number, contentType: string): void;
  write(text: string): void;
  end(): void;
}

const clean = (v: unknown) => String(v ?? '').split(/\s+/).filter(Boolean).join(' ');

/** Bytes from whatever a webview's postMessage made of a Uint8Array. */
export function toBuffer(body: unknown): Buffer {
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body && typeof body === 'object') return Buffer.from(Object.values(body as Record<string, number>)); // serialized as {0: .., 1: ..}
  return Buffer.alloc(0);
}

function json(reply: Reply, data: unknown, status = 200) {
  reply.head(status, 'application/json');
  reply.write(JSON.stringify(data));
  reply.end();
}

export function handle(claude: Claude, req: ApiRequest, reply: Reply, signal: AbortSignal): Promise<void> {
  return claude.job(() => answer(claude, req, reply, signal)); // with the AI chosen as it starts, throughout
}

async function answer(claude: Claude, req: ApiRequest, reply: Reply, signal: AbortSignal): Promise<void> {
  try {
    if (req.method === 'GET') {
      if (req.path === '/api/status') return json(reply, await claude.status());
      return json(reply, { error: 'not_found' }, 404);
    }
    if (claude.isOff && req.path !== '/api/key') throw new ApiError(503, 'ai_off', 'The AI is off. Choose one from the AI menu.');
    if (req.path === '/api/doc') {
      const q = new URLSearchParams(req.query);
      const name = (q.get('name') || 'document').slice(0, 200);
      const mime = req.contentType === 'application/pdf' ? 'application/pdf' : 'text/plain'; // a long document is sent as text
      const [doc, notes] = await claude.register(toBuffer(req.body), mime, name, q.get('force') === '1');
      return json(reply, { doc, notes });
    }
    const body = typeof req.body === 'string' && req.body ? JSON.parse(req.body) : {};
    switch (req.path) {
      case '/api/key':
        await claude.setKey(String(body.key ?? '').trim());
        return json(reply, await claude.status());
      case '/api/phonemize': // the VieNeu Turbo voices need serve.py's Python phonemizer
        throw new ApiError(503, 'phonemes_off', "The extension can't prepare text for the VieNeu voices.");
      case '/api/understand':
        return json(reply, await claude.understand(body.doc));
      case '/api/layout':
        return json(reply, await claude.layout(body.doc, int(body.page), body.lines));
      case '/api/narrate':
        // Claude's answer is kept even if the page stops waiting (it was paid for); a local one is stopped.
        return json(reply, await claude.narrate(body.doc, int(body.page), body.pieces, claude.isLocal ? signal : undefined));
      case '/api/glossary': { // asked for ahead of the first translation, which then needn't wait
        const [lang, language] = languageOf(body.lang, body.language);
        const english = body.english in P.ENGLISH ? body.english : 'words';
        return json(reply, { terms: (await claude.glossary(body.doc, lang, language, english))?.length ?? 0 });
      }
      case '/api/translate':
        return await translate(claude, body, reply, signal);
      case '/api/explain':
        return await explain(claude, body, reply, signal);
      default:
        return json(reply, { error: 'not_found' }, 404);
    }
  } catch (e) {
    if (signal.aborted) return;
    if (e instanceof ApiError) return json(reply, { error: e.code, message: e.message }, e.status);
    if (e instanceof SyntaxError || e instanceof TypeError || e instanceof RangeError) return json(reply, { error: 'bad_request', message: e.message }, 400);
    return json(reply, { error: 'api', message: e instanceof Error ? e.message : String(e) }, 500);
  }
}

function int(v: unknown): number {
  const n = Number.parseInt(String(v), 10);
  if (!Number.isInteger(n)) throw new TypeError('Expected a page number.');
  return n;
}

/**
 * Stream the translation one piece per line, then {"done": true}, so speech can start on the first
 * sentence. A failure before the first line is an ordinary error reply; after it, a line {error, message}.
 * It carries on if the page stops listening, so what Claude writes is still kept.
 */
async function translate(claude: Claude, req: any, reply: Reply, signal: AbortSignal) {
  let started = false;
  const send = (obj: unknown) => {
    if (!started) { started = true; reply.head(200, 'application/x-ndjson; charset=utf-8'); }
    reply.write(JSON.stringify(obj) + '\n');
  };
  try {
    await claude.translate(req.doc, int(req.page), req.pieces, req.lang, req.language, String(req.english ?? 'words'),
      // Claude's translation carries on when the page stops listening (what it writes is kept); a
      // local model's is stopped, since asking again costs nothing.
      !!req.urgent, send, !!req.urgent && !!req.quick, claude.isLocal ? signal : undefined);
  } catch (e) {
    if (!started) throw e;
    send({ error: e instanceof ApiError ? e.code : 'bad_request', message: e instanceof Error ? e.message : String(e) });
    reply.end();
    return;
  }
  send({ done: true });
  reply.end();
}

/** Stream the explanation as plain text, so speech can start on the first sentence. */
async function explain(claude: Claude, req: any, reply: Reply, signal: AbortSignal) {
  let started = false;
  const onText = (text: string) => {
    if (!started) { started = true; reply.head(200, 'text/plain; charset=utf-8'); }
    reply.write(text);
  };
  const history: [string, string][] = (Array.isArray(req.history) ? req.history : []).slice(-12)
    .filter((h: any) => clean(h?.answer))
    .map((h: any) => [clean(h.question).slice(0, 1000), clean(h.answer).slice(0, 6000)]);
  try {
    await claude.explain(req.doc, int(req.page), String(req.text ?? '').slice(0, 6000),
      String(req.before ?? '').slice(0, 600), String(req.after ?? '').slice(0, 600), onText,
      clean(req.question).slice(0, 1000), history, String(req.lang ?? ''), String(req.language ?? ''), signal);
    if (!started) throw new ApiError(502, 'bad_output', 'Claude returned nothing.');
  } catch (e) {
    if (!started) throw e; // already mid-stream: just end it
  }
  reply.end();
}

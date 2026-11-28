// Everything that calls the Claude API: a port of the Claude class in the Reader's serve.py, with
// the same prompts, the same answers kept on disk, and the same errors for the page.
import Anthropic, { toFile } from '@anthropic-ai/sdk';
import type { BetaMessageParam, MessageCreateParamsBase } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { P, format } from './prompts';
import { Mutex, Signal, readJson, writeJson } from './store';
import { ApiError } from './errors';
import { ChatMessage, Ollama } from './ollama';
import { OneAtATime, Priority } from './queue';

// If Claude's safety classifiers decline a request, the API retries it on a fallback model.
const BETAS = ['server-side-fallback-2026-07-01'];
const WARM_FOR = 50 * 60 * 1000; // a document's prompt cache is written with a 1-hour lifetime
const MAX_PDF = 32 * 1024 * 1024; // the page sends larger documents as text instead
const MAX_TEXT = 8 * 1024 * 1024;
const VERSION = `${P.PROMPT_VERSION}.${P.TRANSLATE_VERSION}`;
// A local model's limits: what fits its context with the instructions still in it.
const LOCAL_BATCH = 6000; // characters of source text in one translation request
const LOCAL_PAGE = 12000; // characters of a page it prepares for reading aloud

/** Who answers: Claude, or a model running in Ollama on this computer. */
export type Engine = { kind: 'claude' } | { kind: 'local'; model: string; label: string; thinks: boolean } | { kind: 'off' };
export interface RunOptions { signal?: AbortSignal; priority?: Priority; json?: boolean }

type English = keyof typeof P.ENGLISH;
type Line = { id: string; say: string };
type Term = { term: string; say: string };
type Meta = { file_id: string; mime: string; name: string; created: number };

export { ApiError };

export interface ClaudeOptions {
  /** Where answers and uploaded documents' ids are kept. */
  root: string;
  apiKey: () => Promise<string | undefined>;
  saveKey: (key: string) => Promise<void>;
  model: () => string;
  log: (line: string) => void;
  makeClient?: (apiKey: string) => Anthropic;
  /** Who answers (Claude unless given). */
  engine?: () => Engine;
  /** Needed when `engine` can be local. */
  ollama?: Ollama;
}

const squash = (s: unknown) => String(s ?? '').split(/\s+/).filter(Boolean).join(' ');
const hash = (v: unknown) => createHash('sha1').update(JSON.stringify(v)).digest('hex').slice(0, 16);

/** A language tag and its English name as the page sent them, checked: both end up in a prompt, and the tag in a file name. */
export function languageOf(lang: unknown, language: unknown): [string, string] {
  const tag = String(lang), name = squash(language);
  if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(tag) || !/^[\p{L}\p{M}](?:[\p{L}\p{M}\p{N}]|[ ()',.-]){1,59}$/u.test(name)) {
    throw new ApiError(400, 'bad_request', 'Unknown language.');
  }
  return [tag, name];
}

export function parseJsonAnswer(text: string): any {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new ApiError(502, 'bad_output', "Claude's answer was not in the expected form.");
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new ApiError(502, 'bad_output', "Claude's answer was not in the expected form.");
  }
}

/**
 * Read an answer written as one JSON object per line while it streams in. → [feed, end]: `feed`
 * takes each piece of text as it arrives and `end` closes the answer; every complete object goes
 * to `onObj`. Lines that aren't an object (a code fence, a remark) are passed over.
 */
export function jsonLines(onObj: (obj: Record<string, unknown>) => void): [(text: string) => void, () => void] {
  let buf = '';
  const take = (raw: string) => {
    const line = raw.trim().replace(/,+$/, '');
    if (!(line.startsWith('{') && line.endsWith('}'))) return;
    let obj: unknown;
    try { obj = JSON.parse(line); } catch { return; }
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) onObj(obj as Record<string, unknown>);
  };
  const feed = (text: string) => {
    const lines = (buf + text).split('\n');
    buf = lines.pop()!;
    lines.forEach(take);
  };
  const end = () => { take(buf); buf = ''; };
  return [feed, end];
}

export class Claude {
  private client: Anthropic | null = null;
  private clientKey = '';
  private warmAt = new Map<string, number>();
  private docLocks = new Map<string, Mutex>();
  private fileLocks = new Map<string, Mutex>();
  private said = new Map<string, Promise<Record<string, string>>>(); // translation file → {piece key: what to say}
  private claims = new Map<string, Map<string, Signal>>(); // translation file → pieces being translated right now

  private readonly queue = new OneAtATime(); // a local model answers one request at a time
  private readonly installedAs = new Map<string, string>(); // local model → the name Ollama has it under
  private readonly pinned = new AsyncLocalStorage<Engine>(); // the AI a request started with, for all of it
  private switched = new AbortController(); // aborted when the AI chosen changes

  constructor(private readonly opts: ClaudeOptions) {}

  private get model() { return this.opts.model(); }

  private get engine(): Engine { return this.pinned.getStore() ?? this.opts.engine?.() ?? { kind: 'claude' }; }

  /** Run one request with the AI chosen now, whatever is chosen while it runs. */
  job<T>(fn: () => Promise<T>): Promise<T> {
    return this.pinned.run(this.engine, fn);
  }

  /** The AI chosen changed: stop everything still being written by the one before. */
  engineChanged() {
    this.switched.abort();
    this.switched = new AbortController();
  }

  /** `signal`, also aborted when the AI chosen changes. (AbortSignal.any isn't in the Node of VS Code 1.85.) */
  private untilSwitch(signal?: AbortSignal): AbortSignal {
    const ctl = new AbortController(), switched = this.switched.signal;
    for (const s of [signal, switched]) {
      if (!s) continue;
      if (s.aborted) ctl.abort(s.reason); else s.addEventListener('abort', () => ctl.abort(s.reason), { once: true });
    }
    return ctl.signal;
  }

  get isLocal() { return this.engine.kind === 'local'; }

  /** No AI at all: nothing is asked of Claude or of a local model. */
  get isOff() { return this.engine.kind === 'off'; }

  private get ollama(): Ollama {
    if (!this.opts.ollama) throw new ApiError(500, 'api', 'No local model runner was set up.');
    return this.opts.ollama;
  }

  /** Load the chosen local model, so the first request doesn't wait for it. */
  async warmLocal() {
    const e = this.engine;
    if (e.kind !== 'local') return;
    try {
      await this.ollama.load(this.installedAs.get(e.model) ?? e.model);
    } catch (err) {
      this.opts.log(`could not load ${e.label}: ${err instanceof Error ? err.message : err}`);
    }
  }

  async status() {
    const e = this.engine;
    if (e.kind === 'off') return { available: false, reason: 'off', model: '', phonemes: false };
    if (e.kind === 'local') {
      const off = (reason: string) => ({ available: false, reason, model: e.label, phonemes: false });
      if (await this.ollama.version() === null) return off('local_offline');
      try {
        const name = await this.ollama.find(e.model);
        if (!name) return off('local_missing');
        this.installedAs.set(e.model, name);
      } catch {
        return off('local_offline');
      }
      return { available: true, reason: null, model: e.label, cache: `${VERSION}.local.${e.model}`, phonemes: false };
    }
    const key = await this.opts.apiKey();
    if (!key) return { available: false, reason: 'no_key', model: this.model, phonemes: false };
    // `cache`: the page keeps answers too, and drops them when this changes.
    return { available: true, reason: null, model: this.model, cache: VERSION, phonemes: false };
  }

  private async getClient(): Promise<Anthropic> {
    const key = await this.opts.apiKey();
    if (!key) throw new ApiError(401, 'no_key', 'Claude needs an Anthropic API key.');
    if (!this.client || this.clientKey !== key) {
      this.client = this.opts.makeClient ? this.opts.makeClient(key) : new Anthropic({ apiKey: key });
      this.clientKey = key;
    }
    return this.client;
  }

  /** Check a key against the API and, if it works, keep it for next time. */
  async setKey(key: string) {
    const client = this.opts.makeClient ? this.opts.makeClient(key) : new Anthropic({ apiKey: key });
    try {
      await client.models.retrieve(this.model);
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) throw new ApiError(401, 'auth', 'That key was not accepted.');
      if (e instanceof Anthropic.APIError) throw new ApiError(502, 'api', `Could not check the key: ${e.message}`);
      throw e;
    }
    await this.opts.saveKey(key);
    this.client = null;
  }

  // -- documents -------------------------------------------------------------

  private docDir(sha: string) {
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new ApiError(400, 'bad_request', 'Unknown document.');
    const e = this.engine; // each local model keeps its answers apart from Claude's and the others'
    const base = e.kind === 'local' ? path.join(this.opts.root, 'local', e.model.replace(/[:/]/g, '_')) : this.opts.root;
    return path.join(base, 'docs', sha);
  }

  private async meta(sha: string): Promise<Meta> {
    const meta = await readJson<Meta>(path.join(this.docDir(sha), 'meta.json'));
    if (!meta) throw new ApiError(409, 'reupload', 'The document needs to be sent again.');
    return meta;
  }

  /** Upload a document to Claude's file store once; later requests refer to it by id. → [doc id, notes] */
  async register(data: Buffer, mime: 'application/pdf' | 'text/plain', name: string, force = false): Promise<[string, unknown]> {
    const sha = createHash('sha256').update(data).digest('hex');
    const file = path.join(this.docDir(sha), 'meta.json');
    let meta = force ? null : await readJson<Meta>(file);
    if (!meta && this.isLocal) { // nothing to upload: a local model is sent the text it is asked about
      meta = { file_id: '', mime, name, created: Math.floor(Date.now() / 1000) };
      await writeJson(file, meta);
    }
    if (!meta) {
      if (data.length > (mime === 'application/pdf' ? MAX_PDF : MAX_TEXT)) throw new ApiError(413, 'too_large', 'That document is too large for Claude.');
      const filename = mime === 'application/pdf' ? 'document.pdf' : 'document.txt';
      const client = await this.getClient();
      const uploaded = await this.call(async () => client.files.upload({ file: await toFile(data, filename, { type: mime }) }));
      meta = { file_id: uploaded.id, mime, name, created: Math.floor(Date.now() / 1000) };
      await writeJson(file, meta);
      this.warmAt.delete(sha);
      this.opts.log(`uploaded ${JSON.stringify(name)} (${Math.floor(data.length / 1024)} KB)`);
    }
    return [sha, await readJson(path.join(this.docDir(sha), 'notes.json'))];
  }

  /** A request about the document (`meta`), or, with no `meta`, about the task's text alone. */
  private request(meta: Meta | null, task: string, turns: BetaMessageParam[] = []): Omit<MessageCreateParamsBase, 'max_tokens'> {
    return {
      model: this.model,
      betas: BETAS,
      fallbacks: 'default',
      system: P.SYSTEM,
      // Kept identical on every call: changing effort or thinking would start a separate prompt cache.
      output_config: { effort: 'low' },
      messages: [{
        role: 'user',
        content: [
          ...(meta ? [{
            type: 'document' as const,
            source: { type: 'file' as const, file_id: meta.file_id },
            cache_control: { type: 'ephemeral' as const, ttl: '1h' as const },
          }] : []),
          { type: 'text' as const, text: task },
        ],
      }, ...turns], // `turns`: the rest of a conversation that began with this task
    };
  }

  private async call<T>(fn: () => Promise<T>, sha?: string): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof Anthropic.APIUserAbortError) throw e;
      if (e instanceof Anthropic.AuthenticationError) throw new ApiError(401, 'auth', 'The Anthropic API key was not accepted.');
      if (e instanceof Anthropic.PermissionDeniedError) throw new ApiError(403, 'auth', 'This API key is not allowed to use that model.');
      if (e instanceof Anthropic.NotFoundError || e instanceof Anthropic.BadRequestError) {
        if (sha && /file/i.test(e.message)) { // the uploaded copy is gone: forget it and ask for it again
          await fs.rm(path.join(this.docDir(sha), 'meta.json'), { force: true });
          throw new ApiError(409, 'reupload', 'The document needs to be sent again.');
        }
        throw new ApiError(502, 'api', `Claude rejected the request: ${e.message}`);
      }
      if (e instanceof Anthropic.RateLimitError) throw new ApiError(429, 'rate_limit', 'Claude is rate-limited right now. Try again shortly.');
      if (e instanceof Anthropic.APIConnectionError) throw new ApiError(503, 'offline', 'Could not reach Claude. Check the connection.');
      if (e instanceof Anthropic.APIError) throw new ApiError(502, 'api', `Claude returned an error (${e.status}).`);
      throw e;
    }
  }

  /**
   * Write the document into the prompt cache before the first real request. Requests sent in
   * parallel cannot share a cache entry that is still being written, so the first caller pays
   * for one empty request and everyone after it reads the document at the cached rate.
   */
  private async ensureWarm(sha: string, meta: Meta) {
    let lock = this.docLocks.get(sha);
    if (!lock) this.docLocks.set(sha, lock = new Mutex());
    await lock.run(async () => {
      if (Date.now() - (this.warmAt.get(sha) ?? 0) < WARM_FOR) return;
      const t = Date.now();
      const client = await this.getClient();
      const r = await this.call(() => client.beta.messages.create({ max_tokens: 0, ...this.request(meta, 'Ready.'), stream: false }), sha);
      this.warmAt.set(sha, Date.now());
      this.opts.log(`cached document: ${r.usage.cache_creation_input_tokens} tokens written, ${r.usage.cache_read_input_tokens} already cached (${((Date.now() - t) / 1000).toFixed(1)}s)`);
    });
  }

  /**
   * Ask Claude `task` about the document, streaming the answer to `onText`. With `document` false
   * the document isn't sent, so nothing waits for it to be uploaded or cached.
   */
  async run(sha: string, label: string, task: string, onText?: (text: string) => void, turns: BetaMessageParam[] = [], document = true,
    { signal, priority = 1, json = false }: RunOptions = {}): Promise<string> {
    const e = this.engine;
    if (e.kind === 'local') return this.runLocal(e, label, task, onText, turns, { signal, priority, json });
    const meta = document ? await this.meta(sha) : null;
    if (meta) await this.ensureWarm(sha, meta);
    const t = Date.now();
    const client = await this.getClient();
    const msg = await this.call(async () => {
      const stream = client.beta.messages.stream({ max_tokens: 64000, ...this.request(meta, task, turns) }, { signal: this.untilSwitch(signal) });
      if (onText) stream.on('text', onText);
      return stream.finalMessage();
    }, sha);
    if (meta) this.warmAt.set(sha, Date.now());
    const u = msg.usage;
    this.opts.log(`${label}: ${u.cache_read_input_tokens ?? 0} cached + ${u.input_tokens + (u.cache_creation_input_tokens ?? 0)} new in, ${u.output_tokens} out (${((Date.now() - t) / 1000).toFixed(1)}s)`);
    if (msg.stop_reason === 'refusal') throw new ApiError(422, 'refused', 'Claude declined this request.');
    return msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  }

  /** `run` on a local model: no document, one request at a time, the most urgent first. */
  private async runLocal(e: Extract<Engine, { kind: 'local' }>, label: string, task: string, onText: ((text: string) => void) | undefined,
    turns: BetaMessageParam[], { signal, priority, json }: Required<Pick<RunOptions, 'priority' | 'json'>> & RunOptions): Promise<string> {
    const messages: ChatMessage[] = [{ role: 'user', content: task }];
    for (const t of turns) {
      if (typeof t.content !== 'string') throw new ApiError(400, 'bad_request', 'A local model is sent text only.');
      messages.push({ role: t.role === 'assistant' ? 'assistant' : 'user', content: t.content });
    }
    const t = Date.now();
    const answer = await this.queue.run(priority, (s) => this.ollama.chat({
      model: this.installedAs.get(e.model) ?? e.model, system: P.SYSTEM, messages, json, think: e.thinks ? false : undefined, onText, signal: s,
    }), this.untilSwitch(signal));
    this.opts.log(`${label} on ${e.label}: ${answer.length} characters (${((Date.now() - t) / 1000).toFixed(1)}s)`);
    return answer;
  }

  // -- the jobs --------------------------------------------------------------

  /** Which of a page's lines make up each paragraph. → {blocks: [{kind, lines: [id]}]} in reading order */
  async layout(sha: string, page: number, linesIn: any[]) {
    const lines = (Array.isArray(linesIn) ? linesIn : []).slice(0, 2000).map((ln) => [
      Math.trunc(Number(ln.id)), Math.trunc(Number(ln.x ?? 0)), Math.trunc(Number(ln.y ?? 0)), Number(ln.size ?? 0), squash(ln.text).slice(0, 240),
    ] as [number, number, number, number, string]);
    if (lines.some((ln) => ln.slice(0, 4).some((n) => Number.isNaN(n)))) throw new ApiError(400, 'bad_request', 'Bad lines.');
    // Small models are slow and unreliable at grouping hundreds of lines: the page keeps its own guess.
    if (this.isLocal) throw new ApiError(404, 'not_found', 'Local models leave paragraphs to the reader.');
    const file = path.join(this.docDir(sha), 'layout', `${page}-${hash([P.PROMPT_VERSION, page, lines])}.json`);
    const cached = await readJson(file);
    if (cached) return cached;
    const listing = lines.map(([i, x, y, size, text]) => `${i} | x=${x} y=${y} size=${size} | ${text}`).join('\n');
    const data = parseJsonAnswer(await this.run(sha, `find the paragraphs on page ${page}`, format(P.LAYOUT, { page, lines: listing })));
    const known = new Set(lines.map((ln) => ln[0])), seen = new Set<number>(), blocks: { kind: string; lines: number[] }[] = [];
    for (const item of Array.isArray(data.blocks) ? data.blocks : []) {
      if (!(Array.isArray(item) && item.length === 2)) continue;
      const kind = item[0];
      const spec = Array.isArray(item[1]) ? item[1].map(String).join(',') : String(item[1]);
      const ids: number[] = [];
      for (const part of spec.split(',')) {
        const [loS, hiS] = part.trim().split('-', 2);
        const lo = Number.parseInt(loS, 10), hi = hiS ? Number.parseInt(hiS, 10) : lo;
        if (!Number.isInteger(lo) || !Number.isInteger(hi)) continue;
        for (let i = lo; i <= Math.min(hi, lo + 2000); i++) {
          if (known.has(i) && !seen.has(i)) { seen.add(i); ids.push(i); } // each line belongs to one block: the first that claims it
        }
      }
      if (ids.length) blocks.push({ kind: P.KINDS.includes(kind) ? kind : 'other', lines: ids });
    }
    if (!blocks.length) throw new ApiError(502, 'bad_output', "Claude's answer was not in the expected form.");
    const result = { blocks };
    await writeJson(file, result);
    return result;
  }

  async understand(sha: string) {
    // A whole document is too long for a small model; the notes are optional.
    if (this.isLocal) throw new ApiError(501, 'local_skip', 'Local models skip reading the whole document.');
    const file = path.join(this.docDir(sha), 'notes.json');
    const notes = await readJson(file);
    if (notes && notes.v === P.PROMPT_VERSION) return notes;
    const data = parseJsonAnswer(await this.run(sha, 'read the document', P.UNDERSTAND));
    const fresh = {
      v: P.PROMPT_VERSION,
      title: String(data.title ?? ''),
      summary: String(data.summary ?? ''),
      notation: (Array.isArray(data.notation) ? data.notation : [])
        .filter((n: any) => n && typeof n === 'object' && n.symbol && n.say)
        .map((n: any) => ({ symbol: String(n.symbol), say: String(n.say), meaning: String(n.meaning ?? '') })),
    };
    await writeJson(file, fresh);
    return fresh;
  }

  async narrate(sha: string, page: number, piecesIn: any[], signal?: AbortSignal) {
    const pieces = (Array.isArray(piecesIn) ? piecesIn : []).map((p) => [String(p.id), String(p.text)] as [string, string]);
    if (this.isLocal && pieces.reduce((n, [, t]) => n + t.length, 0) > LOCAL_PAGE) return { changes: [], skip: [] }; // read as written
    const file = path.join(this.docDir(sha), 'pages', `${page}-${hash([P.PROMPT_VERSION, page, pieces])}.json`);
    const cached = await readJson(file);
    if (cached) return cached;
    const notes = await readJson(path.join(this.docDir(sha), 'notes.json'));
    let notesText = '';
    if (notes?.notation?.length) {
      notesText = `\nSay recurring symbols the same way every time. The app's notes for this document:\n${notes.notation.map((n: any) => `- ${n.symbol}: "${n.say}"`).join('\n')}\n`;
    }
    const task = format(P.NARRATE, { page, notes: notesText, pieces: pieces.map(([i, t]) => `${i}: ${t}`).join('\n') });
    // One paragraph is what a click or the next sentence is waiting for: it goes before whole pages.
    const priority = new Set(pieces.map(([i]) => i.split('.')[0])).size === 1 ? 0 : 1;
    const data = parseJsonAnswer(await this.run(sha, `prepare page ${page}`, task, undefined, [], !this.isLocal, { signal, priority, json: true }));
    const known = new Map(pieces);
    const blocks = new Set(pieces.map(([i]) => i.split('.')[0]));
    const result = {
      changes: (Array.isArray(data.changes) ? data.changes : [])
        .filter((c: any) => c && typeof c === 'object' && known.has(c.id) && typeof c.say === 'string' && c.say.trim()
          // A rewrite many times longer than its source is not "the same words": ignore it.
          && c.say.length <= 6 * known.get(c.id)!.length + 200)
        .map((c: any) => ({ id: c.id, say: squash(c.say) })),
      skip: (Array.isArray(data.skip) ? data.skip : []).filter((b: unknown) => Number.isInteger(b) && blocks.has(String(b))),
    };
    await writeJson(file, result);
    return result;
  }

  private fileLock(file: string) {
    let lock = this.fileLocks.get(file);
    if (!lock) this.fileLocks.set(file, lock = new Mutex());
    return lock;
  }

  private glossaryPath(sha: string, lang: string, english: string) {
    return path.join(this.docDir(sha), 'glossary', `${lang}-${english}-v${VERSION}.json`);
  }

  /**
   * The wording a document's translation into a language keeps to, worked out once.
   * → [{term, say}], or null if another request is working it out and `wait` is false.
   */
  async glossary(sha: string, lang: string, language: string, english: English, wait = true): Promise<Term[] | null> {
    if (this.isLocal) return []; // translation keeps going without one
    const file = this.glossaryPath(sha, lang, english);
    const lock = this.fileLock(file);
    if (wait) await lock.acquire(); else if (!lock.tryAcquire()) return null;
    try {
      const known = await readJson<{ terms: Term[] }>(file);
      if (known) return known.terms ?? [];
      const task = format(P.GLOSSARY, { language, english: format(P.ENGLISH[english], { language }) });
      let data: any;
      try {
        data = parseJsonAnswer(await this.run(sha, `settle the wording for ${language}`, task));
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'bad_output') throw e;
        data = {}; // kept as an empty glossary, rather than asked for again with every page
      }
      const terms = (Array.isArray(data.terms) ? data.terms : [])
        .filter((t: any) => t && typeof t === 'object' && t.term && t.say)
        .map((t: any) => ({ term: squash(t.term).slice(0, 120), say: squash(t.say).slice(0, 200) }))
        .slice(0, 80);
      await writeJson(file, { terms });
      return terms;
    } finally {
      lock.release();
    }
  }

  /** Start working out the glossary without waiting for it (nothing happens if that is under way). */
  private glossaryLater(sha: string, lang: string, language: string, english: English) {
    this.glossary(sha, lang, language, english, false).catch((e) => {
      this.opts.log(`could not settle the wording for ${language}: ${e.message}`);
    });
  }

  /**
   * Pieces of a page as they should be spoken in another language, each handed to `onLine` as
   * soon as it is known. Translations are kept per piece, whichever request brought them, so only
   * pieces never translated before are asked of Claude; a page request also waits for pieces
   * another request is translating right now, rather than pay for them twice. A piece Claude leaves
   * out is asked for once more on its own. `urgent`: someone is waiting to hear this, so nothing is
   * waited for. `quick` (with `urgent`): the document isn't sent along.
   */
  async translate(sha: string, page: number, piecesIn: any[], langIn: unknown, languageIn: unknown, englishIn: string,
    urgent: boolean, onLine: (line: Line) => void, quick = false, signal?: AbortSignal) {
    const [lang, language] = languageOf(langIn, languageIn);
    if (this.isLocal) {
      // One request at a time: translating the whole document ahead would hold up what is being heard.
      if (!urgent) throw new ApiError(429, 'limit', 'Local models translate as you read, not ahead.');
      quick = true; // (a local model is never sent the document)
    }
    const english: English = englishIn in P.ENGLISH ? englishIn as English : 'words';
    const pieces = (Array.isArray(piecesIn) ? piecesIn : []).slice(0, 400).map((p) => [String(p.id), squash(p.text)] as [string, string]);
    // A piece is known by its page and text: its id changes whenever the page's paragraphs do.
    // "13:0.0" is a piece of page 13 sent with page 12, the end of a sentence begun there.
    const pageOf = (pid: string) => (pid.includes(':') ? Number.parseInt(pid.split(':')[0], 10) : page);
    const keys = new Map(pieces.map(([pid, text]) => [pid, hash([pageOf(pid), text])]));
    const store = path.join(this.docDir(sha), 'translated', `${lang}-${english}-v${VERSION}.json`);
    if (!this.said.has(store)) this.said.set(store, readJson<{ pieces: Record<string, string> }>(store).then((d) => d?.pieces ?? {}));
    const known = await this.said.get(store)!;
    let claims = this.claims.get(store);
    if (!claims) this.claims.set(store, claims = new Map());
    const said = new Map<string, string>();

    const fromCache = () => {
      for (const [pid] of pieces) {
        const key = keys.get(pid)!;
        if (!said.has(pid) && key in known) {
          said.set(pid, known[key]);
          onLine({ id: pid, say: known[key] });
        }
      }
    };

    fromCache();
    if (pieces.every(([pid]) => said.has(pid))) return;
    let terms: Term[] | null = null;
    if (urgent) {
      terms = (await readJson<{ terms: Term[] }>(this.glossaryPath(sha, lang, english)))?.terms ?? null;
      if (terms === null && !quick) this.glossaryLater(sha, lang, language, english); // (a quick request may come before the document)
    } else {
      try {
        terms = await this.glossary(sha, lang, language, english);
      } catch (e) {
        if (!(e instanceof ApiError)) throw e; // the glossary only keeps the wording steady: translate without it
        this.opts.log(`could not settle the wording for ${language}: ${e.message}`);
      }
      fromCache(); // including what other requests brought meanwhile
    }
    const until = Date.now() + 120_000;
    for (let round = 0; round < 2; round++) {
      const todo = pieces.filter(([pid]) => !said.has(pid));
      if (!todo.length) break;
      // Each piece is translated by the one request that claims it. A page request leaves pieces
      // another request is translating right now to that one, and waits for them; someone waiting
      // to hear a piece (`urgent`) asks for it regardless.
      const mine = new Map<string, Signal>(), theirs: Signal[] = [];
      for (const [pid] of todo) {
        const key = keys.get(pid)!;
        const other = claims.get(key);
        if (!other) { const s = new Signal(); claims.set(key, s); mine.set(key, s); } else if (!urgent) theirs.push(other);
      }
      const ask = todo.filter(([pid]) => urgent || mine.has(keys.get(pid)!));

      const heard = (line: Line) => { // kept the moment it arrives, so other requests can use it at once
        const key = keys.get(line.id)!;
        known[key] = line.say;
        const s = mine.get(key);
        if (s) { if (claims!.get(key) === s) claims!.delete(key); mine.delete(key); s.set(); }
        onLine(line);
      };

      let got = new Map<string, string>();
      try {
        if (ask.length) got = await this.askTranslation(sha, page, language, english, terms, pieces, said, ask, heard, quick, signal);
      } finally {
        for (const [key, s] of mine) { if (claims.get(key) === s) claims.delete(key); s.set(); }
      }
      if (got.size) {
        for (const [pid, say] of got) said.set(pid, say);
        await this.fileLock(store).run(() => writeJson(store, { pieces: { ...known } }));
      }
      for (const s of theirs) await s.wait(until - Date.now());
      fromCache(); // what the other requests brought (a piece they missed is asked for next time round)
    }
    if (!said.size) throw new ApiError(502, 'bad_output', "Claude's answer was not in the expected form.");
  }

  /** One request to Claude for the pieces in `todo`, each passed to `onLine` as it comes. → {id: say} */
  private async askTranslation(sha: string, page: number, language: string, english: English, terms: Term[] | null,
    pieces: [string, string][], said: Map<string, string>, todo: [string, string][], onLine: (line: Line) => void, quick: boolean,
    signal?: AbortSignal): Promise<Map<string, string>> {
    if (this.isLocal) { // in batches that fit a local model's context, one after another
      const got = new Map<string, string>();
      let batch: [string, string][] = [], size = 0;
      const send = async () => {
        if (!batch.length) return;
        const part = await this.askTranslationOnce(sha, page, language, english, terms, pieces, said, batch, onLine, quick, signal);
        for (const [pid, say] of part) got.set(pid, say);
        batch = []; size = 0;
      };
      for (const piece of todo) {
        if (batch.length && size + piece[1].length > LOCAL_BATCH) await send();
        batch.push(piece); size += piece[1].length;
      }
      await send();
      return got;
    }
    return this.askTranslationOnce(sha, page, language, english, terms, pieces, said, todo, onLine, quick, signal);
  }

  private async askTranslationOnce(sha: string, page: number, language: string, english: English, terms: Term[] | null,
    pieces: [string, string][], said: Map<string, string>, todo: [string, string][], onLine: (line: Line) => void, quick: boolean,
    signal?: AbortSignal) {
    const source = new Map(pieces), order = pieces.map(([pid]) => pid), wanted = new Set(todo.map(([pid]) => pid));
    // Neighbours already translated come along, so a sentence split between pieces still fits together.
    const near = order.filter((pid, i) => said.has(pid) && ((i > 0 && wanted.has(order[i - 1])) || (i + 1 < order.length && wanted.has(order[i + 1]))));
    let context = '', glossary = '';
    if (near.length) {
      context = "\nThese neighbouring pieces have been translated already. They are here only so that the pieces "
        + "below can run on from them and into them; don't answer for them:\n"
        + near.slice(0, 12).map((pid) => `${pid}: ${source.get(pid)}\n  said as: ${said.get(pid)}`).join('\n') + '\n';
    }
    if (terms?.length) {
      glossary = '\nUse this wording every time these come up, so that every page says them the same way:\n'
        + terms.map((t) => `- ${t.term}: ${t.say}`).join('\n') + '\n';
    }
    if (quick) context += "\nThe document itself isn't attached to this request: work from the pieces as they are given.\n";
    const task = format(P.TRANSLATE, {
      page, language, english: format(P.ENGLISH[english], { language }), glossary, context,
      pieces: todo.map(([pid, text]) => `${pid}: ${text}`).join('\n'),
    });
    const got = new Map<string, string>();
    const take = (obj: Record<string, unknown>) => {
      const pid = String(obj.id), say = obj.say;
      // Some languages run longer than others, but not many times longer.
      if (wanted.has(pid) && !got.has(pid) && typeof say === 'string' && say.length <= 8 * source.get(pid)!.length + 200) {
        got.set(pid, squash(say));
        onLine({ id: pid, say: got.get(pid)! });
      }
    };
    const [feed, end] = jsonLines(take);
    const answer = await this.run(sha, `translate page ${page} into ${language}${quick ? ' (quick)' : ''}`, task, feed, [], !quick, { signal, priority: 0 });
    end();
    if (!got.size) { // written the way this used to be asked for, as one object
      let lines: unknown = [];
      try { lines = parseJsonAnswer(answer).lines ?? []; } catch (e) { if (!(e instanceof ApiError)) throw e; }
      for (const obj of Array.isArray(lines) ? lines : []) if (obj && typeof obj === 'object') take(obj as Record<string, unknown>);
    }
    return got;
  }

  /**
   * Explain a paragraph aloud or, given a question about it, answer that instead. `history` is the
   * conversation about this paragraph so far, as [question, answer] pairs; with it, `question` is a
   * follow-up and Claude sees the earlier turns.
   */
  async explain(sha: string, page: number, text: string, before: string, after: string, onText: (text: string) => void,
    question = '', history: [string, string][] = [], langIn = '', languageIn = '', signal?: AbortSignal) {
    let suffix = '', lang = '';
    if (langIn) {
      const [tag, language] = languageOf(langIn, languageIn);
      lang = tag;
      suffix = format(P.IN_LANGUAGE, { language });
    }
    const key = hash([P.PROMPT_VERSION, page, text, ...(question ? [question] : []), ...(lang ? [lang, P.TRANSLATE_VERSION] : [])]);
    const file = path.join(this.docDir(sha), 'explain', `${key}.json`);
    const cached = history.length ? null : await readJson<{ text: string }>(file); // a follow-up depends on what was said before it
    if (cached) { onText(cached.text); return; }
    let context = '';
    if (before || after) {
      context = `\nTo help you find it on the page, the text just before it is:\n${before || '(nothing)'}\nand the text just after it is:\n${after || '(nothing)'}\n`;
    }
    const first = history.length ? history[0][0] : question; // what opened the conversation
    let label: string, task: string;
    if (first) [label, task] = ['answer a question', format(P.ASK, { page, context, text, question: first }) + suffix];
    else [label, task] = ['explain a paragraph', format(P.EXPLAIN, { page, context, text }) + suffix];
    const turns: BetaMessageParam[] = [];
    history.forEach(([, said], i) => {
      const then = i + 1 < history.length ? history[i + 1][0] : question;
      turns.push({ role: 'assistant', content: said });
      turns.push({ role: 'user', content: format(P.FOLLOW_UP, { question: then || 'Explain this paragraph.' }) + suffix });
    });
    if (history.length) label = 'answer a follow-up';
    const answer = await this.run(sha, `${label} on page ${page}`, task, onText, turns, true, { signal, priority: 0 });
    if (answer.trim() && !history.length) await writeJson(file, { text: answer });
  }
}

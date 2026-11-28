// Ollama, the free app that runs AI models on this computer, through its local HTTP API.
import { ApiError } from './errors';

export interface PullProgress { status: string; completed?: number; total?: number }
export interface ChatMessage { role: 'user' | 'assistant'; content: string }
export interface ChatRequest {
  model: string; system: string; messages: ChatMessage[];
  /** Ask for one JSON object as the answer. */
  json?: boolean;
  /** Only for models that think (Ollama rejects the field for others). */
  think?: boolean;
  onText?: (text: string) => void;
  signal?: AbortSignal;
}

const KEEP_ALIVE = '30m';
// Fixed: a different context size makes Ollama load the model again.
const OPTIONS = { num_ctx: 16384, temperature: 0.2 };

const offline = () => new ApiError(503, 'local_offline', "Ollama isn't running. Start it, or choose Claude.");
const missing = () => new ApiError(409, 'local_missing', "That model isn't downloaded. Open the AI menu to download it.");
const isAbort = (e: unknown, signal?: AbortSignal) => signal?.aborted || (e instanceof Error && e.name === 'AbortError');

/**
 * The name `model` is downloaded under among `names`, or null: as given, as `name:latest` for a
 * name without a size, or as its Apple-silicon (MLX) build, `name-mlx`.
 */
export function installedName(names: string[], model: string): string | null {
  return [model, `${model}:latest`, `${model}-mlx`].find((n) => names.includes(n)) ?? null;
}

export class Ollama {
  constructor(private readonly host: () => string, private readonly fetchFn: typeof fetch = (...a) => fetch(...a)) {}

  private url(p: string) {
    return this.host().replace(/\/+$/, '') + p;
  }

  /** A request, with a connection failure as `local_offline` and an error reply as an ApiError. */
  private async send(p: string, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
    const { json, ...rest } = init;
    let res: Response;
    try {
      res = await this.fetchFn(this.url(p), {
        ...rest,
        ...(json !== undefined ? { body: JSON.stringify(json), headers: { 'Content-Type': 'application/json' } } : {}),
      });
    } catch (e) {
      if (isAbort(e, init.signal ?? undefined)) throw e;
      throw offline();
    }
    if (!res.ok) {
      const info = await res.json().catch(() => ({})) as { error?: string };
      if (res.status === 404 && /not found/i.test(info.error ?? '')) throw missing();
      throw new ApiError(502, 'api', `Ollama returned an error: ${info.error || res.status}`);
    }
    return res;
  }

  /** Each JSON line of a streamed reply, as it arrives. A line with `error` is thrown. */
  private async lines(res: Response, onObj: (obj: any) => void, signal?: AbortSignal) {
    if (!res.body) return;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const take = (line: string) => {
      if (!line.trim()) return;
      let obj: any;
      try { obj = JSON.parse(line); } catch { return; }
      if (obj?.error) throw new ApiError(502, 'api', `Ollama returned an error: ${obj.error}`);
      onObj(obj);
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const parts = (buf + dec.decode(value, { stream: true })).split('\n');
        buf = parts.pop()!;
        parts.forEach(take);
      }
    } catch (e) {
      if (e instanceof ApiError || isAbort(e, signal)) throw e;
      throw offline(); // the connection went in the middle of the answer
    }
    take(buf + dec.decode());
  }

  /** Ollama's version, or null if it isn't answering. */
  async version(signal?: AbortSignal): Promise<string | null> {
    // (AbortSignal.any isn't in the Node of VS Code 1.85.)
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 2000);
    signal?.addEventListener('abort', () => ctl.abort(), { once: true });
    try {
      const res = await this.send('/api/version', { signal: ctl.signal });
      const v = await res.json() as { version?: string };
      return String(v.version ?? '');
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The models downloaded, by name. */
  async tags(): Promise<string[]> {
    const res = await this.send('/api/tags');
    const data = await res.json() as { models?: { name: string }[] };
    return (data.models ?? []).map((m) => m.name);
  }

  /** The name a model is downloaded under (see `installedName`), or null. */
  async find(model: string): Promise<string | null> {
    return installedName(await this.tags(), model);
  }

  async has(model: string): Promise<boolean> {
    return (await this.find(model)) !== null;
  }

  /** Download a model, reporting progress. Aborting stops it; Ollama resumes it next time. */
  async pull(model: string, onProgress: (p: PullProgress) => void, signal?: AbortSignal): Promise<void> {
    const res = await this.send('/api/pull', { method: 'POST', json: { model, stream: true }, signal });
    await this.lines(res, (obj) => onProgress(obj as PullProgress), signal);
  }

  async remove(model: string): Promise<void> {
    await this.send('/api/delete', { method: 'DELETE', json: { model } });
  }

  /** Load a model into memory, so the first real request doesn't wait for it. */
  async load(model: string): Promise<void> {
    await this.send('/api/chat', { method: 'POST', json: { model, messages: [], keep_alive: KEEP_ALIVE, options: OPTIONS } });
  }

  /** Ask the model, streaming its answer to `onText`. → the whole answer */
  async chat(req: ChatRequest): Promise<string> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: [{ role: 'system', content: req.system }, ...req.messages],
      stream: true,
      keep_alive: KEEP_ALIVE,
      options: OPTIONS,
    };
    if (req.json) body.format = 'json';
    if (req.think !== undefined) body.think = req.think;
    const res = await this.send('/api/chat', { method: 'POST', json: body, signal: req.signal });
    let text = '';
    await this.lines(res, (obj) => {
      const piece = obj?.message?.content;
      if (typeof piece === 'string' && piece) { text += piece; req.onText?.(piece); }
    }, req.signal);
    return text;
  }
}

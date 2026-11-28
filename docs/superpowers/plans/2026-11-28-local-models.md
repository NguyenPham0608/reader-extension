# Local AI Models Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the Reader extension run its AI features on a free local model served by Ollama, chosen and downloaded from one AI picker, as an alternative to Claude.

**Architecture:** A small Ollama HTTP client (`src/ollama.ts`) and a one-at-a-time priority queue (`src/queue.ts`) sit under the existing `Claude` class. `Claude.run()` routes each request to Anthropic or to Ollama, depending on an `engine` option. Per-job local behaviour is in the same class: skip, refuse, batch or size-limit. `src/aimenu.ts` holds the picker and download flow. The editor rebuilds every reader page when the choice changes. The synced web app in `media/web/` is not modified.

**Tech Stack:** TypeScript, VS Code extension API (^1.85), Node 18 `fetch`, `node:test`, esbuild. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-28-local-models-design.md`

## Global Constraints

- Do not edit anything under `media/web/` (overwritten by `npm run sync-web`).
- No new npm dependencies; use Node's global `fetch`.
- No Anthropic client call, upload or key lookup while the engine is local.
- Settings: `reader.ai` ∈ `"claude"` (default) | `"local"` | `"off"`; `reader.localModel` default `"qwen3:8b"`; `reader.ollamaHost` default `"http://127.0.0.1:11434"`.
- Ollama chat options: `stream: true`, `keep_alive: '30m'`, `options: {num_ctx: 16384, temperature: 0.2}`; `format: 'json'` only for narrate.
- Limits: translation batches ≤ 6000 source characters; narration pages > 12000 characters are not sent (answer `{changes: [], skip: []}`).
- Error codes and wording: `503 local_offline` "Ollama isn't running. Start it, or choose Claude."; `409 local_missing` "That model isn't downloaded. Open the AI menu to download it."; `429 limit` for non-urgent local translate; `404 not_found` for local layout; `501 local_skip` for local understand.
- Local answers are stored under `{root}/local/{model with ':' and '/' → '_'}`; status `cache` = `` `${VERSION}.local.${model}` ``.
- Install link: `https://ollama.com/download`. Ollama wait: poll `/api/version` every 2 s for at most 15 min. Background re-check while local is chosen and Ollama is down: every 10 s.
- Copy fixed by the spec: install notice "Local models run in Ollama, a free app. Install it, start it, and the download carries on by itself."; progress "Downloading {label} — {pct}% ({done} of {total} GB)"; done "{label} is ready." with button "Use it"; status bar `$(warning) Ollama isn't running` / `$(warning) {label} not downloaded`.
- Run `graphify update .` after code changes (AGENTS.md).

## Review Focus

1. **`think` sent to a model that doesn't think.** Ollama answers 400 "does not support thinking" when `think` is set for models like Gemma 3. Send `think: false` only for models whose entry has `thinks: true`. *Test in Task 1:* a chat with `think` undefined has no `think` key in the request body.
2. **Ollama lists a model under a slightly different name.** A tag without a size (`gemma3`) is listed as `gemma3:latest`. A model counts as installed when `/api/tags` lists `tag` or `` `${tag}:latest` ``. *Test in Task 1:* `has('gemma3')` is true when tags list `gemma3:latest`.
3. **The page gives up while a request is still waiting in the queue.** The request must leave the queue right away, and the next one must still run. *Test in Task 2.*
4. **Ollama stops in the middle of a download or a chat.** The download shows the error with **Try again**. The page gets `local_offline`, not a hang. *Test in Task 1:* a fetch that throws mid-stream rejects with `ApiError` code `local_offline`.
5. **The page rebuilds while requests are still running.** Every request in flight for that reader is aborted before the page is rebuilt, so old answers aren't written to the new page. *Covered in Task 5, Step 3, and in manual check 6.*

---

## File Structure

- Create `src/errors.ts` — `ApiError` (moved out of `claude.ts`, re-exported from there so existing imports keep working).
- Create `src/ollama.ts` — Ollama HTTP client: version, tags, pull, delete, load, chat; NDJSON reading; error mapping.
- Create `src/queue.ts` — `OneAtATime`: priority queue, one task running, abortable.
- Create `src/models.ts` — curated model list and pure helpers for the picker's text.
- Create `src/aimenu.ts` — the picker, the Ollama install wait, download with progress, delete.
- Create `src/wording.ts` — pure helpers: relabel "Claude" text, seed `ai` into the settings JSON.
- Modify `src/claude.ts` — engine option, local routing, per-job local behaviour, `run()` options object.
- Modify `src/api.ts` — pass the abort signal to narrate and translate.
- Modify `src/editor.ts` — `aiChanged()` rebuild of all readers, abort in-flight requests, relabel toasts.
- Modify `src/extension.ts` — engine wiring, settings watcher, status-bar override, Ollama watcher, commands.
- Modify `package.json`, `README.md`.
- Tests: `test/ollama.test.ts`, `test/queue.test.ts`, `test/local.test.ts`, `test/models.test.ts`, existing `test/claude.test.ts` must keep passing.

---

### Task 1: Ollama client

**Files:**
- Create: `src/errors.ts`, `src/ollama.ts`
- Modify: `src/claude.ts` (move `ApiError` to `errors.ts`, `export { ApiError } from './errors'`)
- Test: `test/ollama.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface PullProgress { status: string; completed?: number; total?: number }
  export interface ChatMessage { role: 'user' | 'assistant'; content: string }
  export interface ChatRequest {
    model: string; system: string; messages: ChatMessage[];
    json?: boolean; think?: boolean; onText?: (t: string) => void; signal?: AbortSignal;
  }
  export class Ollama {
    constructor(host: () => string, fetchFn?: typeof fetch);
    version(signal?: AbortSignal): Promise<string | null>; // null when unreachable; 2 s timeout
    tags(): Promise<string[]>;                              // names from GET /api/tags
    has(model: string): Promise<boolean>;                   // tag or `${tag}:latest` listed
    pull(model: string, onProgress: (p: PullProgress) => void, signal?: AbortSignal): Promise<void>;
    remove(model: string): Promise<void>;                   // DELETE /api/delete {model}
    load(model: string): Promise<void>;                     // POST /api/chat {model, messages: [], keep_alive: '30m'}
    chat(req: ChatRequest): Promise<string>;                // full answer text
  }
  ```

- [ ] **Step 1: Write the failing tests** in `test/ollama.test.ts`. Use a stand-in `fetchFn` that records `(url, init)` and returns a `Response` whose body is a `ReadableStream` streaming given strings in small chunks.
  - `chat streams content and sends the fixed options`: NDJSON `{"message":{"content":"Hel"}}\n{"message":{"content":"lo"}}\n{"done":true}` → returns `'Hello'`; `onText` got `['Hel','lo']`; body has `stream: true`, `keep_alive: '30m'`, `options: {num_ctx: 16384, temperature: 0.2}`, `messages[0]` = `{role:'system', content: system}`.
  - `chat sends format json only when asked, and think only when given`: `json: true` → `format: 'json'`; `think` undefined → no `think` key; `think: false` → `think: false`.
  - `NDJSON lines split across chunks are joined`: a line delivered as `'{"message":{"con'` + `'tent":"x"}}\n'` → `'x'`.
  - `pull reports progress and throws an error line`: lines `{status:'pulling', completed:1, total:4}` then `{error:'disk full'}` → `onProgress` got the first; rejects `ApiError` code `api`, message includes `disk full`.
  - `errors are mapped`: fetch rejecting `TypeError('fetch failed')` → `ApiError` 503 `local_offline` with the exact message from Global Constraints; HTTP 404 `{"error":"model 'x' not found"}` → 409 `local_missing`; a stream that errors mid-way → `local_offline`; an abort keeps the `AbortError` (not mapped).
  - `has accepts :latest`: tags `['gemma3:latest','qwen3:8b']` → `has('gemma3')`, `has('qwen3:8b')` true; `has('qwen3:4b')` false.
  - `version returns null when unreachable`.

- [ ] **Step 2: Run** `npm test` — Expected: FAIL (`Cannot find module '../src/ollama'`).

- [ ] **Step 3: Implement `src/errors.ts` and `src/ollama.ts`.** A private `lines(res, onObj)` helper reads `res.body` with a `TextDecoder`, splitting on `\n`, the way `jsonLines` does in `claude.ts`. A line with `error` throws `ApiError(502, 'api', error)` (pull) or is mapped as for an HTTP error (chat). `version()` uses `AbortSignal.timeout(2000)` combined with the given signal.

- [ ] **Step 4: Run** `npm test` — Expected: all pass, including the existing `claude.test.ts`.

- [ ] **Step 5: Commit** — `git add src/errors.ts src/ollama.ts src/claude.ts test/ollama.test.ts && git commit -m "Add an Ollama client"`

---

### Task 2: One-at-a-time priority queue

**Files:**
- Create: `src/queue.ts`
- Test: `test/queue.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type Priority = 0 | 1; // 0: someone is waiting to hear it (explain, urgent translate); 1: narrate
  export class OneAtATime {
    run<T>(priority: Priority, fn: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T>;
    get waiting(): number;
  }
  ```

- [ ] **Step 1: Write the failing tests:**
  - `runs one at a time`: two tasks that each wait for a manual release; the second has not started while the first runs.
  - `priority 0 jumps waiting priority 1, FIFO within a level`: while A (1) runs, queue B (1), C (0), D (0) → start order A, C, D, B.
  - `abort while waiting removes it and rejects`: abort B while A runs → B rejects with the signal's reason, `waiting` drops by 1, B's `fn` is never called, and C still runs after A.
  - `abort while running aborts the signal handed to fn`, and the next task starts once `fn` settles.
  - `a failing task doesn't stop the queue`.

- [ ] **Step 2: Run** `npm test` — Expected: FAIL (module missing).

- [ ] **Step 3: Implement `OneAtATime`** with two arrays (one per priority). Each running task gets its own `AbortController`, linked to the caller's signal.

- [ ] **Step 4: Run** `npm test` — Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "Add a one-at-a-time priority queue"` (with both files).

---

### Task 3: Local engine inside `Claude`

**Files:**
- Modify: `src/claude.ts`, `src/api.ts`
- Test: `test/local.test.ts` (new), `test/claude.test.ts` (update calls to `run`'s new signature, if any test uses it directly; behaviour unchanged)

**Interfaces:**
- Consumes: `Ollama`, `ChatRequest` (Task 1); `OneAtATime`, `Priority` (Task 2).
- Produces:
  ```ts
  export type Engine = { kind: 'claude' } | { kind: 'local'; model: string; label: string; thinks: boolean };
  // ClaudeOptions gains:
  engine?: () => Engine;          // default: () => ({ kind: 'claude' })
  ollama?: Ollama;                // required when engine can be local
  // run() becomes:
  run(sha, label, task, onText?, turns?, document?, opts?: { signal?: AbortSignal; priority?: Priority; json?: boolean }): Promise<string>
  narrate(sha, page, pieces, signal?: AbortSignal)
  translate(sha, page, pieces, lang, language, english, urgent, onLine, quick?, signal?: AbortSignal)
  explain(...)  // unchanged parameters; passes its signal via opts
  warmLocal(): Promise<void>      // ollama.load(model); errors are logged, not thrown
  get isLocal(): boolean
  ```

- [ ] **Step 1: Write the failing tests** in `test/local.test.ts`. A `setupLocal()` builds a `Claude` with `makeClient` returning an Anthropic stand-in whose every method throws `'Anthropic was called'`, `apiKey: async () => undefined`, an `engine` returning `{kind:'local', model:'qwen3:8b', label:'Qwen3 8B', thinks:true}`, and an `Ollama` over a stand-in fetch that answers `/api/version`, `/api/tags` (`['qwen3:8b']`) and `/api/chat` from `answer(lastUserMessage)`, recording request bodies. Tests go through `handle()` as in `claude.test.ts`:
  - `status is available with a per-model cache`: `{available: true, reason: null, model: 'Qwen3 8B', cache: <VERSION>.local.qwen3:8b}`. With tags `[]` → `reason: 'local_missing'`; with version unreachable → `reason: 'local_offline'`; `available: false` in both.
  - `doc registers without uploading` and the answer store is under `root/local/qwen3_8b/docs/<sha>`.
  - `layout answers not_found at once`: status 404, `error: 'not_found'`, no chat sent.
  - `understand is skipped`: 501 `local_skip`, no chat. `glossary` answers `{terms: 0}`, no chat.
  - `narrate goes to Ollama with format json and no document`: the result is parsed as with Claude, the body has `format: 'json'` and `think: false`, and the user message is the NARRATE task text.
  - `narrate skips a page over 12000 characters`: `{changes: [], skip: []}`, no chat.
  - `translate refuses non-urgent requests`: `urgent: false` → 429 `limit` before any line; no chat.
  - `urgent translate is batched at 6000 characters`: 4 pieces of 2500 characters each → assert chat count 2 (2 + 2 pieces), each task's pieces total ≤ 6000, all 4 lines streamed, then `{done: true}`.
  - `explain streams from Ollama`, with no `document` content block anywhere.
  - `a model without thinking gets no think key`: engine `thinks: false` → body lacks `think`.
  - `Claude engine is unchanged`: with `engine` → `{kind:'claude'}`, the `status says whether there is a key` expectations hold (cache matches `/^\d+\.\d+$/`).
  - `answers are kept per engine`: narrate the same page under local, then switch `engine` to claude (stand-in that works) → Claude is asked (no cross-engine cache hit).

- [ ] **Step 2: Run** `npm test` — Expected: the new tests FAIL.

- [ ] **Step 3: Implement in `src/claude.ts`:**
  - `private get engine()`; `docDir(sha)` uses base `this.engine.kind === 'local' ? path.join(root, 'local', model.replace(/[:/]/g, '_')) : root`.
  - `status()` per the Global Constraints. `register()` local: write `meta.json` with `file_id: ''` and skip the size check and upload. `meta()` unchanged.
  - `run()`: when local, skip `meta`, `ensureWarm` and `getClient`, and call `this.queue.run(opts.priority ?? 1, (s) => ollama.chat({model, system: P.SYSTEM, messages: [{role:'user', content: task}, ...turns as ChatMessage[]], json: opts.json, think: thinks ? false : undefined, onText, signal: s}), opts.signal)`. `turns` content is always a string here; assert that.
  - Jobs: `layout` → `throw new ApiError(404, 'not_found', 'Local models leave paragraphs to the reader.')`. `understand` → `throw new ApiError(501, 'local_skip', 'Local models skip reading the whole document.')`. `glossary` → `return []`. `narrate` → size check, then `run(..., document false, {json: true, priority: 1, signal})`. `translate` → if local and `!urgent`, throw `ApiError(429, 'limit', 'Local models translate as you read, not ahead.')`, then `quick` is forced true. In `askTranslation`, when local, split `todo` into batches of ≤ 6000 characters (a single larger piece is its own batch) and run them in order with `priority: 0`. `explain` → `priority: 0`.
  - Keep one `OneAtATime` instance per `Claude`.
- [ ] **Step 4: Modify `src/api.ts`** so `narrate` and `translate` receive `signal`. For the Claude engine, `translate` keeps going after an abort, as before: pass the signal only when the engine is local (`claude.isLocal`).

- [ ] **Step 5: Run** `npm test && npm run typecheck` — Expected: all pass, no type errors.

- [ ] **Step 6: Commit** — `git commit -m "Route AI requests to a local model when one is chosen"`

---

### Task 4: Model list, settings, picker and download flow

**Files:**
- Create: `src/models.ts`, `src/aimenu.ts`
- Modify: `package.json`, `src/extension.ts`
- Test: `test/models.test.ts`

**Interfaces:**
- Consumes: `Ollama` (Task 1), `Engine` (Task 3).
- Produces:
  ```ts
  // src/models.ts
  export interface LocalModel { tag: string; label: string; sizeGB: number; memoryGB: number; thinks: boolean; about: string }
  export const MODELS: LocalModel[];
  export function modelFor(tag: string): LocalModel | { tag: string; label: string; thinks: false }; // unknown tag → label = tag
  export function detailLine(m: LocalModel, totalMemGB: number): string; // "5.2 GB download · best with 16 GB memory[ · may be slow on this computer]"
  export function progressText(label: string, p: { completed?: number; total?: number }): string; // "Downloading Qwen3 8B — 42% (2.2 of 5.2 GB)"
  // src/aimenu.ts
  export type AiChoice = 'claude' | 'local' | 'off';
  export function registerAiMenu(context: vscode.ExtensionContext, deps: {
    ollama: Ollama; setKey: () => Promise<boolean>; hasKey: () => Promise<boolean>; log: (l: string) => void;
  }): { choose: () => Promise<void> };
  ```

- [ ] **Step 1: Confirm the model tags.** Check `https://ollama.com/library/qwen3/tags` and `https://ollama.com/library/gemma3/tags` (or `ollama show`) for `qwen3:4b`, `qwen3:8b` and `gemma3:12b`, and their download sizes. If a newer model of the same size class is the obvious successor, use it and update the spec's list. Fill in `MODELS`: small `qwen3:4b` (memory 8, thinks true), medium `qwen3:8b` (16, true), large `gemma3:12b` (16, false, `about`: "best for translation"). Sizes come from the library page.

- [ ] **Step 2: Write the failing tests** in `test/models.test.ts`:
  - `detailLine` → `'5.2 GB download · best with 16 GB memory'` for 16 GB total; adds `' · may be slow on this computer'` for 8 GB.
  - `progressText('Qwen3 8B', {completed: 2.2e9, total: 5.2e9})` → `'Downloading Qwen3 8B — 42% (2.2 of 5.2 GB)'`; with no `total` → `'Downloading Qwen3 8B…'`.
  - `modelFor('custom:1b').label === 'custom:1b'`; `modelFor('qwen3:8b').label === 'Qwen3 8B'`.
  - The default `reader.localModel` in `package.json` is a tag in `MODELS`.

- [ ] **Step 3: Run** `npm test` — Expected: FAIL.

- [ ] **Step 4: Implement `src/models.ts`.** Sizes in GB use 1e9 and one decimal place.

- [ ] **Step 5: `package.json`.** Add the three settings (Global Constraints; `reader.ai` enum with `enumDescriptions`). Add command `reader.chooseAi` "Choose AI…" (icon `$(sparkle)`). Retitle `reader.claude` to "AI…". In `editor/title` and `commandPalette`, replace the `reader.claude` entries with `reader.chooseAi`, and keep `reader.claude` registered as an alias. Update the extension `description` to mention local models.

- [ ] **Step 6: Implement `src/aimenu.ts`.**
  - **The picker:** `createQuickPick`. Rows: Claude (description "uses your Anthropic API key"), one row per `MODELS` entry (`detail` = `detailLine(m, os.totalmem()/1e9)`), and Off. The current choice has a `$(check)` label prefix (`reader.ai`, plus `reader.localModel` for local).
  - **Row state:** installed models come from `ollama.tags()` when Ollama answers. Installed rows get description `ready` and a `$(trash)` button. Other rows get a `$(cloud-download)` button, or description `downloading N%` while their download runs.
  - **Accepting a row:** Claude with no key → `setKey()`, and stop if it returns false; then `reader.ai = 'claude'`. A ready model → `reader.localModel = tag`, `reader.ai = 'local'`. A model not downloaded → start its download. Off → `reader.ai = 'off'`. All settings are written with `ConfigurationTarget.Global`.
  - **Download** (button or accept): one at a time, held in a module-level `current: {tag, pct} | null`. A second request shows an information message "{label} is still downloading." If `ollama.version()` is null: show the install notice with **Install Ollama** (`env.openExternal`) and **Cancel**, and run `withProgress` "Waiting for Ollama…" (cancellable), polling every 2 s for up to 15 min. Then `withProgress` (cancellable) with `progressText` and `increment` deltas over `ollama.pull`. On success: "{label} is ready." with **Use it** (sets local + model). On error: `showErrorMessage(message, 'Try again')`, which retries the download.
  - **Trash:** modal warning "Delete {label} from Ollama? It frees {sizeGB} GB." with **Delete**, then `ollama.remove(tag)`. If it was the selected model, set `reader.ai = 'claude'`.

- [ ] **Step 7: Wire in `src/extension.ts`.** Create `const ollama = new Ollama(() => cfg().get('ollamaHost') || 'http://127.0.0.1:11434')`. Pass `engine` and `ollama` to `new Claude`, with `engine` reading `reader.ai` and `reader.localModel` through `modelFor`. Register `reader.chooseAi` and `reader.claude` → `menu.choose`. The status-bar item `bar.claude` runs `reader.chooseAi`. `setKey` returns `boolean` (true when saved) and, when `reader.ai === 'off'`, sets it to `'claude'`.

- [ ] **Step 8: Run** `npm test && npm run typecheck && npm run build` — Expected: PASS and `dist/extension.js` is written.

- [ ] **Step 9: Commit** — `git commit -m "Add the AI picker with local model downloads"`

---

### Task 5: Switching, on/off, wording and the Ollama watcher

**Files:**
- Create: `src/wording.ts`
- Modify: `src/editor.ts`, `src/extension.ts`
- Test: `test/wording.test.ts`

**Interfaces:**
- Consumes: `modelFor`, `Ollama.version/has`, `Claude.warmLocal` (earlier tasks).
- Produces:
  ```ts
  // src/wording.ts
  export function relabel(text: string, label: string | null): string;     // null → unchanged; else "Claude" → label, and the serve.py "off" sentence → "Ollama isn't running"
  export function seedAi(settingsJson: string | undefined, on: boolean): string | undefined; // sets `ai`, keeps everything else; bad JSON → undefined
  // src/editor.ts
  ReaderEditor.aiChanged(on: boolean): Promise<void>; // abort requests, save positions, seed settings, re-render every reader
  ReaderEditor.setLabel(label: string | null): void;  // used to relabel toasts
  ```

- [ ] **Step 1: Write the failing tests** in `test/wording.test.ts`:
  - `relabel('Claude is reading…', 'Qwen3 8B') === 'Qwen3 8B is reading…'`; `relabel('Claude off', null) === 'Claude off'`.
  - `relabel('Claude is off: start the reader with “uv run serve.py”.', 'Qwen3 8B') === "Ollama isn't running."`.
  - `seedAi('{"voice":"Miles","ai":true}', false)` parses to `{voice:'Miles', ai:false}`; `seedAi(undefined, true)` → `'{"ai":true}'`; `seedAi('{', true)` → `undefined`.

- [ ] **Step 2: Run** `npm test` — Expected: FAIL.

- [ ] **Step 3: Implement `src/wording.ts` and the editor changes.**
  - `aiChanged(on)`: for each reader, abort all in-flight requests (`reader.dispose()`'s loop, without disposing the reader). If `reader.state?.at` is set, call `savePosition(key, at)` now; the `key` is kept on the `Reader` (add `readonly key: string`). Update `SETTINGS` with `seedAi(...)` if it returns a string. Then `await this.render(reader)`; the page's `ready` message opens the PDF where it was left.
  - `toast()` text goes through `relabel(text, this.label)`.

- [ ] **Step 4: Wire it up in `src/extension.ts`.**
  - **Settings watcher:** `onDidChangeConfiguration` for `reader.ai`, `reader.localModel` or `reader.ollamaHost` → `editor.aiChanged(cfg ai !== 'off')`; then, if local, call `claude.warmLocal()` without waiting.
  - **`show()`:** when `reader.ai === 'local'`, set `label = modelFor(model).label` and pass `bar.claude.text` and its tooltip through `relabel`. Override them when the extension's last check says Ollama is down (`$(warning) Ollama isn't running`) or the model is missing (`$(warning) {label} not downloaded`), using `statusBarItem.warningBackground`. Also relabel the `bar.lang` tooltip.
  - **Watcher:** while `reader.ai === 'local'`, a 10 s `setInterval` runs `ollama.version()` and `ollama.has(model)`, and stores `localState: 'ok' | 'offline' | 'missing'`. On a change from not ok to ok, it calls `editor.keyChanged()` and `claude.warmLocal()`. It also calls `show(editor.active)` after each change. The interval is cleared when `reader.ai` changes away from local and on dispose.

- [ ] **Step 5: Run** `npm test && npm run typecheck && npm run build` — Expected: PASS.

- [ ] **Step 6: Commit** — `git commit -m "Reload readers when the AI changes; local wording and Ollama watcher"`

---

### Task 6: README, graph, and manual check

**Files:**
- Modify: `README.md`

- [ ] **Step 1: README.** Add a "Free local models" section after the Claude paragraph. It covers: open the AI menu (status bar ✨ or **…** → AI…); click ⬇ on a model; install Ollama once if asked. It lists what local models skip compared with Claude (reading the whole document first, the translation glossary, finding paragraphs, translating ahead) and says they are slower and less accurate. Document the three settings, and add `src/ollama.ts`, `src/queue.ts` and `src/aimenu.ts` to "How it fits together".

- [ ] **Step 2: Update the knowledge graph.** If `graphify-out/` exists in the repo, run `graphify update .` — Expected: completes without error. Otherwise skip.

- [ ] **Step 3: Manual check in the Extension Development Host (F5), with a PDF open.** Each must hold:
  1. With Ollama not installed or stopped, ⬇ on Qwen3 4B shows the install notice and "Waiting for Ollama…". Starting Ollama continues the download on its own.
  2. The download shows a percentage. Cancel stops it. ⬇ again resumes from where it stopped. When it finishes, "Qwen3 4B is ready." appears, and **Use it** switches.
  3. After switching, the page reloads at the same spot, and the status bar says "Qwen3 4B …", not "Claude".
  4. Listening prepares pages, and nothing appears in the Output channel's `[claude]` lines. Setting a language translates sentences as they're read. Double-clicking a paragraph explains it.
  5. Off in the picker turns the AI off in two open tabs, and it stays off after reopening VS Code.
  6. Quitting Ollama while listening: the status bar shows "Ollama isn't running" within about 10 s, and reading carries on as written. Restarting Ollama turns the AI back on.
  7. Choosing Claude again works with the existing key.

- [ ] **Step 4: Commit** — `git add README.md && (test -d graphify-out && git add graphify-out || true) && git commit -m "Document free local models"`

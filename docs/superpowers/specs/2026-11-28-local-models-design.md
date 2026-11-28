# Local AI models for the Reader extension — design

Date: 2026-11-28. Status: draft for approval.

## Why

Cost. Every Claude feature in the Reader (preparing formulas for speech, translating, explaining a
paragraph) is billed to the user's Anthropic key. People should be able to run those features on a
free model on their own computer instead, and get one without leaving the editor.

## What the user sees

The Claude item in the status bar, and the "Claude" entry in the editor's **…** menu, open one
picker:

```
Choose the AI for the reader
  $(check) Claude                 uses your Anthropic API key
           Local · Qwen3 4B       2.6 GB download · fine with 8 GB memory      [⬇]
           Local · Qwen3 8B       5.2 GB download · best with 16 GB memory     [⬇]
           Local · Gemma 3 12B    8.1 GB download · best with 16 GB+ memory    ready [🗑]
           Off                    read the text exactly as written
```

- **⬇ (download button on a row).** Downloads that model (flow below). A row that is downloading
  shows `downloading 42%` instead of the button.
- **Selecting a ready row** makes it the AI for every Reader tab, and turns the AI on if it was off.
- **Selecting a row that isn't downloaded** starts its download, the same as ⬇.
- **Selecting Claude** with no key asks for the key (the existing `setKey` flow), then switches.
- **Off** turns the AI off (the page's existing on/off).
- **🗑 on a ready row** deletes that model from Ollama after a modal confirm.
- A model whose "memory" hint is above this computer's RAM (`os.totalmem()`) gets
  `· may be slow on this computer` in its detail line. It is still offered.

### The download flow

1. Check Ollama is running: `GET {host}/api/version` (host from `reader.ollamaHost`, default
   `http://127.0.0.1:11434`), 2 s timeout.
2. Not running → notification: *"Local models run in Ollama, a free app. Install it, start it, and
   the download carries on by itself."* with buttons **Install Ollama** (opens
   `https://ollama.com/download` with `vscode.env.openExternal`) and **Cancel**. Meanwhile a
   cancellable progress notification *"Waiting for Ollama…"* polls `/api/version` every 2 s for up
   to 15 minutes. When it answers, go to step 3; on timeout or cancel, stop quietly.
3. `POST {host}/api/pull {model, stream: true}`, read the NDJSON lines (`{status, total, completed}`),
   and show a cancellable progress notification *"Downloading Qwen3 8B — 42% (2.2 of 5.2 GB)"*.
   Cancel aborts the request (Ollama keeps the partial download and resumes next time).
4. Done → notification *"Qwen3 8B is ready."* with **Use it**, which selects it.
5. Errors (disk full, network) → error notification with Ollama's message and **Try again**.

Only one download runs at a time; ⬇ on another row while one runs says so and does nothing.

## Approaches considered

- **A. Ollama does the running and downloading — chosen.** The extension talks to Ollama's local
  HTTP API. First use asks the user to install Ollama once; every model after that is one click.
  Small extension, GPU on every platform, reliable.
- **B. The extension downloads the engine and the model itself** (llama.cpp builds + GGUF files).
  Rejected after discussion: one-click, but a large or fragile per-platform engine to maintain.
- **C. Run the model in the webview with WebGPU.** Rejected: the model reloads in every tab,
  competes with the voices for memory, and only small models fit.

## Goals, non-goals, anti-goals

Goals
- Pick Claude, a local model, or off, from one picker; download local models from that picker.
- Translating, explaining/asking, and preparing pages for speech work with a local model.
- No Anthropic key, upload or request is needed or made while a local model is chosen.

Non-goals
- The website / `serve.py` (`../Reader`). Extension only.
- Local models matching Claude's quality. They are the free option.
- Supporting LM Studio or other servers. (The host setting means a remote Ollama works for free.)
- Editing the synced web app in `media/web/` (it is overwritten by `npm run sync-web`).

Anti-goals (would be a failure even if it works)
- The reader becoming unusable, or showing errors on every page, because a small model wrote
  something unexpected. Failures must fall back to reading the text as written.
- Answers from one model being served while another is chosen (disk cache or browser cache).
- Any Anthropic traffic while a local model is chosen.

## How it works

### Settings (`package.json` `contributes.configuration`)

- `reader.ai`: `"claude"` (default), `"local"` or `"off"`. Off is global, like the choice of model.
- `reader.localModel`: an Ollama model tag, default `"qwen3:8b"`. Set by the picker.
- `reader.ollamaHost`: default `"http://127.0.0.1:11434"`.

### Switching (decided after review)

Changing any of these settings **reloads every open reader**. The editor saves each tab's position
and rebuilds its webview page. The page starts fresh: it asks `/api/status` again, opens the PDF
where it was left, and has none of the old engine's answers in memory (prepared wording,
translations, notes). The background translation stops too. Playback stops; the reading position is
kept. Switching is rare, so this is acceptable. It does not call `editor.keyChanged()`, because the
page's `keyChanged` forces the AI on.

Before rebuilding, the editor sets `ai` in the page's saved settings (the `reader.settings`
JSON the page starts from) to `reader.ai !== 'off'`. Off therefore applies to every tab and stays
off. Setting an Anthropic key while `reader.ai` is `"off"` also sets it to `"claude"`.

While `reader.ai` is `"local"` and Ollama isn't answering, the extension checks `/api/version` every
10 s. When Ollama comes up, it calls `editor.keyChanged()`, which re-runs the page's status check
and turns the AI on, as wanted here.

### Engine switch in `src/claude.ts`

`Claude.run()` is the one place that sends a request. Add an `engine` option
(`() => 'claude' | {local: model}`) to `ClaudeOptions`. When it's local:

| Job | Local behaviour |
|---|---|
| `status()` | `{available: true, model: <label>, cache: VERSION + '.local.' + model}` when Ollama answers and the model is installed; otherwise `{available: false, reason: 'local_offline' \| 'local_missing'}` |
| `register()` (`/api/doc`) | No upload. Write `meta.json` with `file_id: ''` and return the sha as today. |
| `ensureWarm()` | Skipped. |
| `understand()` | Throws `ApiError(501, 'local_skip', …)`; the page already ignores this failure. |
| `glossary()` | Returns `[]` without asking; translation already works without one. |
| `layout()` | Throws `ApiError(404, 'not_found', …)` at once: the page then keeps its own paragraph guess for that page. (Small models are slow and unreliable at grouping hundreds of line ids.) |
| `narrate()`, `translate()`, `explain()` | Same prompts, sent to Ollama with no document attached (`document = false` path). |
| `translate()` with `urgent: false` | Refused at once with `ApiError(429, 'limit', …)`. `limit` is in the page's `STOP_AHEAD`, so the background "translate the whole document ahead" loop stops after its first try. Pages are then translated as they are read (urgent requests). |

### One model, one request at a time (decided after review)

Ollama runs one generation at a time. The page sends several requests at once: narration for 3
pages, explain, and urgent translation. So the local engine puts every request through a
**priority queue with one request running at a time**:

1. `explain` and urgent `translate` (someone is waiting to hear it),
2. `narrate`.

Within a priority level, requests run first in, first out. Every route passes the page's abort signal through to the local engine
(today only `explain` does). When the page gives up on a request (its 90 s timeout or a stop), the
request leaves the queue, or the running chat is aborted, so Ollama stops generating. Answers are
free to ask for again, so nothing is kept from an aborted request. A narration that times out
leaves that page read as written, which is the fallback the anti-goal wants.

### Context size (decided after review)

`num_ctx` is fixed at **16384** for every request. Changing it per request makes Ollama reload
the model, and Ollama doesn't return an error when a prompt is too long: it silently drops the
start, where the instructions are. To stay inside 16384:
- **Translation:** the local engine splits the pieces it sends (`askTranslation`'s `todo`) into
  batches of at most 6000 characters of source text and runs them one after another. Each line is
  still streamed to `onLine` as soon as it arrives.
- **Narration:** a page whose pieces total more than 12000 characters isn't sent. It returns
  `{changes: [], skip: []}` and is read as written.

The memory hints in the picker allow for a 16k context.

The answer store is kept apart per model: the local engine's `docDir()` root is
`{root}/local/{model with ':' and '/' replaced by '_'}` instead of `{root}`. The browser cache
is kept apart by the `cache` value in `status()` above (the page drops kept answers when it
changes).

### `src/ollama.ts` (new, no new dependencies, uses Node's `fetch`)

- `version(host, signal)`, `installed(host)` (`GET /api/tags` → names), `pull(host, model, onProgress, signal)`,
  `remove(host, model)` (`DELETE /api/delete`).
- `chat(host, {model, system, messages, json, onText, signal}) → text`: `POST /api/chat` with
  `stream: true`, `think: false` (only for models that think, such as Qwen3: Ollama rejects it for others), `keep_alive: '30m'`, `options: {num_ctx: 16384, temperature: 0.2}`,
  and `format: 'json'` when `json` is set (used for `narrate`, whose answer is one JSON object;
  not for `translate`, whose answer is JSON lines). Streams `message.content` to `onText`.
- Errors map to `ApiError`: connection refused → `503 local_offline` "Ollama isn't running. Start
  it, or choose Claude."; model not found → `409 local_missing` "That model isn't downloaded. Open
  the AI menu to download it."; anything else → `502 api` with Ollama's message.

These codes are deliberately not in the page's `MESSAGES` table (`media/web/ai.js`), so the page
shows the server's wording rather than a Claude-specific one.

When a local model is selected, the extension sends one empty chat (`keep_alive: '30m'`) so the
model is loaded before the first real request; the page's 90 s request timeout then covers
generation, not loading.

### Picker and wording (`src/extension.ts`)

- New command `reader.chooseAi` ("Choose AI…"). The status-bar item and the `reader.claude` menu
  entry run it instead of toggling. `reader.claude` stays registered (title "AI…") so keybindings
  keep working.
- Built with `vscode.window.createQuickPick` and per-item `buttons`
  (`$(cloud-download)` / `$(trash)`), handled in `onDidTriggerItemButton`.
- The curated list lives in one array in `src/models.ts`: `{tag, label, sizeGB, memoryGB}`.
  Starting list: `qwen3:4b` (small), `qwen3:8b` (medium, default), `gemma3:12b` (large, best for
  translation). The builder confirms the tags and sizes against the Ollama library when
  implementing and may swap in a newer equivalent of the same size.
- On/off: the picker writes `reader.ai`. The page is brought in line as described under
  Switching.
- The page's chip text and toasts say "Claude". When a local model is chosen, the extension
  replaces the word "Claude" with the model's label in what it shows (status-bar text and tooltip,
  passing notes), e.g. "Qwen3 8B is reading…".
- When a local model is chosen but unavailable, the page's own reason text is wrong (it falls
  back to "start the reader with uv run serve.py"). So the extension sets the status bar from its
  own knowledge instead: `$(warning) Ollama isn't running` or `$(warning) Qwen3 8B not downloaded`,
  and clicking it opens the picker. Passing notes that carry the `serve.py` wording are replaced
  with the same text.

### Docs

README: a "Free local models" section (install Ollama once, pick a model, what's skipped
compared with Claude).

## Testing

- `node --test` units with a stand-in `fetch`: pull progress parsing (partial lines, cancel),
  chat streaming and the `think`/`format` fields, error mapping, the engine table above (each job's
  local behaviour, nothing sent to the Anthropic client, separate answer store, `cache` value),
  the queue (priority order, one request at a time, abort removes a waiting request and cancels a
  running one), translation batching at 6000 characters, and the narration size limit.
- Manual, in the Extension Development Host: no Ollama → install prompt → auto-continue; download
  with progress and cancel/resume; switch Claude ↔ local ↔ off with a PDF open; translate and
  explain on a local model; stop Ollama mid-use and check the message.

## Left to the builder

- Exact Ollama model tags and sizes (see above), and wording polish.
- How the picker shows a download in progress if it's reopened mid-download.
- Splitting `Claude` into smaller pieces if the engine switch makes it unwieldy, as long as
  `src/api.ts` keeps one entry point.

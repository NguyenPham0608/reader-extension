# Reader — PDFs read aloud

Open a PDF in VS Code or Cursor and have it read to you with natural voices. A box follows the
sentence being read and a marker follows each word. You can read a paragraph, a sentence, a
section or the whole document at a time, and move with the arrow keys.

With an Anthropic API key, Claude also:

- says formulas, symbols and abbreviations the way a person would ("x i", not "x underscore i"),
- finds the real paragraphs on pages with columns, equations and tables,
- reads the document in another language,
- explains a paragraph, or answers a question about it, when you double-click it.

## Use

Open any PDF and it opens in the reader, where you left it last time. You can also right-click a
PDF and choose **Open PDF in Reader**, or use **Open With…** to pick between Reader and another
viewer. If the PDF changes on disk (a LaTeX build, say), it reloads and keeps your place.

- **In the page**, click a paragraph to hear it, or a sentence in sentence mode. Space plays and
  pauses, ← and → move by sentence or paragraph, and Esc stops. Double-click a paragraph to have
  Claude explain it or to ask about it. Tips along the bottom say this the first time.
- **The status bar** shows what you're listening to, and each setting can be changed from there:
  play/pause, the page (click to go to another), how much is read at a time, the voice, the speed,
  the language when translating, and Claude.
- **The editor's title bar** has previous, play/pause and next. Its **…** menu has everything else:
  read-by, voice, speed, language, stop, go to page, zoom, page colour, highlight colours, Claude.
- **Page colour** (`reader.pageColor`): *Auto* keeps white paper in light themes and dims it in
  dark ones. You can also choose *White*, *Dimmed*, *Sepia*, or *Night* (light text on dark
  pages).

Your settings (voice, speed, read-by, colours) are kept by the extension, so every Reader tab
shares them.

To turn on the Claude features, run **Reader: Set Anthropic API Key**. You are also asked for the
key the first time you use something that needs Claude. It is kept in the editor's secret
storage. If `ANTHROPIC_API_KEY` is set in the environment the editor starts from, that key is used
too. Requests go from the extension to the Anthropic API and are billed to that key. The model is
set by `reader.model` (default `claude-sonnet-5-5`).

## Free local models

Instead of Claude, a free AI model can run on your own computer through
[Ollama](https://ollama.com). Nothing is billed, and with Ollama on this computer (the default),
nothing leaves it.

1. Click the ✨ AI item in the status bar (or **…** → **Choose AI…** in the editor's title bar).
2. Click ⬇ next to a model. If Ollama isn't installed, you're asked to install it once; the
   download carries on by itself when it starts.
3. When it says the model is ready, choose **Use it**.

| Model | Download | Runs well with |
|---|---|---|
| Qwen3.5 4B | 3.3 GB | 8 GB memory |
| Qwen3.5 9B (default) | 6.6 GB | 16 GB memory |
| Gemma 4 12B | 7.7 GB | 16 GB memory; best for translation |

Local models are slower and less accurate than Claude, and they leave out a few things: reading
the whole document first, keeping a glossary for translations, finding paragraphs on complicated
pages (the reader's own paragraphs are used), and translating ahead of where you are reading
(each paragraph is translated as you reach it). Switching AI reloads the open PDFs at the same spot.

Settings: `reader.ai` (`claude`, `local` or `off`), `reader.localModel` (any Ollama model name),
`reader.ollamaHost` (default `http://127.0.0.1:11434`).

The voices run on your machine. Each voice model is downloaded from Hugging Face the first time
you use it.

## Not in this version

- The VieNeu Turbo Vietnamese voices. They need a Python phonemizer that only the Reader's own
  server (`serve.py`) has. The other voices, including the system voices, work.
- Speech uses one processor core. A webview is not cross-origin isolated, so the multi-threaded
  voice builds can't run.

## Development

The page is the Reader web app, copied in from its own folder. Nothing is forked:

```sh
npm install
npm run sync-web     # copies ../Reader into media/web and takes the prompts from serve.py
                     # (READER_SRC=/path/to/Reader to use another folder)
npm test             # the ported API and the page setup, against a stand-in Claude client
npm run build        # dist/extension.js
```

Press F5 in VS Code with this folder open to try it in an Extension Development Host.

How it fits together:

- `src/editor.ts` is the default editor for `*.pdf`. It shows the reader (`media/web/index.html`)
  in a webview and hands it the file. `src/extension.ts` adds the title-bar buttons, the pickers
  and the status bar.
- The Reader web app has a small interface for an app that embeds it, at the end of its `app.js`
  (`reader.control`, `window.readerHost`). With it, the page leaves its controls, notices and key
  prompt to the editor, reports what its controls would show, and takes the editor's commands.
  The website itself doesn't use it.
- `media/bridge.js` runs in the page before its own scripts. It connects the page to the editor,
  forwards `fetch('/api/...')` to the extension, and starts workers whose scripts live in the
  extension from a same-origin blob.
- `media/embed.css` takes the editor theme's colours and hides the website's own controls.
- `src/api.ts` and `src/claude.ts` answer those requests the way `serve.py` did, using the same
  prompts and endpoints. Answers are kept in the extension's global storage.
- With a local model chosen, `src/claude.ts` sends the same prompts to Ollama (`src/ollama.ts`),
  one at a time, most urgent first (`src/queue.ts`). `src/aimenu.ts` is the AI menu and the
  download flow; `src/models.ts` the models it offers.

## Publishing

1. Set `publisher` in `package.json` to your publisher id, and add a `LICENSE` and a `repository`.
2. `npm run package` builds `pdf-reader-aloud-<version>.vsix`. The page and voices add about
   22 MB.
3. VS Code Marketplace: `npx vsce login <publisher>`, then `npm run publish:vscode`.
4. Open VSX, which Cursor, VSCodium and Windsurf install from: create a token at open-vsx.org,
   then `npx ovsx publish -p <token>` (or `npm run publish:openvsx`).

// PDFs open in the reader: a read-only custom editor showing the Reader page in a webview. The
// editor's toolbar, status bar and pickers stand in for the website's own controls, and act on
// the reader in the active tab.
import * as vscode from 'vscode';
import { promises as fs } from 'node:fs';
import { handle } from './api';
import { Claude } from './claude';
import { buildPage } from './html';
import { relabel, seedAi } from './wording';

export const VIEW_TYPE = 'reader.pdf';

const SETTINGS = 'reader.settings'; // the reader's own settings (voice, speed, …), as its JSON
const POSITIONS = 'reader.positions'; // where each PDF was left: { [uri]: { page, frac } }
const HINT_DONE = 'reader.hintDone'; // the tips on how to use it have been read (or reading has begun)

export type Paper = 'auto' | 'white' | 'dimmed' | 'sepia' | 'night';
export const paperSetting = (): Paper => vscode.workspace.getConfiguration('reader').get<Paper>('pageColor') || 'auto';

/** What the reader's controls show (`hostState` in the Reader's app.js). */
export interface ReaderState {
  doc: string; page: string; pages: number; at: { page: number; frac: number } | null;
  reading: boolean; playing: boolean; canSkip: boolean; waiting: boolean;
  status: string; detail: string; loading: boolean;
  scope: { id: string; name: string; unit: string };
  voice: string; speed: number;
  lang: string; language: string; captions: boolean;
  claude: { state: string; text: string; title: string; on: boolean };
}

export type MenuKind = 'scope' | 'voice' | 'lang' | 'speed';
export interface Choice { label: string; tags: string; about: string; group: string; checked: boolean }

class Reader {
  state: ReaderState | null = null;
  private readonly requests = new Map<number, AbortController>();
  private readonly asked = new Map<number, (items: Choice[]) => void>();
  private seq = 0;

  readonly key: string; // where its position is kept

  constructor(readonly panel: vscode.WebviewPanel, readonly uri: vscode.Uri) {
    this.key = uri.toString();
  }

  post(message: object) {
    return this.panel.webview.postMessage(message);
  }

  control(action: string, ...args: unknown[]) {
    return this.post({ type: 'control', action, args });
  }

  /** The choices in one of the reader's menus. */
  choices(kind: MenuKind): Promise<Choice[]> {
    const id = ++this.seq;
    return new Promise((resolve) => {
      this.asked.set(id, resolve);
      this.post({ type: 'choices', id, kind });
      setTimeout(() => { if (this.asked.delete(id)) resolve([]); }, 3000);
    });
  }

  answered(id: number, items: Choice[]) {
    this.asked.get(id)?.(items);
    this.asked.delete(id);
  }

  startRequest(id: number) {
    const ctl = new AbortController();
    this.requests.set(id, ctl);
    return ctl;
  }

  endRequest(id: number) {
    this.requests.delete(id);
  }

  abortRequest(id: number) {
    this.requests.get(id)?.abort();
    this.requests.delete(id);
  }

  /** Stop every request the page has under way. */
  abortAll() {
    for (const c of this.requests.values()) c.abort();
    this.requests.clear();
  }

  dispose() {
    this.abortAll();
  }
}

export interface ReaderEditorEvents {
  /** The reader in the active tab, or none, or what it shows, changed. */
  onChange(reader: { state: ReaderState | null } | null): void;
  /** The page wants an API key (Claude was asked for and there is none). */
  askKey(): void;
  /** A line for the Reader output channel. */
  log(line: string): void;
}

export class ReaderEditor implements vscode.CustomReadonlyEditorProvider {
  private readonly readers = new Set<Reader>();
  private current: Reader | null = null;
  private label: string | null = null; // the local model's name, said where the page says "Claude"

  constructor(private readonly context: vscode.ExtensionContext, private readonly claude: Claude, private readonly events: ReaderEditorEvents) {}

  /** The reader in the active tab. */
  get active() { return this.current; }

  openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return { uri, dispose() {} };
  }

  async resolveCustomEditor(document: vscode.CustomDocument, panel: vscode.WebviewPanel): Promise<void> {
    // The page reads the PDF itself from its folder: handing it the bytes in a message isn't reliable
    // (Cursor delivers a Uint8Array as a plain object).
    const folder = vscode.Uri.joinPath(document.uri, '..');
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media'), folder] };
    const reader = new Reader(panel, document.uri);
    this.readers.add(reader);
    if (panel.active) this.setCurrent(reader);
    const name = document.uri.path.split('/').pop() || 'document.pdf';
    const key = reader.key;
    const open = (at?: { page: number; frac: number } | null) =>
      reader.post({ type: 'open', name, url: panel.webview.asWebviewUri(document.uri).toString(), at: at ?? undefined });

    // A PDF rebuilt while it is open (a LaTeX build, say) is read again, at the same spot.
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, name), true, false, true);
    let reloadTimer: NodeJS.Timeout | undefined;
    watcher.onDidChange(() => {
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        open(reader.state?.at);
        vscode.window.setStatusBarMessage(`$(refresh) ${name} changed on disk: reloaded`, 4000);
      }, 400);
    });
    let saveTimer: NodeJS.Timeout | undefined;

    panel.onDidChangeViewState(() => {
      if (panel.active) this.setCurrent(reader);
      else if (this.current === reader) this.setCurrent(null);
    });
    panel.onDidDispose(() => {
      watcher.dispose();
      clearTimeout(reloadTimer);
      reader.dispose();
      this.readers.delete(reader);
      if (this.current === reader) this.setCurrent(null);
    });

    panel.webview.onDidReceiveMessage(async (m) => {
      switch (m?.type) {
        case 'ready': // the page has started (again, after a reload): give it the document, where it was left
          reader.post({ type: 'paper', value: paperSetting() });
          open(this.context.globalState.get<Record<string, ReaderState['at']>>(POSITIONS, {})[key]);
          if (!this.context.globalState.get(HINT_DONE)) reader.post({ type: 'hint', show: true });
          break;
        case 'state': {
          const state = m.state as ReaderState;
          reader.state = state;
          if (this.current === reader) this.events.onChange(reader);
          if (state.doc && state.at) {
            clearTimeout(saveTimer);
            saveTimer = setTimeout(() => this.savePosition(key, state.at!), 800);
          }
          if (state.reading && !this.context.globalState.get(HINT_DONE)) this.hintDone(); // they have found out how
          break;
        }
        case 'settings':
          void this.context.globalState.update(SETTINGS, String(m.value));
          break;
        case 'hint-done':
          this.hintDone();
          break;
        case 'choices':
          reader.answered(m.id, m.items);
          break;
        case 'toast':
          toast(relabel(String(m.text), this.label), Number(m.ms) || 4000);
          break;
        case 'log':
          this.events.log(`[page ${m.level}] ${m.text}`);
          break;
        case 'ask-key':
          this.events.askKey();
          break;
        case 'api': {
          const ctl = reader.startRequest(m.id);
          const post = (msg: object) => { if (!ctl.signal.aborted) reader.post({ ...msg, id: m.id }); };
          await handle(this.claude, m, {
            head: (status, contentType) => post({ type: 'api-head', status, contentType }),
            write: (text) => post({ type: 'api-chunk', text }),
            end: () => post({ type: 'api-end' }),
          }, ctl.signal);
          reader.endRequest(m.id);
          break;
        }
        case 'api-abort':
          reader.abortRequest(m.id);
          break;
      }
    });

    await this.render(reader);
  }

  private setCurrent(reader: Reader | null) {
    this.current = reader;
    this.events.onChange(reader);
  }

  private savePosition(key: string, at: { page: number; frac: number }) {
    const all = { ...this.context.globalState.get<Record<string, { page: number; frac: number }>>(POSITIONS, {}) };
    delete all[key];
    all[key] = at; // the most recent last
    const keys = Object.keys(all);
    for (const old of keys.slice(0, Math.max(0, keys.length - 300))) delete all[old];
    void this.context.globalState.update(POSITIONS, all);
  }

  private hintDone() {
    void this.context.globalState.update(HINT_DONE, true);
    for (const r of this.readers) r.post({ type: 'hint', show: false });
  }

  /** The paper colour setting changed. */
  paperChanged() {
    for (const r of this.readers) r.post({ type: 'paper', value: paperSetting() });
  }

  private async render(reader: Reader) {
    const { webview } = reader.panel;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const web = vscode.Uri.joinPath(media, 'web');
    const index = await fs.readFile(vscode.Uri.joinPath(web, 'index.html').fsPath, 'utf8');
    webview.html = buildPage(index, {
      base: `${webview.asWebviewUri(web)}/`,
      bridge: webview.asWebviewUri(vscode.Uri.joinPath(media, 'bridge.js')).toString(),
      styles: webview.asWebviewUri(vscode.Uri.joinPath(media, 'embed.css')).toString(),
      cspSource: webview.cspSource,
      settings: this.context.globalState.get<string>(SETTINGS),
    });
  }

  /** The local model's name for what the page says about Claude, or null for Claude. */
  setLabel(label: string | null) {
    this.label = label;
  }

  /**
   * The AI was changed: start every reader again, where it was, so none keeps what the old one
   * said, with the AI on or off as chosen.
   */
  async aiChanged(on: boolean) {
    for (const r of this.readers) {
      r.abortAll();
      if (r.state?.at) this.savePosition(r.key, r.state.at);
    }
    const seeded = seedAi(this.context.globalState.get<string>(SETTINGS), on);
    if (seeded !== undefined) await this.context.globalState.update(SETTINGS, seeded);
    await Promise.all([...this.readers].map((r) => { r.state = null; return this.render(r); }));
    if (this.current) this.events.onChange(this.current);
  }

  /** The API key changed: every open reader asks again what Claude can do. */
  keyChanged() {
    for (const r of this.readers) r.control('keyChanged');
  }
}

/** The page's passing notes, the editor's way: in the status bar, or as a notification when they matter more. */
function toast(text: string, ms: number) {
  // The page keeps its notes on screen longer when they are warnings ("couldn't", "no voice").
  if (ms >= 6000) vscode.window.showWarningMessage(text);
  else vscode.window.setStatusBarMessage(`$(unmute) ${text}`, ms);
}

import * as vscode from 'vscode';
import { ApiError, Claude } from './claude';
import { Choice, MenuKind, Paper, ReaderEditor, ReaderState, VIEW_TYPE, paperSetting } from './editor';
import { Ollama } from './ollama';
import { DEFAULT_MODEL, modelFor } from './models';
import { registerAiMenu } from './aimenu';
import { relabel } from './wording';

const KEY_SECRET = 'reader.anthropicApiKey';

export function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel('Reader');
  const secrets = context.secrets;
  const cfg = () => vscode.workspace.getConfiguration('reader');
  const ollama = new Ollama(() => cfg().get<string>('ollamaHost') || 'http://127.0.0.1:11434');
  /** The local model chosen, when the AI is local. */
  const localModel = () => (cfg().get('ai') === 'local' ? modelFor(cfg().get<string>('localModel') || DEFAULT_MODEL) : null);

  const claude = new Claude({
    root: context.globalStorageUri.fsPath,
    // The key saved here, else one in the environment the editor was started from.
    apiKey: async () => (await secrets.get(KEY_SECRET)) || process.env.ANTHROPIC_API_KEY || undefined,
    saveKey: (key) => Promise.resolve(secrets.store(KEY_SECRET, key)),
    model: () => vscode.workspace.getConfiguration('reader').get<string>('model') || 'claude-sonnet-5-5',
    log: (line) => output.appendLine(`[claude] ${line}`),
    engine: () => {
      if (cfg().get('ai') === 'off') return { kind: 'off' };
      const m = localModel();
      return m ? { kind: 'local', model: m.tag, label: m.label, thinks: m.thinks } : { kind: 'claude' };
    },
    ollama,
  });

  // ── The status bar: what is being read, and the settings, each one click from changing ──────
  // Like the editor's own Ln/Col, Spaces and encoding indicators: each shows its value, and a
  // click opens its picker. Only while a PDF is the active tab.

  const item = (id: string, name: string, priority: number, command: string) => {
    const it = vscode.window.createStatusBarItem(`reader.${id}`, vscode.StatusBarAlignment.Right, priority);
    it.name = `Reader: ${name}`;
    it.command = command;
    return it;
  };
  const bar = {
    play: item('play', 'Play / Pause', 210, 'reader.toggle'),
    page: item('page', 'Page', 209, 'reader.goToPage'),
    scope: item('scope', 'Read at a Time', 208, 'reader.readBy'),
    voice: item('voice', 'Voice', 207, 'reader.voice'),
    speed: item('speed', 'Speed', 206, 'reader.speed'),
    lang: item('lang', 'Language', 205, 'reader.language'),
    claude: item('claude', 'AI', 204, 'reader.chooseAi'),
  };

  // Whether the chosen local model can answer, as last checked (null: not local, or not checked yet).
  let localState: 'ok' | 'offline' | 'missing' | null = null;

  /** Why the AI can't be used, when the editor knows better than the page. */
  const offText = () => {
    if (cfg().get('ai') === 'off') return 'The AI is off. Choose one from the AI menu.';
    const m = localModel();
    if (m && localState === 'offline') return "Ollama isn't running. Start it, or choose another AI.";
    if (m && localState === 'missing') return `${m.label} isn't downloaded. Open the AI menu to download it.`;
    return null;
  };
  const say = (text: string) => relabel(text, localModel()?.label ?? null, offText());

  const show = (reader: { state: ReaderState | null } | null) => {
    const s = reader?.state;
    void vscode.commands.executeCommand('setContext', 'reader.playing', !!s?.playing);
    void vscode.commands.executeCommand('setContext', 'reader.canSkip', !!s?.canSkip);
    void vscode.commands.executeCommand('setContext', 'reader.translating', !!s?.lang);
    for (const it of Object.values(bar)) it.hide();
    if (!reader) return;
    if (!s) {
      bar.play.text = '$(loading~spin) Opening…';
      bar.play.tooltip = undefined;
      bar.play.show();
      return;
    }

    // Play / pause, or what is being got ready. Its tooltip is what is being read.
    const busy = s.loading || s.waiting;
    bar.play.text = s.loading ? `$(loading~spin) ${s.status}` : busy ? '$(loading~spin) Starting' : s.playing ? '$(debug-pause) Pause' : '$(play) Listen';
    const tip = new vscode.MarkdownString(undefined, true);
    if (s.reading && s.status) tip.appendMarkdown(`$(unmute) ${escape(s.status)}\n\n`);
    else if (!s.reading) tip.appendMarkdown(`${escape(s.status)}\n\n`);
    if (s.detail) tip.appendMarkdown(`_${escape(s.detail)}_\n\n`);
    tip.appendMarkdown(`Click to ${s.playing ? 'pause' : s.reading ? 'resume' : 'listen'} · in the page: Space, ← →, Esc`);
    bar.play.tooltip = tip;
    bar.play.backgroundColor = s.playing ? new vscode.ThemeColor('statusBarItem.prominentBackground') : undefined;

    bar.page.text = s.page ? `Page ${s.page.replace(' / ', ' of ')}` : '';
    bar.page.tooltip = 'Go to page…';
    bar.scope.text = `$(list-flat) ${s.scope.name}`;
    bar.scope.tooltip = `Reading a ${s.scope.unit} at a time (← → move by ${s.scope.unit}). Click to change.`;
    bar.voice.text = `$(unmute) ${s.voice}`;
    bar.voice.tooltip = 'Voice: click to change';
    bar.speed.text = `${s.speed}×`;
    bar.speed.tooltip = 'Speed: click to change';
    bar.lang.text = `$(globe) ${s.language}`;
    const local = localModel();
    bar.lang.tooltip = say(`Reading in ${s.language}, translated by Claude. Click to change.`);
    bar.claude.text = say(s.claude.state === 'busy' ? `$(loading~spin) ${s.claude.text}` : `$(sparkle) ${s.claude.text}`);
    bar.claude.tooltip = say(s.claude.title);
    bar.claude.backgroundColor = s.claude.state === 'problem' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    if (local && (localState === 'offline' || localState === 'missing')) { // the page's own reason would be wrong
      bar.claude.text = localState === 'offline' ? "$(warning) Ollama isn't running" : `$(warning) ${local.label} not downloaded`;
      bar.claude.tooltip = localState === 'offline' ? 'Start Ollama, or click to choose another AI.' : 'Click to download it, or to choose another AI.';
      bar.claude.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    }
    if (cfg().get('ai') === 'off') {
      bar.claude.text = '$(circle-slash) AI off';
      bar.claude.tooltip = 'Reading the text exactly as written. Click to choose an AI.';
      bar.claude.backgroundColor = undefined;
    }

    bar.play.show();
    if (s.page) bar.page.show();
    if (!s.loading) { bar.scope.show(); bar.voice.show(); bar.speed.show(); }
    if (s.lang) bar.lang.show();
    bar.claude.show();
  };

  const editor = new ReaderEditor(context, claude, { onChange: show, askKey: () => void setKey(), log: (line) => output.appendLine(line), say });

  // ── The AI chosen: readers start again on a change; a local model is watched ─

  let watch: NodeJS.Timeout | undefined;
  /** Check the local model can answer, and when it comes back, have the readers use it. */
  const checkLocal = async () => {
    const m = localModel();
    if (!m) { localState = null; return; }
    const before = localState;
    let now: typeof localState = 'offline';
    if (await ollama.version() !== null) {
      try { now = await ollama.has(m.tag) ? 'ok' : 'missing'; } catch { now = 'offline'; }
    }
    if (localModel()?.tag !== m.tag) return; // changed meanwhile
    localState = now;
    if (now === 'ok' && before !== null && before !== 'ok') {
      editor.keyChanged();
      void claude.warmLocal();
    }
    if (now !== before) show(editor.active);
  };
  const followAi = () => {
    clearInterval(watch);
    localState = null;
    const m = localModel();
    if (m) {
      void checkLocal().then(() => { if (localState === 'ok') void claude.warmLocal(); });
      watch = setInterval(() => void checkLocal(), 10_000);
    }
  };
  followAi();
  let aiTimer: NodeJS.Timeout | undefined;

  // ── Commands ───────────────────────────────────────────────────────────────

  /** Run `fn` on the reader in the active tab, if there is one. */
  const onActive = (fn: (r: NonNullable<ReaderEditor['active']>) => unknown) => () => {
    const r = editor.active;
    if (r) return fn(r);
    vscode.window.showInformationMessage('Open a PDF to use the reader.');
  };

  /** Choose from one of the reader's menus with the editor's own picker. */
  const pick = (kind: MenuKind, title: string) => onActive(async (r) => {
    const choices = await r.choices(kind);
    if (!choices.length) return;
    type Item = vscode.QuickPickItem & { index?: number };
    const items: Item[] = [];
    let group = '';
    choices.forEach((c: Choice, index) => {
      if (c.group && c.group !== group) items.push({ label: (group = c.group), kind: vscode.QuickPickItemKind.Separator });
      items.push({ label: `${c.checked ? '$(check)' : '$(blank)'} ${c.label}`, description: c.tags, detail: c.about || undefined, index });
    });
    const qp = vscode.window.createQuickPick<Item>();
    qp.title = title;
    qp.items = items;
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    const current = items.find((it) => it.index !== undefined && choices[it.index].checked);
    if (current) qp.activeItems = [current];
    qp.onDidAccept(() => {
      const chosen = qp.selectedItems[0];
      if (chosen?.index !== undefined) r.control('choose', kind, chosen.index);
      qp.hide();
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();
  });

  /** Ask for an Anthropic key. → whether one was saved */
  async function setKey(): Promise<boolean> {
    const key = await vscode.window.showInputBox({
      title: 'Connect Claude',
      prompt: 'Claude reads formulas and notation properly, translates, and explains paragraphs. Your Anthropic API key is kept in the editor’s secret storage.',
      placeHolder: 'sk-ant-…',
      password: true,
      ignoreFocusOut: true,
    });
    if (!key?.trim()) return false;
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Checking the key…' }, () => claude.setKey(key.trim()));
    } catch (e) {
      vscode.window.showErrorMessage(e instanceof ApiError ? e.message : `Could not check the key: ${e}`);
      return false;
    }
    if (cfg().get('ai') === 'off') await cfg().update('ai', 'claude', vscode.ConfigurationTarget.Global); // (that reloads the readers)
    else editor.keyChanged();
    vscode.window.setStatusBarMessage('$(sparkle) Claude is connected.', 4000);
    return true;
  }

  const menu = registerAiMenu({
    ollama,
    setKey,
    hasKey: async () => !!((await secrets.get(KEY_SECRET)) || process.env.ANTHROPIC_API_KEY),
    log: (line) => output.appendLine(`[ai] ${line}`),
  });

  context.subscriptions.push(
    output, ...Object.values(bar),
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, editor, {
      webviewOptions: { retainContextWhenHidden: true }, // keep reading while the tab is in the background
      supportsMultipleEditorsPerDocument: true,
    }),

    vscode.commands.registerCommand('reader.open', async (uri?: vscode.Uri) => {
      // From the explorer's menu, the file clicked on; from the command palette, one to choose.
      const target = uri ?? (await vscode.window.showOpenDialog({ filters: { PDF: ['pdf'] }, canSelectMany: false }))?.[0];
      if (target) await vscode.commands.executeCommand('vscode.openWith', target, VIEW_TYPE);
    }),
    vscode.commands.registerCommand('reader.toggle', onActive((r) => r.control('toggle'))),
    vscode.commands.registerCommand('reader.play', onActive((r) => r.control('toggle'))),
    vscode.commands.registerCommand('reader.pause', onActive((r) => r.control('toggle'))),
    vscode.commands.registerCommand('reader.stop', onActive((r) => r.control('stop'))),
    vscode.commands.registerCommand('reader.previous', onActive((r) => r.control('skip', -1))),
    vscode.commands.registerCommand('reader.next', onActive((r) => r.control('skip', 1))),
    vscode.commands.registerCommand('reader.readBy', pick('scope', 'Read at a time')),
    vscode.commands.registerCommand('reader.voice', pick('voice', 'Voice')),
    vscode.commands.registerCommand('reader.speed', pick('speed', 'Speed')),
    vscode.commands.registerCommand('reader.language', pick('lang', 'Read in')),
    vscode.commands.registerCommand('reader.captions', onActive((r) => r.control('captions'))),
    vscode.commands.registerCommand('reader.chooseAi', () => menu.choose()),
    vscode.commands.registerCommand('reader.claude', () => menu.choose()), // its old name
    vscode.commands.registerCommand('reader.colours', onActive((r) => r.control('colours'))),
    vscode.commands.registerCommand('reader.goToPage', onActive(async (r) => {
      const pages = r.state?.pages ?? 0;
      if (!pages) return;
      const here = r.state?.at?.page ?? 1;
      const value = await vscode.window.showInputBox({
        title: 'Go to page', prompt: `A page from 1 to ${pages}`, value: String(here), valueSelection: [0, String(here).length],
        validateInput: (v) => (/^\d+$/.test(v.trim()) && +v >= 1 && +v <= pages ? null : `Type a page number from 1 to ${pages}.`),
      });
      if (value) r.control('goTo', Number(value), 0);
    })),
    vscode.commands.registerCommand('reader.pageColor', async () => {
      const options: { value: Paper; label: string; detail: string }[] = [
        { value: 'auto', label: 'Auto', detail: 'White paper in light themes, dimmed in dark ones' },
        { value: 'white', label: 'White', detail: 'The PDF as it is' },
        { value: 'dimmed', label: 'Dimmed', detail: 'White turned down, gentler beside a dark editor' },
        { value: 'sepia', label: 'Sepia', detail: 'Warm paper' },
        { value: 'night', label: 'Night', detail: 'Light text on dark pages' },
      ];
      const current = paperSetting();
      const chosen = await vscode.window.showQuickPick(
        options.map((o) => ({ ...o, label: `${o.value === current ? '$(check)' : '$(blank)'} ${o.label}` })),
        { title: 'Page colour', placeHolder: 'How the pages look' },
      );
      if (chosen) await vscode.workspace.getConfiguration('reader').update('pageColor', chosen.value, vscode.ConfigurationTarget.Global);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('reader.pageColor')) editor.paperChanged(); }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!['reader.ai', 'reader.localModel', 'reader.ollamaHost'].some((k) => e.affectsConfiguration(k))) return;
      clearTimeout(aiTimer); // the menu can change two settings at once: start the readers again once
      aiTimer = setTimeout(() => {
        claude.engineChanged(); // nothing more from the AI chosen before
        followAi();
        void editor.aiChanged(cfg().get('ai') !== 'off');
      }, 300);
    }),
    { dispose: () => { clearInterval(watch); clearTimeout(aiTimer); } },
    vscode.commands.registerCommand('reader.zoomIn', onActive((r) => r.control('zoom', 1.12))),
    vscode.commands.registerCommand('reader.zoomOut', onActive((r) => r.control('zoom', 1 / 1.12))),
    vscode.commands.registerCommand('reader.setApiKey', setKey),
    vscode.commands.registerCommand('reader.clearApiKey', async () => {
      await secrets.delete(KEY_SECRET);
      editor.keyChanged();
      vscode.window.setStatusBarMessage('Anthropic API key removed from Reader.', 4000);
    }),
  );
}

const escape = (text: string) => text.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');

export function deactivate() {}

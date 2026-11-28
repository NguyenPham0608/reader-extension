// The AI menu: Claude, a free model on this computer (downloaded from here), or none.
import * as vscode from 'vscode';
import * as os from 'node:os';
import { Ollama, installedName } from './ollama';
import { LocalModel, MODELS, detailLine, modelFor, progressText } from './models';

export type AiChoice = 'claude' | 'local' | 'off';

const INSTALL_URL = 'https://ollama.com/download';
const INSTALL_TEXT = 'Local models run in Ollama, a free app. Install it, start it, and the download carries on by itself.';
const WAIT_FOR = 15 * 60e3;
const POLL = 2000;

const cfg = () => vscode.workspace.getConfiguration('reader');
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

export interface AiMenuDeps {
  ollama: Ollama;
  /** Ask for an Anthropic key. → whether one was saved */
  setKey: () => Promise<boolean>;
  hasKey: () => Promise<boolean>;
  log: (line: string) => void;
}

type Item = vscode.QuickPickItem & { action: 'claude' | 'off' | 'model'; model?: LocalModel };

const DOWNLOAD: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('cloud-download'), tooltip: 'Download' };
const DELETE: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: 'Delete from this computer' };

export function registerAiMenu(deps: AiMenuDeps) {
  const { ollama } = deps;
  let current: { tag: string; pct: number } | null = null; // the download under way: one at a time

  async function setAi(ai: AiChoice, model?: string) {
    // The model first: the change of `reader.ai` is what reloads the readers.
    if (model && cfg().get('localModel') !== model) await cfg().update('localModel', model, vscode.ConfigurationTarget.Global);
    if (cfg().get('ai') !== ai) await cfg().update('ai', ai, vscode.ConfigurationTarget.Global);
  }

  /** Ask for Ollama to be installed, and wait until it answers. → whether it does */
  async function waitForOllama(): Promise<boolean> {
    const stop = new AbortController();
    void vscode.window.showInformationMessage(INSTALL_TEXT, 'Install Ollama', 'Cancel').then((choice) => {
      if (choice === 'Install Ollama') void vscode.env.openExternal(vscode.Uri.parse(INSTALL_URL));
      else if (choice === 'Cancel') stop.abort();
    });
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Waiting for Ollama…', cancellable: true }, async (_, token) => {
      token.onCancellationRequested(() => stop.abort());
      const until = Date.now() + WAIT_FOR;
      while (Date.now() < until && !stop.signal.aborted) {
        if (await ollama.version() !== null) return true;
        await sleep(POLL, stop.signal);
      }
      return false;
    });
  }

  async function download(m: LocalModel): Promise<void> {
    if (current) {
      void vscode.window.showInformationMessage(`${modelFor(current.tag).label} is still downloading.`);
      return;
    }
    const mine = current = { tag: m.tag, pct: 0 };
    let failure: unknown = null;
    try {
      if (await ollama.version() === null && !await waitForOllama()) return;
      const finished = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '', cancellable: true }, async (progress, token) => {
        const ctl = new AbortController();
        token.onCancellationRequested(() => ctl.abort());
        const layers = new Map<string, { completed: number; total: number }>(); // Ollama reports each part of the model on its own
        let shown = 0;
        progress.report({ message: progressText(m.label, {}) });
        try {
          await ollama.pull(m.tag, (p: any) => {
            if (!p.total || !p.digest) return;
            layers.set(p.digest, { completed: p.completed ?? 0, total: p.total });
            let completed = 0, total = 0;
            for (const l of layers.values()) { completed += l.completed; total += l.total; }
            const pct = Math.floor((100 * completed) / total);
            mine.pct = pct;
            progress.report({ increment: Math.max(0, pct - shown), message: progressText(m.label, { completed, total }) });
            shown = Math.max(shown, pct);
          }, ctl.signal);
        } catch (e) {
          if (ctl.signal.aborted) return false; // cancelled: Ollama keeps what it has and resumes next time
          throw e;
        }
        return true;
      });
      if (!finished) return;
    } catch (e) {
      failure = e;
    } finally {
      current = null;
    }
    if (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      deps.log(`could not download ${m.tag}: ${message}`);
      if (await vscode.window.showErrorMessage(`Could not download ${m.label}: ${message}`, 'Try again') === 'Try again') return download(m);
      return;
    }
    deps.log(`downloaded ${m.tag}`);
    if (await vscode.window.showInformationMessage(`${m.label} is ready.`, 'Use it') === 'Use it') await setAi('local', m.tag);
  }

  /** Delete `m`, downloaded as `name`. */
  async function remove(m: LocalModel, name: string) {
    const ok = await vscode.window.showWarningMessage(`Delete ${m.label} from Ollama? It frees ${m.sizeGB.toFixed(1)} GB.`, { modal: true }, 'Delete');
    if (ok !== 'Delete') return;
    try {
      await ollama.remove(name);
    } catch (e) {
      void vscode.window.showErrorMessage(`Could not delete ${m.label}: ${e instanceof Error ? e.message : e}`);
      return;
    }
    if (cfg().get('ai') === 'local' && cfg().get('localModel') === name) {
      await setAi('off'); // not Claude: that would start billing someone who chose a free model
      void vscode.window.showInformationMessage(`${m.label} was deleted, so the AI is off. Choose another from the AI menu.`);
    }
  }

  async function choose(): Promise<void> {
    const qp = vscode.window.createQuickPick<Item>();
    qp.title = 'Choose the AI for the reader';
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.busy = true;
    const ai = cfg().get<AiChoice>('ai') || 'claude';
    const chosenModel = cfg().get<string>('localModel');
    const memGB = os.totalmem() / 1e9;
    const mark = (on: boolean, label: string) => `${on ? '$(check)' : '$(blank)'} ${label}`;

    /** The name `tag` is downloaded under, if it is. */
    const installedAs = (tag: string) => (installed ? installedName(installed, tag) : null);
    let loaded = false; // until the downloaded models are known, a click could download one again
    const build = () => {
      const items: Item[] = [
        { action: 'claude', label: mark(ai === 'claude', 'Claude'), description: 'uses your Anthropic API key' },
        { action: 'off', label: 'Free, on this computer', kind: vscode.QuickPickItemKind.Separator } as Item,
      ];
      for (const m of MODELS) {
        const ready = !!installedAs(m.tag);
        const downloading = current?.tag === m.tag;
        items.push({
          action: 'model', model: m,
          label: mark(ai === 'local' && !!chosenModel && modelFor(chosenModel).label === m.label, `Local · ${m.label}`),
          description: downloading ? `downloading ${current!.pct}%` : ready ? 'ready' : m.about,
          detail: detailLine(m, memGB),
          buttons: downloading ? [] : ready ? [DELETE] : [DOWNLOAD],
        });
      }
      items.push({ action: 'off', label: '', kind: vscode.QuickPickItemKind.Separator } as Item);
      items.push({ action: 'off', label: mark(ai === 'off', 'Off'), description: 'read the text exactly as written' });
      return items;
    };

    let installed: string[] | null = null;
    qp.items = build();
    qp.onDidTriggerItemButton(({ item, button }) => {
      if (!loaded) return;
      qp.hide();
      if (!item.model) return;
      if (button === DOWNLOAD) void download(item.model);
      else if (button === DELETE) void remove(item.model, installedAs(item.model.tag) || item.model.tag);
    });
    qp.onDidAccept(async () => {
      if (!loaded) return;
      const item = qp.selectedItems[0];
      qp.hide();
      if (!item) return;
      if (item.action === 'off') return setAi('off');
      if (item.action === 'claude') {
        if (!await deps.hasKey() && !await deps.setKey()) return;
        return setAi('claude');
      }
      const m = item.model!;
      const name = installedAs(m.tag);
      return name ? setAi('local', name) : download(m);
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();

    if (await ollama.version() === null) {
      qp.placeholder = 'Ollama isn’t running: ⬇ helps you install it';
    } else {
      try { installed = await ollama.tags(); } catch { installed = null; }
    }
    qp.items = build();
    const active = qp.items.find((it) => it.label.startsWith('$(check)'));
    if (active) qp.activeItems = [active];
    qp.busy = false;
    loaded = true;
  }

  return { choose, download };
}

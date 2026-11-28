// The local models the AI menu offers, and how it describes them.

export interface LocalModel {
  /** Ollama's name for it. */
  tag: string;
  label: string;
  sizeGB: number;
  /** The memory it runs well with (with its 16k-token context). */
  memoryGB: number;
  /** Whether Ollama accepts `think` for it (it rejects it for models that don't think). */
  thinks: boolean;
  about: string;
}

export const MODELS: LocalModel[] = [
  { tag: 'qwen3.5:4b', label: 'Qwen3.5 4B', sizeGB: 3.3, memoryGB: 8, thinks: true, about: 'small and quick' },
  { tag: 'qwen3.5:9b', label: 'Qwen3.5 9B', sizeGB: 6.6, memoryGB: 16, thinks: true, about: 'a good balance' },
  { tag: 'gemma4:12b', label: 'Gemma 4 12B', sizeGB: 7.7, memoryGB: 16, thinks: true, about: 'best for translation' },
];

export const DEFAULT_MODEL = 'qwen3.5:9b';

/** A model from the list, or one set by hand (named by its tag). */
export function modelFor(tag: string): Pick<LocalModel, 'tag' | 'label' | 'thinks'> & Partial<LocalModel> {
  const known = MODELS.find((m) => m.tag === tag || `${m.tag}-mlx` === tag); // (its Apple-silicon build)
  return known ? { ...known, tag } : { tag, label: tag, thinks: false };
}

const gb = (bytes: number) => (bytes / 1e9).toFixed(1);

export function detailLine(m: LocalModel, totalMemGB: number): string {
  const line = `${m.sizeGB.toFixed(1)} GB download · best with ${m.memoryGB} GB memory`;
  return totalMemGB < m.memoryGB ? `${line} · may be slow on this computer` : line;
}

export function progressText(label: string, p: { completed?: number; total?: number }): string {
  if (!p.total) return `Downloading ${label}…`;
  const pct = Math.floor((100 * (p.completed ?? 0)) / p.total);
  return `Downloading ${label} — ${pct}% (${gb(p.completed ?? 0)} of ${gb(p.total)} GB)`;
}

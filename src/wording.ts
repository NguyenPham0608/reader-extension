// The page speaks of "Claude": with a local model chosen, the editor says the model's name instead.

// The page's words when it can't use the AI and knows no better reason (written for its own server).
const SERVE_PY = /Claude is off: start the reader with .uv run serve\.py.\.?/;

/**
 * `text` with "Claude" as `label` (unchanged when `label` is null). The page's serve.py sentence,
 * which it says whenever the AI can't be used, becomes `offText`: the editor knows the reason.
 * Ollama's own messages are left as they are ("…or choose Claude" means Claude).
 */
export function relabel(text: string, label: string | null, offText?: string | null): string {
  if (SERVE_PY.test(text)) return offText || text;
  if (!label || /\bOllama\b/.test(text)) return text;
  return text.replace(/\bClaude\b/g, label);
}

/** The page's saved settings (JSON) with the AI on or off, or undefined if they can't be read. */
export function seedAi(settingsJson: string | undefined, on: boolean): string | undefined {
  let settings: Record<string, unknown> = {};
  if (settingsJson !== undefined) {
    try {
      const parsed = JSON.parse(settingsJson);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      settings = parsed;
    } catch {
      return undefined;
    }
  }
  return JSON.stringify({ ...settings, ai: on });
}

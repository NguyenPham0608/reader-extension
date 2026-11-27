// The prompts serve.py sends Claude, copied from it by scripts/sync-web.mjs.
import data from './prompts.json';

export const P = data as {
  SYSTEM: string; UNDERSTAND: string; NARRATE: string; TRANSLATE: string; GLOSSARY: string; IN_LANGUAGE: string;
  LAYOUT: string; EXPLAIN: string; ASK: string; FOLLOW_UP: string;
  ENGLISH: Record<'words' | 'acronyms' | 'none', string>;
  PROMPT_VERSION: string; TRANSLATE_VERSION: string; KINDS: string[];
};

/** Python's `str.format` for named fields: `{name}` takes the value, `{{` and `}}` are braces. */
export function format(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{\{|\}\}|\{(\w+)\}/g, (m, name: string | undefined) => {
    if (m === '{{') return '{';
    if (m === '}}') return '}';
    if (!(name! in values)) throw new Error(`No value for {${name}} in a prompt`);
    return String(values[name!]);
  });
}

// Copy the Reader web app into media/web, and take the prompts from its serve.py into
// src/prompts.json, so the extension runs the same page and asks Claude the same things.
//
//   npm run sync-web                      # from ../Reader
//   READER_SRC=/path/to/Reader npm run sync-web
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = resolve(process.env.READER_SRC || join(root, '..', 'Reader'));
const out = join(root, 'media', 'web');

if (!existsSync(join(src, 'app.js')) || !existsSync(join(src, 'serve.py'))) {
  console.error(`No Reader web app at ${src}. Set READER_SRC to its folder.`);
  process.exit(1);
}

// The page and what it loads. Left out: serve.py (replaced by the extension), the service worker
// that makes a plain web host cross-origin isolated (a webview has its own), tests and caches.
const FILES = [
  'index.html', 'style.css', 'app.js', 'ai.js', 'cache.js', 'neural.js', 'speakable.js', 'voices.js',
  'textlayout.js', 'vieneu-turbo-lib.js', 'vieneu-turbo-worker.js',
];
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of FILES) if (existsSync(join(src, f))) cpSync(join(src, f), join(out, f));
cpSync(join(src, 'vendor'), join(out, 'vendor'), { recursive: true });
console.log(`Copied the web app from ${src}`);

// The prompts, exactly as serve.py has them (Python format strings: {name} fields, {{ and }} braces).
const dump = `
import importlib.util, json, sys
path = sys.argv[1]
sys.argv = [path]  # serve.py reads a port from its arguments
spec = importlib.util.spec_from_file_location("serve", path)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
names = ["SYSTEM", "UNDERSTAND", "NARRATE", "TRANSLATE", "ENGLISH", "GLOSSARY", "IN_LANGUAGE", "LAYOUT", "EXPLAIN", "ASK", "FOLLOW_UP", "PROMPT_VERSION", "TRANSLATE_VERSION"]
data = {n: getattr(m, n) for n in names}
data["KINDS"] = sorted(m.Claude.KINDS)
print(json.dumps(data, ensure_ascii=False, indent=1))
`;
try {
  const json = execFileSync('python3', ['-I', '-c', dump, join(src, 'serve.py')], { encoding: 'utf8', cwd: root, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  writeFileSync(join(root, 'src', 'prompts.json'), json);
  console.log('Took the prompts from serve.py');
} catch (e) {
  console.warn(`Could not read the prompts from serve.py (${e.message.split('\n')[0]}); src/prompts.json is unchanged.`);
}

// The Reader page, as a webview shows it: its own index.html with four changes. A <base> makes
// its relative URLs (app.js, vendor/...) load from the extension; a Content-Security-Policy says
// what it may load; bridge.js runs first, to connect the page to the editor; and embed.css, last,
// trades the website's controls and colours for the editor's. The page's inline scripts are left
// out: one registers the service worker a plain web host needs for threads (a webview has its
// own service worker), the other warns about opening it as a file.

export interface PageOptions {
  /** The web app's folder as the webview reaches it, ending in '/'. */
  base: string;
  /** bridge.js as the webview reaches it. */
  bridge: string;
  /** embed.css as the webview reaches it. */
  styles: string;
  /** webview.cspSource */
  cspSource: string;
  /** The reader's settings as the extension keeps them (JSON), for the page to start from. */
  settings?: string;
}

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function buildPage(indexHtml: string, { base, bridge, styles, cspSource, settings }: PageOptions): string {
  const csp = [
    "default-src 'none'",
    `script-src ${cspSource} 'wasm-unsafe-eval' blob:`, // the voices and pdf.js run WebAssembly
    `worker-src ${cspSource} blob:`,
    `style-src ${cspSource} 'unsafe-inline'`,
    `img-src ${cspSource} data: blob:`,
    `font-src ${cspSource} data:`,
    `media-src ${cspSource} data: blob:`,
    `connect-src ${cspSource} https: data: blob:`, // the voice models download from Hugging Face
  ].join('; ');
  const head = [
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    `<base href="${base}">`,
    ...(settings ? [`<meta name="reader-settings" content="${attr(settings)}">`] : []),
    // VS Code gives a webview's body some padding of its own.
    '<style>html, body { padding: 0; }</style>',
    `<script src="${bridge}"></script>`,
  ].join('\n');
  const page = indexHtml.replace(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>\s*/gi, '');
  if (!/<meta charset[^>]*>/i.test(page) || !/<\/head>/i.test(page)) throw new Error('The Reader page has no <meta charset> or </head> to put the webview setup at.');
  return page
    .replace(/<meta charset[^>]*>/i, (m) => `${m}\n${head}`)
    // After the page's own styles, so that the editor's look wins where they differ.
    .replace(/<\/head>/i, `<link rel="stylesheet" href="${styles}">\n</head>`);
}

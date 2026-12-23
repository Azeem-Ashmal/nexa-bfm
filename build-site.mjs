// Assembles site/ for GitHub Pages: only what the browser needs, laid out as server.mjs serves it.
// The page, its stylesheet, the compiled engine and page script (no source maps), and the sample businesses.
// Source, tests, out/ (reports, audit), HANDOVER.md and the command-line tools stay out.
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const site = join(root, 'site');
const noMaps = (src) => !src.endsWith('.map');

await rm(site, { recursive: true, force: true });
await mkdir(join(site, 'web'), { recursive: true });
await cp(join(root, 'web', 'index.html'), join(site, 'index.html'));
await cp(join(root, 'web', 'app.css'), join(site, 'web', 'app.css'));
await cp(join(root, 'web', 'polish.css'), join(site, 'web', 'polish.css'));
await cp(join(root, 'web', 'next-ui.css'), join(site, 'web', 'next-ui.css')); // the draft design's styles, requested only with ?ui=new
await cp(join(root, 'web', 'looks.css'), join(site, 'web', 'looks.css')); // the Bright and Glass looks, requested only once one is shown
await cp(join(root, 'web', 'ask.css'), join(site, 'web', 'ask.css')); // the New design, requested only once it is shown
await cp(join(root, 'web', 'fonts'), join(site, 'web', 'fonts'), { recursive: true }); // their font and its licence
for (const d of ['web', 'engine']) await cp(join(root, 'dist', d), join(site, 'dist', d), { recursive: true, filter: noMaps });
await cp(join(root, 'data'), join(site, 'data'), { recursive: true, filter: (src) => !/\.(csv|txt)$/.test(src) });
// Start fetching the page's modules and its first data file straight away, instead of discovering them one import at a time.
const modules = (await readdir(join(site, 'dist'), { recursive: true })).filter((f) => f.endsWith('.js') && !f.endsWith('worker.js')).sort().map((f) => `dist/${f.replaceAll('\\', '/')}`);
const hints = [`<link rel="modulepreload" href="dist/web/app.js">`, ...modules.filter((m) => m !== 'dist/web/app.js').map((m) => `<link rel="modulepreload" href="${m}">`), `<link rel="preload" href="data/index.json" as="fetch" crossorigin>`].map((h) => `  ${h}\n`).join('');
const html = await readFile(join(site, 'index.html'), 'utf8');
await writeFile(join(site, 'index.html'), html.replace('</head>', `${hints}</head>`));
// analyses worked out ahead of time (npm run precompute), so the sample businesses open without calculating
await cp(join(root, 'out', 'precomputed'), join(site, 'precomputed'), { recursive: true }).catch(() => console.log('no out/precomputed: the page will calculate the sample businesses itself'));
await writeFile(join(site, '.nojekyll'), ''); // serve files as they are, no Jekyll processing

const count = async (dir) => (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).length;
console.log(`wrote site/ — ${await count(site)} files`);

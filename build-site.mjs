// Assembles site/ for GitHub Pages: only what the browser needs, laid out as server.mjs serves it.
// The page, its stylesheet, the compiled engine and page script (no source maps), and the sample businesses.
// Source, tests, out/ (reports, audit), HANDOVER.md and the command-line tools stay out.
import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const site = join(root, 'site');
const noMaps = (src) => !src.endsWith('.map');

await rm(site, { recursive: true, force: true });
await mkdir(join(site, 'web'), { recursive: true });
await cp(join(root, 'web', 'index.html'), join(site, 'index.html'));
await cp(join(root, 'web', 'app.css'), join(site, 'web', 'app.css'));
for (const d of ['web', 'engine']) await cp(join(root, 'dist', d), join(site, 'dist', d), { recursive: true, filter: noMaps });
await cp(join(root, 'data'), join(site, 'data'), { recursive: true, filter: (src) => !/\.(csv|txt)$/.test(src) });
await writeFile(join(site, '.nojekyll'), ''); // serve files as they are, no Jekyll processing

const count = async (dir) => (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).length;
console.log(`wrote site/ — ${await count(site)} files`);

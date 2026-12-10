// Tiny static server for the prototype: web/ for the page, dist/ for the compiled engine, data/ for the sample businesses.
// With --site it serves the built site/ folder under /nexa-bfm/, the way GitHub Pages serves a project site,
// so a path that only works at the domain root shows up here before it is pushed.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const asSite = process.argv.includes('--site');
const port = Number(process.env.PORT ?? (asSite ? 5181 : 5180));
const prefix = '/nexa-bfm';
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

const resolve = (path) => {
  if (asSite) {
    if (path === '/' || path === prefix) return { redirect: `${prefix}/` };
    if (!path.startsWith(`${prefix}/`)) return null;
    const rest = path.slice(prefix.length);
    const file = normalize(join(root, 'site', rest === '/' ? '/index.html' : rest));
    return file.startsWith(join(root, 'site')) ? { file } : null;
  }
  const file = normalize(join(root, path === '/' ? '/web/index.html' : path));
  return ['web', 'dist', 'data'].some((d) => file.startsWith(join(root, d))) ? { file } : null;
};

createServer(async (req, res) => {
  const found = resolve(decodeURIComponent((req.url ?? '/').split('?')[0]));
  if (found?.redirect) { res.writeHead(302, { location: found.redirect }).end(); return; }
  if (!found) { res.writeHead(404).end('Not found'); return; }
  try {
    const body = await readFile(found.file);
    res.writeHead(200, { 'content-type': types[extname(found.file)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
}).listen(port, () => console.log(`BFM prototype on http://localhost:${port}${asSite ? `${prefix}/ (built site, as GitHub Pages serves it)` : ''}`));

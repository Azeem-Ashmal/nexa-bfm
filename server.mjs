// Static server for the prototype: web/ for the page, dist/ for the compiled engine, data/ for the sample businesses.
// With --site it serves the built site/ folder under /nexa-bfm/, the way GitHub Pages serves a project site,
// so a path that only works at the domain root shows up here before it is pushed.
//
// Encrypted by default (HTTPS, TLS 1.2+). Certificate, in order of preference:
//   TLS_CERT and TLS_KEY   paths to a real certificate and key (PEM)
//   otherwise              a self-signed localhost certificate, made once with openssl into .certs/ (git-ignored)
// Pass --http (or HTTP_ONLY=1) only to fall back to plain HTTP, e.g. behind a TLS-terminating proxy.
// Also: security headers (HSTS, CSP, nosniff, frame and referrer policy), GET/HEAD only,
// ETag + 304, brotli/gzip for text, and a bind to localhost unless HOST says otherwise.
import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const root = dirname(fileURLToPath(import.meta.url));
const asSite = process.argv.includes('--site');
const plain = process.argv.includes('--http') || process.env.HTTP_ONLY === '1';
const host = process.env.HOST ?? 'localhost';
const port = Number(process.env.PORT ?? (asSite ? 5181 : 5180));
const prefix = '/nexa-bfm';
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

const resolve = (path) => {
  if (asSite) {
    if (path === '/' || path === prefix) return { redirect: `${prefix}/` };
    if (!path.startsWith(`${prefix}/`)) return null;
    const rest = path.slice(prefix.length);
    const file = normalize(join(root, 'site', rest === '/' ? '/index.html' : rest));
    return file.startsWith(join(root, 'site') + sep) ? { file } : null;
  }
  const file = normalize(join(root, path === '/' ? '/web/index.html' : path));
  return ['web', 'dist', 'data'].some((d) => file.startsWith(join(root, d) + sep)) ? { file } : null;
};

const tls = () => {
  if (process.env.TLS_CERT && process.env.TLS_KEY) return { cert: readFileSync(process.env.TLS_CERT), key: readFileSync(process.env.TLS_KEY) };
  const dir = join(root, '.certs'), cert = join(dir, 'localhost.crt'), key = join(dir, 'localhost.key');
  if (!existsSync(cert) || !existsSync(key)) {
    mkdirSync(dir, { recursive: true });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '365', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    console.log('made a self-signed certificate for localhost in .certs/ (your browser will ask you to trust it once)');
  }
  return { cert: readFileSync(cert), key: readFileSync(key) };
};

const security = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  ...(plain ? {} : { 'strict-transport-security': 'max-age=31536000; includeSubDomains' }),
};
// compressed bodies are kept (keyed by content), so a file is compressed once, not on every request
const squeezed = new Map();
const squeeze = (how, etag, raw) => {
  const k = `${how}${etag}`;
  let b = squeezed.get(k);
  if (!b) {
    b = how === 'br' ? brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }) : gzipSync(raw);
    if (squeezed.size > 400) squeezed.clear();
    squeezed.set(k, b);
  }
  return b;
};
const compressible = new Set(['.html', '.js', '.css', '.json', '.svg']);

const handler = async (req, res) => {
  const send = (status, headers = {}, body) => { res.writeHead(status, { ...security, ...headers }); res.end(req.method === 'HEAD' ? undefined : body); };
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { allow: 'GET, HEAD' }, 'Method not allowed');
  let path;
  try { path = decodeURIComponent((req.url ?? '/').split('?')[0]); } catch { return send(400, {}, 'Bad request'); }
  if (path.includes('\0')) return send(400, {}, 'Bad request');
  const found = resolve(path);
  if (found?.redirect) return send(302, { location: found.redirect });
  if (!found) return send(404, {}, 'Not found');
  try {
    const raw = await readFile(found.file);
    const ext = extname(found.file);
    const etag = `"${createHash('sha256').update(raw).digest('base64url').slice(0, 22)}"`;
    const headers = { 'content-type': types[ext] ?? 'application/octet-stream', 'cache-control': 'no-cache', etag, vary: 'accept-encoding' };
    if (req.headers['if-none-match'] === etag) return send(304, headers);
    let body = raw;
    if (compressible.has(ext) && raw.length > 1024) {
      const accept = String(req.headers['accept-encoding'] ?? '');
      if (/\bbr\b/.test(accept)) { body = squeeze('br', etag, raw); headers['content-encoding'] = 'br'; }
      else if (/\bgzip\b/.test(accept)) { body = squeeze('gzip', etag, raw); headers['content-encoding'] = 'gzip'; }
    }
    headers['content-length'] = body.length;
    send(200, headers, body);
  } catch {
    send(404, {}, 'Not found');
  }
};

const server = plain ? createHttp(handler) : createHttps({ ...tls(), minVersion: 'TLSv1.2' }, handler);
const scheme = plain ? 'http' : 'https';
server.listen(port, host, () => console.log(`BFM prototype on ${scheme}://${host}:${port}${asSite ? `${prefix}/ (built site, as GitHub Pages serves it)` : ''}`));

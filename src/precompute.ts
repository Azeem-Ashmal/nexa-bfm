/**
 * Works out the analysis of each sample business once, when the site is built, so the page can show it
 * straight away instead of calculating it in the visitor's browser. The same code and the same options
 * the page uses, so the figures are exactly what the page would have worked out itself.
 * Writes out/precomputed/<id>.json (build-site.mjs copies it into the site).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Computer } from './web/compute.js';
import type { CustomerData } from './engine/types.js';

const DATA = process.argv[2] ?? 'data';
mkdirSync('out/precomputed', { recursive: true });
const index = JSON.parse(readFileSync(`${DATA}/index.json`, 'utf8')) as { id: string }[];
for (const { id } of index) {
  const data = JSON.parse(readFileSync(`${DATA}/${id}.json`, 'utf8')) as CustomerData;
  const r = new Computer().handle({ kind: 'load', key: id, data });
  writeFileSync(`out/precomputed/${id}.json`, JSON.stringify(r));
}
console.log(`wrote out/precomputed/ for ${index.length} businesses`);

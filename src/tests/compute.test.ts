/**
 * The calculator behind the page's background worker: a ready-made analysis behaves exactly like a live one,
 * a forgotten business is asked for again, and the faster median is the same number a full sort gives.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Computer, NEED_DATA, type LoadResult } from '../web/compute.js';
import { nthSmallest } from '../engine/stats.js';
import { Rng } from '../engine/rng.js';
import type { CustomerData } from '../engine/types.js';

const data = JSON.parse(readFileSync('data/workshop.json', 'utf8')) as CustomerData;

test('a ready-made analysis (sent as JSON, as the site does) gives the same screens as working it out live', () => {
  const live = new Computer();
  const first = live.handle({ kind: 'load', key: 'a', data }) as LoadResult;
  const ready = JSON.parse(JSON.stringify(first)) as LoadResult;
  const fromReady = new Computer();
  const second = fromReady.handle({ kind: 'load', key: 'a', data, ready }) as LoadResult;
  assert.deepEqual(JSON.parse(JSON.stringify(second.a)), JSON.parse(JSON.stringify(first.a)));
  // the loan screen needs the model, which a ready-made analysis does not carry: it is built when asked for, and agrees
  const ask = { kind: 'assess', loan: first.a.loanTemplate, bandK: first.a.bandK, debtCoverFloor: 1.25 } as const;
  assert.deepEqual(JSON.parse(JSON.stringify(fromReady.handle(ask))), JSON.parse(JSON.stringify(live.handle(ask))));
});

test('a business the calculator no longer holds is asked for again; a loan before any business is an error, not a crash', () => {
  const c = new Computer();
  assert.throws(() => c.handle({ kind: 'load', key: 'gone' }), new RegExp(NEED_DATA));
  assert.throws(() => c.handle({ kind: 'assess', loan: {} as never, bandK: 1, debtCoverFloor: 1.25 }), /No business is loaded/);
});

test('standing on a past date works out its own analysis and is remembered', () => {
  const c = new Computer();
  const now = c.handle({ kind: 'load', key: 'a', data }) as LoadResult;
  const past = c.handle({ kind: 'load', key: 'a', asOf: '2026-03-15' }) as LoadResult;
  assert.equal(past.asOf, '2026-03-15');
  assert.notEqual(past.a.audit.inputHash, now.a.audit.inputHash);
  const again = c.handle({ kind: 'load', key: 'a', asOf: '2026-03-15' }) as LoadResult;
  assert.equal(again.a, past.a, 'the second visit is the remembered analysis');
});

test('the quick median is the number a full sort would put in that place', () => {
  const rng = new Rng('median');
  for (const n of [1, 2, 3, 7, 100, 1501]) {
    const xs = Float64Array.from({ length: n }, () => Math.round(rng.normal() * 5) / 5); // many ties on purpose
    const sorted = Float64Array.from(xs).sort();
    for (const k of [0, Math.floor(n / 2), n - 1]) assert.equal(nthSmallest(Float64Array.from(xs), k), sorted[k]);
  }
});

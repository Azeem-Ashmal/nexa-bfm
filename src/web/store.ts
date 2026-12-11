/**
 * Where the businesses a person adds are kept: this browser's IndexedDB, on this device. Nothing is sent
 * anywhere. (If the browser refuses storage, e.g. a private window, businesses last until the tab closes.)
 */
import type { BusinessProfile } from '../engine/ingest.js';
import type { BureauFacility, StatementLine, StatementPeriod, VatReturn } from '../engine/types.js';

export type DocKind = 'statement' | 'vat' | 'bureau' | 'full';

export interface DocRecord {
  id: string;
  kind: DocKind;
  name: string;
  size: number;
  addedAt: string;
  notes: string[];
  /** Statement lines were labelled by rule rather than read from the file. */
  auto?: boolean;
  lines?: StatementLine[];
  periods?: StatementPeriod[];
  vat?: VatReturn[];
  bureau?: BureauFacility[];
}

export interface BusinessRecord {
  id: string;
  profile: BusinessProfile;
  documents: DocRecord[];
  createdAt: string;
  updatedAt: string;
}

const DB = 'nexa-bfm', STORE = 'businesses';
let dbp: Promise<IDBDatabase | null> | null = null;
const memory = new Map<string, BusinessRecord>();
export let persistent = true;

function open(): Promise<IDBDatabase | null> {
  dbp ??= new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') { persistent = false; resolve(null); return; }
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { persistent = false; resolve(null); };
    req.onblocked = () => { persistent = false; resolve(null); };
  });
  return dbp;
}

const run = <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> =>
  open().then((db) => new Promise<T>((resolve, reject) => {
    const req = f(db!.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));

export async function listBusinesses(): Promise<BusinessRecord[]> {
  const db = await open();
  const all = db ? await run<BusinessRecord[]>('readonly', (s) => s.getAll()) : [...memory.values()];
  return all.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
}

export async function getBusiness(id: string): Promise<BusinessRecord | null> {
  const db = await open();
  return db ? ((await run<BusinessRecord | undefined>('readonly', (s) => s.get(id))) ?? null) : memory.get(id) ?? null;
}

export async function saveBusiness(rec: BusinessRecord): Promise<void> {
  rec.updatedAt = new Date().toISOString();
  const db = await open();
  if (db) await run('readwrite', (s) => s.put(rec)); else memory.set(rec.id, rec);
}

export async function removeBusiness(id: string): Promise<void> {
  const db = await open();
  if (db) await run('readwrite', (s) => s.delete(id)); else memory.delete(id);
}

/** Ask the browser not to clear this storage under pressure. Harmless if refused. */
export async function keepStorage(): Promise<boolean> {
  try { return (await navigator.storage?.persist?.()) ?? false; } catch { return false; }
}

export const newId = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-3)}`;

import { assembleBusiness } from '../engine/ingest.js';
import type { CustomerData } from '../engine/types.js';

/** Join everything held for a business into the single object the engine reads. */
export function dataOf(rec: BusinessRecord): { data: CustomerData; notes: string[] } {
  return assembleBusiness(rec.id, rec.profile, rec.documents.map((d) => ({
    id: d.id, auto: d.auto, lines: d.lines, periods: d.periods, vat: d.vat, bureau: d.bureau,
  })));
}

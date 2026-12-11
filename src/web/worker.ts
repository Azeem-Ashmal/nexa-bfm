/** Background worker: runs the heavy calculations off the page so it never freezes. See compute.ts. */
import { Computer, type Request } from './compute.js';

const computer = new Computer();
const scope = self as unknown as { postMessage(m: unknown): void; onmessage: ((e: { data: { id: number; req: Request } }) => void) | null };

scope.onmessage = (e) => {
  const { id, req } = e.data;
  try {
    scope.postMessage({ id, ok: true, value: computer.handle(req) });
  } catch (err) {
    scope.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};

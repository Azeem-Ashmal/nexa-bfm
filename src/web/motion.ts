/**
 * The motion of the draft design (?ui=new only). Cards arrive in order as they come into view, chart lines draw themselves,
 * bars grow from their baseline. Everything is a short, soft ease, and none of it runs for people who ask for less motion.
 */
import { NEW_UI } from './next-ui.js';

const still = (): boolean => matchMedia('(prefers-reduced-motion: reduce)').matches;
const TARGETS = '#main > h2, #main > p.lead, #main > section, #main > .card, #main > details, #main .grid > .card, #main .g-row > *, #main .action';

let seen: IntersectionObserver | null = null;
const todo = new Map<Element, (batch: number) => void>();
function watch(el: Element, fn: (batch: number) => void): void {
  seen ??= new IntersectionObserver((entries) => {
    let k = 0;
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      seen!.unobserve(e.target);
      const f = todo.get(e.target);
      todo.delete(e.target);
      f?.(Math.min(k++, 9));
    }
  }, { rootMargin: '0px 0px -5% 0px' });
  todo.set(el, fn);
  seen.observe(el);
}

/** Cards wait just below their place and settle into it, one after another, when they come into view. */
export function stage(main: HTMLElement): void {
  if (!NEW_UI || still()) return;
  main.querySelectorAll<HTMLElement>(TARGETS).forEach((el) => {
    if (el.dataset.staged) return;
    el.dataset.staged = '1';
    el.classList.add('cascade');
    watch(el, (k) => {
      el.style.setProperty('--d', `${k * 60}ms`);
      el.classList.add('cascade-in');
      window.setTimeout(() => { el.classList.remove('cascade', 'cascade-in'); el.style.removeProperty('--d'); }, 1100 + k * 60);
    });
  });
}
// printing or finding text on the page must never meet a hidden card
addEventListener('beforeprint', () => document.querySelectorAll('.cascade').forEach((e) => e.classList.add('cascade-in')));

/** Prepare a freshly drawn chart: lines draw along their length, shaded bands fade in, bars grow from the baseline. */
export function drawIn(chart: HTMLElement): void {
  if (!NEW_UI || still() || chart.classList.contains('done')) return;
  const svg = chart.querySelector('svg');
  if (!svg) return;
  svg.querySelectorAll<SVGPathElement>(':scope > path[fill="none"]:not([stroke-dasharray])').forEach((p, i) => { p.setAttribute('pathLength', '1'); p.classList.add('ln'); p.style.setProperty('--i', String(i)); });
  svg.querySelectorAll<SVGPathElement>(':scope > path:not([fill="none"])').forEach((p) => p.classList.add('bd'));
  svg.querySelectorAll<SVGRectElement>(':scope > rect').forEach((r, i, all) => {
    r.classList.add('br');
    r.style.setProperty('--i', String(Math.min(i, 40)));
    r.style.transformOrigin = r.getAttribute('fill') === 'var(--concern)' ? 'top' : 'bottom';
    void all;
  });
  chart.classList.add('prime');
  if (chart.classList.contains('go')) return; // already on screen: the new drawing plays at once
  watch(chart, () => { chart.classList.add('go'); window.setTimeout(() => chart.classList.add('done'), 1900); });
}

/**
 * Looks: the same screens and figures in another style, chosen from the switch in the header.
 *
 *   classic: the page as it has always been (the default)
 *   bright:  light page, bold coloured figure tiles, a dark pill that slides between tabs
 *   glass:   dark teal page with frosted cards and soft light
 *   new:     another design rather than another style: the page built around the owner's questions (ask-ui.ts)
 *
 * The choice is remembered in this browser. A look can also be asked for in the address (?look=glass or #glass)
 * or by a <meta name="bfm-look"> on a copy of the page. The looks' stylesheet and fonts are requested only once
 * a look other than classic is shown, so the classic page loads nothing extra.
 * With a look on, a toast says what has just loaded, and an optional soft click plays on tab changes (off until turned on).
 */

export const LOOKS = ['bright', 'glass', 'new'] as const;
export type Look = (typeof LOOKS)[number];
const isLook = (x: unknown): x is Look => LOOKS.includes(x as Look);

let saved: string | null = null;
try { saved = localStorage.getItem('bfm.look'); } catch { /* ignore */ }
const asked = /[?&]look=([a-z]+)(?:&|$|#)/.exec(location.search)?.[1]
  ?? /^#([a-z]+)$/.exec(location.hash)?.[1]
  ?? document.querySelector<HTMLMetaElement>('meta[name=bfm-look]')?.content
  ?? saved;
/** The look the page opened with, or null for the classic page. */
export const LOOK: Look | null = isLook(asked) ? asked : null;
/** The look on screen now: the switch changes it without a reload. */
let current: Look | null = LOOK;

/** The New design is on: app.ts then draws the owner's screens with ask-ui.ts. */
export const askOn = (): boolean => current === 'new';
let changed: () => void = () => {};
/** Called when the switch moves to or from the New design, whose screens are different and not only styled differently. */
export const onDesignChange = (fn: () => void): void => { changed = fn; };

const sheets = new Map<string, Promise<void>>();
/** Fetch a look's stylesheet once; resolves when it has arrived (or failed, so the page is never held up). */
function loadSheet(l: Look): Promise<void> {
  const href = l === 'new' ? 'web/ask.css' : 'web/looks.css';
  if (!sheets.has(href)) sheets.set(href, new Promise((done) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.onload = link.onerror = () => done();
    document.head.append(link);
  }));
  return sheets.get(href)!;
}

/** The New design has its own mark, so the other looks' shared styles never reach it. */
function mark(l: Look | null): void {
  const d = document.documentElement.dataset;
  if (l && l !== 'new') d.look = l; else delete d.look;
  if (l === 'new') d.design = 'new'; else delete d.design;
}

/** start() waits for this, so a page that opens in a look never appears unstyled first. */
export const lookReady: Promise<void> = LOOK
  ? (mark(LOOK), loadSheet(LOOK))
  : Promise.resolve();

/** Keep the look when the address is rewritten (choosing another business). */
export const lookParam = (): string => (current ? `&look=${current}` : '');

// ---------- sound: two soft sine notes, made in the browser, no files
let ctx: AudioContext | null = null;
let soundOn = false;
try { soundOn = localStorage.getItem('bfm.sound') === 'on'; } catch { /* ignore */ }

function tone(freq: number, at: number, len: number, gain: number): void {
  if (!ctx) return;
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.type = 'sine';
  o.frequency.value = freq;
  const t = ctx.currentTime + at;
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, t + len);
  o.connect(g).connect(ctx.destination);
  o.start(t);
  o.stop(t + len + 0.02);
}
/** A short, quiet tick: tab changes. */
const tick = () => { if (soundOn) tone(1320, 0, 0.06, 0.035); };
/** Two rising notes: a business has finished loading. */
const chime = () => { if (soundOn) { tone(660, 0, 0.18, 0.04); tone(990, 0.07, 0.22, 0.03); } };

// ---------- toast: what has just loaded, at the bottom of the screen (only with a look on)
let toastEl: HTMLElement | null = null;
let toastTimer = 0;
function toast(text: string): void {
  if (!current || current === 'new') return;
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.className = 'look-toast';
    toastEl.setAttribute('role', 'status');
    document.body.append(toastEl);
  }
  toastEl.innerHTML = '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10.5l4 4L16 6"/></svg><span></span>';
  toastEl.querySelector('span')!.textContent = text;
  toastEl.classList.remove('on');
  void toastEl.offsetWidth;
  toastEl.classList.add('on');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl?.classList.remove('on'), 3200);
}

const greeting = (): string => {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
};

/** Show a look (or the classic page for null), keep the choice, and keep the address in step. */
async function show(l: Look | null, sw: HTMLElement): Promise<void> {
  if (l === current) return;
  const design = l === 'new' || current === 'new';
  current = l;
  try { if (l) localStorage.setItem('bfm.look', l); else localStorage.removeItem('bfm.look'); } catch { /* ignore */ }
  sw.querySelectorAll('button[data-l]').forEach((x) => x.setAttribute('aria-pressed', String((x as HTMLElement).dataset.l === (l ?? ''))));
  if (l) await loadSheet(l);
  const root = document.documentElement;
  root.classList.add('look-swap');
  window.setTimeout(() => {
    mark(l);
    if (design) changed();
    // the tab pill and the charts measure themselves, so let them measure again in the new type
    window.dispatchEvent(new Event('resize'));
    const q = new URLSearchParams(location.search);
    if (l) q.set('look', l); else q.delete('look');
    try { history.replaceState(null, '', `${q.toString() ? `?${q}` : location.pathname}`); } catch { /* ignore */ }
    requestAnimationFrame(() => root.classList.remove('look-swap'));
    tick();
  }, 160);
}

/** Put the switch in the header and start the small touches. */
export function startLook(): void {
  document.documentElement.style.setProperty('--greet', `"${greeting()}"`);

  const sw = document.createElement('div');
  sw.className = 'look-switch';
  sw.setAttribute('role', 'group');
  sw.setAttribute('aria-label', 'Look');
  const names: [string, Look | null][] = [['Classic', null], ['Bright', 'bright'], ['Glass', 'glass'], ['New', 'new']];
  sw.innerHTML = names.map(([name, l]) => `<button type="button" data-l="${l ?? ''}" aria-pressed="${l === current}">${name}</button>`).join('')
    + `<button type="button" class="ls-sound" aria-pressed="${soundOn}" aria-label="Soft sounds" title="Soft sounds on tab changes"><svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8h3l4-3.5v11l-4-3.5h-3z"/><path class="w" d="M13.5 7.5a3.5 3.5 0 010 5M15.5 5.5a6.3 6.3 0 010 9"/><path class="x" d="M13.5 8l4 4M17.5 8l-4 4"/></svg></button>`;
  const top = document.querySelector('.top');
  (top ?? document.body).append(sw);
  sw.querySelectorAll<HTMLButtonElement>('button[data-l]').forEach((b) => b.addEventListener('click', () => { void show((b.dataset.l || null) as Look | null, sw); }));

  const btn = sw.querySelector<HTMLButtonElement>('.ls-sound')!;
  btn.addEventListener('click', () => {
    soundOn = !soundOn;
    try { localStorage.setItem('bfm.sound', soundOn ? 'on' : 'off'); } catch { /* ignore */ }
    if (soundOn && !ctx) ctx = new AudioContext();
    btn.setAttribute('aria-pressed', String(soundOn));
    chime();
  });
  // a browser lets sound start only after a click, so the context is made on the first one
  document.addEventListener('pointerdown', () => { if (soundOn && !ctx) ctx = new AudioContext(); }, { once: true });

  document.querySelectorAll('.tabwrap button').forEach((b) => b.addEventListener('click', tick));

  // the toast follows the "figures to …" line in the header, which changes once a business has loaded
  const asof = document.getElementById('asof');
  if (asof) {
    let last = '';
    new MutationObserver(() => {
      const t = asof.textContent?.trim() ?? '';
      if (!t || t === last) return;
      last = t;
      const name = (document.getElementById('business') as HTMLSelectElement | null)?.selectedOptions[0]?.textContent ?? '';
      toast(`${name ? `${name} · ` : ''}${t.split('·').pop()!.trim()}`);
      chime();
    }).observe(asof, { childList: true, characterData: true, subtree: true });
  }
}

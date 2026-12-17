/**
 * Design previews, shown only when the address carries ?look=bright, ?look=glass or ?look=mono.
 * Each look restyles the same screens with the same figures; nothing here runs without the flag,
 * and the classic page never requests the stylesheet or the fonts.
 *
 *   bright: light page, bold coloured figure tiles, a dark pill that slides between tabs
 *   glass:  dark teal page with frosted cards and soft light
 *   mono:   warm grey and black, quiet and spare
 *
 * A small switcher in the corner flips between them (and back to the classic page), a toast says what has just
 * loaded, and an optional soft click plays on tab changes. Sound is off until someone turns it on.
 */

export const LOOKS = ['bright', 'glass', 'mono'] as const;
export type Look = (typeof LOOKS)[number];

const asked = /[?&]look=(bright|glass|mono)(?:&|$|#)/.exec(location.search)?.[1];
/** The look in the address, or null for the classic page. */
export const LOOK: Look | null = (asked as Look | undefined) ?? null;

/** The previews' stylesheet, requested only when a look is asked for. start() waits for it, so the first screen never appears unstyled. */
export const lookReady: Promise<void> = LOOK
  ? new Promise((done) => {
    document.documentElement.dataset.look = LOOK;
    const l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = 'web/looks.css';
    l.onload = l.onerror = () => done();
    document.head.append(l);
  })
  : Promise.resolve();

/** Keep the look when the address is rewritten (choosing another business). */
export const lookParam = (): string => (LOOK ? `&look=${LOOK}` : '');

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

// ---------- toast: what has just loaded, at the bottom of the screen
let toastEl: HTMLElement | null = null;
let toastTimer = 0;
function toast(text: string): void {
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

/** Put the switcher on the page and start the small touches. Does nothing on the classic page except offer the switcher behind ?look. */
export function startLook(): void {
  if (!LOOK) return;
  document.documentElement.style.setProperty('--greet', `"${greeting()}"`);

  // the switcher: Classic · Bright · Glass · Mono, and the sound
  const here = new URLSearchParams(location.search).get('b')?.split('?')[0];
  const link = (look: Look | null) => `?${here ? `b=${encodeURIComponent(here)}&` : ''}${look ? `look=${look}` : ''}`.replace(/[?&]$/, '') || '?';
  const sw = document.createElement('nav');
  sw.className = 'look-switch';
  sw.setAttribute('aria-label', 'Design preview');
  sw.innerHTML = `<span class="ls-h">Preview</span>`
    + [['Classic', null], ['Bright', 'bright'], ['Glass', 'glass'], ['Mono', 'mono']].map(([name, l]) =>
      `<a href="${link(l as Look | null)}"${l === LOOK ? ' class="on" aria-current="page"' : ''}>${name}</a>`).join('')
    + `<button type="button" class="ls-sound" aria-pressed="${soundOn}" title="Soft sounds on tab changes">${soundOn ? 'Sound on' : 'Sound off'}</button>`;
  document.body.append(sw);
  const btn = sw.querySelector<HTMLButtonElement>('.ls-sound')!;
  btn.addEventListener('click', () => {
    soundOn = !soundOn;
    try { localStorage.setItem('bfm.sound', soundOn ? 'on' : 'off'); } catch { /* ignore */ }
    if (soundOn && !ctx) ctx = new AudioContext();
    btn.setAttribute('aria-pressed', String(soundOn));
    btn.textContent = soundOn ? 'Sound on' : 'Sound off';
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

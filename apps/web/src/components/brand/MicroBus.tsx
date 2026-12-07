import type { MotionValue } from 'motion/react';
import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react';
import { BUS_STOPS } from './busStops';

/**
 * The MicroAgent micro-bus: a light "3D" (oblique projection) street scene drawn
 * with plain SVG. The bus stops at each station and an AI employee boards.
 *  - mode "scroll": the timeline is driven by a 0..1 progress value (page scroll)
 *  - mode "auto":   loops on its own (login page)
 *  - mode "static": a single calm frame (reduced motion)
 * No libraries, no WebGL.
 */

export { BUS_STOPS };

const L = 190;
const H = 66;
const OX = 28;
const OY = -17;
const DOOR = 128;
const BUSY = 344;
const BOTTOM = 548;
const WIN = [12, 44, 76, 158];
const SLOT = [3, 2, 1, 0];

type Theme = 'day' | 'night';

const PALETTE: Record<Theme, Record<string, string>> = {
  day: {
    '--mb-sky-a': '#fbf4f6', '--mb-sky-b': '#f4f2f3', '--mb-orb': '#ffffff', '--mb-orbglow': '#f6e4e9', '--mb-cloud': '#ffffff', '--mb-far': '#f6e4e9',
    '--mb-b0f': '#edc8d3', '--mb-b0t': '#f6e4e9', '--mb-b0s': '#de9fb3',
    '--mb-b1f': '#e9e6e8', '--mb-b1t': '#f4f2f3', '--mb-b1s': '#d7d3d6',
    '--mb-b2f': '#de9fb3', '--mb-b2t': '#edc8d3', '--mb-b2s': '#c96f8d',
    '--mb-win': '#fbf4f6', '--mb-tree1': '#de9fb3', '--mb-tree2': '#edc8d3', '--mb-trunk': '#7d767b',
    '--mb-farwalk': '#e9e6e8', '--mb-road': '#5d575b', '--mb-dash': '#f4f2f3', '--mb-curb': '#d7d3d6', '--mb-walk': '#f4f2f3', '--mb-walkline': '#e9e6e8',
    '--mb-pole': '#7d767b', '--mb-night': '0',
  },
  night: {
    '--mb-sky-a': '#2a0a16', '--mb-sky-b': '#5c1932', '--mb-orb': '#f4f2f3', '--mb-orbglow': '#7a2342', '--mb-cloud': '#7a2342', '--mb-far': '#3f1122',
    '--mb-b0f': '#5c1932', '--mb-b0t': '#7a2342', '--mb-b0s': '#3f1122',
    '--mb-b1f': '#443f42', '--mb-b1t': '#5d575b', '--mb-b1s': '#2c282a',
    '--mb-b2f': '#7a2342', '--mb-b2t': '#912f50', '--mb-b2s': '#5c1932',
    '--mb-win': '#edc8d3', '--mb-tree1': '#912f50', '--mb-tree2': '#ae4768', '--mb-trunk': '#443f42',
    '--mb-farwalk': '#2c282a', '--mb-road': '#2c282a', '--mb-dash': '#7d767b', '--mb-curb': '#443f42', '--mb-walk': '#3a3538', '--mb-walkline': '#443f42',
    '--mb-pole': '#aaa4a9', '--mb-night': '1',
  },
};

const CSS = `
.mb-skya{stop-color:var(--mb-sky-a)}.mb-skyb{stop-color:var(--mb-sky-b)}
.mb-orb{fill:var(--mb-orb)}.mb-orbglow{fill:var(--mb-orbglow)}.mb-cloud{fill:var(--mb-cloud);opacity:.85}.mb-far{fill:var(--mb-far)}
.mb-b0f{fill:var(--mb-b0f)}.mb-b0t{fill:var(--mb-b0t)}.mb-b0s{fill:var(--mb-b0s)}
.mb-b1f{fill:var(--mb-b1f)}.mb-b1t{fill:var(--mb-b1t)}.mb-b1s{fill:var(--mb-b1s)}
.mb-b2f{fill:var(--mb-b2f)}.mb-b2t{fill:var(--mb-b2t)}.mb-b2s{fill:var(--mb-b2s)}
.mb-win{fill:var(--mb-win);opacity:.8}.mb-tree1{fill:var(--mb-tree1)}.mb-tree2{fill:var(--mb-tree2)}.mb-trunk{fill:var(--mb-trunk)}
.mb-farwalk{fill:var(--mb-farwalk)}.mb-road{fill:var(--mb-road)}.mb-dash{fill:var(--mb-dash)}.mb-curb{fill:var(--mb-curb)}.mb-walk{fill:var(--mb-walk)}
.mb-walkline{stroke:var(--mb-walkline);stroke-width:2;fill:none}.mb-pole{fill:var(--mb-pole)}
.mb-gshadow{fill:#1d1a1c;opacity:.18}.mb-star{fill:#fff;opacity:calc(var(--mb-night) * .8)}
.mb-lglow{fill:#f6e4e9;opacity:calc(var(--mb-night) * .22)}.mb-lhead{fill:#f6e4e9}
.mb-sign{fill:#7a2342}.mb-signtxt{fill:#fff;font:700 12px system-ui,sans-serif;text-anchor:middle}
.mb-bus-top{fill:#fff}.mb-bus-front{fill:#e9e6e8}.mb-stripe{fill:#912f50}.mb-stripe2{fill:#de9fb3}.mb-bump{fill:#d7d3d6}
.mb-glass{fill:#3f1122}.mb-glass2{fill:#2a0a16}.mb-shine{fill:#fff;opacity:.12}
.mb-tire{fill:#1d1a1c}.mb-hub{fill:#d7d3d6}.mb-spoke{stroke:#7d767b;stroke-width:2}.mb-arch{fill:#1d1a1c;opacity:.4}
.mb-lamp{fill:#fbf4f6}.mb-grille{fill:#aaa4a9}.mb-busname{font:700 10px system-ui,sans-serif;fill:#fff;letter-spacing:.6px}
.mb-beam{fill:#fbf4f6;opacity:calc(var(--mb-night) * .16)}
`;

/* ───────── markup ───────── */
function box(x: number, by: number, w: number, h: number, d: number, p: number) {
  const ox = d * 0.55;
  const oy = -d * 0.33;
  const t = by - h;
  let s = `<polygon class="mb-b${p}s" points="${x + w},${t} ${x + w + ox},${t + oy} ${x + w + ox},${by + oy} ${x + w},${by}"/>`;
  s += `<polygon class="mb-b${p}t" points="${x},${t} ${x + ox},${t + oy} ${x + w + ox},${t + oy} ${x + w},${t}"/>`;
  s += `<rect class="mb-b${p}f" x="${x}" y="${t}" width="${w}" height="${h}"/>`;
  const cols = Math.max(1, Math.floor((w - 14) / 20));
  const rows = Math.max(1, Math.floor((h - 18) / 28));
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) s += `<rect class="mb-win" x="${x + 10 + c * 20}" y="${t + 12 + r * 28}" width="9" height="13" rx="2"/>`;
  return s;
}
function tree(x: number, by: number) {
  return `<rect class="mb-trunk" x="${x - 2}" y="${by - 16}" width="4" height="16" rx="2"/><circle class="mb-tree1" cx="${x}" cy="${by - 26}" r="15"/><circle class="mb-tree2" cx="${x - 4}" cy="${by - 30}" r="8"/>`;
}
function lampPost(x: number, by: number) {
  return `<ellipse class="mb-lglow" cx="${x + 18}" cy="${by - 74}" rx="46" ry="46"/><rect class="mb-pole" x="${x - 1.5}" y="${by - 74}" width="3" height="74"/><rect class="mb-pole" x="${x - 1.5}" y="${by - 76}" width="22" height="3" rx="1.5"/><rect class="mb-lhead" x="${x + 14}" y="${by - 74}" width="10" height="5" rx="2.5"/>`;
}
function glyph(g: string, c: string) {
  if (g === 'chat') return `<path d="M-3.5 -25h7v5h-3.5l-2 2v-2h-1.5z" fill="${c}"/>`;
  if (g === 'bars') return `<rect x="-3.6" y="-20.5" width="2" height="3" fill="${c}"/><rect x="-1" y="-22.5" width="2" height="5" fill="${c}"/><rect x="1.6" y="-24.5" width="2" height="7" fill="${c}"/>`;
  if (g === 'cal') return `<rect x="-3.6" y="-25" width="7.2" height="7.2" rx="1" fill="${c}"/><rect x="-2.4" y="-22" width="4.8" height="3" fill="#faf9f9"/>`;
  return `<path d="M0 -25.6c-2.6 0-3.3 2-3.3 4l-1 1.7h8.6l-1-1.7c0-2-.7-4-3.3-4z" fill="${c}"/>`;
}
function agent(i: number) {
  const a = BUS_STOPS[i]!;
  const b = a.base;
  const d = a.dark;
  return (
    `<g data-k="ag${i}"><g data-k="in${i}">` +
    `<ellipse cx="0" cy="0" rx="14" ry="4" class="mb-gshadow"/>` +
    `<g data-k="ll${i}"><rect x="-8" y="-13" width="6" height="13" rx="3" fill="${d}"/></g>` +
    `<g data-k="lr${i}"><rect x="2" y="-13" width="6" height="13" rx="3" fill="${d}"/></g>` +
    `<g data-k="al${i}"><line x1="-11" y1="-31" x2="-11" y2="-18" stroke="${b}" stroke-width="5" stroke-linecap="round"/></g>` +
    `<rect x="-12" y="-35" width="24" height="25" rx="9" fill="${b}"/>` +
    `<circle cx="0" cy="-22" r="6.4" fill="#faf9f9"/>${glyph(a.g, d)}` +
    `<g data-k="ar${i}"><line x1="11" y1="-31" x2="11" y2="-18" stroke="${b}" stroke-width="5" stroke-linecap="round"/></g>` +
    `<line x1="0" y1="-52" x2="0" y2="-59" stroke="${d}" stroke-width="2"/><circle cx="0" cy="-60" r="2.6" fill="#faf9f9" stroke="${d}" stroke-width="1.4"/>` +
    `<rect x="-12" y="-53" width="24" height="18" rx="8" fill="${b}"/>` +
    `<rect x="-9" y="-50" width="18" height="11" rx="5" fill="#2a0a16"/>` +
    `<circle cx="-3.6" cy="-44.5" r="1.9" fill="#faf9f9"/><circle cx="3.6" cy="-44.5" r="1.9" fill="#faf9f9"/>` +
    `</g></g>`
  );
}
function pax(i: number) {
  const a = BUS_STOPS[i]!;
  return (
    `<g data-k="px${i}" opacity="0"><rect x="-9" y="-8" width="18" height="14" rx="6" fill="${a.base}"/>` +
    `<rect x="-6.5" y="-5.5" width="13" height="8" rx="4" fill="#2a0a16"/><circle cx="-2.6" cy="-1.5" r="1.4" fill="#faf9f9"/><circle cx="2.6" cy="-1.5" r="1.4" fill="#faf9f9"/>` +
    `<line x1="0" y1="-8" x2="0" y2="-13" stroke="${a.dark}" stroke-width="1.6"/><circle cx="0" cy="-14" r="2" fill="#faf9f9" stroke="${a.dark}" stroke-width="1"/></g>`
  );
}
function wheel(k: string, cx: number) {
  return `<g transform="translate(${cx} 406)"><circle r="17" class="mb-arch"/><circle r="13" class="mb-tire"/><g data-k="${k}"><circle r="7" class="mb-hub"/><line x1="-6" y1="0" x2="6" y2="0" class="mb-spoke"/><line x1="0" y1="-6" x2="0" y2="6" class="mb-spoke"/></g></g>`;
}
function busMarkup(u: string) {
  let s = `<defs><linearGradient id="${u}bs" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#e4e0e2"/></linearGradient></defs>`;
  s += `<ellipse cx="${L / 2 + 14}" cy="424" rx="124" ry="9" class="mb-gshadow"/>`;
  s += `<polygon class="mb-beam" points="${L + 24},30 ${L + 250},2 ${L + 250},96 ${L + 24},40" transform="translate(0 ${-BUSY + BUSY})"/>`;
  s += `<g transform="matrix(${OX} ${OY} 0 1 ${L} 0)"><rect class="mb-bus-front" x="0" y="0" width="1" height="${H}"/>` +
    `<rect class="mb-glass" x=".1" y="6" width=".8" height="26"/><rect class="mb-shine" x=".1" y="6" width=".35" height="26"/>` +
    `<rect class="mb-lamp" x=".08" y="44" width=".22" height="9" rx="1"/><rect class="mb-lamp" x=".7" y="44" width=".22" height="9" rx="1"/>` +
    `<rect class="mb-grille" x=".36" y="47" width=".28" height="6"/><rect class="mb-bump" x="0" y="58" width="1" height="8"/></g>`;
  s += `<polygon class="mb-bus-top" points="0,0 ${OX},${OY} ${L + OX},${OY} ${L},0"/>`;
  s += `<path d="M26 -5.2 L${L - 26} -5.2 M${26 + 11} -11.9 L${L - 26 + 11} -11.9" stroke="#aaa4a9" stroke-width="2" fill="none"/>`;
  s += `<polygon fill="#912f50" opacity=".9" points="${L - 70},0 ${L - 70 + OX * 0.5},${OY * 0.5} ${L - 30 + OX * 0.5},${OY * 0.5} ${L - 30},0"/>`;
  s += `<rect x="0" y="0" width="${L}" height="${H}" fill="url(#${u}bs)"/>`;
  s += `<rect class="mb-bump" x="0" y="58" width="${L}" height="8"/>`;
  s += `<rect class="mb-stripe" x="0" y="42" width="${L}" height="14"/><rect class="mb-stripe2" x="0" y="56" width="${L}" height="2.5"/>`;
  s += `<text class="mb-busname" x="10" y="52.5">MicroAgent</text>`;
  for (const x of WIN) s += `<rect class="mb-glass" x="${x}" y="10" width="${x === 158 ? 26 : 28}" height="26" rx="3"/>`;
  for (let i = 0; i < 4; i++) s += `<g transform="translate(${WIN[SLOT[i]!]! + (SLOT[i] === 3 ? 13 : 14)} 29)">${pax(i)}</g>`;
  for (const x of WIN) s += `<polygon class="mb-shine" points="${x + 3},36 ${x + 12},10 ${x + 18},10 ${x + 9},36"/>`;
  s += `<rect class="mb-glass2" x="110" y="8" width="40" height="50" rx="3"/>`;
  s += `<g data-k="door" transform="translate(110 0)"><rect class="mb-bus-front" x="0" y="8" width="40" height="50" rx="3"/><rect class="mb-glass" x="4" y="12" width="32" height="26" rx="2"/><rect class="mb-shine" x="4" y="12" width="12" height="26"/><rect x="31" y="40" width="5" height="3" rx="1" fill="#7d767b"/></g>`;
  s += `<rect x="${L - 3}" y="20" width="7" height="10" rx="2.5" fill="#2a0a16"/>`;
  s += `<rect class="mb-lamp" x="${L - 7}" y="46" width="5" height="8" rx="1.5"/>`;
  s += wheel('w0', 36) + wheel('w1', 150);
  return s;
}
function buildMarkup(u: string) {
  let h = `<style>${CSS}</style><defs><linearGradient id="${u}sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="mb-skya"/><stop offset="1" class="mb-skyb"/></linearGradient></defs>`;
  /* sky + sun/moon + stars + clouds (almost fixed to the camera) */
  h += `<g data-k="L-sky"><rect x="-2400" y="-1200" width="4800" height="1560" fill="url(#${u}sky)"/>`;
  for (let i = 0; i < 46; i++) h += `<circle class="mb-star" cx="${((i * 211) % 1500) - 750}" cy="${((i * 97) % 330) - 60}" r="${i % 5 === 0 ? 1.7 : 1}"/>`;
  h += `<circle class="mb-orbglow" cx="150" cy="118" r="58" opacity=".55"/><circle class="mb-orb" cx="150" cy="118" r="34"/>`;
  h += `<g data-k="clouds">${[0, 1, 2, 3, 4, 5].map((i) => `<g data-k="cl${i}"><ellipse cx="0" cy="0" rx="44" ry="13" class="mb-cloud"/><circle cx="-14" cy="-10" r="15" class="mb-cloud"/><circle cx="10" cy="-14" r="19" class="mb-cloud"/></g>`).join('')}</g></g>`;
  /* far hills */
  let hills = 'M-1400 322 L-1400 262';
  for (let x = -1400, i = 0; x < 2800; x += 300, i++) hills += ` Q${x + 150} ${i % 2 ? 300 : 214} ${x + 300} ${i % 2 ? 250 : 256}`;
  hills += ' L2800 322Z';
  h += `<g data-k="L-far"><path class="mb-far" d="${hills}"/></g>`;
  /* buildings, tiled */
  const B: number[][] = [[-10, 110, 150, 0], [130, 90, 110, 1], [240, 120, 190, 2], [385, 95, 130, 0], [500, 130, 100, 1], [655, 100, 170, 2], [780, 120, 125, 0], [925, 95, 155, 1], [1040, 110, 115, 2], [1170, 80, 140, 0]];
  h += `<g data-k="L-bld">`;
  for (const off of [-1250, 0, 1250, 2500]) for (const b of B) h += box(b[0]! + off, 322, b[1]!, b[2]!, 36, b[3]!);
  h += `</g>`;
  /* world: far walk, trees, lamps, road, sidewalk */
  h += `<rect class="mb-farwalk" x="-1400" y="322" width="4200" height="16"/>`;
  for (let i = 0; i < 16; i++) h += tree(-1100 + i * 236 + (i % 3) * 18, 334);
  for (let i = 0; i < 8; i++) h += lampPost(-1000 + i * 470, 336);
  h += `<rect class="mb-road" x="-1400" y="338" width="4200" height="92"/>`;
  for (let x = -1400; x < 2800; x += 72) h += `<rect class="mb-dash" x="${x}" y="383" width="38" height="4" rx="2"/>`;
  h += `<rect class="mb-curb" x="-1400" y="430" width="4200" height="8"/><rect class="mb-walk" x="-1400" y="438" width="4200" height="140"/>`;
  for (let k = -1400; k < 2900; k += 90) h += `<path class="mb-walkline" d="M${k} 438 l-26 140"/>`;
  for (const s of BUS_STOPS) {
    const px = s.sx - 92;
    h += `<ellipse cx="${px}" cy="522" rx="16" ry="4" class="mb-gshadow"/><rect class="mb-pole" x="${px - 2}" y="458" width="4" height="64" rx="2"/>` +
      `<rect class="mb-sign" x="${px - 46}" y="430" width="92" height="30" rx="9"/><text class="mb-signtxt" x="${px}" y="450">${s.name}</text>`;
  }
  h += `<g data-k="bus">${busMarkup(u)}</g>`;
  for (let i = 0; i < BUS_STOPS.length; i++) h += agent(i);
  return h;
}

/* ───────── timeline ───────── */
interface Seg { type: 'drive' | 'dwell' | 'rest'; t0: number; dur: number; a: number; b: number; i?: number }
function makeTimeline(auto: boolean) {
  const segs: Seg[] = [];
  let T = 0;
  const add = (type: Seg['type'], dur: number, a: number, b: number, i?: number) => { segs.push({ type, t0: T, dur, a, b, i }); T += dur; };
  const bxs = BUS_STOPS.map((s) => s.sx - DOOR);
  if (auto) { add('rest', 0.9, -300, -300); add('drive', 3.2, -300, bxs[0]!); } else add('drive', 2.6, bxs[0]! - 300, bxs[0]!);
  for (let i = 0; i < 4; i++) { add('dwell', 3.2, bxs[i]!, bxs[i]!, i); if (i < 3) add('drive', 3, bxs[i]!, bxs[i + 1]!); }
  if (auto) { add('drive', 3.4, bxs[3]!, 1300); add('rest', 0.7, 1300, 1300); }
  const S0 = [0, 1, 2, 3].map((i) => segs.find((s) => s.type === 'dwell' && s.i === i)!.t0);
  return { segs, total: T, S0, bxs };
}
const ease = (u: number) => { const x = Math.max(0, Math.min(1, u)); return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; };

const CLOUDS = [
  { x: -420, y: 120, s: 0.9, v: 5 }, { x: -120, y: 80, s: 1.2, v: 4 }, { x: 260, y: 150, s: 0.8, v: 6 },
  { x: 520, y: 70, s: 1.0, v: 5 }, { x: -640, y: 60, s: 0.8, v: 6 }, { x: 760, y: 130, s: 0.9, v: 4 },
];

interface Props {
  mode: 'scroll' | 'auto' | 'static';
  /** scroll mode: 0..1 */
  progress?: MotionValue<number>;
  /** static mode: where in the ride, 0..1 */
  staticAt?: number;
  theme?: Theme;
  offset?: number;
  /** world height shown, in scene units: smaller = closer (default 330) */
  view?: number;
  onBoarded?: (n: number) => void;
  className?: string;
}

function MicroBusSvg({ mode, progress, staticAt = 0.55, theme = 'day', view = 330, onBoarded, className }: Props) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const svgRef = useRef<SVGSVGElement>(null);
  const cbRef = useRef(onBoarded);
  cbRef.current = onBoarded;

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    svg.innerHTML = buildMarkup(uid);
    const q = (k: string) => svg.querySelector<SVGGraphicsElement>(`[data-k="${k}"]`)!;
    const tl = makeTimeline(mode === 'auto');
    const bus = q('bus'), door = q('door'), w0 = q('w0'), w1 = q('w1');
    const layers = { sky: q('L-sky'), far: q('L-far'), bld: q('L-bld') };
    const clouds = CLOUDS.map((_, i) => q(`cl${i}`));
    const AG = BUS_STOPS.map((_, i) => ({ r: q(`ag${i}`), n: q(`in${i}`), ar: q(`ar${i}`), al: q(`al${i}`), ll: q(`ll${i}`), lr: q(`lr${i}`), p: q(`px${i}`) }));

    const busX = (tc: number) => {
      const t = Math.max(0, Math.min(tl.total - 1e-6, tc));
      const s = tl.segs.find((x) => t >= x.t0 && t < x.t0 + x.dur) ?? tl.segs[tl.segs.length - 1]!;
      return s.type === 'drive' ? s.a + (s.b - s.a) * ease((t - s.t0) / s.dur) : s.a;
    };
    const segAt = (tc: number) => tl.segs.find((x) => tc >= x.t0 && tc < x.t0 + x.dur) ?? tl.segs[tl.segs.length - 1]!;

    let lastBx = NaN, bobAmp = 0, lastCount = -1, camC = NaN;
    const draw = (tcRaw: number, clock: number, dt: number) => {
      const tc = Math.max(0, Math.min(tl.total - 1e-6, tcRaw));
      const bx = busX(tc);
      const dx = Number.isNaN(lastBx) ? 0 : Math.abs(bx - lastBx);
      lastBx = bx;
      const speed = dt > 0 ? dx / dt : 0;
      bobAmp += (Math.min(1, speed / 260) - bobAmp) * 0.2;
      const bob = Math.sin(bx * 0.33) * 0.9 * bobAmp;
      bus.setAttribute('transform', `translate(${bx.toFixed(1)} ${(BUSY + bob).toFixed(2)})`);
      const rot = ((bx / 13) * 57.2958).toFixed(1);
      w0.setAttribute('transform', `rotate(${rot})`);
      w1.setAttribute('transform', `rotate(${rot})`);
      const s = segAt(tc);
      let open = 0;
      if (s.type === 'dwell') { const t = tc - s.t0; open = t < 0.6 ? ease(t / 0.6) : t < 2.4 ? 1 : t < 3 ? 1 - ease((t - 2.4) / 0.6) : 0; }
      door.setAttribute('transform', `translate(110 0) scale(${(1 - 0.88 * open).toFixed(3)} 1)`);
      let boarded = 0;
      for (let i = 0; i < 4; i++) {
        const A = AG[i]!;
        const tt = tc - tl.S0[i]!;
        const sx = BUS_STOPS[i]!.sx;
        let y = 486, sc = 1, op = 1, armR = 18, armL = -18, leg = 0, b2 = Math.sin(clock * 2.4 + i) * 1.2;
        const wave = -135 + Math.sin(clock * 9) * 22;
        if (tt < 0) {
          op = mode === 'auto' ? Math.min(1, tc / 0.9) : 1;
          if (bx > tl.bxs[i]! - 340 && bx < tl.bxs[i]! + 10) armR = wave;
        } else if (tt < 0.4) armR = wave;
        else if (tt < 1.8) { const p = ease((tt - 0.4) / 1.4); y = 486 - 50 * p; sc = 1 - 0.07 * p; leg = Math.sin(tc * 11) * 16; b2 = -Math.abs(Math.sin(tc * 11)) * 2; armR = 18 + leg; armL = -18 - leg; }
        else if (tt < 2.3) { const qq = ease((tt - 1.8) / 0.5); y = 436 - 20 * qq; sc = 0.93 - 0.3 * qq; op = 1 - qq; leg = Math.sin(tc * 11) * 16; }
        else op = 0;
        A.r.setAttribute('transform', `translate(${sx} ${y.toFixed(1)}) scale(${sc.toFixed(3)})`);
        A.r.setAttribute('opacity', op.toFixed(2));
        A.n.setAttribute('transform', `translate(0 ${b2.toFixed(2)})`);
        A.ar.setAttribute('transform', `rotate(${armR.toFixed(1)} 11 -31)`);
        A.al.setAttribute('transform', `rotate(${armL.toFixed(1)} -11 -31)`);
        A.ll.setAttribute('transform', `rotate(${leg.toFixed(1)} -5 -13)`);
        A.lr.setAttribute('transform', `rotate(${(-leg).toFixed(1)} 5 -13)`);
        const pv = tt >= 2.2 ? Math.min(1, (tt - 2.2) / 0.35) : 0;
        if (tt >= 2.2) boarded++;
        A.p.setAttribute('opacity', pv.toFixed(2));
        A.p.setAttribute('transform', `scale(${(0.6 + 0.4 * ease(pv)).toFixed(3)})`);
      }
      if (boarded !== lastCount) { lastCount = boarded; cbRef.current?.(boarded); }

      /* camera */
      const r = svg.getBoundingClientRect();
      const aspect = r.width > 0 && r.height > 0 ? r.width / r.height : 1.6;
      let vbh = view, vbw = vbh * aspect;
      if (vbw < 300) { vbw = 300; vbh = vbw / aspect; }
      const target = mode === 'auto' ? Math.max(330, Math.min(1150, bx + 122)) : bx + 122;
      camC = Number.isNaN(camC) || mode !== 'auto' ? target : camC + (target - camC) * Math.min(1, dt * 2.4);
      svg.setAttribute('viewBox', `${(camC - vbw / 2).toFixed(1)} ${(BOTTOM - vbh).toFixed(1)} ${vbw.toFixed(1)} ${vbh.toFixed(1)}`);
      layers.sky.setAttribute('transform', `translate(${(camC * 0.92).toFixed(1)} 0)`);
      layers.far.setAttribute('transform', `translate(${(camC * 0.6).toFixed(1)} 0)`);
      layers.bld.setAttribute('transform', `translate(${(camC * 0.32).toFixed(1)} 0)`);
      CLOUDS.forEach((c, i) => clouds[i]!.setAttribute('transform', `translate(${(((c.x + clock * c.v + 900) % 1800) - 900).toFixed(1)} ${c.y}) scale(${c.s})`));
    };

    const reduceStatic = mode === 'static';
    let raf = 0, unsub: (() => void) | undefined, ro: ResizeObserver | undefined;
    if (mode === 'scroll' && progress) {
      let pending = false;
      const run = () => { pending = false; draw(progress.get() * tl.total, performance.now() / 1000, 1 / 60); };
      const sched = () => { if (!pending) { pending = true; raf = requestAnimationFrame(run); } };
      unsub = progress.on('change', sched);
      ro = new ResizeObserver(sched);
      ro.observe(svg);
      run();
    } else if (reduceStatic) {
      const run = () => draw(staticAt * tl.total, 0, 0);
      ro = new ResizeObserver(run);
      ro.observe(svg);
      run();
    } else {
      let clock = 0.4, last = performance.now();
      const loop = (now: number) => {
        const dt = Math.min(0.05, (now - last) / 1000);
        last = now;
        if (!document.hidden) clock += dt;
        draw(clock % tl.total, clock, dt);
        raf = requestAnimationFrame(loop);
      };
      raf = requestAnimationFrame(loop);
    }
    return () => { cancelAnimationFrame(raf); unsub?.(); ro?.disconnect(); };
  }, [mode, progress, staticAt, uid, view]);

  return (
    <svg
      ref={svgRef}
      viewBox="0 218 600 330"
      preserveAspectRatio="xMidYMax slice"
      role="img"
      aria-label="A MicroAgent micro-bus stopping at four stations and picking up an AI employee at each one"
      className={className}
      style={PALETTE[theme] as React.CSSProperties}
    />
  );
}

const Scene3D = lazy(() => import('./MicroBus3D'));

function webglOk() {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch {
    return false;
  }
}

/** 3D (three.js, loaded on demand) when WebGL is available and motion is allowed; otherwise the lightweight SVG scene. */
export function MicroBus(props: Props) {
  const [gl] = useState(webglOk);
  if (!gl || props.mode === 'static') return <MicroBusSvg {...props} />;
  const mode = props.mode;
  return (
    <Suspense fallback={<div className={props.className} style={{ background: props.theme === 'night' ? '#2a0a16' : '#f6e4e9' }} />}>
      <Scene3D mode={mode} progress={props.progress} theme={props.theme} offset={props.offset} onBoarded={props.onBoarded} className={props.className} />
    </Suspense>
  );
}

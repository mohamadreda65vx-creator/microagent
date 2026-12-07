import type { MotionValue } from 'motion/react';
import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { BUS_STOPS } from './busStops';

/**
 * Real-time low-poly 3D version of the MicroAgent micro-bus scene (three.js).
 * Drives along a street, stops at four stations and an AI employee boards at each.
 * mode "scroll": timeline follows a 0..1 progress value. mode "auto": loops by itself.
 */

export interface Props {
  mode: 'scroll' | 'auto';
  progress?: MotionValue<number>;
  theme?: 'day' | 'night';
  /** shift the bus to the right of the screen by this many metres (wide screens only) */
  offset?: number;
  onBoarded?: (n: number) => void;
  className?: string;
}

const STATION_X = [0, 9, 18, 27];
const DOOR_X = 0.6; // door centre, in bus-local x (front is +x)
const BUS_Z = 0.9;
const WIN_X = [-2.0, -1.15, -0.3, 1.65];
const SLOT = [3, 2, 1, 0];
const FOV = 30;

const ease = (u: number) => { const x = Math.max(0, Math.min(1, u)); return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; };
function rng(seed: number) { let a = seed; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

/* ───────── timeline (seconds of "ride time") ───────── */
interface Seg { type: 'drive' | 'dwell' | 'rest'; t0: number; dur: number; a: number; b: number; i?: number }
function makeTimeline(auto: boolean) {
  const segs: Seg[] = [];
  let T = 0;
  const add = (type: Seg['type'], dur: number, a: number, b: number, i?: number) => { segs.push({ type, t0: T, dur, a, b, i }); T += dur; };
  const bxs = STATION_X.map((x) => x - DOOR_X);
  if (auto) { add('rest', 0.5, -9, -9); add('drive', 2.8, -9, bxs[0]!); } else add('drive', 2.2, bxs[0]! - 5, bxs[0]!);
  for (let i = 0; i < 4; i++) { add('dwell', 3.2, bxs[i]!, bxs[i]!, i); if (i < 3) add('drive', 3.2, bxs[i]!, bxs[i + 1]!); }
  if (auto) { add('drive', 2.8, bxs[3]!, 38); add('rest', 0.4, 38, 38); }
  const S0 = [0, 1, 2, 3].map((i) => segs.find((s) => s.type === 'dwell' && s.i === i)!.t0);
  return { segs, total: T, S0, bxs };
}

/* ───────── theme ───────── */
const THEMES = {
  day: { skyTop: '#fdf7f9', skyBottom: '#f1dde4', fog: '#f1dde4', hemiSky: '#ffffff', hemiGround: '#e6cdd6', hemi: 1.45, sun: '#fff1ea', sunI: 2.9, road: '#524c50', walk: '#f1eeef', curb: '#d9d4d7', far: '#e7e2e5', night: 0, exposure: 1.18 },
  night: { skyTop: '#1b0710', skyBottom: '#5c1932', fog: '#3a0f22', hemiSky: '#c96f8d', hemiGround: '#1d1a1c', hemi: 1.25, sun: '#edc8d3', sunI: 1.5, road: '#252124', walk: '#3b3538', curb: '#4a4448', far: '#2c282a', night: 1, exposure: 1.2 },
} as const;

const BUILD_PALETTES: Record<'day' | 'night', string[]> = {
  day: ['#edc8d3', '#e9e6e8', '#de9fb3', '#f6e4e9', '#d7d3d6'],
  night: ['#5c1932', '#443f42', '#7a2342', '#3f1122', '#5d575b'],
};

function windowTextures(base: string, night: boolean) {
  const mk = (lit: boolean) => {
    const c = document.createElement('canvas');
    c.width = 64; c.height = 64;
    const g = c.getContext('2d')!;
    g.fillStyle = lit ? '#000' : base;
    g.fillRect(0, 0, 64, 64);
    g.fillStyle = lit ? '#ffd9e4' : night ? '#2a0a16' : '#fbf4f6';
    g.globalAlpha = lit ? 1 : 0.85;
    g.fillRect(16, 14, 32, 28);
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  };
  return { map: mk(false), emissive: mk(true) };
}

function labelTexture(text: string, bg: string, fg: string, w = 256, h = 96, r = 22) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d')!;
  if (bg !== 'transparent') {
    g.fillStyle = bg;
    g.beginPath(); g.roundRect(0, 0, w, h, r); g.fill();
  }
  g.fillStyle = fg;
  g.font = '700 46px system-ui, -apple-system, "Segoe UI", sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, w / 2, h / 2 + 2);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

/* ───────── robots ───────── */
function robotFace(mDark: THREE.Material, scale: number) {
  const g = new THREE.Group();
  const eyeM = new THREE.MeshBasicMaterial({ color: '#faf9f9' });
  const visor = new THREE.Mesh(new RoundedBoxGeometry(0.46 * scale, 0.24 * scale, 0.06 * scale, 2, 0.08 * scale), mDark);
  const e1 = new THREE.Mesh(new THREE.SphereGeometry(0.035 * scale, 10, 8), eyeM);
  const e2 = e1.clone();
  e1.position.set(-0.09 * scale, 0, 0.035 * scale);
  e2.position.set(0.09 * scale, 0, 0.035 * scale);
  g.add(visor, e1, e2);
  return g;
}
function makeAgent(base: string, dark: string) {
  const root = new THREE.Group();
  const mBase = new THREE.MeshStandardMaterial({ color: base, roughness: 0.5 });
  const mDark = new THREE.MeshStandardMaterial({ color: dark, roughness: 0.6 });
  const mVisor = new THREE.MeshStandardMaterial({ color: '#2a0a16', roughness: 0.25, metalness: 0.2 });
  const mWhite = new THREE.MeshStandardMaterial({ color: '#faf9f9', roughness: 0.5 });
  const leg = (x: number) => {
    const p = new THREE.Group(); p.position.set(x, 0.46, 0);
    const m = new THREE.Mesh(new THREE.CapsuleGeometry(0.075, 0.28, 4, 8), mDark); m.position.y = -0.2; p.add(m); root.add(p); return p;
  };
  const lLeg = leg(-0.13), rLeg = leg(0.13);
  const body = new THREE.Mesh(new RoundedBoxGeometry(0.52, 0.6, 0.38, 3, 0.16), mBase); body.position.y = 0.78; root.add(body);
  const badge = new THREE.Mesh(new THREE.CircleGeometry(0.095, 20), mWhite); badge.position.set(0, 0.8, 0.192); root.add(badge);
  const arm = (x: number) => {
    const p = new THREE.Group(); p.position.set(x, 1.0, 0);
    const m = new THREE.Mesh(new THREE.CapsuleGeometry(0.065, 0.27, 4, 8), mBase); m.position.y = -0.2; p.add(m); root.add(p); return p;
  };
  const lArm = arm(-0.33), rArm = arm(0.33);
  const head = new THREE.Mesh(new RoundedBoxGeometry(0.6, 0.46, 0.48, 3, 0.18), mBase); head.position.y = 1.3; root.add(head);
  const face = robotFace(mVisor, 1); face.position.set(0, 1.3, 0.235); root.add(face);
  const ant = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.2, 8), mDark); ant.position.y = 1.64; root.add(ant);
  const ball = new THREE.Mesh(new THREE.SphereGeometry(0.05, 12, 10), mWhite); ball.position.y = 1.76; root.add(ball);
  root.traverse((o) => { if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).castShadow = true; });
  const shadowBlob = new THREE.Mesh(new THREE.CircleGeometry(0.4, 20), new THREE.MeshBasicMaterial({ color: '#1d1a1c', transparent: true, opacity: 0.18, depthWrite: false }));
  shadowBlob.rotation.x = -Math.PI / 2; shadowBlob.position.y = 0.01; root.add(shadowBlob);
  return { root, lArm, rArm, lLeg, rLeg };
}

/* ───────── component ───────── */
export default function MicroBus3D({ mode, progress, theme = 'day', offset = 0, onBoarded, className }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const cbRef = useRef(onBoarded);
  cbRef.current = onBoarded;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const T = THEMES[theme];
    const night = theme === 'night';
    const rand = rng(7);

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = T.exposure;
    renderer.domElement.style.cssText = 'display:block;width:100%;height:100%';
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    {
      const c = document.createElement('canvas'); c.width = 2; c.height = 512;
      const g = c.getContext('2d')!;
      const gr = g.createLinearGradient(0, 0, 0, 512);
      gr.addColorStop(0, T.skyTop); gr.addColorStop(0.62, T.skyBottom); gr.addColorStop(1, T.skyBottom);
      g.fillStyle = gr; g.fillRect(0, 0, 2, 512);
      const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
      scene.background = tex;
    }
    scene.fog = new THREE.Fog(T.fog, 34, 120);

    const camera = new THREE.PerspectiveCamera(FOV, 1.6, 0.5, 300);

    scene.add(new THREE.HemisphereLight(T.hemiSky, T.hemiGround, T.hemi));
    const sun = new THREE.DirectionalLight(T.sun, T.sunI);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const sc = sun.shadow.camera; sc.left = -20; sc.right = 20; sc.top = 14; sc.bottom = -14; sc.near = 1; sc.far = 60;
    sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.03; sun.shadow.radius = 4;
    scene.add(sun, sun.target);

    /* ground */
    const mRoad = new THREE.MeshStandardMaterial({ color: T.road, roughness: 0.95 });
    const mWalk = new THREE.MeshStandardMaterial({ color: T.walk, roughness: 0.9 });
    const mCurb = new THREE.MeshStandardMaterial({ color: T.curb, roughness: 0.9 });
    const mFar = new THREE.MeshStandardMaterial({ color: T.far, roughness: 0.95 });
    const slab = (mat: THREE.Material, z0: number, z1: number, y0: number, h: number) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(300, h, z1 - z0), mat);
      m.position.set(20, y0 + h / 2, (z0 + z1) / 2); m.receiveShadow = true; scene.add(m); return m;
    };
    slab(mRoad, -3.1, 2.45, -0.02, 0.04);
    slab(mCurb, 2.45, 2.75, 0, 0.16);
    slab(mWalk, 2.75, 40, 0, 0.16);
    slab(mCurb, -3.4, -3.1, 0, 0.16);
    slab(mFar, -40, -3.4, 0, 0.16);
    const mDash = new THREE.MeshStandardMaterial({ color: night ? '#8b8388' : '#f4f2f3', roughness: 0.8 });
    for (let x = -50; x < 90; x += 4) { const d = new THREE.Mesh(new THREE.BoxGeometry(2, 0.01, 0.14), mDash); d.position.set(x, 0.005, -0.35); d.receiveShadow = true; scene.add(d); }
    /* pavement joints */
    const mJoint = new THREE.MeshBasicMaterial({ color: night ? '#4a4448' : '#e4dfe2' });
    for (let x = -50; x < 90; x += 3) { const j = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.005, 11), mJoint); j.position.set(x, 0.165, 8.2); scene.add(j); }

    for (const z of [4.6, 6.6, 8.8, 11.2]) { const j = new THREE.Mesh(new THREE.BoxGeometry(300, 0.005, 0.04), mJoint); j.position.set(20, 0.165, z); scene.add(j); }

    /* buildings */
    const pal = BUILD_PALETTES[theme];
    const texSets = pal.map((c) => windowTextures(c, night));
    const buildings = new THREE.Group();
    for (const row of [{ z: -9, depth: 7, hMin: 7, hMax: 18 }, { z: -19, depth: 10, hMin: 12, hMax: 30 }]) {
      let x = -60;
      while (x < 100) {
        const w = 4.5 + rand() * 5;
        const h = row.hMin + rand() * (row.hMax - row.hMin);
        const k = Math.floor(rand() * pal.length);
        const geo = new THREE.BoxGeometry(w, h, row.depth);
        const uv = geo.attributes.uv!;
        for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * (w / 3.4), uv.getY(i) * (h / 3.4));
        const ts = texSets[k]!;
        const mat = new THREE.MeshStandardMaterial({ map: ts.map, emissiveMap: ts.emissive, emissive: night ? new THREE.Color('#ffc2d3') : new THREE.Color('#000'), emissiveIntensity: night ? 0.9 : 0, roughness: 0.85 });
        const b = new THREE.Mesh(geo, mat);
        b.position.set(x + w / 2, h / 2, row.z);
        b.castShadow = row.z > -12; b.receiveShadow = true;
        buildings.add(b);
        x += w + 0.4 + rand() * 1.5;
      }
    }
    scene.add(buildings);

    /* trees, lamps */
    const mTrunk = new THREE.MeshStandardMaterial({ color: '#7d767b', roughness: 0.9 });
    const mLeaf1 = new THREE.MeshStandardMaterial({ color: night ? '#912f50' : '#de9fb3', roughness: 0.8, flatShading: true });
    const mLeaf2 = new THREE.MeshStandardMaterial({ color: night ? '#ae4768' : '#c96f8d', roughness: 0.8, flatShading: true });
    for (let x = -50; x < 90; x += 6.5 + rand() * 2) {
      const t = new THREE.Group();
      const h = 1.6 + rand() * 0.8;
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.14, h, 8), mTrunk); trunk.position.y = h / 2 + 0.16; trunk.castShadow = true;
      const crown = new THREE.Mesh(new THREE.IcosahedronGeometry(1.0 + rand() * 0.4, 1), rand() > 0.5 ? mLeaf1 : mLeaf2); crown.position.y = h + 0.9; crown.castShadow = true;
      t.add(trunk, crown); t.position.set(x, 0, -4.7); scene.add(t);
    }
    const mLampHead = new THREE.MeshStandardMaterial({ color: '#fff4ee', emissive: new THREE.Color('#ffe2ea'), emissiveIntensity: night ? 3 : 0.1 });
    const mPole = new THREE.MeshStandardMaterial({ color: night ? '#aaa4a9' : '#7d767b', roughness: 0.6, metalness: 0.3 });
    for (let x = -48; x < 90 && night; x += 13) {
      const l = new THREE.Group();
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.08, 5, 10), mPole); pole.position.y = 2.6;
      const arm = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.07, 0.07), mPole); arm.position.set(-0.6, 5.05, 0);
      const head = new THREE.Mesh(new RoundedBoxGeometry(0.55, 0.1, 0.22, 2, 0.04), mLampHead); head.position.set(-1.2, 5.0, 0);
      l.add(pole, arm, head);
      pole.castShadow = true; l.position.set(x, 0.16, -3.0); l.rotation.y = Math.PI; scene.add(l);
      if (night) { const glow = new THREE.Mesh(new THREE.CircleGeometry(2.4, 24), new THREE.MeshBasicMaterial({ color: '#ffd9e4', transparent: true, opacity: 0.12, depthWrite: false })); glow.rotation.x = -Math.PI / 2; glow.position.set(x + 1.2, 0.18, -3.0); scene.add(glow); }
    }

    /* stations */
    BUS_STOPS.forEach((s, i) => {
      const x = STATION_X[i]!;
      const g = new THREE.Group();
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.05, 2.7, 10), mPole); pole.position.y = 1.5; pole.castShadow = true;
      const panel = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 0.56), new THREE.MeshBasicMaterial({ map: labelTexture(s.name, '#7a2342', '#ffffff') , transparent: true }));
      panel.position.set(0, 2.55, 0.06);
      const back = new THREE.Mesh(new RoundedBoxGeometry(1.52, 0.58, 0.06, 2, 0.05), new THREE.MeshStandardMaterial({ color: '#5c1932', roughness: 0.6 })); back.position.set(0, 2.55, 0); back.castShadow = true;
      const bench = new THREE.Group();
      const mWood = new THREE.MeshStandardMaterial({ color: night ? '#7a2342' : '#912f50', roughness: 0.7 });
      const seat = new THREE.Mesh(new RoundedBoxGeometry(1.5, 0.08, 0.45, 2, 0.03), mWood); seat.position.y = 0.52;
      const bk = new THREE.Mesh(new RoundedBoxGeometry(1.5, 0.4, 0.07, 2, 0.03), mWood); bk.position.set(0, 0.8, -0.2);
      const l1 = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.5, 0.4), mPole), l2 = l1.clone(); l1.position.set(-0.65, 0.25, 0); l2.position.set(0.65, 0.25, 0);
      bench.add(seat, bk, l1, l2); bench.position.set(1.9, 0.16, 0.45); bench.traverse((o) => { if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).castShadow = true; });
      g.add(pole, back, panel);
      g.position.set(x + 3.4, 0.16, 3.3);
      scene.add(g);
      bench.position.set(x - 4.6, 0.16, 6.2);
      scene.add(bench);
    });

    /* clouds */
    const mCloud = new THREE.MeshBasicMaterial({ color: night ? '#7a2342' : '#ffffff', transparent: true, opacity: night ? 0.35 : 0.9, fog: false });
    const clouds: { g: THREE.Group; base: number }[] = [];
    for (let i = 0; i < 7; i++) {
      const g = new THREE.Group();
      for (let k = 0; k < 4; k++) { const s = new THREE.Mesh(new THREE.SphereGeometry(2 + rand() * 2.4, 12, 10), mCloud); s.position.set(k * 3 - 4, rand() * 1.2, rand() * 1.5); s.scale.y = 0.55; g.add(s); }
      g.position.set(0, 26 + rand() * 12, -90 - rand() * 30);
      scene.add(g); clouds.push({ g, base: i * 30 - 90 });
    }

    /* ───── bus ───── */
    const bus = new THREE.Group();
    const mWhite = new THREE.MeshStandardMaterial({ color: '#faf9f9', roughness: 0.38, metalness: 0.05 });
    const mBurg = new THREE.MeshStandardMaterial({ color: '#912f50', roughness: 0.45 });
    const mPink = new THREE.MeshStandardMaterial({ color: '#de9fb3', roughness: 0.5 });
    const mGlass = new THREE.MeshStandardMaterial({ color: '#4d1a2e', roughness: 0.1, metalness: 0.25, emissive: new THREE.Color('#5c1932'), emissiveIntensity: night ? 0.25 : 0.35 });
    const mTire = new THREE.MeshStandardMaterial({ color: '#1d1a1c', roughness: 0.9 });
    const mHub = new THREE.MeshStandardMaterial({ color: '#d7d3d6', roughness: 0.35, metalness: 0.6 });
    const mLampB = new THREE.MeshStandardMaterial({ color: '#fff7f3', emissive: new THREE.Color('#fff3ea'), emissiveIntensity: night ? 4 : 0.35 });
    const body = new THREE.Mesh(new RoundedBoxGeometry(5.3, 1.95, 1.9, 5, 0.3), mWhite); body.position.set(0, 1.35, 0); bus.add(body);
    const roof = new THREE.Mesh(new RoundedBoxGeometry(4.2, 0.1, 1.5, 3, 0.04), mBurg); roof.position.set(-0.2, 2.35, 0); bus.add(roof);
    const stripe = new THREE.Mesh(new RoundedBoxGeometry(5.34, 0.3, 1.94, 3, 0.06), mBurg); stripe.position.set(0, 0.92, 0); bus.add(stripe);
    const stripe2 = new THREE.Mesh(new RoundedBoxGeometry(5.33, 0.06, 1.93, 2, 0.02), mPink); stripe2.position.set(0, 0.73, 0); bus.add(stripe2);
    const bumper = new THREE.Mesh(new RoundedBoxGeometry(5.4, 0.22, 1.96, 3, 0.08), new THREE.MeshStandardMaterial({ color: '#c9c4c8', roughness: 0.5 })); bumper.position.set(0, 0.5, 0); bus.add(bumper);
    for (const sx of [-1, 1]) {
      for (const wx of WIN_X) { const w = new THREE.Mesh(new RoundedBoxGeometry(wx > 1 ? 0.72 : 0.78, 0.66, 0.05, 2, 0.05), mGlass); w.position.set(wx, 1.62, sx * 0.955); bus.add(w); }
      const sign = new THREE.Mesh(new THREE.PlaneGeometry(2.3, 0.26), new THREE.MeshBasicMaterial({ map: labelTexture('MicroAgent', 'transparent', '#ffffff', 512, 56), transparent: true }));
      sign.position.set(-1.25, 0.92, sx * 0.975); if (sx < 0) sign.rotation.y = Math.PI; bus.add(sign);
      const mirror = new THREE.Mesh(new RoundedBoxGeometry(0.1, 0.32, 0.2, 2, 0.04), mGlass); mirror.position.set(2.2, 1.7, sx * 1.07); bus.add(mirror);
    }
    const ws = new THREE.Mesh(new RoundedBoxGeometry(0.05, 0.78, 1.45, 2, 0.05), mGlass); ws.position.set(2.655, 1.62, 0); bus.add(ws);
    for (const z of [-0.62, 0.62]) { const hl = new THREE.Mesh(new RoundedBoxGeometry(0.06, 0.2, 0.34, 2, 0.03), mLampB); hl.position.set(2.66, 0.95, z); bus.add(hl); }
    const grille = new THREE.Mesh(new RoundedBoxGeometry(0.05, 0.22, 0.7, 2, 0.02), new THREE.MeshStandardMaterial({ color: '#8d878c', roughness: 0.4, metalness: 0.5 })); grille.position.set(2.66, 0.95, 0); bus.add(grille);
    for (const z of [-0.5, 0.5]) { const r = new THREE.Mesh(new THREE.BoxGeometry(4, 0.05, 0.05), new THREE.MeshStandardMaterial({ color: '#8d878c', metalness: 0.6, roughness: 0.4 })); r.position.set(-0.2, 2.45, z); bus.add(r); }
    /* door */
    const doorOpening = new THREE.Mesh(new RoundedBoxGeometry(1.0, 1.45, 0.05, 2, 0.04), new THREE.MeshStandardMaterial({ color: '#2a0a16', roughness: 0.8 })); doorOpening.position.set(DOOR_X, 1.28, 0.955); bus.add(doorOpening);
    const door = new THREE.Group(); door.position.set(DOOR_X, 1.28, 0.985);
    const dp = new THREE.Mesh(new RoundedBoxGeometry(1.0, 1.45, 0.05, 2, 0.04), new THREE.MeshStandardMaterial({ color: '#f1eef0', roughness: 0.35 })); door.add(dp);
    const dg = new THREE.Mesh(new RoundedBoxGeometry(0.8, 0.62, 0.03, 2, 0.04), mGlass); dg.position.set(0, 0.34, 0.03); door.add(dg);
    const dh = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.04, 0.04), new THREE.MeshStandardMaterial({ color: '#7d767b' })); dh.position.set(0.32, -0.08, 0.04); door.add(dh);
    bus.add(door);
    /* passengers (face decals in the windows) */
    const mVisor = new THREE.MeshStandardMaterial({ color: '#2a0a16', roughness: 0.25 });
    const pax = BUS_STOPS.map((s, i) => {
      const g = new THREE.Group();
      const head = new THREE.Mesh(new RoundedBoxGeometry(0.46, 0.36, 0.1, 3, 0.1), new THREE.MeshStandardMaterial({ color: s.base, roughness: 0.5 })); g.add(head);
      const f = robotFace(mVisor, 0.8); f.position.set(0, 0, 0.04); g.add(f);
      const ant = new THREE.Mesh(new THREE.CylinderGeometry(0.01, 0.01, 0.12, 6), new THREE.MeshStandardMaterial({ color: s.dark })); ant.position.y = 0.24; g.add(ant);
      const ball = new THREE.Mesh(new THREE.SphereGeometry(0.035, 8, 6), new THREE.MeshStandardMaterial({ color: '#faf9f9' })); ball.position.y = 0.32; g.add(ball);
      g.position.set(WIN_X[SLOT[i]!]!, 1.55, 1.005); g.scale.setScalar(0); bus.add(g); return g;
    });
    /* wheels */
    const wheels: THREE.Group[] = [];
    for (const wx of [-1.65, 1.6]) for (const wz of [-0.86, 0.86]) {
      const grp = new THREE.Group(); grp.position.set(wx, 0.4, wz);
      const arch = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 0.12, 24), new THREE.MeshStandardMaterial({ color: '#1d1a1c', roughness: 0.9 })); arch.rotation.x = Math.PI / 2; arch.position.z = wz > 0 ? 0.04 : -0.04; grp.add(arch);
      const spin = new THREE.Group();
      const tire = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.4, 0.28, 24), mTire); tire.rotation.x = Math.PI / 2; spin.add(tire);
      const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.22, 0.3, 18), mHub); hub.rotation.x = Math.PI / 2; spin.add(hub);
      for (let k = 0; k < 3; k++) { const sp = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.05, 0.32), mTire); sp.rotation.z = (k * Math.PI) / 3; spin.add(sp); }
      grp.add(spin); (grp as THREE.Group & { spin?: THREE.Group }).spin = spin; bus.add(grp); wheels.push(grp);
    }
    bus.traverse((o) => { if ((o as THREE.Mesh).isMesh) { (o as THREE.Mesh).castShadow = true; } });
    bus.position.z = BUS_Z;
    scene.add(bus);
    if (night) {
      const spot = new THREE.SpotLight('#fff1ea', 120, 22, 0.55, 0.6, 1.6);
      spot.position.set(2.5, 0.95, 0); spot.target.position.set(9, 0.2, -0.4); bus.add(spot, spot.target);
    }

    /* agents */
    const agents = BUS_STOPS.map((s, i) => {
      const a = makeAgent(s.base, s.dark);
      a.root.position.set(STATION_X[i]!, 0.16, 3.7);
      a.root.rotation.y = 0.15;
      scene.add(a.root);
      return a;
    });

    /* ───── drawing ───── */
    const tl = makeTimeline(mode === 'auto');
    const segAt = (tc: number) => tl.segs.find((x) => tc >= x.t0 && tc < x.t0 + x.dur) ?? tl.segs[tl.segs.length - 1]!;
    const busX = (tc: number) => { const s = segAt(tc); return s.type === 'drive' ? s.a + (s.b - s.a) * ease((tc - s.t0) / s.dur) : s.a; };

    let lastBx = NaN, bobAmp = 0, lastCount = -1, camX = NaN;
    const tmpLook = new THREE.Vector3();
    const draw = (tcRaw: number, clock: number, dt: number) => {
      const tc = Math.max(0, Math.min(tl.total - 1e-6, tcRaw));
      const bx = busX(tc);
      const dx = Number.isNaN(lastBx) ? 0 : Math.abs(bx - lastBx);
      lastBx = bx;
      bobAmp += (Math.min(1, (dt > 0 ? dx / dt : 0) / 6) - bobAmp) * 0.2;
      bus.position.x = bx;
      bus.position.y = Math.sin(bx * 2.4) * 0.012 * bobAmp;
      bus.rotation.z = Math.sin(bx * 1.3) * 0.004 * bobAmp;
      for (const w of wheels) (w as THREE.Group & { spin: THREE.Group }).spin.rotation.z = -bx / 0.4;
      const s = segAt(tc);
      let open = 0;
      if (s.type === 'dwell') { const t = tc - s.t0; open = t < 0.6 ? ease(t / 0.6) : t < 2.4 ? 1 : t < 3 ? 1 - ease((t - 2.4) / 0.6) : 0; }
      door.position.x = DOOR_X - 0.95 * open;
      let boarded = 0;
      for (let i = 0; i < 4; i++) {
        const A = agents[i]!;
        const tt = tc - tl.S0[i]!;
        const sxw = STATION_X[i]!;
        let z = 3.7, sc = 1, yaw = 0.15, armR = 0.15, armL = -0.15, leg = 0, bob = Math.sin(clock * 2.4 + i) * 0.012, vis = true;
        const wave = -2.5 + Math.sin(clock * 9) * 0.35;
        if (tt < 0) {
          if (mode === 'auto' && tc < 0.9) sc = Math.min(1, tc / 0.9);
          if (bx > tl.bxs[i]! - 11 && bx < tl.bxs[i]! + 0.5) { armR = wave; yaw = 0.0; }
        } else if (tt < 0.4) { armR = wave; yaw = 0; }
        else if (tt < 1.8) {
          const p = ease((tt - 0.4) / 1.4);
          z = 3.7 - 1.75 * p; yaw = -2.2 * Math.min(1, (tt - 0.4) / 0.35) + 0.15; leg = Math.sin(tc * 11) * 0.55; bob = Math.abs(Math.sin(tc * 11)) * 0.05; armR = 0.15 + leg; armL = -0.15 - leg;
        } else if (tt < 2.3) {
          const q = ease((tt - 1.8) / 0.5);
          z = 1.95 - 0.55 * q; yaw = -2.2 + 0.15; sc = 1 - q; leg = Math.sin(tc * 11) * 0.55;
        } else vis = false;
        A.root.visible = vis && sc > 0.01;
        A.root.position.set(sxw, 0.16 + bob, z);
        A.root.rotation.y = yaw;
        A.root.scale.setScalar(Math.max(0.001, sc));
        A.rArm.rotation.z = -armR; A.lArm.rotation.z = -armL;
        A.lLeg.rotation.x = leg; A.rLeg.rotation.x = -leg;
        const pv = tt >= 2.2 ? Math.min(1, (tt - 2.2) / 0.35) : 0;
        if (tt >= 2.2) boarded++;
        pax[i]!.scale.setScalar(Math.max(0.0001, ease(pv) * (1 + 0.15 * Math.sin(Math.min(1, pv) * Math.PI))));
        pax[i]!.visible = pv > 0;
      }
      if (boarded !== lastCount) { lastCount = boarded; cbRef.current?.(boarded); }

      /* camera */
      const el = renderer.domElement;
      const aspect = Math.max(0.3, el.clientWidth / Math.max(1, el.clientHeight));
      const targetW = aspect > 1.3 ? 15 : aspect > 0.8 ? 11 : 8.5;
      const dist = targetW / (2 * Math.tan((FOV * Math.PI) / 360) * aspect);
      const target = mode === 'auto' ? Math.max(2, Math.min(26, bx + 1.4)) : bx + 1.4;
      camX = Number.isNaN(camX) || mode !== 'auto' ? target : camX + (target - camX) * Math.min(1, dt * 2.2);
      camera.aspect = aspect;
      const sh = aspect > 1.3 ? offset : 0;
      camera.position.set(camX - 0.6 - sh + Math.sin(clock * 0.4) * 0.05, 2.1 + dist * 0.02, BUS_Z + dist);
      tmpLook.set(camX + 0.3 - sh, aspect < 1 ? 2.3 : 2.0, BUS_Z);
      camera.lookAt(tmpLook);
      camera.updateProjectionMatrix();
      sun.position.set(camX - 7, 16, 11);
      sun.target.position.set(camX, 0, 0);
      clouds.forEach((c, i) => { c.g.position.x = camX * 0.9 + (((c.base + clock * (0.5 + (i % 3) * 0.2) + 100) % 200) - 100); });
      renderer.render(scene, camera);
    };

    const resize = () => {
      const w = host.clientWidth, h = host.clientHeight;
      if (w > 0 && h > 0) renderer.setSize(w, h, false);
    };
    resize();
    const ro = new ResizeObserver(() => { resize(); needs = true; });
    ro.observe(host);

    let raf = 0, needs = true, visible = true;
    const io = new IntersectionObserver((e) => { visible = e[0]?.isIntersecting ?? true; }, { threshold: 0 });
    io.observe(host);
    let lastP = -1, last = performance.now(), clock = mode === 'auto' ? 3.2 : 0.4, lastRender = 0;
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (!visible || document.hidden) return;
      clock += dt;
      if (mode === 'scroll' && progress) {
        const p = progress.get();
        if (p !== lastP || needs || now - lastRender > 60) { lastP = p; needs = false; lastRender = now; draw(p * tl.total, clock, Math.max(dt, 1 / 120)); }
      } else {
        draw(clock % tl.total, clock, dt);
      }
    };
    raf = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect(); io.disconnect();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh) { m.geometry.dispose(); const mat = m.material as THREE.Material | THREE.Material[]; (Array.isArray(mat) ? mat : [mat]).forEach((x) => x.dispose()); }
      });
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, [mode, progress, theme, offset]);

  return <div ref={hostRef} className={className} role="img" aria-label="A MicroAgent micro-bus stopping at four stations and picking up an AI employee at each one" />;
}

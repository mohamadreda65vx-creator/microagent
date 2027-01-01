import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';

/**
 * A real-time 3D "robot bunny" voice avatar (three.js), built from the same low-poly language as MicroBus3D's
 * agents (rounded boxes, dark visor, glowing eyes, burgundy/cream palette) so it reads as part of the same brand
 * rather than a stock mascot. Always animating — it breathes, blinks and sways its ears even at rest — and reacts
 * live to the conversation: perks up while listening, a slow tilt-and-think while the reply is generated, and a
 * glowing voice bar that pulses with the actual speech amplitude while the TTS audio plays.
 */

export type VoiceAvatarMode = 'idle' | 'listening' | 'thinking' | 'speaking';

export interface Props {
  mode: VoiceAvatarMode;
  /** The <audio> element playing the TTS reply — analysed live to drive the voice bar. Pass the SAME element every render. */
  audioEl: HTMLAudioElement | null;
  className?: string;
}

const ACCENT = { idle: '#c9c4c8', listening: '#de9fb3', thinking: '#e4b75c', speaking: '#ff6f91' } as const;

export default function VoiceAvatar3D({ mode, audioEl, className }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const levelRef = useRef(0); // smoothed 0..1 speech amplitude, read by the render loop

  // Tap the TTS audio element's output once (per element) to drive the voice bar from real amplitude.
  useEffect(() => {
    if (!audioEl) return;
    const tagged = audioEl as HTMLAudioElement & { __voiceAnalyser?: AnalyserNode; __voiceCtx?: AudioContext };
    if (tagged.__voiceAnalyser) return; // createMediaElementSource may only be called once per element
    try {
      const Ctx = window.AudioContext ?? (window as any).webkitAudioContext;
      const ctx: AudioContext = new Ctx();
      const src = ctx.createMediaElementSource(audioEl);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.6;
      src.connect(analyser);
      analyser.connect(ctx.destination);
      tagged.__voiceAnalyser = analyser;
      tagged.__voiceCtx = ctx;
    } catch {
      // Analysis is a bonus (nicer voice bar); playback itself does not depend on it.
    }
  }, [audioEl]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;
    renderer.setClearColor(0x000000, 0);
    renderer.domElement.style.cssText = 'display:block;width:100%;height:100%';
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 30);
    camera.position.set(0, 1.55, 4.1);
    camera.lookAt(0, 1.35, 0);

    scene.add(new THREE.HemisphereLight('#ffffff', '#e6cdd6', 1.3));
    const key = new THREE.DirectionalLight('#fff1ea', 2.4);
    key.position.set(2.2, 3.2, 2.6);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    scene.add(key);
    const rim = new THREE.DirectionalLight('#de9fb3', 0.9);
    rim.position.set(-2.4, 1.6, -2);
    scene.add(rim);

    /* ── bunny-robot bust ── */
    const root = new THREE.Group();
    const mCream = new THREE.MeshStandardMaterial({ color: '#faf9f9', roughness: 0.42, metalness: 0.04 });
    const mBurg = new THREE.MeshStandardMaterial({ color: '#912f50', roughness: 0.48 });
    const mVisor = new THREE.MeshStandardMaterial({ color: '#2a0a16', roughness: 0.25, metalness: 0.2 });
    const mEyeBase = { color: '#ffffff', emissive: new THREE.Color(ACCENT.idle), emissiveIntensity: 1.2 };
    const mEye = new THREE.MeshStandardMaterial(mEyeBase);
    const mBar = new THREE.MeshStandardMaterial({ color: '#2a0a16', emissive: new THREE.Color(ACCENT.idle), emissiveIntensity: 0.6 });

    // hover pad
    const pad = new THREE.Mesh(new THREE.CylinderGeometry(0.95, 1.05, 0.08, 36), mBurg);
    pad.position.y = -0.02;
    pad.receiveShadow = true;
    root.add(pad);
    const padRing = new THREE.Mesh(new THREE.TorusGeometry(0.98, 0.02, 10, 40), new THREE.MeshStandardMaterial({ color: '#faf9f9', emissive: new THREE.Color(ACCENT.idle), emissiveIntensity: 1.4 }));
    padRing.rotation.x = Math.PI / 2;
    padRing.position.y = 0.03;
    root.add(padRing);

    const body = new THREE.Mesh(new RoundedBoxGeometry(1.5, 1.5, 1.0, 4, 0.4), mCream);
    body.position.y = 0.95;
    body.castShadow = true;
    root.add(body);
    const badge = new THREE.Mesh(new THREE.CircleGeometry(0.16, 24), mBurg);
    badge.position.set(0, 1.05, 0.505);
    root.add(badge);

    const headGroup = new THREE.Group();
    headGroup.position.set(0, 2.05, 0);
    root.add(headGroup);
    const head = new THREE.Mesh(new RoundedBoxGeometry(1.15, 0.95, 0.95, 4, 0.3), mCream);
    head.castShadow = true;
    headGroup.add(head);
    const visor = new THREE.Mesh(new RoundedBoxGeometry(0.82, 0.42, 0.1, 3, 0.12), mVisor);
    visor.position.set(0, 0.02, 0.49);
    headGroup.add(visor);
    const eyeL = new THREE.Mesh(new THREE.SphereGeometry(0.075, 16, 12), mEye);
    const eyeR = eyeL.clone();
    eyeL.position.set(-0.19, 0.02, 0.535);
    eyeR.position.set(0.19, 0.02, 0.535);
    headGroup.add(eyeL, eyeR);
    const bar = new THREE.Mesh(new RoundedBoxGeometry(0.34, 0.07, 0.07, 2, 0.03), mBar);
    bar.position.set(0, -0.22, 0.52);
    headGroup.add(bar);

    // ears (each its own pivot group so it can wiggle independently)
    const earPivotL = new THREE.Group();
    const earPivotR = new THREE.Group();
    earPivotL.position.set(-0.32, 0.5, -0.05);
    earPivotR.position.set(0.32, 0.5, -0.05);
    const earMesh = () => new THREE.Mesh(new RoundedBoxGeometry(0.26, 0.85, 0.12, 2, 0.12), mCream);
    const earL = earMesh();
    const earR = earMesh();
    const earInnerL = new THREE.Mesh(new RoundedBoxGeometry(0.14, 0.6, 0.02, 2, 0.06), new THREE.MeshStandardMaterial({ color: '#de9fb3', roughness: 0.6 }));
    const earInnerR = earInnerL.clone();
    earL.position.y = 0.42; earR.position.y = 0.42;
    earInnerL.position.set(0, 0.42, 0.06); earInnerR.position.set(0, 0.42, 0.06);
    earL.castShadow = earR.castShadow = true;
    earPivotL.add(earL, earInnerL);
    earPivotR.add(earR, earInnerR);
    earPivotL.rotation.z = 0.12; earPivotR.rotation.z = -0.12;
    headGroup.add(earPivotL, earPivotR);

    scene.add(root);

    const resize = () => {
      const w = host.clientWidth, h = host.clientHeight;
      if (w > 0 && h > 0) { renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); }
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(host);
    let visible = true;
    const io = new IntersectionObserver((e) => { visible = e[0]?.isIntersecting ?? true; }, { threshold: 0 });
    io.observe(host);

    const tmpColor = new THREE.Color();
    let raf = 0;
    let last = performance.now();
    let clock = 0;
    const fft = new Uint8Array(128);
    const draw = (dt: number) => {
      clock += dt;
      const m = modeRef.current;
      const audio = (audioEl as (HTMLAudioElement & { __voiceAnalyser?: AnalyserNode }) | null)?.__voiceAnalyser;
      let amp = 0;
      if (m === 'speaking' && audio) {
        audio.getByteTimeDomainData(fft);
        let sum = 0;
        for (let i = 0; i < fft.length; i++) { const v = (fft[i]! - 128) / 128; sum += v * v; }
        amp = Math.min(1, Math.sqrt(sum / fft.length) * 4.2);
      }
      levelRef.current += (amp - levelRef.current) * 0.35;
      const level = levelRef.current;

      // idle breathing / float, always running regardless of mode
      const breathe = Math.sin(clock * 1.6) * 0.02;
      root.position.y = breathe + (m === 'speaking' ? level * 0.05 : 0);
      padRing.rotation.z = clock * 0.4;

      // ears: gentle idle sway, perk up when listening, droop-relaxed when thinking
      const sway = Math.sin(clock * 1.1) * 0.05;
      const targetTiltL = m === 'listening' ? -0.18 : m === 'thinking' ? 0.22 : 0.12 + sway;
      const targetTiltR = m === 'listening' ? 0.18 : m === 'thinking' ? -0.22 : -0.12 - sway;
      earPivotL.rotation.z += (targetTiltL - earPivotL.rotation.z) * 0.08;
      earPivotR.rotation.z += (targetTiltR - earPivotR.rotation.z) * 0.08;

      // head: subtle idle turn, tilt while "thinking", tiny bob while speaking
      const idleTurn = Math.sin(clock * 0.5) * 0.06;
      headGroup.rotation.y += ((m === 'thinking' ? 0.22 : idleTurn) - headGroup.rotation.y) * 0.06;
      headGroup.rotation.z += ((m === 'thinking' ? Math.sin(clock * 2.2) * 0.05 : 0) - headGroup.rotation.z) * 0.1;
      headGroup.position.y = 2.05 + (m === 'speaking' ? level * 0.03 : 0);

      // blink, independent of mode
      const blinkPhase = (clock % 3.6) / 3.6;
      const blink = blinkPhase > 0.96 ? 1 - (blinkPhase - 0.96) / 0.04 : 0;
      const eyeScaleY = m === 'thinking' ? 0.55 + Math.sin(clock * 3) * 0.1 : Math.max(0.08, 1 - blink);
      eyeL.scale.y = eyeR.scale.y = eyeScaleY;

      // voice bar: flat line when not speaking, pulses with live amplitude while speaking
      bar.scale.y = m === 'speaking' ? 1 + level * 5 : 1;
      bar.scale.x = m === 'speaking' ? 1 + level * 0.6 : 1;

      // accent color per mode, pulsing brighter when listening/speaking
      const pulse = m === 'listening' ? 0.75 + Math.sin(clock * 5) * 0.25 : m === 'speaking' ? 0.8 + level * 1.4 : 0.5;
      tmpColor.set(ACCENT[m]);
      mEye.emissive.copy(tmpColor); mEye.emissiveIntensity = 0.9 + pulse;
      mBar.emissive.copy(tmpColor); mBar.emissiveIntensity = m === 'speaking' ? 0.6 + level * 2.2 : 0.4;
      (padRing.material as THREE.MeshStandardMaterial).emissive.copy(tmpColor);
      (padRing.material as THREE.MeshStandardMaterial).emissiveIntensity = 0.8 + pulse * 0.8;

      renderer.render(scene, camera);
    };

    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (!visible || document.hidden) return;
      draw(dt);
    };
    raf = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      scene.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.geometry.dispose();
          const mat = mesh.material as THREE.Material | THREE.Material[];
          (Array.isArray(mat) ? mat : [mat]).forEach((x) => x.dispose());
        }
      });
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <div ref={hostRef} className={className} role="img" aria-label="A 3D robot-bunny voice assistant" />;
}

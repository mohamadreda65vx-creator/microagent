import { useEffect, useMemo, useRef, useState } from 'react';
import VoiceAvatar3D, { type VoiceAvatarMode } from '../components/brand/VoiceAvatar3D';

/**
 * Public demo: a voice employee ("سهير" / Soheir) that controls this very page (no login, no tenant).
 * Speech-to-text runs in the browser (Web Speech API, free). Speech OUT is real Gemini TTS from the server
 * (POST /voice-demo/speak). One tap starts a continuous conversation (listen → reply → speak → listen again);
 * a tap at ANY point stops everything immediately, mid-sentence if need be.
 *
 * Playback uses the Web Audio API (AudioContext + AudioBufferSourceNode), not a plain <audio> element. A single
 * AudioContext is created and resumed synchronously inside the button's own click handler (a real user gesture)
 * and reused for the whole session — every reply after that is scheduled on that already-running context, which
 * sidesteps browsers' <audio>-autoplay heuristics entirely (the thing that made earlier attempts go silent) and
 * gives us a real AnalyserNode for the avatar's voice bar for free.
 *
 * See apps/api/src/modules/voice-demo/routes.ts and apps/api/src/ai/tts.ts.
 */

interface Product {
  id: string;
  name: string;
  category: string;
  color: string;
  price: number;
  currency: string;
  sizes: string[];
  image: string;
}

interface Action {
  type: 'search_product' | 'show_product' | 'select_size' | 'select_color' | 'add_to_cart';
  params: Record<string, unknown>;
}

type Mode = 'idle' | 'listening' | 'thinking' | 'speaking' | 'unsupported';

type SpeechRecognitionLike = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  abort: () => void;
};

function getRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  const w = window as any;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

const EMPLOYEE_NAME = 'سهير';

const MODE_LABEL: Record<Mode, string> = {
  idle: `اضغط وكلّم ${EMPLOYEE_NAME}`,
  listening: 'بتسمعك… اضغط عشان توقف',
  thinking: 'بتفكر…',
  speaking: 'بتتكلم… اضغط عشان توقف',
  unsupported: 'المتصفح ده مش بيدعم الصوت',
};

export default function VoiceDemo() {
  const [products, setProducts] = useState<Product[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [selectedSize, setSelectedSize] = useState<string | null>(null);
  const [visible, setVisible] = useState<Set<string> | null>(null);
  const [cart, setCart] = useState<Array<{ id: string; size: string }>>([]);
  const [mode, setMode] = useState<Mode>('idle');
  const [reply, setReply] = useState(''); // سهير's own last spoken line — never the customer's
  const [error, setError] = useState<string | null>(null);
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);

  const activeRef = useRef(false); // whether the conversation session is still "on" (survives re-renders instantly)
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const ctxRef = useRef<AudioContext | null>(null); // created + resumed inside the click gesture, reused all session
  const analyserRef = useRef<AnalyserNode | null>(null);
  const sourceRef = useRef<AudioBufferSourceNode | null>(null); // the currently-playing reply, if any
  const ctrlRef = useRef<AbortController | null>(null);
  const historyRef = useRef<Array<{ role: 'user' | 'assistant'; content: string }>>([]);
  const RecCtor = useMemo(() => getRecognitionCtor(), []);

  useEffect(() => {
    fetch('/api/v1/voice-demo/catalog').then((r) => r.json()).then((j) => setProducts(j.products ?? [])).catch(() => setError('تعذّر تحميل الكتالوج.'));
    if (!RecCtor) setMode('unsupported');
    return () => stopAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openProduct = useMemo(() => products.find((p) => p.id === openId) ?? null, [products, openId]);
  const shown = useMemo(() => (visible ? products.filter((p) => visible.has(p.id)) : products), [products, visible]);

  function applyActions(actions: Action[]) {
    for (const a of actions) {
      if (a.type === 'search_product') {
        const cat = typeof a.params.category === 'string' ? a.params.category.toLowerCase() : null;
        const color = typeof a.params.color === 'string' ? a.params.color.toLowerCase() : null;
        const ids = products.filter((p) => (!cat || p.category.toLowerCase().includes(cat)) && (!color || p.color.toLowerCase().includes(color))).map((p) => p.id);
        setVisible(new Set(ids.length ? ids : products.map((p) => p.id)));
      } else if (a.type === 'show_product' || a.type === 'select_color') {
        const id = String(a.params.id ?? '');
        if (products.some((p) => p.id === id)) { setOpenId(id); setSelectedSize(null); setVisible(null); }
      } else if (a.type === 'select_size') {
        setSelectedSize(String(a.params.size ?? '').toUpperCase());
      } else if (a.type === 'add_to_cart') {
        setOpenId((cur) => {
          setSelectedSize((size) => {
            if (cur && size) setCart((c) => [...c, { id: cur, size }]);
            return size;
          });
          return cur;
        });
      }
    }
  }

  function stopAll() {
    activeRef.current = false;
    try { recRef.current?.abort(); } catch { /* ignore */ }
    try { sourceRef.current?.stop(); } catch { /* ignore */ }
    try { ctrlRef.current?.abort(); } catch { /* ignore */ }
    recRef.current = null; sourceRef.current = null; ctrlRef.current = null;
    setMode('idle');
  }

  function listenOnce() {
    if (!activeRef.current || !RecCtor) return;
    const rec = new RecCtor();
    recRef.current = rec;
    rec.lang = 'ar-EG';
    rec.interimResults = false;
    rec.continuous = false;
    rec.onresult = (e: any) => {
      const text = e.results?.[0]?.[0]?.transcript ?? '';
      if (text.trim()) void sendTurn(text.trim()); else listenOnce();
    };
    rec.onerror = () => stopAll();
    setMode('listening');
    try { rec.start(); } catch { stopAll(); }
  }

  async function sendTurn(message: string) {
    if (!activeRef.current) return;
    setMode('thinking');
    setError(null);
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    try {
      const res = await fetch('/api/v1/voice-demo/turn', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ history: historyRef.current.slice(-10), message }), signal: ctrl.signal });
      const j = await res.json();
      if (!res.ok) throw new Error(j?.error?.message ?? 'Request failed');
      if (!activeRef.current) return;
      const replyText: string = j.reply ?? '';
      const actions: Action[] = Array.isArray(j.actions) ? j.actions : [];
      historyRef.current = [...historyRef.current, { role: 'user', content: message }, { role: 'assistant', content: replyText }];
      setReply(replyText);
      applyActions(actions);
      void speak(replyText);
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      setError((e as Error).message);
      stopAll();
    }
  }

  async function speak(text: string) {
    if (!activeRef.current) return;
    if (!text) return listenOnce();
    const ctx = ctxRef.current;
    const liveAnalyser = analyserRef.current;
    if (!ctx || !liveAnalyser) return listenOnce(); // no audio graph (shouldn't happen — toggle() always makes one)
    setMode('speaking');
    try {
      const res = await fetch('/api/v1/voice-demo/speak', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
      if (!activeRef.current) return;
      if (!res.ok) throw new Error('الرد الصوتي مش شغال دلوقتي.');
      const arrayBuffer = await res.arrayBuffer();
      if (!activeRef.current) return;
      if (ctx.state === 'suspended') await ctx.resume();
      const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
      if (!activeRef.current) return;
      const src = ctx.createBufferSource();
      src.buffer = audioBuffer;
      src.connect(liveAnalyser);
      sourceRef.current = src;
      src.onended = () => { if (sourceRef.current === src) sourceRef.current = null; if (activeRef.current) listenOnce(); };
      src.start();
    } catch (e) {
      // Surface this instead of silently retrying — a silent failure here is exactly what made earlier versions look broken.
      setError((e as Error).message || 'تعذّر تشغيل الصوت.');
      if (activeRef.current) listenOnce();
    }
  }

  function toggle() {
    if (activeRef.current) { stopAll(); return; }
    // Must happen synchronously inside this click handler so the browser treats the audio graph as user-unlocked.
    if (!ctxRef.current) {
      const Ctx = window.AudioContext ?? (window as any).webkitAudioContext;
      const ctx: AudioContext = new Ctx();
      const liveAnalyser = ctx.createAnalyser();
      liveAnalyser.fftSize = 256;
      liveAnalyser.smoothingTimeConstant = 0.6;
      liveAnalyser.connect(ctx.destination);
      ctxRef.current = ctx;
      analyserRef.current = liveAnalyser;
      setAnalyser(liveAnalyser);
    }
    void ctxRef.current.resume();
    activeRef.current = true;
    setReply('');
    setError(null);
    listenOnce();
  }

  const avatarMode: VoiceAvatarMode = mode === 'listening' ? 'listening' : mode === 'thinking' ? 'thinking' : mode === 'speaking' ? 'speaking' : 'idle';

  return (
    <div dir="rtl" className="mx-auto max-w-4xl p-6 pb-40 font-sans">
      <h1 className="mb-1 text-2xl font-bold">متجر تجريبي — موظفة بتتكلم بالصوت</h1>
      <p className="mb-6 text-sm text-neutral-500">
        اضغط على {EMPLOYEE_NAME} في ركن الشاشة وقول لها مثلًا: "عايز سويت شيرت أسود" أو "عندك جزم رياضي؟". هتفضل تتكلم معاك لحد ما تضغط عليها تاني توقف — حتى لو لسه بتتكلم.
      </p>

      {openProduct ? (
        <div className="mb-6 rounded-xl border border-rose-200 bg-rose-50 p-4">
          <div className="flex items-center gap-3">
            <span className="text-4xl">{openProduct.image}</span>
            <div>
              <p className="font-semibold">{openProduct.name}</p>
              <p className="text-sm text-neutral-600">{openProduct.price} {openProduct.currency}</p>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {openProduct.sizes.map((s) => (
              <span key={s} className={`rounded-full border px-3 py-1 text-sm ${selectedSize === s ? 'border-rose-700 bg-rose-700 text-white' : 'border-neutral-300'}`}>{s}</span>
            ))}
          </div>
          {selectedSize ? <p className="mt-2 text-sm text-neutral-600">المقاس المختار: {selectedSize}</p> : null}
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        {shown.map((p) => (
          <button key={p.id} onClick={() => { setOpenId(p.id); setSelectedSize(null); }} className={`rounded-xl border p-3 text-center transition hover:shadow ${openId === p.id ? 'border-rose-700' : 'border-neutral-200'}`}>
            <div className="text-4xl">{p.image}</div>
            <p className="mt-2 text-sm font-medium">{p.name}</p>
            <p className="text-xs text-neutral-500">{p.price} {p.currency}</p>
          </button>
        ))}
      </div>

      <div className="mt-6 rounded-xl bg-neutral-900 p-4 text-white">
        <p className="mb-1 text-sm font-medium">🛒 السلة ({cart.length})</p>
        {cart.length === 0 ? <p className="text-sm text-neutral-400">لسه مفيش حاجة في السلة.</p> : (
          <ul className="text-sm text-neutral-200">
            {cart.map((c, i) => { const p = products.find((x) => x.id === c.id); return <li key={i}>{p?.name} — مقاس {c.size}</li>; })}
          </ul>
        )}
      </div>

      {/* Floating corner widget: a small round bubble with سهير peeking up from the bottom, transparent outside it. */}
      <div className="fixed bottom-5 right-5 z-50 flex flex-col items-end gap-2" dir="rtl">
        {reply ? (
          <div className="max-w-[220px] rounded-2xl rounded-br-sm bg-rose-800 px-3 py-2 text-xs leading-relaxed text-white shadow-lg">
            {reply}
          </div>
        ) : null}
        {error ? <div className="max-w-[220px] rounded-xl bg-red-600 px-3 py-1.5 text-xs text-white shadow">{error}</div> : null}
        <p className="rounded-full bg-neutral-900/80 px-2.5 py-1 text-[11px] text-white shadow">{MODE_LABEL[mode]}</p>
        <button
          onClick={toggle}
          disabled={mode === 'unsupported'}
          aria-label={`تكلم مع ${EMPLOYEE_NAME}`}
          className={`relative size-[88px] overflow-hidden rounded-full bg-gradient-to-b from-white via-rose-50 to-rose-100 shadow-[0_10px_30px_rgba(90,20,40,0.35)] transition active:scale-95 disabled:opacity-50 ${mode === 'listening' ? 'ring-4 ring-rose-300' : ''}`}
        >
          <VoiceAvatar3D mode={avatarMode} analyser={analyser} className="h-full w-full" />
        </button>
        <span className="text-[10px] font-medium text-neutral-500">{EMPLOYEE_NAME}</span>
      </div>
    </div>
  );
}

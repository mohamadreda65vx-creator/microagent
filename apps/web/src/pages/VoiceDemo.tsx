import { useEffect, useMemo, useRef, useState } from 'react';
import VoiceAvatar3D, { type VoiceAvatarMode } from '../components/brand/VoiceAvatar3D';

/**
 * Public demo: a voice employee that controls this very page (no login, no tenant). Speech-to-text runs in the
 * browser (Web Speech API, free). Speech OUT is real Gemini TTS from the server (POST /voice-demo/speak) — a much
 * better voice than the browser's own. One tap starts a continuous conversation (listen → reply → speak → listen
 * again); a tap at ANY point stops everything immediately, mid-sentence if need be.
 *
 * Audio-autoplay note: browsers only allow `audio.play()` on an element that has been "unlocked" by a genuine user
 * gesture. We create ONE <audio> element inside the click handler that starts the session (toggle()) and reuse that
 * same element for every reply for the rest of the session — a fresh `new Audio()` created later, deep inside an
 * async chain, is not reliably treated as gesture-continuation and browsers can silently block it.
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

// A ~0.1s silent WAV — used only to "unlock" the persistent <audio> element inside the user's click gesture.
const SILENT_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

const MODE_LABEL: Record<Mode, string> = {
  idle: 'اضغط وكلّمه',
  listening: 'بسمعك… اضغط عشان توقف',
  thinking: 'بيفكر…',
  speaking: 'بيتكلم… اضغط عشان توقف',
  unsupported: 'المتصفح ده مش بيدعم الصوت',
};

export default function VoiceDemo() {
  const [products, setProducts] = useState<Product[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [selectedSize, setSelectedSize] = useState<string | null>(null);
  const [visible, setVisible] = useState<Set<string> | null>(null);
  const [cart, setCart] = useState<Array<{ id: string; size: string }>>([]);
  const [mode, setMode] = useState<Mode>('idle');
  const [reply, setReply] = useState(''); // the employee's own last spoken line — never the customer's
  const [error, setError] = useState<string | null>(null);
  const [audioEl, setAudioEl] = useState<HTMLAudioElement | null>(null);

  const activeRef = useRef(false); // whether the conversation session is still "on" (survives re-renders instantly)
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null); // the single, gesture-unlocked <audio> element, reused every turn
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
    try { audioRef.current?.pause(); } catch { /* ignore */ }
    try { ctrlRef.current?.abort(); } catch { /* ignore */ }
    recRef.current = null; ctrlRef.current = null;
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
    const audio = audioRef.current;
    if (!audio) return listenOnce(); // no unlocked element (shouldn't happen — toggle() always creates one)
    setMode('speaking');
    try {
      const res = await fetch('/api/v1/voice-demo/speak', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
      if (!activeRef.current) return;
      if (!res.ok) throw new Error('الرد الصوتي مش شغال دلوقتي.');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const prevUrl = audio.dataset.blobUrl;
      audio.src = url;
      audio.dataset.blobUrl = url;
      audio.onended = () => { URL.revokeObjectURL(url); if (activeRef.current) listenOnce(); };
      audio.onerror = () => { URL.revokeObjectURL(url); setError('تعذّر تشغيل الصوت في المتصفح.'); if (activeRef.current) listenOnce(); };
      if (prevUrl) URL.revokeObjectURL(prevUrl);
      await audio.play();
    } catch (e) {
      // Surface this instead of silently retrying — a silent failure here is exactly what made v2 look broken.
      setError((e as Error).message || 'تعذّر تشغيل الصوت.');
      if (activeRef.current) listenOnce();
    }
  }

  function toggle() {
    if (activeRef.current) { stopAll(); return; }
    // Must happen synchronously inside this click handler so the browser treats the element as user-unlocked.
    let audio = audioRef.current;
    if (!audio) {
      audio = new Audio(SILENT_WAV);
      audioRef.current = audio;
      setAudioEl(audio);
    }
    audio.play().catch(() => { /* priming is best-effort; real playback still gets its own error handling */ });
    activeRef.current = true;
    setReply('');
    setError(null);
    listenOnce();
  }

  const avatarMode: VoiceAvatarMode = mode === 'listening' ? 'listening' : mode === 'thinking' ? 'thinking' : mode === 'speaking' ? 'speaking' : 'idle';

  return (
    <div dir="rtl" className="mx-auto max-w-6xl p-6 font-sans">
      <h1 className="mb-1 text-2xl font-bold">متجر تجريبي — موظف بيتكلم بالصوت</h1>
      <p className="mb-6 text-sm text-neutral-500">اضغط على الموظف وقول له مثلًا: "عايز سويت شيرت أسود". هو هيفضل يتكلم معاك لحد ما تضغط عليه تاني يوقف — حتى لو لسه بيتكلم.</p>

      <div className="flex flex-col gap-8 lg:flex-row-reverse">
        {/* Side panel: the 3D avatar. Always animating; only its own spoken reply is ever shown here. */}
        <div className="shrink-0 lg:sticky lg:top-6 lg:self-start">
          <button
            onClick={toggle}
            disabled={mode === 'unsupported'}
            aria-label="تكلم مع الموظف"
            className="block w-full overflow-hidden rounded-2xl border border-rose-100 bg-gradient-to-b from-rose-50 via-white to-rose-50 shadow-xl transition active:scale-[0.98] disabled:opacity-50 lg:w-72"
          >
            <div className="h-72 w-full lg:h-80">
              <VoiceAvatar3D mode={avatarMode} audioEl={audioEl} className="h-full w-full" />
            </div>
            <div className="border-t border-rose-100 bg-white/70 px-4 py-3 text-center">
              <p className="text-sm font-medium text-neutral-700">{MODE_LABEL[mode]}</p>
            </div>
          </button>
          {reply ? (
            <div className="mt-3 rounded-xl bg-rose-800 px-4 py-3 text-sm text-white shadow" dir="rtl">
              {reply}
            </div>
          ) : null}
          {error ? <p className="mt-2 text-sm text-red-600">{error}</p> : null}
        </div>

        {/* Main column: the store itself, which the employee controls live. */}
        <div className="min-w-0 flex-1">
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

          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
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
        </div>
      </div>
    </div>
  );
}

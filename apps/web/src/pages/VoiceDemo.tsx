import { useEffect, useMemo, useRef, useState } from 'react';

/**
 * Public demo: a voice employee that controls this very page (no login, no tenant). Speech-to-text and
 * text-to-speech run in the browser itself (Web Speech API) — free — so the only server call per turn is one
 * short text completion at POST /api/v1/voice-demo/turn. See apps/api/src/modules/voice-demo/routes.ts.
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

type SpeechRecognitionLike = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};

function getRecognition(): SpeechRecognitionLike | null {
  const w = window as any;
  const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return Ctor ? (new Ctor() as SpeechRecognitionLike) : null;
}

function speak(text: string, lang: string, onEnd: () => void) {
  if (!('speechSynthesis' in window) || !text) return onEnd();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = lang;
  u.onend = onEnd;
  u.onerror = onEnd;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(u);
}

const looksArabic = (s: string) => /[\u0600-\u06FF]/.test(s);

export default function VoiceDemo() {
  const [products, setProducts] = useState<Product[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [selectedSize, setSelectedSize] = useState<string | null>(null);
  const [visible, setVisible] = useState<Set<string> | null>(null); // null = show all
  const [cart, setCart] = useState<Array<{ id: string; size: string }>>([]);
  const [history, setHistory] = useState<Array<{ role: 'user' | 'assistant'; content: string }>>([]);
  const [status, setStatus] = useState<'idle' | 'listening' | 'thinking' | 'speaking' | 'unsupported'>('idle');
  const [lastHeard, setLastHeard] = useState('');
  const [error, setError] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);

  useEffect(() => {
    fetch('/api/v1/voice-demo/catalog').then((r) => r.json()).then((j) => setProducts(j.products ?? [])).catch(() => setError('Could not load the catalog.'));
    recognitionRef.current = getRecognition();
    if (!recognitionRef.current) setStatus('unsupported');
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

  async function sendTurn(message: string) {
    setStatus('thinking');
    setError(null);
    try {
      const res = await fetch('/api/v1/voice-demo/turn', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ history: history.slice(-10), message }) });
      const j = await res.json();
      if (!res.ok) throw new Error(j?.error?.message ?? 'Request failed');
      const reply: string = j.reply ?? '';
      const actions: Action[] = Array.isArray(j.actions) ? j.actions : [];
      setHistory((h) => [...h, { role: 'user', content: message }, { role: 'assistant', content: reply }]);
      applyActions(actions);
      setStatus('speaking');
      speak(reply, looksArabic(reply) ? 'ar-EG' : 'en-US', () => setStatus('idle'));
    } catch (e) {
      setError((e as Error).message);
      setStatus('idle');
    }
  }

  function startListening() {
    const rec = recognitionRef.current;
    if (!rec) return;
    rec.lang = 'ar-EG';
    rec.interimResults = false;
    rec.continuous = false;
    rec.onresult = (e: any) => {
      const text = e.results?.[0]?.[0]?.transcript ?? '';
      setLastHeard(text);
      if (text.trim()) void sendTurn(text.trim());
      else setStatus('idle');
    };
    rec.onerror = () => setStatus('idle');
    rec.onend = () => setStatus((s) => (s === 'listening' ? 'idle' : s));
    setStatus('listening');
    setLastHeard('');
    rec.start();
  }

  const micLabel = status === 'listening' ? 'بسمعك…' : status === 'thinking' ? 'بفكر…' : status === 'speaking' ? 'برد عليك…' : 'اضغط وتكلم';

  return (
    <div dir="rtl" className="mx-auto max-w-3xl p-6 font-sans">
      <h1 className="mb-1 text-2xl font-bold">متجر تجريبي — موظف بيتكلم بالصوت</h1>
      <p className="mb-5 text-sm text-neutral-500">اضغط على الميكروفون وقول له مثلًا: "عايز سويت شيرت أسود"، وهو هيسألك اللي محتاجه ويحرك الصفحة قدامك.</p>

      {status === 'unsupported' ? (
        <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">المتصفح ده مش بيدعم التعرف على الصوت. جرب Chrome على الكمبيوتر أو الأندرويد.</p>
      ) : (
        <div className="mb-6 flex items-center gap-4">
          <button
            onClick={startListening}
            disabled={status !== 'idle'}
            className={`flex size-20 items-center justify-center rounded-full text-3xl text-white shadow-lg transition disabled:opacity-60 ${status === 'listening' ? 'animate-pulse bg-red-600' : 'bg-rose-700'}`}
            aria-label="تكلم"
          >
            🎤
          </button>
          <div>
            <p className="font-medium">{micLabel}</p>
            {lastHeard ? <p className="text-sm text-neutral-500">سمعت: «{lastHeard}»</p> : null}
            {error ? <p className="text-sm text-red-600">{error}</p> : null}
          </div>
        </div>
      )}

      {history.length > 0 ? (
        <div className="mb-6 max-h-40 space-y-1 overflow-y-auto rounded-lg bg-neutral-50 p-3 text-sm">
          {history.slice(-6).map((m, i) => (
            <p key={i} className={m.role === 'user' ? 'text-neutral-700' : 'font-medium text-rose-800'}>
              {m.role === 'user' ? '🧑 ' : '🤖 '} {m.content}
            </p>
          ))}
        </div>
      ) : null}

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
    </div>
  );
}

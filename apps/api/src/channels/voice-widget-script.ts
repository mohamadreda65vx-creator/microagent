/**
 * The embeddable voice employee, served at /api/v1/voice-widget.js. Install with:
 *   <script src="https://YOUR-DOMAIN/api/v1/voice-widget.js" async></script>
 * Plain JS, no dependencies, Shadow DOM so the host page's CSS cannot break it.
 *
 * One tap starts a continuous spoken conversation (listen → reply → speak → listen again, automatically) against
 * the public /voice-demo endpoints; a tap at ANY point — mid-sentence, mid-answer, whenever — stops everything
 * immediately: the in-flight request is aborted, the audio is cut, and the microphone closes. There is no
 * "wait for the sentence to finish": stop means stop.
 *
 * This widget has no page of its own to control, so each action the employee proposes (show_product, add_to_cart,
 * ...) is dispatched as a `microagent-voice-action` CustomEvent on `window` instead of being applied directly —
 * a host site can listen for it and move its own page. Today that's a documented hook for later; the demo page at
 * /voice-demo applies the very same actions to itself directly, as a worked example.
 */
export const VOICE_WIDGET_SCRIPT = String.raw`(function () {
  if (window.__microagentVoiceWidget) return;
  window.__microagentVoiceWidget = true;
  var script = document.currentScript;
  if (!script) { var all = document.getElementsByTagName('script'); script = all[all.length - 1]; }
  var base = new URL(script.src).origin + '/api/v1/voice-demo';
  var Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
  var lang = (navigator.language || 'en-US').toLowerCase().indexOf('ar') === 0 ? 'ar-EG' : (navigator.language || 'en-US');

  var state = { active: false, mode: 'idle', rec: null, audio: null, ctrl: null, history: [] };

  function el(tag, cls) { var n = document.createElement(tag); if (cls) n.className = cls; return n; }

  var host = document.createElement('div');
  host.style.cssText = 'all:initial;position:fixed;left:20px;bottom:20px;z-index:2147483000;';
  var root = host.attachShadow({ mode: 'open' });
  var css = document.createElement('style');
  css.textContent =
    ':host{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}*{box-sizing:border-box}' +
    '.wrap{display:flex;flex-direction:column;align-items:center;gap:6px}' +
    '.ring{position:absolute;inset:-8px;border-radius:50%;border:3px solid #8B1E3F;opacity:0;}' +
    '.btn{position:relative;width:64px;height:64px;border-radius:50%;border:0;background:#fff;box-shadow:0 8px 24px rgba(0,0,0,.25);cursor:pointer;font-size:30px;display:flex;align-items:center;justify-content:center;transition:transform .15s}' +
    '.btn:active{transform:scale(.94)}' +
    '.ears{position:absolute;top:-10px;width:100%;display:flex;justify-content:space-between;padding:0 6px;pointer-events:none}' +
    '.ears span{width:10px;height:20px;background:#fff;border-radius:6px 6px 0 0;box-shadow:0 4px 10px rgba(0,0,0,.15)}' +
    '.mode-listening .ring{opacity:1;animation:pulse 1.1s ease-out infinite}' +
    '.mode-thinking .face{animation:spin 1s linear infinite}' +
    '.mode-speaking .face{animation:bounce .35s ease-in-out infinite alternate}' +
    '@keyframes pulse{0%{transform:scale(1);opacity:.7}100%{transform:scale(1.55);opacity:0}}' +
    '@keyframes spin{50%{transform:rotate(180deg)}100%{transform:rotate(360deg)}}' +
    '@keyframes bounce{from{transform:scale(1)}to{transform:scale(1.18)}}' +
    '.label{font-size:11px;color:#fff;background:#222;padding:3px 9px;border-radius:10px;opacity:.9;max-width:160px;text-align:center}';
  var wrap = el('div', 'wrap mode-idle');
  var btn = el('button', 'btn'); btn.setAttribute('aria-label', 'Talk');
  var ring = el('div', 'ring');
  var ears = el('div', 'ears'); ears.appendChild(el('span')); ears.appendChild(el('span'));
  var face = el('span', 'face'); face.textContent = '\u{1F430}'; // rabbit face — the robot bunny avatar
  btn.appendChild(ring); btn.appendChild(ears); btn.appendChild(face);
  var label = el('div', 'label'); label.style.display = 'none'; label.textContent = '\u{1F399}\u{FE0F}';
  wrap.appendChild(btn); wrap.appendChild(label);
  root.appendChild(css); root.appendChild(wrap);
  document.body.appendChild(host);

  if (!Rec) { label.style.display = 'block'; label.textContent = 'Voice not supported here'; btn.disabled = true; return; }

  function setMode(m) {
    state.mode = m;
    wrap.className = 'wrap mode-' + m;
    label.style.display = m === 'idle' ? 'none' : 'block';
    label.textContent = m === 'listening' ? 'Listening… tap to stop' : m === 'thinking' ? 'Thinking…' : m === 'speaking' ? 'Speaking… tap to stop' : '';
  }

  function stopAll() {
    state.active = false;
    try { state.rec && state.rec.abort(); } catch (e) {}
    try { state.audio && state.audio.pause(); } catch (e) {}
    try { state.ctrl && state.ctrl.abort(); } catch (e) {}
    state.rec = null; state.audio = null; state.ctrl = null;
    setMode('idle');
  }

  function listenOnce() {
    if (!state.active) return;
    var rec = new Rec();
    state.rec = rec;
    rec.lang = lang; rec.interimResults = false; rec.continuous = false;
    rec.onresult = function (e) {
      var t = (e.results && e.results[0] && e.results[0][0] && e.results[0][0].transcript) || '';
      if (t.trim()) sendTurn(t.trim()); else listenOnce();
    };
    rec.onerror = function () { stopAll(); };
    setMode('listening');
    try { rec.start(); } catch (e) { stopAll(); }
  }

  function sendTurn(message) {
    if (!state.active) return;
    setMode('thinking');
    var ctrl = new AbortController(); state.ctrl = ctrl;
    fetch(base + '/turn', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ history: state.history.slice(-10), message: message }), signal: ctrl.signal })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!state.active) return;
        state.history.push({ role: 'user', content: message });
        state.history.push({ role: 'assistant', content: j.reply || '' });
        (j.actions || []).forEach(function (a) { window.dispatchEvent(new CustomEvent('microagent-voice-action', { detail: a })); });
        window.dispatchEvent(new CustomEvent('microagent-voice-reply', { detail: { text: j.reply || '' } }));
        speak(j.reply || '');
      })
      .catch(function () { if (state.active) listenOnce(); });
  }

  function speak(text) {
    if (!state.active) return;
    if (!text) { listenOnce(); return; }
    setMode('speaking');
    fetch(base + '/speak', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: text }) })
      .then(function (r) { if (!r.ok) throw new Error('tts'); return r.blob(); })
      .then(function (blob) {
        if (!state.active) return;
        var url = URL.createObjectURL(blob);
        var audio = new Audio(url);
        state.audio = audio;
        audio.onended = function () { URL.revokeObjectURL(url); if (state.active) listenOnce(); };
        audio.onerror = function () { URL.revokeObjectURL(url); if (state.active) listenOnce(); };
        audio.play().catch(function () { if (state.active) listenOnce(); });
      })
      .catch(function () { if (state.active) listenOnce(); });
  }

  btn.addEventListener('click', function () {
    if (!state.active) { state.active = true; listenOnce(); } else { stopAll(); }
  });
})();
`;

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
 *
 * Audio-unlock: playback runs through the Web Audio API (AudioContext + AudioBufferSourceNode), not a plain
 * <audio> element. One AudioContext is created and resumed synchronously inside the button's own click handler (a
 * real user gesture) and reused for the whole session — every reply after that is scheduled on that already-running
 * context, which sidesteps <audio>-autoplay heuristics entirely (the thing that made a plain <audio> element go
 * silent) and gives the voice bar a real AnalyserNode for free.
 *
 * This stays plain CSS (no three.js/WebGL) on purpose: it ships to arbitrary third-party sites over one <script>
 * tag, so bundle size and zero dependencies matter more here than on the first-party /voice-demo page, which has
 * the full 3D avatar. The glow ring is still driven by the *real* speech amplitude (Web Audio AnalyserNode on the
 * reply audio), not a canned animation, so it still reads as actually talking rather than a looping GIF.
 */
export const VOICE_WIDGET_SCRIPT = String.raw`(function () {
  if (window.__microagentVoiceWidget) return;
  window.__microagentVoiceWidget = true;
  var script = document.currentScript;
  if (!script) { var all = document.getElementsByTagName('script'); script = all[all.length - 1]; }
  var base = new URL(script.src).origin + '/api/v1/voice-demo';
  var Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
  var lang = (navigator.language || 'en-US').toLowerCase().indexOf('ar') === 0 ? 'ar-EG' : (navigator.language || 'en-US');

  var state = { active: false, mode: 'idle', rec: null, ctx: null, analyser: null, source: null, ctrl: null, history: [], raf: 0 };

  function el(tag, cls) { var n = document.createElement(tag); if (cls) n.className = cls; return n; }

  var host = document.createElement('div');
  host.style.cssText = 'all:initial;position:fixed;left:20px;bottom:20px;z-index:2147483000;';
  var root = host.attachShadow({ mode: 'open' });
  var css = document.createElement('style');
  css.textContent =
    ':host{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}*{box-sizing:border-box}' +
    '.wrap{display:flex;flex-direction:column;align-items:center;gap:6px}' +
    '.ring{position:absolute;inset:-10px;border-radius:50%;border:3px solid #de9fb3;opacity:0;pointer-events:none}' +
    '.btn{position:relative;width:68px;height:68px;border-radius:50%;border:0;cursor:pointer;display:flex;align-items:center;justify-content:center;' +
      'background:radial-gradient(circle at 32% 28%,#fff 0%,#faf3f5 45%,#f0dbe2 100%);' +
      'box-shadow:0 10px 26px rgba(90,20,40,.28),inset 0 1px 2px rgba(255,255,255,.9),inset 0 -6px 10px rgba(145,47,80,.12);' +
      'transition:transform .15s;animation:breathe 3.6s ease-in-out infinite}' +
    '.btn:active{transform:scale(.94)}' +
    '.face{position:relative;width:60%;height:60%;display:flex;align-items:center;justify-content:center}' +
    '.ears{position:absolute;top:-16px;width:100%;display:flex;justify-content:space-between;padding:0 10px;pointer-events:none}' +
    '.ears span{width:11px;height:24px;border-radius:7px 7px 3px 3px;background:linear-gradient(180deg,#fff,#f3dfe5);box-shadow:0 3px 8px rgba(90,20,40,.18);transform-origin:bottom center;animation:sway 2.6s ease-in-out infinite}' +
    '.ears span:last-child{animation-delay:.4s}' +
    '.eye{width:7px;height:7px;border-radius:50%;background:#912f50;margin:0 4px;box-shadow:0 0 6px 1px rgba(145,47,80,.5)}' +
    '.bar{position:absolute;bottom:14px;left:50%;width:22px;height:5px;border-radius:3px;background:#912f50;transform:translateX(-50%) scaleY(1);transform-origin:center;transition:transform .06s linear,background .2s}' +
    '.mode-listening .ring{opacity:1;animation:pulse 1.1s ease-out infinite}' +
    '.mode-listening .eye{background:#de9fb3;box-shadow:0 0 8px 2px rgba(222,159,179,.8)}' +
    '.mode-thinking .btn{animation:breathe 3.6s ease-in-out infinite,tilt 1.6s ease-in-out infinite}' +
    '.mode-thinking .eye{animation:blink 1s ease-in-out infinite}' +
    '.mode-speaking .bar{background:#de9fb3}' +
    '@keyframes breathe{0%,100%{transform:translateY(0) scale(1)}50%{transform:translateY(-3px) scale(1.015)}}' +
    '@keyframes sway{0%,100%{transform:rotate(-6deg)}50%{transform:rotate(6deg)}}' +
    '@keyframes pulse{0%{transform:scale(1);opacity:.7}100%{transform:scale(1.6);opacity:0}}' +
    '@keyframes tilt{0%,100%{transform:rotate(0)}50%{transform:rotate(-4deg)}}' +
    '@keyframes blink{0%,92%,100%{transform:scaleY(1)}96%{transform:scaleY(.15)}}' +
    '.label{font-size:11px;color:#fff;background:#2a0a16;padding:3px 9px;border-radius:10px;opacity:.92;max-width:170px;text-align:center}' +
    '.name{font-size:10px;font-weight:600;color:#5c1932;opacity:.85}';
  var employeeName = lang.toLowerCase().indexOf('ar') === 0 ? '\u0633\u0647\u064a\u0631' : 'Soheir'; // سهير
  var wrap = el('div', 'wrap mode-idle');
  var btn = el('button', 'btn'); btn.setAttribute('aria-label', 'Talk to ' + employeeName);
  var ring = el('div', 'ring');
  var ears = el('div', 'ears'); ears.appendChild(el('span')); ears.appendChild(el('span'));
  var face = el('div', 'face');
  var eyeL = el('span', 'eye'); var eyeR = el('span', 'eye');
  face.appendChild(eyeL); face.appendChild(eyeR);
  var bar = el('div', 'bar');
  btn.appendChild(ring); btn.appendChild(ears); btn.appendChild(face); btn.appendChild(bar);
  var label = el('div', 'label'); label.style.display = 'none';
  var name = el('div', 'name'); name.textContent = employeeName;
  wrap.appendChild(btn); wrap.appendChild(label); wrap.appendChild(name);
  root.appendChild(css); root.appendChild(wrap);
  document.body.appendChild(host);

  if (!Rec) { label.style.display = 'block'; label.textContent = 'Voice not supported here'; btn.disabled = true; return; }

  function setMode(m) {
    state.mode = m;
    wrap.className = 'wrap mode-' + m;
    label.style.display = m === 'idle' ? 'none' : 'block';
    label.textContent = m === 'listening' ? 'Listening… tap to stop' : m === 'thinking' ? 'Thinking…' : m === 'speaking' ? 'Speaking… tap to stop' : '';
    if (m !== 'speaking') { bar.style.transform = 'translateX(-50%) scaleY(1)'; }
  }

  function meterLoop() {
    state.raf = requestAnimationFrame(meterLoop);
    if (state.mode !== 'speaking' || !state.analyser) return;
    var data = new Uint8Array(state.analyser.fftSize);
    state.analyser.getByteTimeDomainData(data);
    var sum = 0;
    for (var i = 0; i < data.length; i++) { var v = (data[i] - 128) / 128; sum += v * v; }
    var amp = Math.min(1, Math.sqrt(sum / data.length) * 4.5);
    bar.style.transform = 'translateX(-50%) scaleY(' + (1 + amp * 5.5).toFixed(2) + ')';
  }
  state.raf = requestAnimationFrame(meterLoop);

  function stopAll() {
    state.active = false;
    try { state.rec && state.rec.abort(); } catch (e) {}
    try { state.source && state.source.stop(); } catch (e) {}
    try { state.ctrl && state.ctrl.abort(); } catch (e) {}
    state.rec = null; state.source = null; state.ctrl = null;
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
    var ctx = state.ctx, analyser = state.analyser;
    if (!ctx || !analyser) { listenOnce(); return; } // no audio graph — shouldn't happen, the click handler always makes one
    setMode('speaking');
    fetch(base + '/speak', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: text }) })
      .then(function (r) { if (!r.ok) throw new Error('tts'); return r.arrayBuffer(); })
      .then(function (buf) {
        if (!state.active) return;
        var resumed = ctx.state === 'suspended' ? ctx.resume() : Promise.resolve();
        return resumed.then(function () { return ctx.decodeAudioData(buf); });
      })
      .then(function (audioBuffer) {
        if (!audioBuffer || !state.active) return;
        var src = ctx.createBufferSource();
        src.buffer = audioBuffer;
        src.connect(analyser);
        state.source = src;
        src.onended = function () { if (state.source === src) state.source = null; if (state.active) listenOnce(); };
        src.start();
      })
      .catch(function () {
        label.style.display = 'block'; label.textContent = 'Voice reply failed — listening again';
        if (state.active) listenOnce();
      });
  }

  btn.addEventListener('click', function () {
    if (state.active) { stopAll(); return; }
    // Created + resumed synchronously inside this real click so the browser treats it as user-unlocked, then reused
    // for the rest of the session (a later new Audio()/AudioContext deep in an async chain can get silently blocked).
    if (!state.ctx) {
      try {
        var Ctx = window.AudioContext || window.webkitAudioContext;
        var ctx = new Ctx();
        var analyser = ctx.createAnalyser();
        analyser.fftSize = 256; analyser.smoothingTimeConstant = 0.6;
        analyser.connect(ctx.destination);
        state.ctx = ctx; state.analyser = analyser;
      } catch (e) {
        label.style.display = 'block'; label.textContent = 'Voice reply not supported here';
        return;
      }
    }
    state.ctx.resume();
    state.active = true;
    listenOnce();
  });
})();
`;

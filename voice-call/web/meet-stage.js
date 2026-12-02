/*
 * The Meet bot's tile: what the meeting sees as Shumabit's camera.
 *
 * Like the /talk call screen: the bot's persona sticker (persona.json from
 * the talk service, faces and looks from call-logic.js) with waves spreading
 * from its edge, warm while Shumabit is heard, blue while the meeting talks,
 * gold while a task is open; under it the status line: Listening, Thinking,
 * Speaking or Working on a task. Without a persona it shows a simple orb.
 *
 * `state()` gives { audible, thinking, working } each frame, `levels()` the
 * meeting's and the bot's voice levels (0..1). The page loads it as a plain
 * script after call-logic.js; it defines window.MeetStage.
 */
(function (root, factory) {
  const api = factory(root.TalkLogic);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MeetStage = api;
}(typeof self !== 'undefined' ? self : this, function (L) {
  'use strict';

  // Which status line goes with the bot's state now.
  function statusText({ audible, thinking, working }) {
    if (audible) return 'Speaking';
    if (working) return 'Working on a task';
    if (thinking) return 'Thinking…';
    return 'Listening';
  }

  function createMeetStage({ base, canvas, sticker, status, state, levels, doc = document, win = window }) {
    const g = canvas.getContext('2d');
    const P = L.PERSONA;
    const persona = { imgs: new Map(), shown: null, manifest: null };
    const waves = [];
    const silhouettes = new Map();
    let lastWaveAt = 0;
    let level = 0;
    let lastStatus = '';
    let lastStyle = { transform: '', filter: '' };
    let stopped = false;
    const t0 = win.performance.now();
    // A timer, not requestAnimationFrame: the bot's browser renders the page
    // for a camera and may not run animation frames.
    const next = () => { if (!stopped) win.setTimeout(() => frame(win.performance.now()), 33); };

    function usePersona(m) {
      persona.manifest = m;
      for (const url of new Set(Object.values(m.images))) {
        const img = doc.createElement('img');
        img.alt = '';
        img.decoding = 'async';
        img.src = new URL(url, base).href;
        sticker.appendChild(img);
        persona.imgs.set(url, img);
      }
      canvas.width = P.SIZE;
      canvas.height = P.SIZE;
      sticker.hidden = false;
    }

    function shownImage() {
      const img = persona.imgs.get(persona.shown);
      return img && img.complete && img.naturalWidth > 0 ? img : null;
    }

    function silhouette(img, tone) {
      const key = `${img.src}|${tone}`;
      if (silhouettes.has(key)) return silhouettes.get(key);
      const r = L.stickerRect(img.naturalWidth, img.naturalHeight);
      const pad = 3 * P.WAVE_BLUR;
      const tint = doc.createElement('canvas');
      tint.width = Math.ceil(r.w);
      tint.height = Math.ceil(r.h);
      const tc = tint.getContext('2d');
      tc.drawImage(img, 0, 0, tint.width, tint.height);
      tc.globalCompositeOperation = 'source-in';
      tc.fillStyle = `rgb(${L.LOOK_COLORS[tone].join(',')})`;
      tc.fillRect(0, 0, tint.width, tint.height);
      const out = doc.createElement('canvas');
      out.width = tint.width + 2 * pad;
      out.height = tint.height + 2 * pad;
      const oc = out.getContext('2d');
      oc.filter = `blur(${P.WAVE_BLUR}px)`;
      oc.drawImage(tint, pad, pad);
      silhouettes.set(key, out);
      return out;
    }

    function drawPersona(t, now, st, lv) {
      const c = P.SIZE / 2;
      const face = st.working ? 'working' : 'happy';
      const url = persona.manifest.images[face];
      if (url !== persona.shown) {
        persona.shown = url;
        for (const [src, img] of persona.imgs) img.classList.toggle('on', src === url);
      }
      const userTalking = !st.audible && L.isSpeech(lv.input);
      const target = st.audible ? Math.min(1, lv.output * 1.6) : userTalking ? Math.min(1, lv.input * 1.6) : 0;
      level += (target - level) * 0.2;
      const look = L.personaLook({ speaking: st.audible, userTalking, working: st.working, level, t, reducedMotion: false });
      if (look.wave && now - lastWaveAt >= P.WAVE_EVERY_MS) {
        waves.push({ born: now, tone: look.wave, strength: level });
        lastWaveAt = now;
      }
      while (waves.length && now - waves[0].born >= P.WAVE_MS) waves.shift();
      g.clearRect(0, 0, P.SIZE, P.SIZE);
      const img = waves.length ? shownImage() : null;
      if (img) {
        const r = L.stickerRect(img.naturalWidth, img.naturalHeight);
        const pad = 3 * P.WAVE_BLUR;
        for (const w of waves) {
          const { scale, alpha } = L.personaWave((now - w.born) / P.WAVE_MS, w.strength);
          const ww = (r.w + 2 * pad) * scale;
          const hh = (r.h + 2 * pad) * scale;
          g.globalAlpha = alpha;
          g.drawImage(silhouette(img, w.tone), c - ww / 2, c - hh / 2, ww, hh);
        }
        g.globalAlpha = 1;
      }
      const style = L.personaStyle(look, canvas.clientWidth || 0);
      if (style.transform !== lastStyle.transform) sticker.style.transform = style.transform;
      if (style.filter !== lastStyle.filter) sticker.style.filter = style.filter;
      lastStyle = style;
    }

    // Without a persona: a plain orb, warm while heard, gold while working.
    function drawOrb(t, st, lv) {
      const W = canvas.width;
      const H = canvas.height;
      const tone = st.audible ? 'agent' : st.working ? 'working' : L.isSpeech(lv.input) ? 'user' : 'calm';
      const amp = st.audible ? Math.min(1, lv.output * 1.6) : 0.1 + 0.05 * Math.sin(t * 2);
      g.clearRect(0, 0, W, H);
      g.beginPath();
      g.arc(W / 2, H / 2, Math.min(W, H) * (0.28 + 0.06 * amp), 0, Math.PI * 2);
      g.fillStyle = `rgb(${L.LOOK_COLORS[tone].join(',')})`;
      g.fill();
    }

    function frame(nowMs) {
      const t = (nowMs - t0) / 1000;
      const now = Date.now();
      let st;
      let lv;
      try { st = state(); lv = levels(); } catch (e) { st = { audible: false, thinking: false, working: false }; lv = { input: 0, output: 0 }; }
      if (persona.manifest) drawPersona(t, now, st, lv); else drawOrb(t, st, lv);
      const text = statusText(st);
      if (text !== lastStatus) { status.textContent = text; lastStatus = text; }
      next();
    }

    async function start() {
      try {
        const res = await fetch(new URL('persona/persona.json', base), { credentials: 'omit', cache: 'no-cache' });
        const m = res.ok ? await res.json() : null;
        if (L.validPersona(m)) usePersona(m);
      } catch (e) { /* the orb stays */ }
      next();
    }

    /** Stops drawing; the status line keeps its last text (a final state). */
    function stop(text) {
      stopped = true;
      if (text) status.textContent = text;
    }

    return { start, stop };
  }

  return { createMeetStage, statusText };
}));

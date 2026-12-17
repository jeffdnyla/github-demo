/*
 * Nearfield: a near-vision perceptual-learning training prototype.
 *
 * An original implementation of methods from published perceptual-learning
 * research on presbyopia (Polat et al. 2012, Sci Rep 2:278; Lev et al. 2014,
 * Sci Rep 4:7251):
 *   - Task A: collinear-flanker Gabor contrast detection, 2-interval forced
 *     choice, 3-down/1-up staircase on log contrast.
 *   - Task B: backward-masked orientation discrimination, 3-down/1-up
 *     staircase on stimulus duration (processing speed).
 *   - Tumbling-E near-acuity test (logMAR, letter-by-letter scoring).
 * Everything runs in the browser; data is kept in localStorage.
 * This is a research prototype, not a medical device.
 */
(() => {
  'use strict';

  // ---------- constants ----------
  const STORE_KEY = 'nearfield.v1';
  const PROGRAM_SESSIONS = 40;
  const SESSION_MAX_MS = 10 * 60 * 1000;
  const TRIALS_PER_BLOCK = 40;
  const GAMMA = 2.2; // assumed display gamma
  const MEAN_LUM = 0.5;
  const BG_GREY = Math.round(255 * Math.pow(MEAN_LUM, 1 / GAMMA));
  const CARD_WIDTH_MM = 85.6; // ISO/IEC 7810 ID-1 (credit card)
  const SF_LEVELS = [3, 6, 9, 12]; // cycles per degree
  const SEPARATIONS = [3, 4, 6, 2, 8]; // target-flanker distance in wavelengths
  const FLANKER_CONTRAST = 0.6;

  const app = document.getElementById('app');
  const $ = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

  // ---------- storage ----------
  const blank = () => ({ profile: null, calib: null, sessions: [], acuity: [] });
  function load() {
    try { return Object.assign(blank(), JSON.parse(localStorage.getItem(STORE_KEY)) || {}); }
    catch { return blank(); }
  }
  let db = load();
  const save = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify(db)); } catch { /* storage unavailable */ } };

  // ---------- account sync (only when hosted as a Claude artifact) ----------
  // Each item is one private document under data/users/<id>: profile, calib,
  // s-0001…, a-001… . Without the host, the app uses localStorage only.
  let remote = null; // collection reference, once connected
  let busy = false; // true while a test or session is on screen
  const pad = (n, w) => String(n).padStart(w, '0');
  const docs = () => {
    const out = {};
    if (db.profile) out.profile = db.profile;
    if (db.calib) out.calib = db.calib;
    db.sessions.forEach((s) => { out['s-' + pad(s.index, 4)] = s; });
    db.acuity.forEach((a, i) => { out['a-' + pad(i + 1, 3)] = a; });
    return out;
  };
  async function put(id, body) {
    if (!remote) return;
    try { await remote.doc(id).set(JSON.parse(JSON.stringify(body))); }
    catch (e) { console.warn('sync failed', id, e && e.code); }
  }
  async function connect() {
    if (!window.claude?.use) return;
    try {
      const [store, user] = await Promise.all([claude.use('db'), claude.use('user')]);
      const id = store && user ? await user.id() : null;
      if (!id) return;
      const col = store.collection('data/users/' + id);
      const snap = await Promise.race([col.get(), sleep(10000).then(() => null)]);
      if (!snap || snap.metadata.fromCache) return; // can't confirm what's stored: don't overwrite
      remote = col;
      const got = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
      const merged = Object.assign({}, docs(), got);
      db = {
        profile: merged.profile || null, calib: merged.calib || null,
        sessions: Object.keys(merged).filter((k) => k.startsWith('s-')).sort().map((k) => merged[k]),
        acuity: Object.keys(merged).filter((k) => k.startsWith('a-')).sort().map((k) => merged[k]),
      };
      save();
      for (const [k, v] of Object.entries(docs())) if (!(k in got)) await put(k, v); // upload local-only items
      if (!busy && Object.keys(got).length) boot();
    } catch (e) { console.warn('account sync unavailable', e && e.code); }
  }

  // ---------- geometry ----------
  // CSS px per degree of visual angle at the calibrated viewing distance.
  const pxPerDeg = () => db.calib.distanceMm * Math.tan(Math.PI / 180) * db.calib.pxPerMm;
  const pxPerArcmin = () => db.calib.distanceMm * Math.tan(Math.PI / 10800) * db.calib.pxPerMm;

  async function measureFrameMs() {
    const t = [];
    for (let i = 0; i < 31; i++) t.push(await nextFrame());
    const d = t.slice(1).map((v, i) => v - t[i]).sort((a, b) => a - b);
    return d[Math.floor(d.length / 2)] || 16.67;
  }

  // ---------- staircase ----------
  class Staircase {
    // 3-down/1-up: converges on ~79% correct.
    constructor({ start, step, min, max }) {
      Object.assign(this, { value: start, step, min, max, streak: 0, lastDir: 0, reversals: [], trials: 0 });
    }
    update(correct) {
      this.trials++;
      let dir = 0;
      if (correct) { if (++this.streak >= 3) { this.streak = 0; dir = -1; } }
      else { this.streak = 0; dir = +1; }
      if (dir) {
        if (this.lastDir && dir !== this.lastDir) this.reversals.push(this.value);
        this.lastDir = dir;
        this.value = Math.min(this.max, Math.max(this.min, this.value + dir * this.step));
      }
    }
    get done() { return this.reversals.length >= 10; }
    threshold() {
      const r = this.reversals.slice(-6);
      return r.length ? r.reduce((a, b) => a + b, 0) / r.length : this.value;
    }
  }

  // ---------- stimulus rendering ----------
  // Sums Gabor patches into a linear-luminance buffer, then gamma-encodes it
  // with random dithering so contrasts below one 8-bit step stay correct on average.
  function renderFrame(w, h, gabors) {
    const lum = new Float32Array(w * h);
    for (const g of gabors) {
      const { x, y, lambda, theta, contrast, phase = 0 } = g;
      const sigma = g.sigma ?? lambda;
      const r = Math.ceil(sigma * 3);
      const c = Math.cos(theta), s = Math.sin(theta);
      const x0 = Math.max(0, Math.floor(x - r)), x1 = Math.min(w, Math.ceil(x + r));
      const y0 = Math.max(0, Math.floor(y - r)), y1 = Math.min(h, Math.ceil(y + r));
      const k = (2 * Math.PI) / lambda, s2 = 2 * sigma * sigma;
      for (let py = y0; py < y1; py++) {
        const dy = py - y;
        for (let px = x0; px < x1; px++) {
          const dx = px - x;
          const xr = dx * c + dy * s;
          lum[py * w + px] += contrast * Math.exp(-(dx * dx + dy * dy) / s2) * Math.cos(k * xr + phase);
        }
      }
    }
    const img = new ImageData(w, h);
    const d = img.data;
    for (let i = 0; i < lum.length; i++) {
      const L = Math.min(1, Math.max(0, MEAN_LUM * (1 + lum[i])));
      const v = Math.min(255, Math.max(0, Math.floor(255 * Math.pow(L, 1 / GAMMA) + Math.random())));
      d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v; d[i * 4 + 3] = 255;
    }
    return img;
  }

  function noiseMask(w, h, lambda, cx, cy, radius) {
    // Many random Gabors at random orientations: a broadband pattern mask.
    const gs = [];
    for (let i = 0; i < 40; i++) {
      const a = Math.random() * 2 * Math.PI, rr = Math.random() * radius;
      gs.push({ x: cx + rr * Math.cos(a), y: cy + rr * Math.sin(a), lambda, sigma: lambda * 0.8, theta: Math.random() * Math.PI, contrast: 0.35, phase: Math.random() * 6.28 });
    }
    return renderFrame(w, h, gs);
  }

  // ---------- stage (full-screen canvas) ----------
  function makeStage(title) {
    const stage = $(`<div class="stage" style="background:rgb(${BG_GREY},${BG_GREY},${BG_GREY})">
      <div class="hud"><span class="t">${esc(title)}</span><span class="n"></span></div>
      <canvas></canvas><div class="prompt"></div><div class="answers"></div></div>`);
    document.body.appendChild(stage);
    busy = true;
    const canvas = stage.querySelector('canvas');
    const dpr = window.devicePixelRatio || 1;
    const css = Math.min(window.innerWidth, window.innerHeight - 160);
    canvas.style.width = canvas.style.height = css + 'px';
    canvas.width = canvas.height = Math.round(css * dpr);
    const ctx = canvas.getContext('2d');
    const blankImg = renderFrame(canvas.width, canvas.height, []);
    const fixation = () => {
      ctx.putImageData(blankImg, 0, 0);
      const c = canvas.width / 2, a = 6 * dpr;
      ctx.strokeStyle = '#222'; ctx.lineWidth = 1.5 * dpr;
      ctx.beginPath(); ctx.moveTo(c - a, c); ctx.lineTo(c + a, c); ctx.moveTo(c, c - a); ctx.lineTo(c, c + a); ctx.stroke();
    };
    return {
      stage, canvas, ctx, dpr, blankImg, fixation,
      hud: (t) => { stage.querySelector('.n').textContent = t; },
      prompt: (t) => { stage.querySelector('.prompt').textContent = t; },
      close: () => { stage.remove(); busy = false; },
      // Show an image for exactly n refresh frames.
      async show(img, frames) { ctx.putImageData(img, 0, 0); await nextFrame(); for (let i = 1; i < frames; i++) await nextFrame(); },
      ask(options) {
        // options: [{label, key, value}] -> resolves with value (or 'quit' on Escape)
        const box = stage.querySelector('.answers');
        box.innerHTML = '';
        return new Promise((resolve) => {
          const done = (v) => { window.removeEventListener('keydown', onKey); box.innerHTML = ''; resolve(v); };
          const onKey = (e) => {
            if (e.key === 'Escape') return done('quit');
            const o = options.find((o) => o.key === e.key);
            if (o) { e.preventDefault(); done(o.value); }
          };
          window.addEventListener('keydown', onKey);
          for (const o of options) {
            const b = $(`<button type="button">${esc(o.label)}</button>`);
            b.onclick = () => done(o.value);
            box.appendChild(b);
          }
        });
      },
    };
  }

  // ---------- program schedule ----------
  function levelFor(n) {
    const ppd = pxPerDeg() * (window.devicePixelRatio || 1);
    // Highest spatial frequency the screen can draw with a wavelength of at least 5 device px.
    const usable = SF_LEVELS.filter((sf) => ppd / sf >= 5);
    const sf = usable.length ? usable[Math.min(usable.length - 1, Math.floor(n / 10))] : SF_LEVELS[0];
    const durationMs = n < 10 ? 120 : n < 20 ? 90 : n < 30 ? 60 : 40;
    const separation = SEPARATIONS[n % SEPARATIONS.length];
    const theta = [0, Math.PI / 2, Math.PI / 4, -Math.PI / 4][n % 4];
    return { sf, durationMs, separation, theta };
  }

  // ---------- Task A: collinear-flanker contrast detection (2IFC) ----------
  async function taskContrast(st, lvl, frameMs, deadline) {
    const W = st.canvas.width, c = W / 2;
    const lambda = (pxPerDeg() * st.dpr) / lvl.sf;
    const sepPx = lvl.separation * lambda;
    const ax = -Math.sin(lvl.theta), ay = Math.cos(lvl.theta); // collinear axis
    const flankers = [-1, 1].map((sgn) => ({ x: c + sgn * sepPx * ax, y: c + sgn * sepPx * ay, lambda, theta: lvl.theta, contrast: FLANKER_CONTRAST }));
    const flankOnly = renderFrame(W, W, flankers);
    const frames = Math.max(1, Math.round(lvl.durationMs / frameMs));
    const sc = new Staircase({ start: Math.log10(0.3), step: 0.1, min: Math.log10(0.004), max: 0 });
    st.prompt('Which interval had the middle patch? Press 1 or 2.');

    while (sc.trials < TRIALS_PER_BLOCK && !sc.done && performance.now() < deadline) {
      st.hud(`Contrast · trial ${sc.trials + 1}/${TRIALS_PER_BLOCK}`);
      const contrast = Math.pow(10, sc.value);
      const target = renderFrame(W, W, [...flankers, { x: c, y: c, lambda, theta: lvl.theta, contrast }]);
      const which = Math.random() < 0.5 ? 1 : 2;
      st.fixation(); await sleep(500);
      await st.show(which === 1 ? target : flankOnly, frames);
      st.fixation(); await sleep(600);
      await st.show(which === 2 ? target : flankOnly, frames);
      st.fixation();
      const ans = await st.ask([{ label: '1', key: '1', value: 1 }, { label: '2', key: '2', value: 2 }]);
      if (ans === 'quit') return null;
      sc.update(ans === which);
    }
    return { thresholdContrast: Math.pow(10, sc.threshold()), trials: sc.trials, sf: lvl.sf, separation: lvl.separation, durationMs: Math.round(frames * frameMs) };
  }

  // ---------- Task B: backward-masked orientation (speed) ----------
  async function taskSpeed(st, lvl, frameMs, deadline) {
    const W = st.canvas.width, c = W / 2;
    const lambda = (pxPerDeg() * st.dpr) / Math.min(lvl.sf, 6);
    const sc = new Staircase({ start: Math.max(2, Math.round(150 / frameMs)), step: 1, min: 1, max: Math.round(300 / frameMs) });
    const masks = Array.from({ length: 4 }, () => noiseMask(W, W, lambda, c, c, lambda * 1.2));
    const maskFrames = Math.round(200 / frameMs);
    st.prompt('Which way was the patch tilted? Press ← or →.');

    while (sc.trials < TRIALS_PER_BLOCK && !sc.done && performance.now() < deadline) {
      st.hud(`Speed · trial ${sc.trials + 1}/${TRIALS_PER_BLOCK}`);
      const tilt = Math.random() < 0.5 ? -1 : 1;
      const img = renderFrame(W, W, [{ x: c, y: c, lambda, theta: tilt * Math.PI / 4, contrast: 0.8, phase: Math.random() * 6.28 }]);
      st.fixation(); await sleep(500);
      await st.show(img, sc.value);
      await st.show(masks[sc.trials % masks.length], maskFrames);
      st.fixation();
      // Stripes run perpendicular to theta (canvas y points down): theta = +45° draws "/" stripes, a right tilt.
      const ans = await st.ask([{ label: '← Left', key: 'ArrowLeft', value: -1 }, { label: 'Right →', key: 'ArrowRight', value: 1 }]);
      if (ans === 'quit') return null;
      sc.update(ans === tilt);
    }
    return { thresholdMs: Math.round(sc.threshold() * frameMs), trials: sc.trials };
  }

  // ---------- near acuity: tumbling E ----------
  function drawE(ctx, cx, cy, stroke, dir) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate([0, Math.PI / 2, Math.PI, -Math.PI / 2][dir]); // 0 = opens right
    ctx.fillStyle = '#000';
    const u = stroke, o = -2.5 * u;
    ctx.fillRect(o, o, u, 5 * u);
    for (const r of [0, 2, 4]) ctx.fillRect(o, o + r * u, 5 * u, u);
    ctx.restore();
  }

  async function acuityTest(label) {
    const st = makeStage('Near acuity');
    const { ctx, canvas, dpr } = st;
    const c = canvas.width / 2;
    const keys = [
      { label: '→', key: 'ArrowRight', value: 0 }, { label: '↓', key: 'ArrowDown', value: 1 },
      { label: '←', key: 'ArrowLeft', value: 2 }, { label: '↑', key: 'ArrowUp', value: 3 },
    ];
    st.prompt('Which way do the bars of the E point? Use the arrow keys or buttons. Guess if unsure.');
    let correctTotal = 0, limited = false;
    for (let lm = 1.0; lm >= -0.3 - 1e-9; lm -= 0.1) {
      const strokePx = Math.pow(10, lm) * pxPerArcmin() * dpr;
      if (strokePx < 1) { limited = true; break; }
      let correct = 0;
      for (let i = 0; i < 5; i++) {
        st.hud(`logMAR ${lm.toFixed(1)} · letter ${i + 1}/5`);
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        const dir = Math.floor(Math.random() * 4);
        drawE(ctx, c, c, strokePx, dir);
        const ans = await st.ask(keys);
        if (ans === 'quit') { st.close(); return null; }
        if (ans === dir) correct++;
      }
      correctTotal += correct;
      if (correct <= 2) break;
    }
    st.close();
    // ETDRS letter-by-letter scoring: 0.02 logMAR per letter, starting line 1.0.
    const logMAR = +(1.1 - 0.02 * correctTotal).toFixed(2);
    const rec = { date: new Date().toISOString(), label, logMAR, snellen: `20/${Math.round(20 * Math.pow(10, logMAR))}`, screenLimited: limited };
    db.acuity.push(rec); save(); put('a-' + pad(db.acuity.length, 3), rec);
    return rec;
  }

  // ---------- session ----------
  async function runSession() {
    const n = db.sessions.length;
    const lvl = levelFor(n);
    const st = makeStage(n < PROGRAM_SESSIONS ? `Session ${n + 1} of ${PROGRAM_SESSIONS}` : 'Maintenance session');
    st.prompt('Measuring the display refresh rate…');
    const frameMs = await measureFrameMs();
    const start = performance.now(), deadline = start + SESSION_MAX_MS;

    const contrast = await taskContrast(st, lvl, frameMs, deadline);
    const speed = contrast && performance.now() < deadline ? await taskSpeed(st, lvl, frameMs, deadline) : null;
    st.close();
    if (!contrast) return home('Session stopped. Nothing was saved.');

    const rec = {
      date: new Date().toISOString(), index: n + 1, frameMs: +frameMs.toFixed(2),
      minutes: +((performance.now() - start) / 60000).toFixed(1), contrast, speed,
    };
    db.sessions.push(rec);
    save(); put('s-' + pad(rec.index, 4), rec);
    const k = db.sessions.length;
    if (k === PROGRAM_SESSIONS) return acuityPrompt('final', 'Program complete. Take your final near-acuity test.');
    if (k % 10 === 0) return acuityPrompt(`after ${k}`, `${k} sessions done. Time for a progress acuity check.`);
    home('Session saved.');
  }

  // ---------- screens ----------
  function screen(html) { app.innerHTML = ''; const el = $(html); app.appendChild(el); return el; }

  function onboarding() {
    const el = screen(`<form class="card">
      <h1>Nearfield</h1>
      <p>A prototype of brain-based near-vision training: short daily sessions of adaptive visual tasks, built on published perceptual-learning research.</p>
      <p class="warn">Research prototype only. This is not a medical device and does not replace an eye exam.</p>
      <label for="age">Age</label><input id="age" type="number" min="18" max="99" required>
      <label for="add">Reading addition (ADD) on your prescription, if known</label>
      <select id="add"><option value="">Don't know</option>${[0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3].map((v) => `<option>+${v.toFixed(2)}</option>`).join('')}</select>
      <label for="rx">Date of your last eye exam</label><input id="rx" type="date">
      <label for="readers">Do you use reading glasses today?</label>
      <select id="readers"><option>No</option><option>Sometimes</option><option>Daily</option></select>
      <div class="row"><button type="submit">Continue</button></div></form>`);
    el.onsubmit = (e) => {
      e.preventDefault();
      db.profile = { age: +el.querySelector('#age').value, add: el.querySelector('#add').value || null, rxDate: el.querySelector('#rx').value || null, readers: el.querySelector('#readers').value, created: new Date().toISOString() };
      save(); put('profile', db.profile); calibrate();
    };
  }

  function calibrate() {
    let w = db.calib ? db.calib.pxPerMm * CARD_WIDTH_MM : 330;
    const el = screen(`<div class="card">
      <h1>Calibrate your screen</h1>
      <p>Hold a bank card against the screen and drag the slider until the dashed box is exactly as wide as the card.</p>
      <div class="cardframe" id="frame"></div>
      <input id="w" type="range" min="150" max="900" step="1" value="${w}" aria-label="Card width">
      <label for="dist">Viewing distance (cm). Hold the device at your normal reading distance, without reading glasses.</label>
      <input id="dist" type="number" min="25" max="80" value="${db.calib ? db.calib.distanceMm / 10 : 40}">
      <p class="muted">Use a tablet or laptop rather than a phone: small screens can't draw the finest training patterns.</p>
      <div class="row"><button id="ok">Save calibration</button></div></div>`);
    const frame = el.querySelector('#frame'), slider = el.querySelector('#w');
    const set = () => { w = +slider.value; frame.style.width = w + 'px'; frame.style.height = (w * 53.98 / CARD_WIDTH_MM) + 'px'; };
    slider.oninput = set; set();
    el.querySelector('#ok').onclick = () => {
      db.calib = { pxPerMm: w / CARD_WIDTH_MM, distanceMm: +el.querySelector('#dist').value * 10, dpr: window.devicePixelRatio || 1 };
      save(); put('calib', db.calib);
      db.acuity.length ? home('Calibration saved.') : acuityPrompt('baseline', 'First, measure your starting near vision.');
    };
  }

  function acuityPrompt(label, msg) {
    const el = screen(`<div class="card"><h1>Near-acuity test</h1><p>${esc(msg)}</p>
      <p class="muted">Hold the device at ${db.calib.distanceMm / 10} cm, in good light, without reading glasses. Keep both eyes open.</p>
      <div class="row"><button id="go">Start test</button><button class="secondary" id="later">Later</button></div></div>`);
    el.querySelector('#go').onclick = async () => {
      const r = await acuityTest(label);
      home(r ? `Near acuity: logMAR ${r.logMAR} (${r.snellen})${r.screenLimited ? '. Your screen reached its smallest size.' : ''}` : 'Test stopped.');
    };
    el.querySelector('#later').onclick = () => home();
  }

  function chart(values, { invert = false, fmt = (v) => v } = {}) {
    if (values.length < 2) return '<p class="muted">The chart appears after two sessions.</p>';
    const W = 600, H = 180, p = 28;
    const lo = Math.min(...values), hi = Math.max(...values), span = hi - lo || 1;
    const pts = values.map((v, i) => {
      const x = p + (i * (W - 2 * p)) / (values.length - 1);
      const y = invert ? p + ((v - lo) / span) * (H - 2 * p) : H - p - ((v - lo) / span) * (H - 2 * p);
      return [x, y];
    });
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Trend over sessions. Higher on the chart is better.">
      <polyline fill="none" stroke="#0a66d8" stroke-width="2.5" points="${pts.map((q) => q.join(',')).join(' ')}"/>
      ${pts.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="3.5" fill="#0a66d8"/>`).join('')}
      <text x="${p}" y="16" font-size="12" fill="#6e6e73">${fmt(values[0])} → ${fmt(values[values.length - 1])}</text></svg>`;
  }

  function home(flash) {
    const s = db.sessions, a = db.acuity;
    const done = s.length, today = new Date().toDateString();
    const didToday = s.some((x) => new Date(x.date).toDateString() === today);
    const maint = done >= PROGRAM_SESSIONS;
    const base = a[0], last = a[a.length - 1];
    const lines = base && last && a.length > 1 ? ((base.logMAR - last.logMAR) / 0.1).toFixed(1) : '–';
    const cs = s.map((x) => x.contrast.thresholdContrast);
    const sp = s.filter((x) => x.speed).map((x) => x.speed.thresholdMs);
    const el = screen(`<div class="card">
      ${flash ? `<p class="warn">${esc(flash)}</p>` : ''}
      <h1>${maint ? 'Maintenance' : `Session ${Math.min(done + 1, PROGRAM_SESSIONS)} of ${PROGRAM_SESSIONS}`}</h1>
      <p class="muted">${maint ? 'Keep your results with one session a week.' : 'One session a day, up to 10 minutes each.'}${didToday && !maint ? ' You already trained today: rest helps learning.' : ''}</p>
      <div class="stats">
        <div class="stat"><b>${done}</b><span>sessions done</span></div>
        <div class="stat"><b>${base ? base.snellen : '–'}</b><span>starting near acuity</span></div>
        <div class="stat"><b>${last ? last.snellen : '–'}</b><span>latest near acuity</span></div>
        <div class="stat"><b>${lines}</b><span>chart lines gained</span></div>
      </div>
      <div class="row"><button id="start">${maint ? 'Start maintenance session' : 'Start session'}</button>
        <button class="secondary" id="acuity">Acuity test</button>
        <button class="secondary" id="cal">Recalibrate</button>
        <button class="secondary" id="csv">Export CSV</button>
        <button class="secondary" id="reset">Reset</button></div>
      <h2>Contrast threshold (lower is better)</h2>${chart(cs, { invert: true, fmt: (v) => (v * 100).toFixed(1) + '%' })}
      <h2>Processing speed (ms, lower is better)</h2>${chart(sp, { invert: true, fmt: (v) => v + ' ms' })}
      <p class="muted">Keyboard: 1/2 for intervals, arrow keys for direction, Esc to stop. ${remote ? 'Progress is saved privately to your account.' : 'Progress is saved in this browser.'}</p></div>`);
    el.querySelector('#start').onclick = runSession;
    el.querySelector('#acuity').onclick = () => acuityPrompt(`check ${a.length}`, 'Measure your near vision now.');
    el.querySelector('#cal').onclick = calibrate;
    el.querySelector('#csv').onclick = exportCsv;
    el.querySelector('#reset').onclick = () => {
      const box = $(`<div class="warn" role="alertdialog"><p>Delete your profile, calibration, sessions and acuity results? This can't be undone.</p>
        <div class="row"><button id="yes">Delete everything</button><button class="secondary" id="no">Cancel</button></div></div>`);
      el.prepend(box); box.querySelector('#no').focus();
      box.querySelector('#no').onclick = () => box.remove();
      box.querySelector('#yes').onclick = async () => {
        const ids = Object.keys(docs());
        try { localStorage.removeItem(STORE_KEY); } catch { /* storage unavailable */ }
        db = blank();
        if (remote) for (const id of ids) { try { await remote.doc(id).delete(); } catch { /* keep going */ } }
        onboarding();
      };
    };
  }

  async function exportCsv() {
    const rows = [['type', 'date', 'index', 'contrast_threshold', 'sf_cpd', 'separation_lambda', 'duration_ms', 'speed_threshold_ms', 'logMAR', 'snellen']];
    for (const x of db.sessions) rows.push(['session', x.date, x.index, x.contrast.thresholdContrast.toFixed(4), x.contrast.sf, x.contrast.separation, x.contrast.durationMs, x.speed ? x.speed.thresholdMs : '', '', '']);
    for (const x of db.acuity) rows.push(['acuity', x.date, x.label, '', '', '', '', '', x.logMAR, x.snellen]);
    const csv = rows.map((r) => r.join(',')).join('\n');
    const downloads = window.claude?.use ? await claude.use('downloads') : null;
    if (downloads) {
      try { await downloads.save({ filename: 'nearfield-data.csv', data: csv }); return; }
      catch { /* declined: fall through to copy */ }
    }
    if (!window.claude?.use) {
      const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: 'nearfield-data.csv' });
      link.click(); URL.revokeObjectURL(link.href); return;
    }
    try { await navigator.clipboard.writeText(csv); home('The CSV was copied to your clipboard.'); }
    catch { home('The download was declined and copying is blocked here.'); }
  }

  // ---------- boot ----------
  function boot() {
    if (!db.profile) onboarding();
    else if (!db.calib) calibrate();
    else home();
  }
  boot();
  connect();
})();

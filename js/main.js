// main.js — app flow: camera screen -> (Start/Stop) -> gallery -> Record again / Finish.
import { CONFIG, APP_VERSION } from './config.js';
import { RateEstimator, formatSeconds } from './timing.js';
import { openCamera, stopStream, FrameSource, cameraInfo, setZoom, setExposure, setIso } from './frame-source.js';
import { Recorder } from './recorder.js';
import * as store from './store.js';
import { showGallery, hideGallery } from './gallery.js';
import { Countdown, unlockAudio, beep } from './countdown.js';
import { tiltFromOrientation, AngleSmoother, visibleFraction } from './geometry.js';
import { t, applyStatic, hasChosen, setLang, onLangChange } from './i18n.js';

// iPhone home-screen app: give the full-screen layers the real screen height (see styles.css, html.ios-app)
if (navigator.standalone === true) {
  document.documentElement.classList.add('ios-app');
  const setH = () => document.documentElement.style.setProperty('--app-h', window.innerHeight + 'px');
  setH(); window.addEventListener('resize', setH); window.addEventListener('orientationchange', () => setTimeout(setH, 300));
}
// Home-screen web app? (enables the cosmetic bottom-stripe fix in styles.css; nothing else depends on it)
try {
  if (navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches)) {
    document.documentElement.classList.add('standalone');
  }
} catch (_) {}

const $ = (id) => document.getElementById(id);
const el = {
  cam: $('screen-camera'), video: $('preview'), state: $('hud-state'), rate: $('hud-rate'), back: $('btn-back'),
  msg: $('cam-msg'), msgText: $('cam-msg-text'), retry: $('btn-retry'),
  chips: $('chips'), input: $('interval-input'), rec: $('btn-record'),
  cd: $('countdown'), cdNum: $('cd-num'), cdSel: $('countdown-sel'), durSel: $('duration-sel'), levelBtn: $('btn-level'), level: $('level'),
  zoomRow: $('row-zoom'), zoom: $('zoom'), zoomVal: $('zoom-val'), exp: $('exposure'), expNa: $('exp-na'),
  iso: $('iso-sel'), isoNa: $('iso-na'), res: $('res-sel'),
};

// ---------- small persistence of the last-used settings (optional convenience) ----------
const pref = {
  get(k, d) { try { const v = localStorage.getItem('physlab.' + k); return v === null ? d : Number(v); } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem('physlab.' + k, String(v)); } catch (_) {} },
};
let intervalMs = pref.get('interval', CONFIG.intervalMs);
let maxRate = pref.get('maxRate', 0) === 1;      // "Max": keep every camera frame
let countdownS = pref.get('countdown', 0);
if (!(intervalMs >= CONFIG.minIntervalMs && intervalMs <= CONFIG.maxIntervalMs)) intervalMs = CONFIG.intervalMs;
if (!CONFIG.countdownOptionsS.includes(countdownS)) countdownS = 0;
let durationS = pref.get('duration', 0);
if (!CONFIG.durationOptionsS.includes(durationS)) durationS = 0;

const sourceOverride = new URLSearchParams(location.search).get('source');   // ?source=rvfc|processor (testing)

// ---------- state ----------
let screen = 'none';           // 'camera' | 'gallery'
let stream = null, source = null, camToken = 0, wake = null, cam = null;
let storageOk = true;
const rate = new RateEstimator();
// exactly two beeps per recording: start (beginRecording / end of countdown) and end (here, however it ends)
const recorder = new Recorder({ onUpdate: onRecUpdate, onStopped: onRecStopped, onStop: () => beep(0, { freq: 660, dur: 0.35 }) });

// ---------- interval / countdown controls ----------
function renderInterval() {
  el.chips.innerHTML = '';
  for (const ms of CONFIG.intervalPresetsMs) {
    const b = document.createElement('button');
    b.className = 'chip'; b.textContent = formatSeconds(ms).replace(/0+$/, '').replace(/\.$/, '.0') + ' ' + t('u.s');
    b.setAttribute('aria-pressed', String(!maxRate && ms === intervalMs));
    b.onclick = () => { intervalMs = ms; maxRate = false; pref.set('interval', ms); pref.set('maxRate', 0); renderInterval(); };
    el.chips.append(b);
  }
  const mx = document.createElement('button');                   // every frame the camera delivers
  mx.className = 'chip'; mx.id = 'chip-max'; mx.textContent = t('cam.max');
  mx.setAttribute('aria-pressed', String(maxRate));
  mx.onclick = () => { maxRate = true; pref.set('maxRate', 1); renderInterval(); };
  el.chips.append(mx);
  el.input.value = String(intervalMs / 1000);
  el.input.closest('.custom').classList.toggle('inactive', maxRate);   // dimmed in Max mode; typing switches back
}
el.input.addEventListener('change', () => {
  const ms = Math.round(parseFloat(String(el.input.value).replace(',', '.')) * 1000);
  if (ms >= CONFIG.minIntervalMs && ms <= CONFIG.maxIntervalMs) { intervalMs = ms; maxRate = false; pref.set('interval', ms); pref.set('maxRate', 0); }
  renderInterval();
});
function renderCountdownOptions() {
  el.cdSel.innerHTML = '';
  for (const s of CONFIG.countdownOptionsS) {
    const o = document.createElement('option'); o.value = s; o.textContent = s ? `${s} ${t('u.s')}` : t('cam.off'); o.selected = s === countdownS;
    el.cdSel.append(o);
  }
}
el.cdSel.onchange = () => { countdownS = Number(el.cdSel.value); pref.set('countdown', countdownS); };
function renderDurationOptions() {
  el.durSel.innerHTML = '';
  for (const s of CONFIG.durationOptionsS) {
    const o = document.createElement('option'); o.value = s; o.textContent = s ? `${s} ${t('u.s')}` : t('cam.manual'); o.selected = s === durationS;
    el.durSel.append(o);
  }
}
el.durSel.onchange = () => { durationS = Number(el.durSel.value); pref.set('duration', durationS); };

// ---------- messages ----------
function showMsg(text, withRetry = true) {
  el.msgText.textContent = text; el.retry.hidden = !withRetry; el.msg.hidden = false;
}
const hideMsg = () => { el.msg.hidden = true; };

// ---------- camera lifecycle ----------
async function lockScreen() {
  try { if ('wakeLock' in navigator && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); } }
  catch (_) {}
}
function stopCamera() {
  camToken++;
  countdown.cancel();
  if (source) { source.stop(); source = null; }
  stopStream(stream); stream = null; cam = null;
  el.video.srcObject = null;
  if (wake) { wake.release().catch(() => {}); wake = null; }
  el.rec.disabled = true;
  renderCameraControls();
}

async function startCamera() {
  stopCamera();
  const token = camToken;
  hideMsg(); setHud('cam.starting'); el.rec.disabled = true;
  let s = null;
  try {
    s = await openCamera();
    if (token !== camToken) { stopStream(s); return; }
    stream = s;
    el.video.srcObject = s;
    await el.video.play();
    layoutPreview();
    if (token !== camToken) return;
    rate.iv = []; rate.last = null;
    const src = new FrameSource(el.video, s, (info) => {
      if (Number.isFinite(info.tsMs)) rate.push(info.tsMs);
      recorder.feed(info);
    }, sourceOverride || 'auto');
    src.onError = () => {};
    await src.start();
    if (token !== camToken) { src.stop(); return; }
    source = src;
    cam = cameraInfo(s);
    renderCameraControls();
    const track = s.getVideoTracks()[0];
    const lost = () => { if (token === camToken && recorder.recording) recorder.stop('track-ended'); };
    track.addEventListener('ended', () => {
      if (token !== camToken) return;
      if (recorder.recording) recorder.stop('track-ended');
      else if (screen === 'camera') { stopCamera(); showMsg(t('cam.stoppedMsg')); setHud('cam.stopped'); }
    });
    track.addEventListener('mute', lost);
    lockScreen();
    el.rec.disabled = !storageOk;
    setHud('cam.ready');
    askLanguage();
  } catch (e) {
    if (token !== camToken) { stopStream(s); return; }
    stopCamera();
    setHud('cam.unavailable');
    showMsg(e && e.code ? e.message : t('err.unknown'));
    askLanguage();
  }
}
el.retry.onclick = startCamera;

// ---------- zoom / exposure ----------
// Zoom is ALWAYS offered: the camera's own zoom when the browser exposes it (Chrome on Android), otherwise a
// digital crop: the preview is enlarged and the saved photos are cropped to exactly the visible part, at full
// camera resolution (pixels copied 1:1, never upscaled, so no detail is invented). Exposure only when supported.
let cropZoom = 1, nativeZoomFailed = false;
const zoomMode = () => (cam && cam.zoom && !nativeZoomFailed ? 'native' : 'crop');
const zoomLabel = (v) => `${Number(v).toFixed(1)}×` + (zoomMode() === 'crop' && v > 1 ? ' ' + t('cam.cropTag') : '');
function applyCropPreview() { el.video.style.transform = cropZoom > 1 ? `scale(${cropZoom})` : ''; }
function renderCameraControls() {
  const busy = recorder.recording || countdown.state === 'counting';
  el.zoomRow.hidden = !cam;
  if (cam) {
    const z = zoomMode() === 'native' ? cam.zoom : { min: 1, max: CONFIG.cropZoomMax, step: 0.1, value: cropZoom };
    Object.assign(el.zoom, { min: z.min, max: z.max, step: z.step });
    if (document.activeElement !== el.zoom) el.zoom.value = z.value;
    el.zoomVal.textContent = zoomLabel(el.zoom.value);
    el.zoom.disabled = busy;                     // the picture geometry must not change during a recording
    document.getElementById('zoom-out').disabled = document.getElementById('zoom-in').disabled = busy;
  }
  applyCropPreview();
  // ISO and exposure: always listed, usable only where the camera really offers them
  const ex = cam && cam.exposure, iso = cam && cam.iso;
  el.exp.hidden = !ex; el.expNa.hidden = !!ex; el.exp.disabled = busy;
  el.iso.hidden = !iso; el.isoNa.hidden = !!iso; el.iso.disabled = busy;
  if (iso) renderIsoOptions(iso);
  el.res.disabled = busy;
}
let zoomBusy = false, zoomWanted = null;
el.zoom.addEventListener('input', async () => {
  zoomWanted = Number(el.zoom.value);
  el.zoomVal.textContent = zoomLabel(zoomWanted);
  if (zoomMode() === 'crop') { cropZoom = zoomWanted; zoomWanted = null; applyCropPreview(); return; }
  if (zoomBusy) return;
  zoomBusy = true;
  try {
    while (zoomWanted !== null) {
      const v = zoomWanted; zoomWanted = null;
      const got = await setZoom(stream, v);
      if (cam && cam.zoom && got !== null) cam.zoom.value = got;
    }
  } catch (_) {                                 // advertised but broken: switch to the crop and keep the chosen zoom
    nativeZoomFailed = true; cropZoom = Math.min(CONFIG.cropZoomMax, Math.max(1, zoomWanted !== null ? zoomWanted : Number(el.zoom.value)));
    zoomWanted = null; renderCameraControls();
  }
  zoomBusy = false;
});
// − / + buttons: same as moving the slider (sliders are fiddly on some phones and browsers)
for (const [id, d] of [['zoom-out', -0.5], ['zoom-in', 0.5]]) {
  document.getElementById(id).onclick = () => {
    const v = Math.min(Number(el.zoom.max), Math.max(Number(el.zoom.min), Math.round((Number(el.zoom.value) + d) * 10) / 10));
    el.zoom.value = v; el.zoom.dispatchEvent(new Event('input'));
  };
}
function renderIsoOptions(caps) {
  const v = el.iso.value || 'auto';
  const opts = CONFIG.isoOptions.filter((n) => n >= caps.min && n <= caps.max);
  el.iso.innerHTML = `<option value="auto">${t('cam.expAuto')}</option>` + opts.map((n) => `<option value="${n}">${n}</option>`).join('');
  el.iso.value = opts.includes(Number(v)) ? v : 'auto';
}
el.iso.onchange = async () => {
  try { await setIso(stream, el.iso.value === 'auto' ? null : Number(el.iso.value)); }
  catch (_) { el.iso.value = 'auto'; el.iso.hidden = true; el.isoNa.hidden = false; }
};
// resolution of the SAVED photos (the camera keeps running at full size; frames are scaled down when saved)
let maxSide = pref.get('res', 0);
if (!CONFIG.resolutionOptions.includes(maxSide)) maxSide = 0;
function renderResolutionOptions() {
  el.res.innerHTML = CONFIG.resolutionOptions.map((n) => `<option value="${n}">${n ? n + ' px' : t('cam.resFull')}</option>`).join('');
  el.res.value = String(maxSide);
}
el.res.onchange = () => { maxSide = Number(el.res.value); pref.set('res', maxSide); };
/** next lower resolution than the current one, or null at the lowest (used by the gallery's "too slow" panel) */
function lowerResolution() {
  const o = CONFIG.resolutionOptions, i = o.indexOf(maxSide), next = o[i + 1];
  if (next === undefined) return null;
  maxSide = next; pref.set('res', maxSide); renderResolutionOptions();
  return maxSide;
}
function renderExposureOptions() {
  const v = el.exp.value || 'auto';
  el.exp.innerHTML = `<option value="auto">${t('cam.expAuto')}</option>` +
    CONFIG.exposureOptionsS.map((s) => `<option value="${s}">1/${Math.round(1 / s)} ${t('u.s')}</option>`).join('');
  el.exp.value = v;
}
el.exp.onchange = async () => {
  try { await setExposure(stream, el.exp.value === 'auto' ? null : Number(el.exp.value)); }
  catch (_) { el.exp.value = 'auto'; el.exp.hidden = true; el.expNa.hidden = false; }
};

// ---------- live preview size ----------
// The preview is sized and centred here in pixels instead of relying on CSS object-fit alone: iPhone Safari
// (and some WebViews) sometimes keep a playing camera video at an old size after its box changes (settings
// panel, rotation, lens/zoom switch, return from background), which left a small picture in the middle.
// Re-run on every event that can change the size, plus twice a second as a safety net.
const camView = $('cam-view');
function layoutPreview() {
  const v = el.video, W = v.videoWidth, H = v.videoHeight;
  const bw = camView.clientWidth, bh = camView.clientHeight;
  if (!W || !H || !bw || !bh) { v.style.width = v.style.height = v.style.left = v.style.top = ''; return; }
  const s = Math.min(bw / W, bh / H), w = Math.round(W * s), h = Math.round(H * s);
  const css = { width: w + 'px', height: h + 'px', left: Math.round((bw - w) / 2) + 'px', top: Math.round((bh - h) / 2) + 'px' };
  for (const k in css) if (v.style[k] !== css[k]) v.style[k] = css[k];
}
for (const ev of ['loadedmetadata', 'resize', 'playing']) el.video.addEventListener(ev, layoutPreview);
window.addEventListener('resize', layoutPreview);
window.addEventListener('orientationchange', () => setTimeout(layoutPreview, 300));
if (typeof ResizeObserver === 'function') new ResizeObserver(layoutPreview).observe(camView);

// ---------- settings panel (opens above the controls; the camera view shrinks, it is never covered) ----------
const setBtn = $('btn-settings'), setPanel = $('settings-panel');
setBtn.onclick = () => { const open = setPanel.hidden; setPanel.hidden = !open; setBtn.setAttribute('aria-expanded', String(open)); layoutPreview(); };

// ---------- HUD ----------
let hud = { key: 'cam.starting', p: {}, rec: false };   // remembered so a language change can redraw it
function setHud(key, p = {}, rec = false) { hud = { key, p, rec }; el.state.textContent = t(key, p); el.state.classList.toggle('rec', rec); }
setInterval(() => {
  if (screen === 'camera') layoutPreview();
  if (screen !== 'camera' || !stream) { el.rate.hidden = true; return; }
  const fps = rate.fps, v = el.video;              // real delivered size and measured rate, not the request
  el.rate.hidden = !(fps > 0);
  if (fps > 0) el.rate.textContent = (v.videoWidth ? `${v.videoWidth}×${v.videoHeight} · ` : '') + `${fps.toFixed(1)} ${t('u.fps')}`;
}, 500);

function onRecUpdate({ elapsedMs, selected, backlog }) {
  // backlog > 0.5: photos are waiting to be saved faster than the phone saves them -> warn before it must stop
  setHud(backlog > 0.5 ? 'cam.recSlow' : 'cam.rec', { s: (elapsedMs / 1000).toFixed(1), n: selected }, true);
}

// ---------- level overlay (phone motion sensors) ----------
// Shows the picture's vertical axis (dashed) and the physical vertical from the gravity sensor. Purely an
// aid: recording never depends on it. Sensor data are noisy and become meaningless when the phone is held
// nearly flat, which is reported instead of a number.
const level = { session: 0, on: false, angle: null, at: 0, smooth: new AngleSmoother(0.25), raf: 0, timer: 0 };
const screenAngle = () => {                       // how far the display is rotated from the phone's portrait
  const so = window.screen && window.screen.orientation;
  if (so && Number.isFinite(so.angle)) return so.angle;
  const w = Number(window.orientation);            // older iOS
  return Number.isFinite(w) ? (w + 360) % 360 : 0;
};
function onOrientation(e) {
  if (e.beta === null || e.gamma === null) return;
  level.angle = level.smooth.push(tiltFromOrientation(e.beta, e.gamma, screenAngle()));
  level.at = performance.now();
  if (!level.raf) level.raf = requestAnimationFrame(() => { level.raf = 0; drawLevel(); });
}
function drawLevel() {
  if (!level.on) { el.level.toggleAttribute('hidden', true); return; }
  el.level.toggleAttribute('hidden', false);   // SVG has no .hidden property
  const r = el.level.getBoundingClientRect(), W = r.width, H = r.height;
  const cx = W / 2, cy = H / 2, L = Math.min(W, H) * 0.38;
  const fresh = performance.now() - level.at < 1500;
  let out = `<line x1="${cx}" y1="${cy - L}" x2="${cx}" y2="${cy + L}" stroke="#fff" stroke-width="2" stroke-dasharray="8 6" opacity=".85"/>`;
  // compact readout next to the centre: signed angle, or "—°" while there is no usable reading
  // (no sensor data yet, or the phone points almost straight down/up, so gravity has no direction in the picture)
  let label = '—°', col = '#9aa6b2';
  if (fresh && level.angle !== null) {
    const a = level.angle, ok = Math.abs(a) <= CONFIG.levelToleranceDeg, rad = a * Math.PI / 180;
    const dx = Math.sin(rad) * L, dy = Math.cos(rad) * L;
    col = ok ? '#35c27a' : '#f2b134';
    out += `<line x1="${cx - dx}" y1="${cy + dy}" x2="${cx + dx}" y2="${cy - dy}" stroke="${col}" stroke-width="4" stroke-linecap="round"/>`;
    out += `<circle cx="${cx}" cy="${cy}" r="5" fill="${col}"/>`;
    const r1 = Math.round(a * 10) / 10;
    label = (r1 > 0 ? '+' : r1 < 0 ? '−' : '') + Math.abs(r1).toFixed(1) + '°';
  }
  const tw = 9 + label.length * 8.2;
  out += `<rect x="${cx + 12}" y="${cy - 34}" width="${tw}" height="22" rx="11" fill="rgba(0,0,0,.6)"/>` +
    `<text x="${cx + 12 + tw / 2}" y="${cy - 18}" text-anchor="middle" fill="${col}" font-size="14" font-weight="700" font-family="system-ui, sans-serif">${label}</text>`;
  el.level.innerHTML = out;
}
async function setLevel(on) {
  if (on === level.on) return;
  if (!on) {
    level.on = false; window.removeEventListener('deviceorientation', onOrientation);
    clearInterval(level.timer); el.levelBtn.setAttribute('aria-pressed', 'false'); drawLevel(); return;
  }
  if (typeof DeviceOrientationEvent === 'undefined') { showMsg(t('cam.noSensor'), false); return; }
  // iOS Safari and newer Chrome: ask from the tap. The answer is only a hint: some browsers say "denied" yet
  // deliver data (or the reverse), so the level always starts, and only if NO data arrives does it explain and stop.
  let perm = 'granted';
  if (typeof DeviceOrientationEvent.requestPermission === 'function') {
    try { perm = await DeviceOrientationEvent.requestPermission(); } catch (_) { perm = 'unknown'; }
  }
  level.on = true; level.angle = null; level.at = 0; level.smooth = new AngleSmoother(0.25);
  window.addEventListener('deviceorientation', onOrientation);
  el.levelBtn.setAttribute('aria-pressed', 'true');
  level.timer = setInterval(drawLevel, 500);               // also redraws "—°" when the sensor is silent
  drawLevel();
  const token = ++level.session;
  setTimeout(() => {
    if (level.on && token === level.session && !level.at) {
      setLevel(false);
      showMsg(t(perm === 'granted' ? 'cam.noSensor' : 'cam.sensorDenied'), false);
    }
  }, 1500);
}
el.levelBtn.onclick = () => setLevel(!level.on);
const sensorTilt = () => (level.on && level.angle !== null && performance.now() - level.at < 1000 ? level.angle : null);

// ---------- countdown ----------
let cancelBeeps = [];
const countdown = new Countdown({
  onTick: (n) => { el.cd.hidden = false; el.cdNum.textContent = String(n); },
  onGo: () => { el.cd.hidden = true; cancelBeeps = []; beginRecording(); },
  onCancel: () => {
    el.cd.hidden = true; cancelBeeps.forEach((c) => c()); cancelBeeps = [];
    el.rec.classList.remove('on'); el.rec.setAttribute('aria-label', t('cam.start')); setHud('cam.ready'); renderCameraControls();
  },
});

// ---------- start / stop ----------
el.rec.onclick = async () => {
  if (countdown.state === 'counting') { countdown.cancel(); return; }
  if (recorder.recording) { el.rec.disabled = true; await recorder.stop('user'); return; }   // onRecStopped navigates
  if (!source) return;
  const audio = unlockAudio();     // must happen BEFORE any await, or iOS does not count it as a tap
  hideMsg();
  const free = await store.freeBytes();
  if (free !== null && free < 25 * 1024 * 1024) {
    showMsg(t('cam.lowStorage'), false); return;
  }
  if (countdownS > 0) {
    if (audio) {                   // beeps on the audio clock: warning 1 s before the end, final at the end
      cancelBeeps.push(beep(countdownS, { freq: 1320, dur: 0.3 }));   // the start beep, when the countdown ends
    }
    el.rec.classList.add('on'); el.rec.setAttribute('aria-label', t('cam.cancelCd'));
    setHud('cam.countdown');
    countdown.start(countdownS);
    renderCameraControls();
    return;
  }
  if (audio) beep(0, { freq: 1320, dur: 0.3 });      // recording starts now
  beginRecording();
};

function beginRecording() {
  if (!source || recorder.recording) return;
  // fixed rule: flag frames > 10 % of the interval off. Max mode has no target grid (deviation is always 0);
  // its tolerance is half a camera frame, only used for the notes.
  const toleranceMs = maxRate ? (rate.medianIntervalMs > 0 ? rate.medianIntervalMs : 33) / 2 : intervalMs * CONFIG.toleranceFraction;
  const vr = document.getElementById('cam-view').getBoundingClientRect();
  const vis = zoomMode() === 'crop' ? visibleFraction(vr.width, vr.height, el.video.videoWidth, el.video.videoHeight, cropZoom) : null;
  const crop = vis && (vis.fw < 1 || vis.fh < 1) ? { ...vis, zoom: cropZoom } : null;
  const ready = recorder.start({ crop, intervalMs, toleranceMs, source, camera: cameraInfo(stream), sensorTiltDeg: sensorTilt(), durationMs: durationS * 1000, maxRate, maxSide });
  ready.then(() => store.requestPersistence(), () => {});   // a storage failure stops the recorder itself
  el.rec.classList.add('on'); el.rec.setAttribute('aria-label', t('cam.stop')); el.rec.disabled = false;
  el.back.hidden = true;
  setHud('cam.rec', { s: '0.0', n: 0 }, true);
  renderCameraControls();
}

async function onRecStopped(session, err) {
  el.rec.classList.remove('on'); el.rec.setAttribute('aria-label', t('cam.start'));
  stopCamera();                       // release the camera as soon as recording ends
  await goGallery(err ? err.message : null);
}

// ---------- screens ----------
async function goGallery(notice) {
  let session, frames, marks = {}, setup = {};
  try {
    session = await store.getSession();
    if (session) await store.finalizePendingDelete();       // frames deleted earlier whose Undo was never used
    frames = session ? await store.listFrames() : [];
    if (session) { marks = await store.getMarks(); setup = await store.getSetup(); }
  } catch (e) { storageOk = false; await showCameraScreen(); showMsg(e.message, false); return; }
  if (!session) { await showCameraScreen(); if (notice) showMsg(notice, false); return; }
  frames.sort((a, b) => a.index - b.index);
  screen = 'gallery';
  setLevel(false);
  el.cam.hidden = true;
  showGallery({
    session, frames, marks, setup, notice,
    lowerResolution,
    nextResolution: () => CONFIG.resolutionOptions[CONFIG.resolutionOptions.indexOf(maxSide) + 1],
    onAgain: () => {
      if (confirm(t('cam.confirmAgain'))) showCameraScreen();
    },
    onFinish: async () => {
      if (!confirm(t('cam.confirmFinish'))) return;
      try { await store.clearAll(); } catch (e) { alert(e.message); return; }
      showCameraScreen();
    },
  });
}

async function showCameraScreen() {
  screen = 'camera';
  hideGallery();
  el.cam.hidden = false;
  let has = false;
  try { has = !!(await store.getSession()); } catch (_) {}
  el.back.hidden = !has;
  startCamera();
}
el.back.onclick = () => { stopCamera(); goGallery(); };

// ---------- page visibility (screen lock, app switch) ----------
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    countdown.cancel();
    if (recorder.recording) recorder.stop('hidden');       // timing is not trustworthy across a suspension
    else if (screen === 'camera') stopCamera();
  } else if (screen === 'camera' && !stream) {
    startCamera();
  } else if (screen === 'camera') {
    lockScreen();
  }
});
window.addEventListener('resize', () => { if (level.on) drawLevel(); });

// ---------- language ----------
function renderTexts() {
  applyStatic();
  renderInterval(); renderCountdownOptions(); renderDurationOptions(); renderExposureOptions(); renderResolutionOptions();
  if (cam && cam.iso) renderIsoOptions(cam.iso);
  el.state.textContent = t(hud.key, hud.p);
  el.rec.setAttribute('aria-label', t(countdown.state === 'counting' ? 'cam.cancelCd' : recorder.recording ? 'cam.stop' : 'cam.start'));
  const ver = document.getElementById('app-version'); if (ver) ver.textContent = t('cam.version') + ' ' + APP_VERSION;
}
onLangChange(renderTexts);
// First launch: ask once, after the camera permission question (so the two prompts do not overlap).
const langModal = document.getElementById('lang-modal');
function askLanguage() { if (!hasChosen()) langModal.hidden = false; }
for (const b of langModal.querySelectorAll('[data-lang]')) b.onclick = () => { langModal.hidden = true; setLang(b.dataset.lang); };

// ---------- boot ----------
async function boot() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }
  renderTexts();
  try {
    await store.probe();
    const session = await store.getSession();
    if (session && session.status === 'recording') {            // page was closed/reloaded mid-recording
      session.status = 'interrupted'; session.stopReason = 'reload';
      await store.setSession(session);
    }
    if (session) { await goGallery(); return; }
  } catch (e) {
    storageOk = false;
    await showCameraScreen();
    showMsg(e.message, false);
    el.rec.disabled = true;
    return;
  }
  showCameraScreen();
}
// Page and code must be the same version. If not (an update was half-way through on this phone), reload once:
// the service worker then serves one complete version. Guarded so it can never loop.
function versionMismatch() {
  try {
    const m = document.querySelector('meta[name="app-version"]'), want = APP_VERSION.split(' ')[0];
    if (m && m.content === want) return false;
    if (sessionStorage.getItem('physlab.reloadFor') === want) return false;   // already tried once
    sessionStorage.setItem('physlab.reloadFor', want);
    return true;
  } catch (_) { return false; }
}
if (versionMismatch()) location.reload(); else boot();

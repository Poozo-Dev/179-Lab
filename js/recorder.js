// recorder.js — turns the stream of timestamped frames into saved, selected images.
//
// Per camera frame:   draw into an off-screen "buffer" canvas  ->  FrameSelector decides.
// Two buffers alternate so the previous frame (still a candidate for the current target) is never
// overwritten before the decision is made. When a frame is selected its pixels are copied
// synchronously into a private snapshot canvas, encoded to JPEG and written to IndexedDB.
// Only ~2 full frames + a few snapshots are ever in memory; everything else goes to disk.

import { FrameSelector, AllFramesSelector } from './timing.js';
import { CONFIG } from './config.js';
import { cropRect } from './geometry.js';
import * as store from './store.js';

const toBlob = (canvas, type, q) => new Promise((res) => canvas.toBlob(res, type, q));
const makeCanvas = (w, h) => {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  return { canvas: c, ctx: c.getContext('2d', { alpha: false }) };
};
const release = (c) => { c.width = 0; c.height = 0; };   // frees canvas memory promptly (matters on iOS)

export class Recorder {
  /** callbacks: onUpdate({elapsedMs, selected, saved}), onStopped(session, error|null) */
  constructor({ onUpdate = () => {}, onStopped = () => {}, onStop = () => {} } = {}) {
    this.onUpdate = onUpdate; this.onStopped = onStopped; this.onStop = onStop;   // onStop: the moment recording ends
    this.recording = false;
    this.stopPromise = null;
  }

  /**
   * Recording starts IMMEDIATELY (the next camera frame is t = 0), so a countdown can end exactly here.
   * Clearing the old experiment and writing the new session run in the background; every image save is
   * chained after them. Resolves when that storage preparation is done (rejects if it failed).
   * `camera` = cameraInfo() at start, `sensorTiltDeg` = level reading at start (or null).
   */
  start({ intervalMs, toleranceMs, source, camera = null, sensorTiltDeg = null, durationMs = 0, crop = null, maxRate = false, maxSide = 0 }) {
    if (this.recording) return Promise.resolve();
    // maxRate: keep every camera frame (no interval grid), with a larger frame cap
    this.selector = maxRate ? new AllFramesSelector({ maxFrames: CONFIG.maxFramesMax })
      : new FrameSelector({ intervalMs, maxFrames: CONFIG.maxFrames });
    if (maxRate) intervalMs = 0;
    this.bufs = null; this.width = this.height = null;
    this.pending = 0; this.saved = 0; this.failure = null;
    this.queue = []; this.encoding = 0;              // frames waiting for / being encoded (see _pump)
    this.firstCaptureAt = 0; this.lastSaveAt = 0;
    this.source = source; this.stopPromise = null; this.durationMs = durationMs; this.maxSide = maxSide;   // maxSide: longest side of saved photos (0 = full)
    this.cropFrac = crop;          // {fw, fh, zoom}: digital zoom, fixed for the whole recording
    this.crop = null; this.fullW = this.fullH = null;
    this.session = {
      id: Date.now(), createdAt: new Date().toISOString(), status: 'recording', stopReason: null,
      intervalMs, toleranceMs, gapFactor: CONFIG.gapFactor, durationMs, maxRate,
      sourceMode: source.mode, timeSource: source.timeSource, camera, sensorTiltDeg,
      width: null, height: null, stats: null, frameCount: 0, userAgent: navigator.userAgent,
    };
    this.recording = true;
    const session = this.session;
    const ready = (async () => { await store.clearAll(); await store.setSession(session); })();
    this.chain = ready.catch((e) => this._fail(e));
    return ready;
  }

  /** Called for EVERY camera frame (also while idle, then it returns immediately). */
  feed(info) {
    if (!this.recording) return;
    if (this.width === null) {
      this.fullW = info.width; this.fullH = info.height;
      const c = this.cropFrac && cropRect(info.width, info.height, this.cropFrac.fw, this.cropFrac.fh);
      this.crop = c;
      const sw = c ? c.w : info.width, sh = c ? c.h : info.height;
      const k = this.maxSide > 0 ? Math.min(1, this.maxSide / Math.max(sw, sh)) : 1;   // reduced resolution: scale down only
      this.width = Math.max(2, Math.round(sw * k)); this.height = Math.max(2, Math.round(sh * k));
      this.session.reduced = k < 1 ? { fromW: sw, fromH: sh, maxSide: this.maxSide } : null;
      this.session.crop = c ? { ...c, zoom: this.cropFrac.zoom, fullW: info.width, fullH: info.height } : null;
      this.bufs = [makeCanvas(this.width, this.height), makeCanvas(this.width, this.height)];
      this.session.width = this.width; this.session.height = this.height;
      this.session.sourceMode = this.source.mode; this.session.timeSource = this.source.timeSource;
      this.chain = this.chain.then(() => store.setSession(this.session)).catch((e) => this._fail(e));
    } else if (info.width !== this.fullW || info.height !== this.fullH) {
      this.stop('orientation'); return;
    }
    // use the buffer that does NOT hold the selector's remembered previous frame
    const prevBuf = this.selector.prev && this.selector.prev.buf;
    const buf = prevBuf === this.bufs[0] ? this.bufs[1] : this.bufs[0];
    info.draw(buf.ctx, this.crop, this.width, this.height);
    const picked = this.selector.push({ tsMs: info.tsMs, suspect: info.suspect, buf });
    for (const sel of picked) this._capture(sel);
    if (this.selector.done) { this.stop('max'); return; }
    // timer: stop once every target up to the set duration has its frame (measured camera time, not a JS timer)
    const timeUp = this.selector.intervalMs > 0 ? this.selector.nextIndex * this.selector.intervalMs > this.durationMs + 1e-6
      : this.selector.prevR >= this.durationMs - 1e-6;              // Max mode: stop at the first frame at/after the set time
    if (this.durationMs > 0 && timeUp) { this.stop('duration'); return; }
    this.onUpdate({ elapsedMs: this.selector.prevR, selected: this.selector.nextIndex, saved: this.saved, backlog: this._backlog() });
  }

  /** Share of the memory budget used by frames waiting to be saved (0..1): above ~0.5 the phone is falling behind. */
  _backlog() { return this.width ? this.pending * this.width * this.height * 4 / this._budget() : 0; }

  /** Memory allowed for frames that wait to be encoded (bytes). */
  _budget() {
    const gb = typeof navigator !== 'undefined' && navigator.deviceMemory;
    const mb = gb > 0 ? Math.min(CONFIG.pendingMemoryMaxMB, Math.max(CONFIG.pendingMemoryMinMB, gb * CONFIG.pendingMemoryPerGB))
      : CONFIG.pendingMemoryMB;
    return mb * 1024 * 1024;
  }

  _capture(sel) {
    const frameBytes = this.width * this.height * 4;
    // never fewer than 2 waiting frames, so even a huge picture can be recorded at a relaxed interval
    if (this.pending >= 2 && (this.pending + 1) * frameBytes > this._budget()) { this.stop('overload'); return; }
    // synchronous pixel copy: from here on the image is independent of the live buffers
    const snap = makeCanvas(this.width, this.height);
    snap.ctx.drawImage(sel.frame.buf.canvas, 0, 0);
    const rec = {
      index: sel.index, targetMs: sel.targetMs, actualMs: sel.actualMs, deviationMs: sel.deviationMs,
      gapMs: sel.gapMs, duplicate: sel.duplicate, suspect: sel.suspect, width: this.width, height: this.height,
    };
    if (!this.firstCaptureAt) this.firstCaptureAt = performance.now();
    this.pending++;
    this.queue.push({ canvas: snap.canvas, rec });
    this._pump();
  }

  // Encode up to CONFIG.encodeParallel frames at once; each frame's pixels are released as soon as it is encoded.
  // Storage writes stay one after another (this.chain). `pending` counts frames until they are SAVED.
  _pump() {
    while (this.encoding < CONFIG.encodeParallel && this.queue.length && !this.failure) {
      const job = this.queue.shift();
      this.encoding++;
      this._encode(job.canvas).then((blobs) => {
        this.encoding--;
        this.chain = this.chain.then(() => this._save(blobs, job.rec)).catch((e) => this._fail(e));
        this._pump();
      }, (e) => { this.encoding--; this._fail(e); });
    }
  }

  async _encode(canvas) {
    const full = await toBlob(canvas, 'image/jpeg', CONFIG.jpegQuality);
    if (!full) throw new Error('encode failed');
    const tw = Math.min(CONFIG.thumbWidth, canvas.width);
    const th = Math.max(1, Math.round(canvas.height * tw / canvas.width));
    const t = makeCanvas(tw, th);
    t.ctx.drawImage(canvas, 0, 0, tw, th);
    const thumb = await toBlob(t.canvas, 'image/jpeg', 0.75);
    release(t.canvas); release(canvas);
    if (!thumb) throw new Error('encode failed');
    return { full, thumb };
  }

  async _save({ full, thumb }, rec) {
    const [imgBuf, thumbBuf] = await Promise.all([full.arrayBuffer(), thumb.arrayBuffer()]);
    await store.putFrame({ ...rec, thumb: thumbBuf }, { index: rec.index, data: imgBuf });
    this.saved++; this.pending--; this.lastSaveAt = performance.now();
    this.onUpdate({ elapsedMs: this.selector.prevR, selected: this.selector.nextIndex, saved: this.saved, backlog: this._backlog() });
  }

  _fail(err) {
    if (!this.failure) { this.failure = err; this.stop('storage'); }
  }

  stop(reason = 'user') {
    if (this.stopPromise) return this.stopPromise;
    if (!this.recording) return Promise.resolve(this.session);
    this.recording = false;
    try { this.onStop(reason); } catch (_) {}
    this.stopPromise = (async () => {
      // wait until every kept frame is encoded and saved (or saving failed)
      while (this.pending > 0 && !this.failure) {
        try { await this.chain; } catch (_) {}
        if (this.pending > 0 && !this.failure) await new Promise((r) => setTimeout(r, 30));
      }
      try { await this.chain; } catch (_) {}
      // too slow: how many photos per second this phone really saved over the whole recording (all of them are
      // saved by now), to suggest an interval it can manage
      if (reason === 'overload' && this.firstCaptureAt && this.lastSaveAt > this.firstCaptureAt && this.saved > 1) {
        this.session.saveRate = this.saved / ((this.lastSaveAt - this.firstCaptureAt) / 1000);
      }
      for (const j of this.queue) release(j.canvas);
      this.queue = [];
      const clean = reason === 'user' || reason === 'max' || reason === 'duration';
      const s = this.session;
      s.status = clean && !this.failure ? 'stopped' : 'interrupted';
      s.stopReason = this.failure ? 'storage' : reason;
      s.stats = this.selector.stats();
      s.frameCount = this.saved;
      s.endedAt = new Date().toISOString();
      let saveErr = this.failure || null;
      try { await store.setSession(s); } catch (e) { saveErr = saveErr || e; }
      if (this.bufs) for (const b of this.bufs) release(b.canvas);
      this.bufs = null;
      this.onStopped(s, saveErr);
      return s;
    })();
    return this.stopPromise;
  }
}

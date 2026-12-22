// config.js — the only place a teacher/developer needs to touch to change behaviour.
import { DEFAULTS } from './timing.js';

export const APP_VERSION = '1.12.0 (2026-12-22)';   // shown under "Settings"; bump when deploying

export const CONFIG = {
  ...DEFAULTS,                       // intervalMs, toleranceMs, gapFactor, maxFrames (see timing.js)
  intervalPresetsMs: [100, 200, 300],
  minIntervalMs: 50,
  maxFramesMax: 300,                 // frame cap in "Max" mode (every camera frame kept)
  maxIntervalMs: 5000,
  toleranceFraction: 0.1,            // a frame is flagged when it is more than 10 % of the interval off its target time
  // Requested camera mode, tried in this order (see frame-source.js). The phone may still choose differently;
  // the mode it really delivers is read back and shown (resolution, measured fps).
  video: { width: 1920, height: 1080, frameRates: [60, 30] },
  jpegQuality: 0.95,                 // saved images (full camera resolution, never downscaled)
  countdownOptionsS: [0, 3, 5, 10],  // 0 = start immediately
  durationOptionsS: [0, 1, 2, 3, 5, 10],   // automatic stop after this recording time; 0 = stop by hand
  // Short exposure choices offered when the camera supports manual exposure (seconds)
  exposureOptionsS: [1 / 250, 1 / 500, 1 / 1000],
  isoOptions: [100, 200, 400, 800, 1600, 3200],   // offered when the camera reports an ISO range
  resolutionOptions: [0, 1280, 960, 640],          // longest side of saved photos; 0 = full camera resolution
  cropZoomMax: 4,                    // digital crop zoom range (used when the browser has no native camera zoom)
  levelToleranceDeg: 1,              // level overlay turns green within this angle
  thumbWidth: 320,
  // Fallback (requestVideoFrameCallback) path only: if our callback runs this much later than the
  // frame was presented, the canvas may already show a NEWER frame than the timestamp describes.
  lateCallbackMs: 25,
  // Saving pipeline. Kept frames wait in memory (4 bytes per pixel) until encoded to JPEG. Up to `encodeParallel`
  // encodes run at once (phones have several cores). If the waiting frames would exceed the memory budget, the
  // recording stops cleanly instead of crashing the browser. Budget: pendingMemoryMB, or per GB of phone RAM
  // where the browser reports it (navigator.deviceMemory), within the min/max limits.
  encodeParallel: 3,
  pendingMemoryMB: 192, pendingMemoryPerGB: 48, pendingMemoryMinMB: 96, pendingMemoryMaxMB: 384,
};

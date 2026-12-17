import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTable, coordSystem, errorModel, cellError, toCsv, shiftLikeTable } from '../js/measure.js';

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);
const H = 1000, W = 2000;
// frames 2..5 remain (0 and 1 deleted); actual times 0.2, 0.3, 0.4, 0.5 s
const frames = [2, 3, 4, 5].map((i) => ({ index: i, actualMs: i * 100, targetMs: i * 100, deviationMs: 0 }));
const red = (x, yUp) => ({ a: { x, y: H - yUp } });

test('zero: t = 0 at the first remaining frame, x = y = 0 at the first marked point', () => {
  const marks = { 3: red(110, 220), 4: red(130, 260), 5: red(150, 280) };   // frame 2 has no mark
  const t = buildTable(frames, marks, coordSystem({}, H, W), null, { zero: true });
  assert.deepEqual(t.rows.map((r) => Math.round(r.t * 1000)), [100, 200, 300]);   // first remaining frame (index 2) is t = 0
  assert.equal(t.zero.originFrame, 3);
  assert.deepEqual(t.rows.map((r) => [r.a.x, r.a.y]), [[0, 0], [20, 40], [40, 60]]);
  assert.equal(t.rows[0].targetMs, 100);
  // off: unchanged
  const off = buildTable(frames, marks, coordSystem({}, H, W), null, {});
  assert.equal(off.zero, null); assert.deepEqual([off.rows[0].a.x, off.rows[0].a.y, off.rows[0].t], [110, 220, 0.3]);
});

test('zero in a two-point experiment: centre of mass with masses, else point A', () => {
  const marks = { 2: { a: { x: 100, y: H - 100 }, b: { x: 300, y: H - 100 } }, 3: { a: { x: 120, y: H - 130 }, b: { x: 320, y: H - 150 } } };
  const noM = buildTable(frames, marks, coordSystem({}, H, W), null, { zero: true });
  assert.equal(noM.zero.ref, 'a'); assert.deepEqual([noM.rows[0].a.x, noM.rows[0].b.x], [0, 200]);
  const withM = buildTable(frames, marks, coordSystem({}, H, W), { a: 1, b: 1 }, { zero: true });
  assert.equal(withM.zero.ref, 'cm'); assert.deepEqual([withM.rows[0].cm.x, withM.rows[0].cm.y, withM.rows[0].a.x], [0, 0, -100]);
});

test('errors: marking precision converted with the scale; parallax grows with distance from the camera axis', () => {
  // scale: 200 px = 100 mm -> 0.5 mm/px
  const cs = coordSystem({ cal: { p1: { x: 0, y: 0 }, p2: { x: 200, y: 0 }, distance: 100, unit: 'mm' } }, H, W);
  const em = errorModel({ markPx: 2, D: 100, dD: 5 }, cs);
  near(em.em, 1); near(em.k, 5 / 95);
  // point at the picture centre: no parallax, only marking
  const marks = { 2: red(1000, 500), 3: red(1400, 500) };
  const t = buildTable(frames, marks, cs, null, { err: { markPx: 2, D: 100, dD: 5 } });
  near(cellError(t.rows[0], 'a.x'), 1); near(cellError(t.rows[0], 'a.y'), 1);
  // 400 px = 200 mm right of the centre: x error = 200 * 5/95 + 1
  near(cellError(t.rows[1], 'a.x'), 200 * 5 / 95 + 1); near(cellError(t.rows[1], 'a.y'), 1);
  assert.equal(cellError(t.rows[0], 't'), null);
  // nothing entered -> no errors at all
  assert.equal(buildTable(frames, marks, cs, null, { err: { markPx: 0 } }).err, null);
  assert.equal(errorModel({ markPx: 0, D: 100, dD: 0 }, cs), null);
});

test('errors with zero: parallax measured from the zero point', () => {
  const cs = coordSystem({}, H, W);
  const marks = { 2: red(100, 100), 3: red(150, 100) };
  const t = buildTable(frames, marks, cs, null, { zero: true, err: { markPx: 1, D: 100, dD: 10 } });
  near(cellError(t.rows[0], 'a.x'), 1);                        // the zero point itself: marking only
  near(cellError(t.rows[1], 'a.x'), 50 * 10 / 90 + 1);
});

test('CSV: ± column after every coordinate when errors are on; v = 0 point shifted like the table', () => {
  const cs = coordSystem({}, H, W);
  const marks = { 2: red(100, 100), 3: red(150, 100) };
  const csv = toCsv(buildTable(frames, marks, cs, null, { err: { markPx: 1 } }));
  assert.equal(csv.split('\r\n')[0], 'frame,t (s),x (px),±x (px),y (px),±y (px),target (s),deviation (ms)');
  assert.equal(csv.split('\r\n')[1], '3,0.2,100,1,100,1,0.2,0');
  const tz = buildTable(frames, marks, cs, null, { zero: true });
  const p = shiftLikeTable(tz, { x: 120, y: 130 }, 0.35);
  near(p.x, 20); near(p.y, 30); near(p.t, 0.15);
});

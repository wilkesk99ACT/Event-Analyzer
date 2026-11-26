// ══════════════════════════════════════════════════════════════════════
// TRIP MEASUREMENTS — the measured values a trip record keeps
// ══════════════════════════════════════════════════════════════════════
// Site Notes keeps the cause of each trip but not the waveforms. This reduces an event to the
// few numbers worth keeping with it: each phase current, the residual and sequence quantities,
// each phase voltage and the frequency, at the trip instant and at their highest (and, for
// voltage and frequency, lowest) in the record. When the cause resolves to a protection element
// with a pickup, the operating quantity is kept against that pickup too.
//
// Site Notes carries an unchanged copy of this file, so a trip recorded there and the same
// event open here report the same numbers.
//
// Every series is read from what the analysis already built (A.cursorData for a CEV,
// A.quantities for an SEL-851), so the figures agree with the Protection tab sample for sample.
// Currents are primary amps and voltages primary kV. The operating quantity is also given in
// secondary units, because that is what its pickup is set in.
//
// Windows: the first cycle of the record has no full DFT window behind it and is skipped. Highs
// are taken over the rest of the record. Lows stop at the trip: after the breaker opens a
// line-side voltage can fall to zero, and that is not what tripped it.

const TRIP_MEAS_VERSION = 1;

function tripMeasRound(v) {
  if (v == null || !isFinite(v)) return null;
  const a = Math.abs(v);
  const d = a >= 100 ? 1 : a >= 10 ? 2 : a >= 1 ? 3 : 4;
  return Math.round(v * 10 ** d) / 10 ** d;
}

// One series reduced to {trip, max, maxMs[, min, minMs]}. Times are ms from the trip.
function tripMeasReduce(series, conv, tripIdx, w0, msPerSample, withMin) {
  if (!series || !series.length) return null;
  const n = series.length;
  const ti = Math.max(0, Math.min(n - 1, tripIdx));
  // The trip sample and the one before it: a DFT magnitude can step down on the very sample the
  // breaker opens, and the value that tripped it is the one leading up to that.
  const tripRaw = Math.max(series[Math.max(0, ti - 1)] || 0, series[ti] || 0);
  let maxI = w0, minI = w0;
  for (let i = w0; i < n; i++) if ((series[i] || 0) > (series[maxI] || 0)) maxI = i;
  for (let i = w0; i <= ti; i++) if ((series[i] || 0) < (series[minI] || 0)) minI = i;
  const out = {
    trip: tripMeasRound(conv(tripRaw)),
    max: tripMeasRound(conv(series[maxI] || 0)),
    maxMs: Math.round((maxI - ti) * msPerSample * 10) / 10,
  };
  if (withMin) {
    out.min = tripMeasRound(conv(series[minI] || 0));
    out.minMs = Math.round((minI - ti) * msPerSample * 10) / 10;
  }
  return out;
}

function tripMeasHasChannel(P, key) {
  const d = P.analogData || [];
  return d.length > 0 && d.some(r => r[key] != null && r[key] !== 0);
}

// The protection row behind the cause: the immediate cause first, then the cause chain from the
// trip back, then the bits that were asserted at the leaves of the logic tree (a trip through
// SV logic names only SVs in its chain; the 27P2 that started it sits inside SV09's equation).
// 51QT → 51Q, 27P1T → 27P1, 27YA1 → 27YA1.
function tripMeasTreeLeaves(node, out) {
  if (!node || typeof node !== 'object') return out;
  if (node.op === 'VAR' && node.value === true && node.name) out.push(node.name);
  if (node.child) tripMeasTreeLeaves(node.child, out);
  for (const c of (node.children || [])) tripMeasTreeLeaves(c, out);
  return out;
}
function tripMeasCauseRow(A) {
  const tc = A.tripCause || {};
  const labels = [tc.immediateCause, ...(tc.causeChain || []).map(c => c.label).reverse(),
    ...tripMeasTreeLeaves(tc.logicTree, [])].filter(Boolean);
  for (const lab of labels) {
    const base = String(lab).replace(/[PT]$/, '');
    const oc = (A.protectionRows || []).find(r => r.el === base || r.el === lab);
    if (oc) return { oc, label: lab };
    const v = (A.voltageRows || []).find(r => r.element === base || r.element === lab);
    if (v) return { v, label: lab };
  }
  return null;
}

// CEV events (SEL-751, SEL-651R and the like). Returns null when the record has no analog data.
function tripMeasurementsCev(P, A) {
  const cd = A && A.cursorData;
  if (!cd || !cd.length || !(P.analogData || []).length) return null;
  const tc = A.tripCause || {};
  const n = cd.length;
  const cyc = P.eventInfo.samPerCycA || 32;
  const freq = cd.freq || P.eventInfo.freq || 60;
  const msPerSample = 1000 / (freq * cyc);
  let tripIdx = tc.tripTransition && tc.tripTransition.analogSampleIdx;
  const atTrip = tripIdx != null;
  if (tripIdx == null) tripIdx = P.triggerSampleIndex > 0 ? P.triggerSampleIndex : n - 1;
  const w0 = Math.min(cyc, Math.max(0, n - 1));

  const CTR = cd.CTR || 1;
  const iPri = v => (cd.iDataIsPrimary ? v : v * CTR);
  const iSec = v => (cd.iDataIsPrimary ? v / CTR : v);
  const vPriKv = ptr => raw => rawToSecondaryV(cd, raw, ptr) * ptr / 1000;
  const vSec = ptr => raw => rawToSecondaryV(cd, raw, ptr);
  const red = (s, conv, withMin) => tripMeasReduce(s, conv, tripIdx, w0, msPerSample, withMin);

  const q = {};
  const MAGS = cd.magScale || 1;
  for (const ph of ['IA', 'IB', 'IC']) {
    if (!tripMeasHasChannel(P, ph)) continue;
    q[ph] = red(computeRmsMagnitude(P.analogData.map(r => r[ph]), cyc, MAGS), iPri, false);
  }
  if (tripMeasHasChannel(P, 'IG')) q.IG = red(cd.current.groundI, iPri, false);
  if (tripMeasHasChannel(P, 'IN')) q.IN = red(cd.current.neutralI, iPri, false);
  if (q.IA && q.IB && q.IC) q['3I2'] = red(cd.current.negSeq3I, iPri, false);

  const vY = cd.voltage && cd.voltage.yTerminal;
  const yHas = ['VAY', 'VBY', 'VCY', 'VA', 'VB', 'VC'].some(k => tripMeasHasChannel(P, k));
  if (vY && yHas) {
    const conv = vPriKv(cd.PTRY || 1);
    for (const ph of ['A', 'B', 'C']) q['V' + ph] = red(vY[ph], conv, true);
    q['3V0'] = red(vY.zero, conv, false);
    q.V2 = red(vY.neg, conv, false);
  }
  if (tripMeasHasChannel(P, 'FREQ')) {
    q.FREQ = red(P.analogData.map(r => r.FREQ), v => v, true);
  }

  let op = null;
  const hit = tripMeasCauseRow(A);
  if (hit && hit.oc) {
    const s = cd.current[hit.oc.seriesKey];
    // A current-present check read under NOT (SV16 := NOT 50P1T) trips when current falls BELOW
    // its pickup, so it is an under-element here: the low point matters, not the high.
    const role = A.currentElementRoles && A.currentElementRoles[hit.oc.el];
    const under = !!(role && role.role === 'load-detector' && (tc.negElements || []).some(n => String(n).replace(/[PT]$/, '') === hit.oc.el));
    const r = red(s, iSec, under);
    if (r) op = {
      element: hit.oc.el, bit: hit.label, kind: under ? 'min' : 'max', quantity: TRIP_MEAS_OC_QTY[hit.oc.seriesKey] || hit.oc.seriesKey,
      unit: 'A sec', pickup: hit.oc.pickup, trip: r.trip, peak: under ? r.min : r.max, peakMs: under ? r.minMs : r.maxMs,
      ratio: CTR, priUnit: 'A pri',
    };
  } else if (hit && hit.v) {
    const row = hit.v;
    const ptr = (row.term === 'Y' ? cd.PTRY : cd.PTRZ) || 1;
    const term = cd.voltage[row.term === 'Y' ? 'yTerminal' : 'zTerminal'];
    const s = term && term[row.kind];
    const under = row.type === 'UV';
    const r = red(s, vSec(ptr), under);
    if (r) op = {
      element: row.element, bit: hit.label, kind: under ? 'min' : 'max',
      quantity: TRIP_MEAS_V_QTY[row.kind] || row.kind, unit: 'V sec', pickup: row.pickup,
      trip: r.trip, peak: under ? r.min : r.max, peakMs: under ? r.minMs : r.maxMs,
      ratio: ptr, priUnit: 'V pri',
    };
  }
  if (op && op.pickup > 0) {
    op.multTrip = tripMeasRound(op.trip / op.pickup);
    op.multPeak = tripMeasRound(op.peak / op.pickup);
  }

  return { v: TRIP_MEAS_VERSION, atTrip, q, op };
}

const TRIP_MEAS_OC_QTY = { maxPhaseI: 'highest phase current', groundI: 'IG', neutralI: 'IN', negSeq3I: '3I2' };
const TRIP_MEAS_V_QTY = {
  A: 'VA', B: 'VB', C: 'VC', ab: 'VAB', bc: 'VBC', ca: 'VCA',
  minPhase: 'lowest phase voltage', maxPhase: 'highest phase voltage',
  minPP: 'lowest phase-to-phase voltage', maxPP: 'highest phase-to-phase voltage',
  zero: '3V0', neg: 'V2', pos: 'V1',
};

// SEL-851 events. A.quantities is in secondary units; the ratios bring it to primary.
function tripMeasurements851(P, A) {
  const Q = A && A.quantities;
  if (!Q || !(P.analogData || []).length) return null;
  const n = P.analogData.length;
  const cyc = P.eventInfo.samPerCycA || 16;
  const msPerSample = P.msPerSample || 1000 / ((P.eventInfo.freq || 60) * cyc);
  let tripIdx = A.tripIdx;
  const atTrip = tripIdx != null;
  if (tripIdx == null) tripIdx = n - 1;
  const w0 = Math.min(cyc, Math.max(0, n - 1));
  const CTR = A.CTR || 1, CTN = A.CTN || CTR, PTR = A.PTR || 1;
  const red = (s, conv, withMin) => tripMeasReduce(s, conv, tripIdx, w0, msPerSample, withMin);
  const iPri = v => v * CTR, vPriKv = v => v * PTR / 1000;

  const q = {};
  if (Q._ia) { q.IA = red(Q._ia, iPri); q.IB = red(Q._ib, iPri); q.IC = red(Q._ic, iPri); }
  if (Q.iGnd) q.IG = red(Q.iGnd, iPri);
  if (Q.iN) q.IN = red(Q.iN, v => v * CTN);
  if (Q.i3i2) q['3I2'] = red(Q.i3i2, iPri);
  if (Q._va) {
    q.VA = red(Q._va, vPriKv, true); q.VB = red(Q._vb, vPriKv, true); q.VC = red(Q._vc, vPriKv, true);
  }
  if (Q.v3v0) q['3V0'] = red(Q.v3v0, vPriKv);
  if (Q.freq) q.FREQ = red(Q.freq, v => v, true);

  // The 851 check already names the element and the quantity it compares; keep that one.
  let op = null;
  const tc = A.tripCause || {};
  const el = (A.elements || []).find(e => e.element === tc.element && e.evaluated) || null;
  const qty = el && el.qtyName;
  if (el && qty && Q[qty] && el.pickup > 0) {
    const under = el.dir === 'below';
    const r = red(Q[qty], v => v, under);
    if (r) op = {
      element: el.element, bit: el.bit || el.element, kind: under ? 'min' : 'max',
      quantity: el.qtyDesc || qty, unit: el.qtyUnit || '', pickup: el.pickup,
      trip: r.trip, peak: under ? r.min : r.max, peakMs: under ? r.minMs : r.maxMs,
      multTrip: tripMeasRound(r.trip / el.pickup), multPeak: tripMeasRound((under ? r.min : r.max) / el.pickup),
    };
  }
  return { v: TRIP_MEAS_VERSION, atTrip, q, op };
}

function tripMeasurements(P, A) {
  try {
    if (!P || !A) return null;
    return P.format === 'sel851' ? tripMeasurements851(P, A) : tripMeasurementsCev(P, A);
  } catch (e) {
    console.warn('trip measurements failed', e);
    return null;
  }
}

// A table of the kept values, for the trip history in either tool. esc is the caller's escaper.
// How far a value is from normal, as a class: tm-bad (red), tm-warn (amber), tm-ok, or ''
// (no reference to judge it by). ref: what normal is at the site —
//   vNomKv  nominal phase-to-neutral voltage, kV primary
//   iRated  rated phase current, A primary (site AC rating ÷ 3 × vNomKv)
//   fNom    nominal frequency, Hz
// Phase voltage: off by 10 % is far, 5 % is off. Zero- and negative-sequence voltage should be
// near zero: 5 % of nominal is far, 2 % off. Phase current: above 120 % of rated is far, 105 %
// off (low current is normal: a site at night). Neutral, ground and negative-sequence current:
// 20 % of rated is far, 10 % off. Frequency: 0.5 Hz is far, 0.2 Hz off.
function tripMeasTone(k, v, ref) {
  if (v == null || !isFinite(v) || !ref) return '';
  const band = (x, warn, bad) => x >= bad ? 'tm-bad' : x >= warn ? 'tm-warn' : 'tm-ok';
  if (/^V[ABC]$/.test(k)) return ref.vNomKv ? band(Math.abs(v / ref.vNomKv - 1), 0.05, 0.10) : '';
  if (k === '3V0' || k === 'V2') return ref.vNomKv ? band(v / ref.vNomKv, 0.02, 0.05) : '';
  if (/^I[ABC]$/.test(k)) return ref.iRated ? band(v / ref.iRated, 1.05, 1.2) : '';
  if (k === 'IN' || k === 'IG' || k === '3I2') return ref.iRated ? band(v / ref.iRated, 0.10, 0.20) : '';
  if (k === 'FREQ') return band(Math.abs(v - (ref.fNom || 60)), 0.2, 0.5);
  return '';
}

// ref (optional, see tripMeasTone) colours each value by how far it is from normal. Without a
// nominal voltage, the highest of the three phase voltages in the record stands in for it.
function tripMeasHTML(m, esc, ref) {
  if (!m || !m.q) return '';
  const f = v => (v == null ? '—' : String(v));
  const t = ms => (ms == null ? '' : ` <span class="tm-when">${ms > 0 ? '+' : ''}${ms} ms</span>`);
  const R = Object.assign({ fNom: 60 }, ref || {});
  if (!R.vNomKv) {
    const vm = ['VA', 'VB', 'VC'].map(k => m.q[k] && m.q[k].max).filter(v => v != null && isFinite(v) && v > 0);
    if (vm.length) { R.vNomKv = Math.max(...vm); R.vNomGuess = true; }
  }
  const cell = (k, v, extra) => `<td class="${tripMeasTone(k, v, R)}">${f(v)}${extra || ''}</td>`;
  const rows = [];
  const unit = k => (k === 'FREQ' ? 'Hz' : /^V|3V0/.test(k) ? 'kV' : 'A');
  for (const [k, r] of Object.entries(m.q)) {
    if (!r) continue;
    rows.push(`<tr><td>${esc(k)}</td>${cell(k, r.trip)}${cell(k, r.max, t(r.maxMs))}` +
      `${r.min != null ? cell(k, r.min, t(r.minMs)) : '<td></td>'}<td>${unit(k)}</td></tr>`);
  }
  let op = '';
  if (m.op) {
    const o = m.op;
    // the element's own value: red where it was past its pickup in the tripping direction
    const past = mult => mult == null ? '' : (o.kind === 'min' ? mult < 1 : mult > 1) ? 'tm-bad' : 'tm-ok';
    op = `<div class="tm-op"><b>${esc(o.element)}</b> on ${esc(o.quantity)}: ` +
      `<span class="${past(o.multTrip)}">${f(o.trip)} ${esc(o.unit)}</span> at the trip${o.multTrip != null ? ` (${o.multTrip}× pickup)` : ''}, ` +
      `${o.kind === 'min' ? 'lowest' : 'highest'} <span class="${past(o.multPeak)}">${f(o.peak)} ${esc(o.unit)}</span>${o.multPeak != null ? ` (${o.multPeak}×)` : ''}${t(o.peakMs)}. ` +
      `Pickup ${f(o.pickup)} ${esc(o.unit)}.</div>`;
  }
  const basis = [
    R.vNomKv ? `${f(tripMeasRound(R.vNomKv))} kV phase to neutral${R.vNomGuess ? ' (the highest phase in this record; no nominal on file)' : ''}` : '',
    R.iRated ? `${f(tripMeasRound(R.iRated))} A rated` : '',
    `${R.fNom} Hz`,
  ].filter(Boolean).join(', ');
  return `${op}<table class="tm-table"><thead><tr><th></th><th>At the trip</th><th>Highest</th><th>Lowest before the trip</th><th></th></tr></thead>` +
    `<tbody>${rows.join('')}</tbody></table>` +
    (m.atTrip ? '' : `<div class="tm-note">No trip instant was found in this record; "at the trip" is the trigger.</div>`) +
    `<div class="tm-note">Primary values. Times are from the trip. ` +
    `<span class="tm-key tm-bad">far from normal</span> <span class="tm-key tm-warn">off normal</span> <span class="tm-key tm-ok">normal</span>, against ${esc(basis)}.</div>`;
}

// ══════════════════════════════════════════════════════════════════════
// TRIP TREND CHARTS — the same element across a site's trips
// ══════════════════════════════════════════════════════════════════════
// Small charts of trips' measured values, oldest to newest. Drawn beside the measured value in
// the analyzer (measured-panel.js) and in the Trip history section of Site Notes. Each page
// styles the classes (mp-*) to its own theme.

function mpFmt(v) {
  if (v == null || !isFinite(v)) return '—';
  const a = Math.abs(v);
  return a >= 1000 ? v.toFixed(0) : a >= 100 ? v.toFixed(1) : a >= 10 ? v.toFixed(2) : v.toFixed(3);
}
function mpEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// "IN" alone does not say what was measured; spell the short codes out.
const MP_QTY_NAME = {
  IN: 'neutral current (IN)', IG: 'ground current (IG)', '3I2': 'negative-sequence current (3I2)',
  '3V0': 'zero-sequence voltage (3V0)', V2: 'negative-sequence voltage (V2)', V1: 'positive-sequence voltage (V1)',
  VA: 'phase A voltage', VB: 'phase B voltage', VC: 'phase C voltage',
  VAB: 'A-B voltage', VBC: 'B-C voltage', VCA: 'C-A voltage',
};
function mpQtyName(q) { return MP_QTY_NAME[q] || q || ''; }

// One element on each phase is one family: 27ZA1, 27ZB1 and 27ZC1 are the same undervoltage
// element (same pickup, same timer) looking at phase A, B or C, and which phase sagged first is
// chance. Their trips are charted and compared together. 59ZN1, 27P1, 51G stay on their own.
function mpElementFamily(el) { return String(el || '').replace(/^(\d+[A-Z]?)[ABC](\d+)$/, '$1·$2'); }
function mpSameFamily(a, b) {
  return !!(a && b) && mpElementFamily(a.element) === mpElementFamily(b.element) && a.kind === b.kind && a.unit === b.unit;
}
// "27ZA1/27ZB1/27ZC1" for the elements actually in the list, and what they measure together.
function mpFamilyLabel(ops) { return [...new Set(ops.map(o => o.element))].sort().join('/'); }
function mpFamilyQty(ops) {
  const q = [...new Set(ops.map(o => o.quantity))];
  if (q.length === 1) return mpQtyName(q[0]);
  if (q.every(x => /^V[ABC]$/.test(x))) return 'phase voltage';
  if (q.every(x => /^I[ABC]$/.test(x))) return 'phase current';
  return q.map(mpQtyName).join(' / ');
}

// The element's value in primary units (kV or A), from its own ratio, so it reads in the same
// units as the voltage and current charts. null when the trip did not keep a ratio.
function mpToPri(o, v) {
  if (v == null || !isFinite(v) || !o || !o.ratio || !o.priUnit) return null;
  return o.priUnit === 'V pri' ? v * o.ratio / 1000 : v * o.ratio;
}

// ── Past trips at the site, as small charts ──
// One chart per quantity, all over the same trips (same element as this one), so a point in one
// lines up with the point above or beside it in the others:
//   * the tripping element's own measured value, against its pickup (always first)
//   * phase voltage and phase current at the trip and at their extreme in the record, unless
//     the element's own value already is that quantity
// Everything is primary (kV, A), as Site Notes keeps voltage and current, so the charts read in
// the same units as each other and as the event's own voltage and current charts. The element's
// value and its pickup are brought to primary with the trip's ratio; an element whose trips kept
// no ratio (SEL-851) stays in the units of its pickup.

const MP_LOW = 'lowest', MP_HIGH = 'highest';

// What one chart plots from a trip's measured values (t.meas). Returns {trip, ext} or null.
function mpOpSeries(usePri) {
  return m => {
    if (!m || !m.op) return null;
    if (!usePri) return { trip: m.op.trip, ext: m.op.peak };
    return { trip: mpToPri(m.op, m.op.trip), ext: mpToPri(m.op, m.op.peak) };
  };
}
function mpPhaseSeries(keys, useMax) {
  return m => {
    const q = m && m.q;
    if (!q) return null;
    const ph = keys.map(k => q[k]).filter(Boolean);
    if (!ph.length) return null;
    const pick = (arr) => { const a = arr.filter(v => v != null && isFinite(v)); return a.length ? (useMax ? Math.max(...a) : Math.min(...a)) : null; };
    return { trip: pick(ph.map(p => p.trip)), ext: pick(ph.map(p => useMax ? p.max : (p.min != null ? p.min : p.max))) };
  };
}

// Is the element's own value plain phase voltage, or plain phase current?
function mpOpIsPhaseV(op) { return /^(lowest|highest) phase voltage$|^V[ABC]$/i.test(op.quantity || ''); }
function mpOpIsPhaseI(op) { return /^(highest phase current|I[ABC]|max phase current)$/i.test(op.quantity || '') || /highest of IA, IB and IC/i.test(op.quantity || ''); }

// ops (optional): the elements of all the trips charted, to title a family ("27ZA1/27ZB1/27ZC1 ·
// phase voltage"). Without it the title is op's own element.
function mpCharts(op, ops) {
  const under = op.kind === 'min';
  const usePri = !!(op.ratio && op.priUnit);
  const fam = ops && ops.length ? ops : [op];
  const out = [{
    title: `${mpFamilyLabel(fam)} · ${mpFamilyQty(fam)}`,
    unit: usePri ? (op.priUnit === 'V pri' ? 'kV pri' : 'A pri') : op.unit,
    pickup: usePri ? mpToPri(op, op.pickup) : op.pickup, ext: under ? MP_LOW : MP_HIGH,
    get: mpOpSeries(usePri), main: true,
  }];
  // Voltage: the side that matters for this trip. An overvoltage trip looks at the highest phase;
  // everything else (undervoltage, overcurrent, frequency) at the lowest, where a fault shows.
  const vHigh = !under && /voltage|^V|3V0|V[12]\b/i.test(op.quantity || '');
  if (!mpOpIsPhaseV(op))
    out.push({ title: `${vHigh ? 'Highest' : 'Lowest'} phase voltage`, unit: 'kV pri', ext: vHigh ? MP_HIGH : MP_LOW,
      get: mpPhaseSeries(['VA', 'VB', 'VC'], vHigh) });
  if (!mpOpIsPhaseI(op))
    out.push({ title: 'Highest phase current', unit: 'A pri', ext: MP_HIGH,
      get: mpPhaseSeries(['IA', 'IB', 'IC'], true) });
  return out;
}

// One small chart: title with its unit, value at the trip (solid, filled dots) and the extreme
// in the record (dashed, open dots), the pickup if it has one, and the event on screen labelled.
// size: {W, H} of the plot (default 236 × 70). legend: false leaves the per-chart key out, for a
// row of charts that shares one key (mpLegendHTML).
function mpChartHTML(c, trips, size, legend) {
  const pts = trips.map(t => Object.assign({ at: t.at, cur: t.cur, cause: t.cause }, c.get(t.m) || {}));
  if (pts.filter(p => p.trip != null || p.ext != null).length < 2) return '';
  const W = (size && size.W) || 236, H = (size && size.H) || 70, L = 32, R = 38, T = 6, B = 6;
  const vals = [];
  for (const p of pts) for (const v of [p.trip, p.ext]) if (v != null && isFinite(v)) vals.push(v);
  if (c.pickup != null && isFinite(c.pickup)) vals.push(c.pickup);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (hi - lo < 1e-9) { hi += 1; lo -= 1; }
  const pad = (hi - lo) * 0.1;
  lo = vals.every(v => v >= 0) ? Math.max(0, lo - pad) : lo - pad;   // magnitudes never go below zero
  hi += pad;
  const n = pts.length;
  const x = i => n === 1 ? L + (W - L - R) / 2 : L + i * (W - L - R) / (n - 1);
  const y = v => T + (H - T - B) * (1 - (v - lo) / (hi - lo));
  const ok = v => v != null && isFinite(v);
  const line = key => pts.map((p, i) => ok(p[key]) ? `${i && ok(pts[i - 1][key]) ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[key]).toFixed(1)}` : '').join('');
  const tip = p => `${(p.at || '').slice(0, 16)}${p.cur ? ' — this event' : ''}\nAt the trip: ${mpFmt(p.trip)} ${c.unit}\n${c.ext === MP_LOW ? 'Lowest' : 'Highest'} in record: ${mpFmt(p.ext)} ${c.unit}${p.cause ? '\n' + p.cause : ''}`;
  const dots = (key, cls) => pts.map((p, i) => !ok(p[key]) ? '' :
    `<circle class="${cls}${p.cur ? ' mp-cur' : ''}" data-at="${mpEsc(p.at || '')}" cx="${x(i).toFixed(1)}" cy="${y(p[key]).toFixed(1)}" r="${p.cur ? 3.6 : 2.5}"><title>${mpEsc(tip(p))}</title></circle>`).join('');
  const pk = ok(c.pickup)
    ? `<line class="mp-pk" x1="${L}" x2="${W - R}" y1="${y(c.pickup).toFixed(1)}" y2="${y(c.pickup).toFixed(1)}"/>
       <text class="mp-pkt" x="${W - R + 4}" y="${(y(c.pickup) + 3).toFixed(1)}">pickup</text>` : '';
  // the event on screen, labelled with its value at the trip
  const ci = pts.findIndex(p => p.cur);
  const curLbl = ci >= 0 && ok(pts[ci].trip)
    ? `<text class="mp-curt" x="${(x(ci) + 6).toFixed(1)}" y="${(y(pts[ci].trip) + 3).toFixed(1)}">${mpFmt(pts[ci].trip)}</text>` : '';
  // Both of the event's own numbers in words: the label beside the dot is only the value at the
  // trip, and on a scale set by a past fault the extreme can sit flat on the baseline.
  const now = ci >= 0 && (ok(pts[ci].trip) || ok(pts[ci].ext))
    ? `<div class="mp-now">This event: <b>${mpFmt(pts[ci].trip)}</b> at the trip · <b>${mpFmt(pts[ci].ext)}</b> ${c.ext} in record</div>` : '';
  const first = (pts[0].at || '').slice(0, 7), last = (pts[n - 1].at || '').slice(0, 7);
  return `<figure class="mp-chart${c.main ? ' main' : ''}">
    <figcaption><b>${mpEsc(c.title)}</b> <span>${mpEsc(c.unit)}</span></figcaption>
    <svg class="mp-spark" viewBox="0 0 ${W} ${H + 12}" width="${W}" height="${H + 12}" role="img"
        aria-label="${mpEsc(c.title)} in ${mpEsc(c.unit)}, at the trip and ${c.ext} in the record, over ${n} trips">
      <text class="mp-ax" x="${L - 4}" y="${T + 7}" text-anchor="end">${mpFmt(hi)}</text>
      <text class="mp-ax" x="${L - 4}" y="${H - B}" text-anchor="end">${mpFmt(lo)}</text>
      <line class="mp-base" x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}"/>
      ${pk}
      <path class="mp-lpeak" d="${line('ext')}"/>
      <path class="mp-ltrip" d="${line('trip')}"/>
      ${dots('ext', 'mp-dpeak')}${dots('trip', 'mp-dtrip')}
      ${curLbl}
      <text class="mp-ax" x="${L}" y="${H + 10}">${mpEsc(first)}</text>
      <text class="mp-ax" x="${W - R}" y="${H + 10}" text-anchor="end">${mpEsc(last)}</text>
    </svg>
    ${now}
    ${legend === false ? '' : mpLegendHTML(c.ext, ok(c.pickup), ci >= 0)}
  </figure>`;
}

// The key: solid line at the trip, dashed the extreme, the pickup, and the event on screen.
function mpLegendHTML(ext, pickup, cur) {
  return `<div class="mp-legend"><i class="mp-lt"></i>at the trip <i class="mp-lp"></i>${ext || 'lowest / highest'} in record` +
    `${pickup ? ' <i class="mp-lk"></i>pickup' : ''}${cur ? ' <i class="mp-lc"></i>this event' : ''}</div>`;
}


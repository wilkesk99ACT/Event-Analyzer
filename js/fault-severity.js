// ══════════════════════════════════════════════════════════════════════
// FAULT SEVERITY — was there fault current, how much, and where was the fault
// ══════════════════════════════════════════════════════════════════════
// The trip cause names the element that completed the trip. That can be a 27 undervoltage
// timer while a 51P had picked up on several kA of fault current a few cycles earlier (Goodfarm
// 12/04/2026, record 22851: B-C fault at 2.7 kA, 8.4× the 51P pickup, cleared elsewhere in about
// 4 cycles; the recloser then tripped on SV04T with no current flowing). The headline alone
// reads like a routine voltage trip. This looks at the whole record, whatever tripped it:
//
//   - overcurrent elements that picked up, how far past pickup, and how far a 51 got toward
//     its trip time (its induction-disk travel, integrated over the record)
//   - the relay's own event summary: fault type (BC, AG, ABC…), its fault currents, its fault
//     locator
//   - which phases carried the current and whose voltage collapsed, and whether ground was
//     involved
//   - how long the fault lasted, and whether this breaker interrupted it or something else did
//   - directional elements that asserted
//   - and, with the site's AC rating (from Site Notes), whether the current was more than the
//     site's inverters could feed. If it was, the current came from the utility, through this
//     device into the site: the fault was on the site side.
//
// analyzeFaultSeverity() is pure (runs inside analyzeCEV, headless-testable). The card, and the
// comparison with the site's past trips, are drawn by buildFaultCardHTML()/faultHistoryCompare(),
// which take the Site Notes context when there is one.

const FS_INVERTER_MAX_X = 2;   // inverter-based DER feeds at most ~1.1–2× rated into a fault

function fsMedian(arr) {
  const s = arr.filter(v => v != null && isFinite(v)).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
}
function fsAmps(v) {
  if (v == null || !isFinite(v)) return '—';
  return v >= 100 ? Math.round(v).toLocaleString('en-US') + ' A' : v >= 10 ? v.toFixed(1) + ' A' : v.toFixed(2) + ' A';
}
function fsMs(v) { return v == null ? '' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(Math.round(v))} ms`; }
// '121 ms before the trip' / 'at the trip' / '40 ms after the trigger'
function fsWhen(v, ref) { if (v == null) return ''; const r = Math.round(v); return r === 0 ? `at ${ref}` : `${Math.abs(r)} ms ${r < 0 ? 'before' : 'after'} ${ref}`; }
function fsEsc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function fsPhaseList(ph) { return ph.length === 1 ? ph[0] : ph.join('-'); }

// Bits for an OC row: the pickup bit (751: 50P1P / 51P1P; 651R: 50P1 / 51P) and the timed-out bit.
function fsRowBits(labels, el) {
  const has = l => labels.includes(l);
  return {
    pickup: has(el + 'P') && !/P$/.test(el) ? el + 'P' : has(el) ? el : has(el + 'P') ? el + 'P' : null,
    timed: has(el + 'T') ? el + 'T' : null,
  };
}

// What a 50 element is for, when the analysis has no currentElementRole (older copies of
// analyze-cev.js, as in Site Notes): a "site is carrying current" check rather than a fault
// element when the settings read it only under NOT, its pickup is a quarter or less of another
// element on the same quantity, or it was already picked up when the record started. A plainer
// version of analyze-cev.js's own currentElementRole, which wins whenever it is there.
function fsGuessRole(P, A, el) {
  const row = (A.protectionRows || []).find(r => r.el === el);
  if (!row) return null;
  const others = (A.protectionRows || []).filter(r => r.seriesKey === row.seriesKey && r.el !== el && r.pickup > 0).map(r => r.pickup);
  if (others.length && row.pickup <= 0.25 * Math.min(...others)) return { role: 'load-detector' };
  const init = P.initialDigitalState || [];
  if (init.includes(el) || init.includes(el + 'P')) return { role: 'load-detector' };
  let pos = 0, neg = 0;
  const re = new RegExp('(NOT\\s+)?\\b' + el + '[PT]?\\b', 'g');
  for (const line of String(P.settingsText || '').split(/\r?\n/)) {
    const eq = line.split('#')[0];
    if (!/:=/.test(eq)) continue;
    const rhs = eq.slice(eq.indexOf(':=') + 2);
    let m; re.lastIndex = 0;
    while ((m = re.exec(rhs)) !== null) m[1] ? neg++ : pos++;
  }
  return neg > 0 && pos === 0 ? { role: 'load-detector' } : { role: 'unknown' };
}

function analyzeFaultSeverity(P, A) {
  const cd = A && A.cursorData;
  const data = P.analogData || [];
  if (!cd || !cd.length || !data.length || !cd.current || !cd.current.maxPhaseI) return null;
  const n = cd.length;
  const cyc = P.eventInfo.samPerCycA || 32;
  const freq = cd.freq || P.eventInfo.freq || 60;
  const msPer = 1000 / (freq * cyc);
  const CTR = cd.CTR || 1;
  const iPri = v => (cd.iDataIsPrimary ? v : v * CTR);
  const iSec = v => (cd.iDataIsPrimary ? v / CTR : v);
  const tc = A.tripCause || null;
  const tripIdx = tc && !tc.isEventReport && tc.tripTransition ? tc.tripTransition.analogSampleIdx : null;
  const refIdx = tripIdx != null ? tripIdx : (P.triggerSampleIndex > 0 ? P.triggerSampleIndex : 0);
  const msAt = i => (i == null ? null : Math.round((i - refIdx) * msPer * 10) / 10);
  const w0 = Math.min(cyc, n - 1);
  const mx = cd.current.maxPhaseI;

  // Per-phase RMS, primary amps.
  const MAGS = cd.magScale || 1;
  const ph = {};
  for (const p of ['A', 'B', 'C']) {
    const col = 'I' + p;
    if (!data.some(r => r[col])) continue;
    ph[p] = computeRmsMagnitude(data.map(r => r[col]), cyc, MAGS).map(iPri);
  }
  const mxPri = mx.map(iPri);

  let peakIdx = w0;
  for (let i = w0; i < n; i++) if ((mxPri[i] || 0) > (mxPri[peakIdx] || 0)) peakIdx = i;
  const peak = mxPri[peakIdx] || 0;

  // Load before the event: the first cycle with a full DFT window, unless the record opens mid-fault.
  const base = fsMedian(mxPri.slice(w0, Math.min(n, w0 + cyc))) || 0;
  let onset = null;
  for (let i = w0; i <= peakIdx; i++) if (mxPri[i] > Math.max(base * 3, base + 0.2 * (peak - base))) { onset = i; break; }
  const preload = onset != null && onset >= w0 + cyc / 2 ? fsMedian(mxPri.slice(w0, onset)) : null;

  // Protective overcurrent rows. Load/current-present checks (SV16 := NOT 50P1T) are not fault
  // elements; a 50Q/50N instantaneous counts only when it trips on its own (else it is usually a
  // phase-loss or unbalance detector with a tiny pickup).
  const roleOf = el => (typeof A._currentElementRole === 'function' ? A._currentElementRole(el) : fsGuessRole(P, A, el));
  const labels = P.digitalLabels || [];
  const trans = P.digitalTransitions || [];
  const init = new Set(P.initialDigitalState || []);
  const firstAssert = bit => { if (!bit) return null; if (init.has(bit)) return w0; const t = trans.find(t => t.changes.some(c => c.label === bit && c.asserted)); return t ? t.analogSampleIdx : null; };
  const lastDrop = (bit, after) => { if (!bit || after == null) return null; let r = null; for (const t of trans) if (t.analogSampleIdx >= after && t.changes.some(c => c.label === bit && !c.asserted)) { r = t.analogSampleIdx; break; } return r; };

  const elements = [];
  for (const row of (A.protectionRows || [])) {
    if (!(row.pickup > 0)) continue;
    const fam = row.el.slice(0, 3);
    const role = row.family === '50' ? roleOf(row.el) : null;
    if (role && role.role === 'load-detector') continue;
    if (/^50[QN]/.test(row.el) && !(role && role.role === 'overcurrent')) continue;
    const s = cd.current[row.seriesKey];
    if (!s) continue;
    let pk = 0, pkI = w0;
    for (let i = w0; i < n; i++) if ((s[i] || 0) > pk) { pk = s[i] || 0; pkI = i; }
    const mult = iSec(pk) / row.pickup;
    const bits = fsRowBits(labels, row.el);
    const puIdx = firstAssert(bits.pickup);
    const tIdx = firstAssert(bits.timed);
    if (mult < 1 && puIdx == null && tIdx == null) continue;
    // Fault-level, not just over a sensitive pickup: well past pickup, a real rise from the
    // element's own level before the event, held at least half a cycle. Unbalance on a low-set
    // 51G, a brief spike, or a 1.1× wobble does not get a card (the trip-margin flag covers those).
    const pre = iSec(fsMedian(s.slice(w0, Math.min(n, w0 + cyc))) || 0);
    let firstOver = null, lastOver = null, overN = 0;
    for (let i = w0; i < n; i++) if (iSec(s[i] || 0) >= row.pickup) { if (firstOver == null) firstOver = i; lastOver = i; overN++; }
    const rise = pre > 0 ? iSec(pk) / pre : Infinity;
    const counts = mult >= 1.5 && rise >= 3 && overN >= cyc / 2 && (puIdx != null || tIdx != null || mult >= 3);
    // A 51's travel toward its trip: Σ dt / t(M) over the samples above pickup.
    let travel = null, tripTimeAtPeak = null;
    if (row.family === '51' && row.curve && typeof calcSelCurveTime === 'function') {
      travel = 0;
      for (let i = w0; i < n; i++) {
        const m = iSec(s[i] || 0) / row.pickup;
        if (m <= 1) continue;
        const t = calcSelCurveTime(row.curve, m, row.td);
        if (t && isFinite(t) && t > 0) travel += (msPer / 1000) / t;
      }
      const tp = calcSelCurveTime(row.curve, mult, row.td);
      tripTimeAtPeak = tp && isFinite(tp) ? tp * 1000 : null;
    }
    elements.push({
      el: row.el, family: row.family, kind: fam, type: row.type, seriesKey: row.seriesKey,
      pickupSec: row.pickup, pickupPri: row.pickup * CTR,   // the setting is secondary amps
      peakPri: iPri(pk), peakMs: msAt(pkI), mult,
      pickupBit: bits.pickup, pickedMs: msAt(puIdx), droppedMs: msAt(lastDrop(bits.pickup, puIdx)),
      timedBit: bits.timed, timedOut: tIdx != null, timedMs: msAt(tIdx),
      curve: row.curve || null, td: row.td || null, travel, tripTimeAtPeakMs: tripTimeAtPeak,
      blocked: typeof evalOcRowAtIdx === 'function' && (() => { try { return !!evalOcRowAtIdx(A, row, pkI).torqueBlocked; } catch (e) { return false; } })(),
      inTripPath: !!(tc && [tc.immediateCause, ...(tc.causeChain || []).map(c => c.label)].some(l => l && String(l).replace(/[PT]$/, '') === row.el)),
      counts, firstOver, lastOver,
    });
  }
  elements.sort((a, b) => b.mult - a.mult);
  const faultEls = elements.filter(e => e.counts);
  const phaseEls = elements.filter(e => e.seriesKey === 'maxPhaseI');
  const lead = faultEls[0] || null;

  // The relay's own summary row.
  const ei = P.eventInfo || {};
  const evType = String(ei.eventType || '').trim();
  const tm = evType.match(/^(ABC|AB|BC|CA|ABG|BCG|CAG|AG|BG|CG)\b/i);
  const relayFaultType = tm ? tm[1].toUpperCase() : null;
  const loc = parseFloat(ei.location);
  const LL = P.settings && parseFloat(P.settings.LL);

  const lowestPhasePickupPri = phaseEls.length ? Math.min(...phaseEls.map(e => e.pickupPri)) : null;
  if (!lead) return null;

  // Closing a breaker energizes transformers: inrush can push a 51 past pickup for a few cycles
  // with no fault. The close-attempt analysis reads those; no fault card when the current rose
  // within 10 cycles of the breaker closing.
  const bkr = ['52A3P', '52A'].find(l => labels.includes(l));
  if (bkr) {
    const closeT = trans.find(t => t.changes.some(c => c.label === bkr && c.asserted));
    if (closeT && lead.firstOver != null && lead.firstOver >= closeT.analogSampleIdx && lead.firstOver - closeT.analogSampleIdx <= 10 * cyc) return null;
  }

  // Fault window: the lead element's current over its pickup.
  const startIdx = lead.firstOver;
  const clearIdx = lead.lastOver + 1 < n ? lead.lastOver + 1 : null;
  const durationMs = clearIdx != null ? (clearIdx - startIdx) * msPer : null;

  // Phases: current rose on it (half the peak or more, and well above its own load).
  const phasesI = Object.keys(ph).filter(p => {
    const pk = Math.max(...ph[p].slice(w0)); const pre = onset != null ? fsMedian(ph[p].slice(w0, onset)) || 0 : 0;
    return pk >= 0.5 * peak && pk >= 3 * pre;
  });
  const phasePeaks = {};
  for (const p of Object.keys(ph)) phasePeaks[p] = Math.max(...ph[p].slice(w0));

  // Ground: IG against the phase peak.
  const ig = cd.current.groundI ? Math.max(...cd.current.groundI.slice(w0).map(iPri)) : null;
  const groundRatio = ig != null && peak > 0 ? ig / peak : null;
  const groundInvolved = (groundRatio != null && groundRatio >= 0.15) || (relayFaultType && /G$/.test(relayFaultType));

  // Voltage: lowest during the fault, and after the current stopped, against before it.
  let volts = null;
  const vY = cd.voltage && cd.voltage.yTerminal;
  if (vY && onset != null) {
    const endF = clearIdx != null ? clearIdx : Math.min(n - 1, peakIdx + 4 * cyc);
    const afterHi = tripIdx != null && clearIdx != null && tripIdx > clearIdx ? tripIdx : null;
    volts = {};
    for (const p of ['A', 'B', 'C']) {
      const s = vY[p]; if (!s) continue;
      const pre = fsMedian(s.slice(w0, onset));
      if (!(pre > 0)) continue;
      const lo = Math.min(...s.slice(startIdx, endF + 1));
      const after = afterHi != null && afterHi - clearIdx > cyc ? fsMedian(s.slice(clearIdx + cyc, afterHi)) : null;
      volts[p] = { during: lo / pre, after: after != null ? after / pre : null };
    }
    if (!Object.keys(volts).length) volts = null;
  }

  // Did this breaker interrupt it? Current gone before the trip → something else cleared it.
  let interruptedBy = 'unknown';
  if (clearIdx != null && tripIdx != null) interruptedBy = clearIdx < tripIdx - cyc / 4 ? 'other' : 'this';
  else if (clearIdx == null) interruptedBy = 'not-in-record';
  else if (tripIdx == null) interruptedBy = 'other';

  // Directional elements that asserted (not the 50QF/50QR fault detectors that only arm 32Q).
  const dirRe = /^(F32[QVGP]?|R32[QVGP]?|32[QGPV][FR]|67[PGQN]\d*[PT]?)$/;
  const directional = [];
  for (const t of trans) for (const c of t.changes) if (c.asserted && dirRe.test(c.label) && !directional.some(d => d.bit === c.label)) directional.push({ bit: c.label, ms: msAt(t.analogSampleIdx) });

  return {
    peakPri: peak, peakMs: msAt(peakIdx), phasePeaks, phases: phasesI, preloadPri: preload,
    elements: faultEls, lead, lowestPhasePickupPri, leadIsGround: lead.seriesKey !== 'maxPhaseI',
    relay: { eventType: evType, faultType: relayFaultType, currents: ei.faultCurrents || null, location: isFinite(loc) ? loc : null, lineLength: isFinite(LL) ? LL : null },
    groundPri: ig, groundRatio, groundInvolved,
    volts, onsetMs: msAt(startIdx), clearMs: msAt(clearIdx), durationMs, durationCyc: durationMs != null ? durationMs * freq / 1000 : null,
    interruptedBy, tripMs: tripIdx != null ? 0 : null, refIsTrip: tripIdx != null,
    directional,
  };
}

// What Site Notes keeps with a recorded trip: everything the card reads, nothing else. The card
// is drawn from it with buildFaultCardHTML(null, {faultSeverity: stored, tripCause: …}, ctx).
// Bump FAULT_SUMMARY_VERSION when the summary changes; Site Notes reads trips again for it.
const FAULT_SUMMARY_VERSION = 1;
function faultSummaryForStore(F) {
  if (!F) return null;
  const r = v => (v == null || !isFinite(v) ? null : Math.round(v * 100) / 100);
  const L = F.lead;
  return {
    peakPri: r(F.peakPri), phases: F.phases, preloadPri: r(F.preloadPri), lowestPhasePickupPri: r(F.lowestPhasePickupPri),
    leadIsGround: F.leadIsGround,
    lead: L && { el: L.el, pickupBit: L.pickupBit, pickupPri: r(L.pickupPri), peakPri: r(L.peakPri), mult: r(L.mult),
      pickedMs: L.pickedMs, timedOut: L.timedOut, travel: r(L.travel), blocked: L.blocked, inTripPath: L.inTripPath },
    relay: F.relay, groundPri: r(F.groundPri), groundRatio: r(F.groundRatio), groundInvolved: !!F.groundInvolved,
    volts: F.volts, durationCyc: r(F.durationCyc), clearMs: F.clearMs, interruptedBy: F.interruptedBy,
    directional: F.directional, phasePeaks: F.phasePeaks && Object.fromEntries(Object.entries(F.phasePeaks).map(([k, v]) => [k, r(v)])),
  };
}

// The investigation flag analyzeCEV adds.
function faultSeverityFlag(F, tc) {
  if (!F) return null;
  const L = F.lead;
  const ph = F.phases.length ? fsPhaseList(F.phases) : (F.relay.faultType || '');
  const title = `Fault Current ${F.leadIsGround ? `${fsAmps(L.peakPri)} Ground` : `${fsAmps(F.peakPri)}${ph ? ' (' + ph + ')' : ''}`} — ${L.mult.toFixed(1)}× ${L.el} Pickup`;
  // Short: the card under the headline carries the detail.
  const masked = tc && !tc.isEventReport && L && !L.inTripPath;
  const detail = masked
    ? `A real fault, even though the headline names ${tc.immediateCause || 'another element'}. See the Fault card.`
    : 'See the Fault card under the headline.';
  return { severity: 'high', title, detail };
}

// Site context for the card: rated current, and peak phase current of the site's earlier trips.
// site: a Site Notes site (or null); others: [{at, peak, cause}] from other loaded events.
function faultSiteContext(site, ids) {
  if (!site) return null;
  const ref = typeof snSiteMeasRef === 'function' ? snSiteMeasRef(site) : {};
  const past = [];
  for (const t of (typeof snTripsFor === 'function' ? snTripsFor(site) : site.trips || [])) {
    if (ids && typeof snSameTrip === 'function' && snSameTrip(t, ids)) continue;
    const q = t.meas && t.meas.q;
    if (!q) continue;
    const pk = Math.max(...['IA', 'IB', 'IC'].map(k => (q[k] && q[k].max) || 0));
    if (pk > 0) past.push({ at: t.at, peak: pk, cause: t.cause && t.cause.text });
  }
  return { name: site.name, iRated: ref.iRated || null, past };
}

// Where this event's peak sits among earlier trips. Returns null when nothing to compare.
function faultHistoryCompare(F, past) {
  if (!F || !past || !past.length) return null;
  const sorted = past.slice().sort((a, b) => b.peak - a.peak);
  const top = sorted[0];
  const faultLevel = F.lowestPhasePickupPri;
  const priorFaults = faultLevel ? past.filter(t => t.peak >= faultLevel) : [];
  const rank = past.filter(t => t.peak > F.peakPri).length + 1;
  return { n: past.length, top, rank, highest: rank === 1, ratio: top.peak > 0 ? F.peakPri / top.peak : null, priorFaults, faultLevel };
}

// ── Card ──
// Operators read this, so every line opens with what it means, in bold, then only the numbers
// that back it. Order: where the fault was, how bad, what this relay did, who cleared it.
function buildFaultCardHTML(P, A, ctx) {
  const F = A && A.faultSeverity;
  if (!F) return '';
  const tc = A.tripCause || {};
  const tripped = !tc.isEventReport && !!tc.immediateCause;
  const L = F.lead;
  const R = F.relay;
  const ph = F.phases.length ? fsPhaseList(F.phases) : (R.faultType ? R.faultType.replace(/G$/, '').split('').join('-') : null);
  const bitName = b => (typeof tt === 'function' ? tt(b, P) : fsEsc(b));
  const rows = [];
  const li = (tone, what, facts) => rows.push(`<li class="fs-${tone}"><b>${what}</b>${facts ? ' ' + facts : ''}</li>`);

  // 1. Where: more current than the site's inverters can make means the utility fed it.
  let side = null;
  if (ctx && ctx.iRated) {
    const x = F.peakPri / ctx.iRated;
    if (x >= 2 * FS_INVERTER_MAX_X && !F.groundInvolved) side = 'site';
    if (side) li('bad', 'Fault on the site side.', `${fsAmps(F.peakPri)} is ${Math.round(x)}× the site's rated current (${fsAmps(ctx.iRated)}). Inverters cannot supply that, so the utility fed it through this device.`);
    else if (x >= 2 * FS_INVERTER_MAX_X) li('warn', 'Probably on the site side.', `${fsAmps(F.peakPri)} is ${Math.round(x)}× rated current, but it is a ground fault: a site transformer can feed ground current to a utility fault too.`);
    else li('warn', 'Side not known.', `${fsAmps(F.peakPri)} is only ${x.toFixed(1)}× rated current, which the inverters could supply themselves.`);
  } else {
    li('warn', 'Side not checked.', 'Connect Site Notes to compare the current with the site\'s rating.');
  }

  // 2. How bad, against this site's earlier trips.
  const H = ctx && faultHistoryCompare(F, ctx.past);
  if (H && H.highest) {
    li('bad', `Highest current of ${H.n + 1} recorded trips.`, `Previous highest: ${fsAmps(H.top.peak)} on ${fsEsc(String(H.top.at || '').slice(0, 10))}.`
      + (H.faultLevel && !H.priorFaults.length ? ' No earlier trip reached fault level.' : ''));
  } else if (H) {
    li('warn', `Not unusual here: #${H.rank} of ${H.n + 1} trips by current.`, `Highest: ${fsAmps(H.top.peak)} on ${fsEsc(String(H.top.at || '').slice(0, 10))}.`);
  }

  // 3. What this relay's overcurrent protection did.
  if (L) {
    const nm = bitName(L.pickupBit || L.el);
    if (L.timedOut) li('bad', `${nm} tripped on it.`, `${L.mult.toFixed(1)}× its ${fsAmps(L.pickupPri)} pickup.`);
    else if (L.pickedMs != null) li('bad', `${nm} saw it but did not trip.`, `${L.mult.toFixed(1)}× its ${fsAmps(L.pickupPri)} pickup${L.travel != null ? `; reached ${Math.max(1, Math.round(Math.min(100, L.travel * 100)))}% of its trip time before the current stopped` : ''}.`);
    else li('bad', `Over ${fsEsc(L.el)} pickup${L.blocked ? ' (torque-blocked)' : ''}.`, `${L.mult.toFixed(1)}× its ${fsAmps(L.pickupPri)} pickup.`);
  }

  // 4. Who cleared it.
  if (F.interruptedBy === 'other') {
    const after = F.volts ? Object.entries(F.volts).filter(([, v]) => v.after != null && v.after < 0.9) : [];
    li('warn', tripped ? 'Cleared by another device, not this one.' : 'Cleared by another device.',
      `Current lasted ${F.durationCyc.toFixed(1)} cycles${tripped ? ` and stopped ${Math.round(-F.clearMs)} ms before this device tripped on ${bitName(tc.immediateCause)} with no current flowing` : ''}.`
      + (after.length ? ` Voltage stayed low afterwards (${after.map(([p, v]) => `V${p} ${Math.round(v.after * 100)}%`).join(', ')}), so the system was still disturbed.` : ''));
  } else if (F.interruptedBy === 'this') {
    li('warn', 'Cleared by this device.', `Current lasted ${F.durationCyc.toFixed(1)} cycles and stopped at the trip.`);
  } else if (F.interruptedBy === 'not-in-record') {
    li('bad', 'Still flowing when the record ended.', '');
  }

  // 5. Fault type: relay's own summary, phases, ground.
  const vLow = F.volts ? Object.entries(F.volts).filter(([, v]) => v.during < 0.8).map(([p, v]) => `V${p} ${Math.round(v.during * 100)}%`) : [];
  const relayI = R.currents ? ['IA', 'IB', 'IC', 'IG'].filter(k => R.currents[k] != null && (F.phases.includes(k[1]) || (k === 'IG' && F.groundInvolved))).map(k => `${k} ${fsAmps(Number(R.currents[k]))}`) : [];
  const kind = F.groundInvolved ? 'Ground fault' : F.phases.length >= 3 ? 'Three-phase fault' : F.phases.length === 2 ? 'Phase-to-phase fault' : 'Fault';
  li('warn', `${kind}${ph ? ` (${ph})` : ''}${F.groundInvolved ? '' : ', no ground'}.`,
    [relayI.length ? `Relay reports ${relayI.join(', ')}` : '', vLow.length ? `voltage fell to ${vLow.join(', ')}` : '',
     R.location != null && R.lineLength ? `fault locator ${R.location} of ${R.lineLength}` : ''].filter(Boolean).join('; ') + '.');

  if (F.directional.length) li('warn', 'Directional elements asserted.', `${F.directional.map(d => bitName(d.bit)).join(', ')} (direction depends on this relay's polarity settings).`);

  return `<div class="fault-card">
    <div class="fault-card-head"><span class="fault-card-icon">⚠</span>
      <span class="fault-card-title">FAULT${side === 'site' ? ' ON THE SITE SIDE' : ''}: ${F.leadIsGround ? `${fsAmps(L.peakPri)} ground` : `${fsAmps(F.peakPri)}${ph ? ` ${ph}` : ''}`}</span>
      ${L ? `<span class="fault-card-chip">${L.mult.toFixed(1)}× ${fsEsc(L.el)} pickup</span>` : ''}
      ${F.durationCyc != null ? `<span class="fault-card-chip">${F.durationCyc.toFixed(1)} cycles</span>` : ''}
    </div>
    <ul class="fault-card-list">${rows.join('')}</ul>
  </div>`;
}

// One line for a closed trip card (Site Notes): what it was, how big, who cleared it.
// "Fault on the site side: 2,693 A B-C · 8.4× 51P pickup · cleared by another device"
function faultOneLine(F, iRated) {
  if (!F || !F.lead) return '';
  const L = F.lead;
  const ph = F.phases && F.phases.length ? fsPhaseList(F.phases) : (F.relay && F.relay.faultType ? F.relay.faultType.replace(/G$/, '').split('').join('-') : '');
  const siteSide = iRated && !F.groundInvolved && F.peakPri / iRated >= 2 * FS_INVERTER_MAX_X;
  const amps = F.leadIsGround ? `${fsAmps(L.peakPri)} ground` : `${fsAmps(F.peakPri)}${ph ? ' ' + ph : ''}`;
  const who = F.interruptedBy === 'other' ? 'cleared by another device' : F.interruptedBy === 'this' ? 'cleared by this device' : F.interruptedBy === 'not-in-record' ? 'still flowing at end of record' : '';
  return [`${siteSide ? 'Fault on the site side' : 'Fault'}: ${amps}`, `${L.mult.toFixed(1)}× ${L.el} pickup`, who].filter(Boolean).join(' · ');
}

// Context for the event on screen: Site Notes when matched, else the other loaded events.
function currentFaultContext() {
  const r = typeof SN !== 'undefined' && SN.results ? SN.results[CURRENT_IDX] : null;
  const site = r && r.match && r.match.site;
  if (site) return faultSiteContext(site, r.ids);
  if (typeof ALL_EVENTS === 'undefined' || !ALL_EVENTS || ALL_EVENTS.length < 2 || typeof tripMeasurements !== 'function') return null;
  const past = [];
  ALL_EVENTS.forEach((e, i) => {
    if (i === CURRENT_IDX) return;
    const m = tripMeasurements(e.parsed, e.analysis);
    const q = m && m.q; if (!q) return;
    const pk = Math.max(...['IA', 'IB', 'IC'].map(k => (q[k] && q[k].max) || 0));
    const ts = e.parsed.timestamp || {};
    if (pk > 0) past.push({ at: `${ts.year}-${String(ts.month).padStart(2, '0')}-${String(ts.day).padStart(2, '0')}`, peak: pk, cause: e.analysis && e.analysis.tripCause && e.analysis.tripCause.causeText });
  });
  return past.length ? { name: 'the loaded events', iRated: null, past } : null;
}

function renderFaultCard() {
  const box = document.getElementById('faultCard');
  if (!box) return;
  box.innerHTML = (typeof PARSED !== 'undefined' && ANALYSIS) ? buildFaultCardHTML(PARSED, ANALYSIS, currentFaultContext()) : '';
}

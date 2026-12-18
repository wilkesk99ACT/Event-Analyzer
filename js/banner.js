
// Every condition a combined (AND) trip needed at once, as an indented list. Protection
// elements are bright, supervision bits dim, and the condition that arrived last is tagged.
function buildRequiredConditionsBlock(cause) {
  const rc = cause && cause.requiredConditions;
  if (!rc || !rc.lines || !rc.lines.length) return '';
  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  // Quiet by default: only the protection elements carry colour. Groups are small labels,
  // supervision is dimmed, and every long explanation sits in the row's hover tooltip.
  const rows = rc.lines.map(l => {
    const pad = `padding-left:${l.depth * 16}px;`;
    const tip = l.tip ? ` title="${esc(l.tip)}"` : '';
    const last = l.last ? `<span style="font-size:9.5px;font-weight:700;letter-spacing:.04em;padding:0 5px;border-radius:3px;border:1px solid #b91c1c;color:#fca5a5;margin-left:6px;">LAST</span>` : '';
    const tag = l.tag ? `<span style="font-size:10.5px;color:#94a3b8;margin-left:6px;">${esc(l.tag)}</span>` : '';
    if (l.kind === 'any') return `<div style="${pad}font-size:11px;color:#94a3b8;font-style:italic;margin-top:1px;"${tip}>${esc(l.what)}</div>`;
    if (l.kind === 'group') return `<div style="${pad}margin-top:5px;font-size:11.5px;color:#cbd5e1;"${tip}>
        <span style="font-family:var(--mono);font-weight:600;color:#e2e8f0;">${esc(l.bit)}</span>
        <span style="color:#94a3b8;margin-left:6px;">${esc(l.what)}</span>${tag}${last}</div>`;
    const dim = l.kind === 'supervision';
    const chip = l.state ? `<span style="display:inline-block;width:26px;text-align:center;font-size:9.5px;font-weight:700;border-radius:3px;margin-right:6px;
        ${l.state === 'on' ? 'background:rgba(34,197,94,.15);color:#86efac;' : 'background:rgba(148,163,184,.15);color:#cbd5e1;'}">${l.state.toUpperCase()}</span>` : '';
    return `<div style="${pad}display:flex;align-items:baseline;gap:0;font-size:12px;${dim ? 'opacity:.55;' : ''}"${tip}>
        ${chip}<span style="font-family:var(--mono);min-width:64px;color:${dim ? '#cbd5e1' : '#fde68a'};">${esc(l.bit)}</span>
        <span style="color:#e2e8f0;margin-left:8px;">${esc(l.what)}</span>
        ${l.setting ? `<span style="font-family:var(--mono);font-size:11px;color:#94a3b8;margin-left:8px;">${esc(l.setting)}</span>` : ''}${tag}${last}</div>`;
  }).join('');
  return `<div style="line-height:1.55;margin-bottom:16px;padding:8px 12px;border-left:2px solid #7f1d1d;background:rgba(127,29,29,0.10);border-radius:4px;">
    <div style="font-size:10.5px;text-transform:uppercase;letter-spacing:0.06em;color:#94a3b8;margin-bottom:2px;"
      title="Every condition below had to be true at once. Breaker status bits (52A/52B) are left out. Settings are converted to primary; hover a row for the relay setting and details.">
      What had to be true · <span style="font-family:var(--mono);text-transform:none;letter-spacing:0;">${esc(rc.equationName || 'TR')}: ${esc(rc.term)}</span></div>
    ${rows}
  </div>`;
}

// opts.keepPicks: redraw the same event (e.g. the first bit pinned onto an empty Digital Bits
// panel) without dropping the operator's pinned bits, analog picks and zoom.
function renderBanner(opts) {
  if (PARSED.format === 'form6') { renderForm6Banner(); return; }
  if (PARSED.format === 'sel851') { renderSel851Banner(); return; }
  const el = document.getElementById('tripBanner');
  const cause = ANALYSIS.tripCause;
  if (!(opts && opts.keepPicks)) {
    EXTRA_FLAG_BITS = [];
    resetAnalogPicks();
    resetChartZoom(); // a freshly (re)loaded event has a different sample range — don't carry over a stale zoom window from whatever was previously displayed
  }

  // ── DEBUG PANEL — shows parsing diagnostics ──
  const D = PARSED._debug || {};
  let debugHTML = `<div id="debugPanel" style="background:#0a0e17;border:1px solid #2d1b00;border-radius:8px;padding:16px;margin:20px 24px 0;font-family:var(--mono);font-size:11px;color:#fbbf24;">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
      <span style="font-weight:700;font-size:13px;color:#fbbf24;">🔧 DEBUG PANEL (remove when resolved)</span>
      <button onclick="this.parentElement.parentElement.style.display='none'" style="background:#3b2a06;color:#fbbf24;border:1px solid #5c4506;border-radius:4px;padding:2px 10px;cursor:pointer;font-size:11px;">Hide</button>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px 20px;color:var(--text);">
      <div>Format detected: <b style="color:#38bdf8">${PARSED.format}</b></div>
      <div>Device: <b style="color:#38bdf8">${PARSED.device?.substring(0,50)}</b></div>
      <div>Event type: <b style="color:#38bdf8">${PARSED.eventInfo?.eventType}</b></div>
      <div>Analog rows parsed: <b style="color:${PARSED.analogData?.length > 0 ? '#22c55e' : '#ef4444'}">${PARSED.analogData?.length || 0}</b></div>
      <div>Digital labels found: <b style="color:${PARSED.digitalLabels?.length > 0 ? '#22c55e' : '#ef4444'}">${PARSED.digitalLabels?.length || 0}</b></div>
      <div>Hex samples found: <b style="color:${D.hexSampleCount > 0 ? '#22c55e' : '#ef4444'}">${D.hexSampleCount ?? '?'}</b></div>
      <div>Hex word bit length: <b style="color:#38bdf8">${D.hexBitLength ?? '?'}</b></div>
      <div>Digital transitions: <b style="color:${PARSED.digitalTransitions?.length > 0 ? '#22c55e' : '#ef4444'}">${PARSED.digitalTransitions?.length || 0}</b></div>
      <div>Trigger sample index: <b style="color:#38bdf8">${PARSED.triggerSampleIndex}</b></div>
      <div>Trip equation found: <b style="color:${PARSED.tripEquation ? '#22c55e' : '#ef4444'}">${PARSED.tripEquation ? 'YES [' + (PARSED.tripEquationName || '?') + '] (' + PARSED.tripEquation.substring(0,60) + '...)' : 'NO'}</b></div>
      <div>Trip equation X: <b style="color:#38bdf8">${PARSED.tripEquationX ? 'YES' : 'none'}</b></div>
      <div>SV settings parsed: <b style="color:#38bdf8">${PARSED.svSettings?.length || 0}</b></div>
    </div>
    <div style="margin-top:8px;border-top:1px solid #2d1b00;padding-top:8px;">
      <div>Trip bits in labels: <b style="color:#38bdf8">${['TRIP3P','TRIPA','TRIPB','TRIPC','TRIP','TR'].filter(b => PARSED.digitalLabels?.includes(b)).join(', ') || 'NONE FOUND'}</b></div>
      <div>TRIP3P label index: <b style="color:#38bdf8">${PARSED.digitalLabels?.indexOf('TRIP3P') ?? -1}</b></div>
      <div>TRIP label index: <b style="color:#38bdf8">${PARSED.digitalLabels?.indexOf('TRIP') ?? -1}</b></div>
      <div>tripCause set: <b style="color:${cause ? '#22c55e' : '#ef4444'}">${cause ? 'YES — ' + cause.causeText?.substring(0,50) : 'NO (null)'}</b></div>
      <div>immediateCause: <b style="color:#38bdf8">${cause?.immediateCause || 'null'}</b></div>
    </div>`;

  // Show transitions summary
  if (PARSED.digitalTransitions?.length > 0) {
    debugHTML += `<div style="margin-top:8px;border-top:1px solid #2d1b00;padding-top:8px;">
      <div style="font-weight:600;margin-bottom:4px;">Digital Transitions (${PARSED.digitalTransitions.length}):</div>`;
    PARSED.digitalTransitions.slice(0, 15).forEach((t, i) => {
      const asserts = t.changes.filter(c => c.asserted).map(c => c.label);
      const isTripTrans = asserts.some(l => ['TRIP3P','TRIP','TRIPA','TRIPB','TRIPC'].includes(l));
      debugHTML += `<div style="color:${isTripTrans ? '#ef4444' : 'var(--text-dim)'};font-size:10px;">
        [${i}] t=${t.timeMs?.toFixed(1)}ms: <span style="color:${isTripTrans ? '#ef4444' : '#22c55e'}">▲${asserts.slice(0,8).join(' ')}${asserts.length > 8 ? '...' : ''}</span>
        ${isTripTrans ? ' ← TRIP FOUND' : ''}</div>`;
    });
    if (PARSED.digitalTransitions.length > 15) debugHTML += `<div style="color:var(--text-muted)">...${PARSED.digitalTransitions.length - 15} more</div>`;
    debugHTML += `</div>`;
  } else {
    debugHTML += `<div style="margin-top:8px;color:#ef4444;font-weight:700;">⚠️ NO DIGITAL TRANSITIONS DETECTED — this is likely the root problem</div>`;
    if (D.hexSampleCount === 0) {
      debugHTML += `<div style="color:#ef4444;">No hex words found in data rows. Check data format.</div>`;
    } else if (D.hexSampleCount === 1) {
      debugHTML += `<div style="color:#ef4444;">Only 1 hex sample — need at least 2 to detect transitions.</div>`;
    } else if (D.allHexIdentical) {
      debugHTML += `<div style="color:#fbbf24;">All ${D.hexSampleCount} hex words are identical — no state changes occurred in the recorded data.</div>`;
    }
  }

  // Show initial digital state
  if (PARSED.initialDigitalState?.length > 0) {
    const keyBits = PARSED.initialDigitalState.filter(l =>
      /^(SV|TRIP|52A|27|59|81D|50|51|FAULT|TR\b|OC|LT|LOP|TOSLP|ORED)/.test(l));
    debugHTML += `<div style="margin-top:8px;border-top:1px solid #2d1b00;padding-top:8px;">
      <div style="font-weight:600;margin-bottom:4px;">Key Initial State (${keyBits.length} of ${PARSED.initialDigitalState.length} total):</div>
      <div style="font-size:10px;color:var(--text-dim);word-break:break-all;">${keyBits.join(', ')}</div></div>`;
  }

  debugHTML += `</div>`;
  // Only surface the debug panel when it's actually needed — i.e. when cause resolution
  // came up empty and there's genuinely something worth digging into. When a cause (trip or
  // event report) was found, this diagnostic noise just clutters the banner for no reason.
  // A TRIG record is taken on demand and normally has no transitions at all. That is not a
  // parsing problem, so the debug panel stays hidden for it.
  const isTrigSnapshot = /^\s*(TRIG|TRIGGER)\s*$/i.test(String((PARSED.eventInfo && PARSED.eventInfo.eventType) || ''));
  el.innerHTML = (cause || isTrigSnapshot) ? '' : debugHTML;

  // Mini waveform charts shown in the banner's right-hand column, regardless of whether
  // the digital-logic cause was resolved — the waveform is often still informative (e.g.
  // visually confirming a fault) even in the rare case the trip term couldn't be traced.
  // Measure the banner's actual current width first — it's a real, already-laid-out element
  // in the page (sized by CSS independently of its content), so this reflects whatever the
  // window's actual width is right now rather than a value tuned for one particular size.
  updateBannerChartWidth();
  const mainTimelineHTML = buildMainTimelineHTML(PARSED, ANALYSIS);
  const chartsHTML = `<div class="trip-banner-charts">
    ${mainTimelineHTML}
    ${buildCurrentMagChart(PARSED, ANALYSIS, true)}
    ${buildVoltageMagChart(PARSED, ANALYSIS, true)}
    ${buildRelevantQuantityChart(PARSED, ANALYSIS, true)}
    ${buildCustomAnalogChartsHTML(PARSED, ANALYSIS)}
    ${buildSVFlagsChart(PARSED, ANALYSIS, true)}
  </div>`;

  const isTrigRecord = /^\s*(TRIG|TRIGGER)\s*$/i.test(String((PARSED.eventInfo && PARSED.eventInfo.eventType) || ''));
  if (!cause) {
    el.classList.remove('event-report');
    el.innerHTML += `
      <div style="margin-top:16px;">
      <div class="trip-banner-layout">
        <div class="trip-banner-main">
          <div class="trip-banner-header">
            <div class="trip-banner-icon">❓</div>
            <div>
              <div class="trip-banner-label">${isTrigRecord ? 'Manual Trigger — No Trip' : 'Trip Cause'}</div>
              <div class="trip-banner-cause">${isTrigRecord ? 'Snapshot of present conditions' : 'Unable to determine from digital data'}</div>
            </div>
          </div>
          <p style="color:var(--text-dim);font-size:13px;">${isTrigRecord
            ? 'Taken on demand (TRIG command). Shows relay state at that moment, not a protection operation.'
            : 'No trip transition in this record. See the Protection and SV Logic tabs for element states.'}</p>
          <div style="margin-top:12px;max-width:320px;">${buildBannerSideNotes(PARSED, ANALYSIS)}</div>
        </div>
        ${chartsHTML}
      </div>
      </div>`;
    wireChartInteractivity();
    return;
  }

  // Build sequence arrows — kept as a fallback for event-report (ER) events, which don't
  // currently get the richer branching-tree treatment below (that's built only for real
  // trips, where the AND/OR structure matters most).
  let seqHTML = '';
  if (cause.causeChain.length) {
    // Deduplicate and keep order
    const seen = new Set();
    const chain = cause.causeChain.filter(c => { if (seen.has(c.label)) return false; seen.add(c.label); return true; });
    const terminalLabels = cause.isEventReport
      ? [PARSED.erEquationName || 'ER']
      : ['TRIP3P', 'TRIPA', 'TRIPB', 'TRIPC', 'TRIP'];
    seqHTML = '<div class="trip-sequence">';
    chain.forEach((step, i) => {
      const isTrip = terminalLabels.includes(step.label);
      const isSV = step.label.startsWith('SV');
      seqHTML += `<div class="seq-step">
        <div class="seq-node ${isTrip ? 'active' : ''}">
          <div class="seq-node-label">${tt(step.label,PARSED)}</div>
          <div class="seq-node-desc">${step.delay > 0 ? step.delay + ' cyc' : (isTrip ? (cause.isEventReport ? 'RECORDED' : 'TRIP') : 'instant')}</div>
        </div>
        ${i < chain.length - 1 ? '<div class="seq-arrow">→</div>' : ''}
      </div>`;
    });
    seqHTML += '</div>';
  }

  // Toggle the calmer, non-alarming palette for event-report (no-trip) events — this
  // represents the relay choosing to record a condition, not a fault it acted on.
  el.classList.toggle('event-report', !!cause.isEventReport);

  el.innerHTML += `
    <div class="trip-banner-layout">
      <div class="trip-banner-main">
        <div class="trip-banner-top">
          <div class="trip-banner-top-main">
            <div class="trip-banner-header">
              <div class="trip-banner-icon">${cause.isEventReport ? '📋' : '⚡'}</div>
              <div>
                <div class="trip-banner-label">${cause.isEventReport ? (cause.isCloseAttempt ? 'Close Attempt — No Trip' : 'Event Report Triggered — No Trip') : 'Root Cause Identified'}</div>
                <div class="trip-banner-cause">${cause.causeText}</div>
              </div>
            </div>
            <div id="faultCard">${typeof buildFaultCardHTML === 'function' ? buildFaultCardHTML(PARSED, ANALYSIS, typeof currentFaultContext === 'function' ? currentFaultContext() : null) : ''}</div>
            <div class="trip-compare" id="tripCompare"></div>
            ${cause.crossEvent ? '<div style="display:inline-flex;align-items:center;gap:6px;padding:4px 12px;border-radius:4px;background:var(--yellow-dim);color:var(--yellow);font-size:11px;font-weight:600;margin-bottom:10px;border:1px solid #5c4506"><span>🔗</span> CROSS-EVENT: Condition started in a prior event record</div>' : ''}
            <p style="color:${cause.isEventReport ? '#bfdbfe' : '#fecaca'};font-size:13px;margin-bottom:${cause.requiredConditions ? 8 : 16}px;line-height:1.6;">${cause.causeDetail}</p>
            ${buildRequiredConditionsBlock(cause)}
            ${typeof buildSerBlock === 'function' ? buildSerBlock(ANALYSIS) : ''}
            ${typeof buildSerPromptBlock === 'function' ? buildSerPromptBlock(PARSED, ANALYSIS) : ''}
            ${typeof buildFaceplateBlock === 'function' ? buildFaceplateBlock(ANALYSIS) : ''}
          </div>
          ${buildBannerSideNotes(PARSED, ANALYSIS)}
        </div>
        ${buildConsistencyWarningBanner(PARSED, ANALYSIS)}
        ${buildPerPhaseNote(cause)}
        ${buildEvidenceBlock(PARSED, cause)}
        <div class="logic-card">
          <div class="logic-card-bar">
            <div class="timing-chip"><span class="label">${cause.isEventReport ? 'Event Report Equation:' : 'Trip Equation:'}</span> <span class="value">${(cause.isEventReport ? (PARSED.erEquationName || 'ER') : (cause.sourceEquationName || PARSED.tripEquationName || 'TR'))}${cause.immediateCause ? ' via ' + cause.immediateCause : ''}</span></div>
            ${renderChartedBitChipHTML(PARSED, ANALYSIS)}
          </div>
          <div id="mainChartedLogicSlot"></div>
        </div>
      </div>
      ${chartsHTML}
    </div>
  `;
  LAST_SEQ_HTML = seqHTML;
  wireChartInteractivity();
  renderChartedLogicSlot();
  if (typeof renderTripCompare === 'function') renderTripCompare();
}

// ══════════════════════════════════════════════════════════════════════
// WAVEFORM MAGNITUDE CHARTS — mimic SEL SynchroWAVe's Mag traces
// ══════════════════════════════════════════════════════════════════════
// SynchroWAVe's IA.Mag/VAY.Mag etc. are an RMS envelope of the raw instantaneous
// waveform, not the instantaneous samples themselves. This computes an equivalent
// trailing one-cycle sliding RMS from the analog samples already parsed from the CEV —
// this is a standard RMS-envelope approximation of what SynchroWAVe shows, not a
// byte-for-bit reproduction of SEL's internal DSP filter, but it produces the same
// "flat pre-fault, rises during the fault" magnitude envelope shape.
// ── SEL *FILTERED* (4 samples/cycle) EVENT REPORTS ────────────────────────────
// A CEV whose header reports SAM/CYC_A = 4 is a FILTERED report. Its analog columns are not
// instantaneous waveform samples: they are the relay's own digital-filter output, emitted once
// per quarter cycle and already scaled so each value is an RMS-referred projection of the
// phasor. Two consecutive samples are therefore 90 degrees apart and ARE the real and
// imaginary parts of the phasor:
//
//     X[n] = x[n] + j*x[n-1]        |X[n]| = hypot(x[n], x[n-1])     (already RMS)
//
// Running a conventional sliding RMS over those values instead returns |X|/sqrt(2) in steady
// state, because each quadrature pair contributes X^2 spread across two samples. Worse, during
// a fast transient the 4-sample window spans a full cycle of a magnitude that is still moving,
// so it also smears and delays the peak — the error is not even a constant factor and cannot
// be corrected by a scalar.
//
// Verified against SEL-751 record 10824 (BG fault, 8/14/2026). At the trigger instant the
// quadrature form returns IA 126.2 / IB 821.2 / IC 319.8 A and VA 73.7 / VB 94.0 / VC 248.5 V,
// matching both the relay's own event-summary row (126.6 / 821.6 / 319.8 / 73.685 / 94.272 /
// 248.040) and SynchroWAVe's .Mag cursor readout. The sliding-RMS form returned
// 72.5 / 532.9 / 231.0 / 53.1 / 66.3 / 174.4 for the same instant — low by sqrt(2) on the
// slow-moving voltages and by 1.54x on the fast-moving fault current.
//
// A raw/unfiltered report (16 or 32 samples/cycle) carries true instantaneous samples and must
// keep using the sliding-window form, so this branches on the file's own declared rate rather
// than being applied everywhere.
function isFilteredQuarterCycle(samplesPerCycle) { return samplesPerCycle === 4; }

// The small column beside the headline: reclose verdict, close readiness and investigation
// flags. Useful context, but secondary to the evidence, logic chart and waveforms, so each is a
// compact card (the flags stay collapsed to a count). Empty when there is nothing to say.
function buildBannerSideNotes(P, A) {
  const notes = [
    buildRecloseBannerBlock(P, A, true),
    typeof buildCloseReadinessBannerBlock === 'function' ? buildCloseReadinessBannerBlock(P, A, true) : '',
    A && A.tripCause ? buildInvestigationPanel(P, A, true) : '',
  ].filter(Boolean);
  return notes.length ? `<aside class="trip-side-notes">${notes.join('')}</aside>` : '';
}

// One sentence under each magnitude chart saying which of the two methods produced it, so the
// number on screen can always be traced back to how it was derived.
function magMethodNote(P) {
  const spc = P?.eventInfo?.samPerCycA || 32;
  return isFilteredQuarterCycle(spc)
    ? `Filtered report (${spc} samples/cycle). Magnitudes match the relay's event summary.`
    : `Raw report (${spc} samples/cycle). Magnitudes are approximate RMS.`;
}

// Short note when the trip came through a per-phase trip equation (TRA/TRB/TRC). Plain language:
// the phase letter on TRIPA/TRIPB/TRIPC and on the targets follows the settings, and only
// points to a faulted phase when the cause element is itself an element of that phase.
function buildPerPhaseNote(cause) {
  const n = cause && cause.perPhaseNote;
  if (!n) return '';
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const mono = s => `<span style="font-family:var(--mono);color:var(--text);">${esc(s)}</span>`;
  const els = n.causeElements.length ? n.causeElements.map(mono).join(', ') : 'the cause';
  const lines = [];
  lines.push(n.causeIsPhaseElement
    ? `${mono(n.tripBit || 'TRIP' + n.phase)} agrees with the cause: ${els} is a phase-${n.phase} element.`
    : `${mono(n.tripBit || 'TRIP' + n.phase)} here does not mean a phase-${n.phase} fault. The cause, ${els}, is not a phase-${n.phase} element; the letter comes from the settings.`);
  lines.push(`Tripped via ${mono(n.equationName + ' := ' + n.equationText)}, which asserts ${mono(n.tripBit || 'TRIP' + n.phase)} only${n.tr3pUnused ? ` (${mono('TR3P')} unused)` : ''}.`);
  if (n.phaseEquations.length > 1) {
    lines.push(`Per-phase equations: ${n.phaseEquations.map(mono).join('; ')}. Check output contact equations for what each controls.`);
  }
  return `<div style="background:var(--card);border:1px solid var(--card-border);border-radius:8px;padding:12px 16px;margin-bottom:16px;">
    <div style="font-size:11px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;color:var(--text-dim);margin-bottom:8px;">Per-phase trip equation</div>
    ${lines.map(l => `<p style="font-size:12px;color:var(--text-dim);line-height:1.6;margin:0 0 6px;">${l}</p>`).join('')}
  </div>`;
}

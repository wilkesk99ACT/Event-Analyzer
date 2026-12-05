// ═══════════════════════════════════════════════════════════════════════════
// SER (Sequential Events Recorder) history — QuickSet / terminal "SER" export
// ═══════════════════════════════════════════════════════════════════════════
// A CEV only holds the few cycles around its trigger. When a relay loses control power the
// trip that actually opened the breaker often never makes an event report, and the only CEV
// left is the relay powering back up into the open breaker (SV28 := LT01 AND NOT (IN301 AND
// IN303 AND IN305) re-trips). The SER keeps going through all of that, so it holds the real
// cause: which element asserted, which SV carried it to TRIP, when 52A dropped, when the
// relay went dark and came back.
//
// Export format (newest first):
//    OVERMAN                                  Date: 12/04/2026   Time: 07:48:21.961
//    SEL-751 RELAY                            Time Source: Internal
//    Serial No = 3211390045      FID = SEL-751-R300-...
//    #      DATE         TIME               ELEMENT                STATE
//    25  12/04/2026  02:14:21.296   TRIP                      Asserted
//    40  12/04/2026  02:14:21.257   Relay Powered Up
//
// Times are the relay's own clock. Nothing here converts them.
//
// Used by the Event Analyzer (file-loading.js, banner.js) and copied unchanged into the
// Fiix Site FO Note userscript (Build-SiteFoNote.ps1), so it must not touch the DOM.

function isSerText(text) {
  return /#\s+DATE\s+TIME\s+ELEMENT\s+STATE/i.test(String(text || '').slice(0, 4000));
}

// savedMs (optional): when the .txt was saved, from the file's own timestamp. The header's
// Date/Time is the relay clock at the moment the SER was read, so the two give an estimate of
// how far the relay clock is off - good only if the file was saved right after reading it.
function parseSER(text, fileName, savedMs) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const S = { format: 'ser', fileName: fileName || '', site: '', device: '', fid: '', serial: '', exportedAt: '', rows: [], savedMs: savedMs || null, clockAheadMin: null };
  for (const raw of lines.slice(0, 15)) {
    const l = raw.trim();
    let m;
    if (!S.site && (m = l.match(/^(.*?)\s{2,}Date:\s*(\S+)\s+Time:\s*(\S+)/))) { S.site = m[1].trim(); S.exportedAt = m[2] + ' ' + m[3]; continue; }
    if (!S.device && (m = l.match(/^(SEL-?\S+)/i))) S.device = m[1].toUpperCase();
    if ((m = l.match(/Serial No\s*=\s*(\S+)/i))) S.serial = m[1];
    if ((m = l.match(/FID\s*=\s*(\S+)/i))) S.fid = m[1];
  }
  const rowRe = /^\s*(\d+)\s+(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?\s+(.+?)\s*$/;
  for (const raw of lines) {
    const m = raw.match(rowRe);
    if (!m) continue;
    let y = +m[4]; if (y < 100) y += 2000;
    const ms = Date.UTC(y, +m[2] - 1, +m[3], +m[5], +m[6], +m[7], +((m[8] || '0').padEnd(3, '0')));
    const rest = m[9];
    const sm = rest.match(/^(\S+)\s+(Asserted|Deasserted)$/i);
    S.rows.push({
      n: +m[1], ms,
      date: `${m[2].padStart(2, '0')}/${m[3].padStart(2, '0')}/${y}`,
      time: `${m[5].padStart(2, '0')}:${m[6]}:${m[7]}.${(m[8] || '0').padEnd(3, '0')}`,
      element: sm ? sm[1].toUpperCase() : '',
      state: sm ? (/^a/i.test(sm[2]) ? 1 : 0) : null,
      text: sm ? '' : rest.trim(),          // "Relay Powered Up", "Settings Changed", ...
    });
  }
  if (!S.rows.length) throw new Error((fileName || 'SER') + ': no SER rows found.');
  // Relay clock reading (header) vs when the file was saved = how far the relay clock is off.
  // Same shape Site Notes keeps for a relay clock read by hand: reads + date + checked.
  const hm = S.exportedAt.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?/);
  if (hm && S.savedMs) {
    let mo = +hm[1], dd = +hm[2];
    if (mo > 12 && dd <= 12) [mo, dd] = [dd, mo];          // DATE_F = DMY relays
    const y = +hm[3] < 100 ? 2000 + +hm[3] : +hm[3];
    const msPart = +((hm[7] || '0').padEnd(3, '0'));
    const relayLocal = new Date(y, mo - 1, dd, +hm[4], +hm[5], +hm[6], msPart).getTime();
    const aheadMs = relayLocal - S.savedMs;
    if (Math.abs(aheadMs) <= 12 * 3600e3) {
      S.clockAheadMin = Math.round(aheadMs / 60000);
      S.clock = {
        reads: `${hm[4].padStart(2, '0')}:${hm[5]}:${hm[6]}`,
        date: `${y}-${String(mo).padStart(2, '0')}-${String(dd).padStart(2, '0')}`,
        checked: new Date(S.savedMs).toISOString(),
        aheadMs,
      };
    }
  }
  // Oldest first. Rows sharing a timestamp keep the relay's order (higher # = recorded earlier).
  S.rows.sort((a, b) => a.ms - b.ms || b.n - a.n);
  return S;
}

// What a protection element name means, in operator words. Returns null for logic/IO bits.
function serElementMeaning(name) {
  const n = String(name || '').toUpperCase();
  let m;
  const lvl = d => (d ? 'level ' + d + ' ' : '');
  if ((m = n.match(/^27(PP|AB|BC|CA|P|S|[ABC])?(\d)?/))) return { family: 'undervoltage', level: m[2] || '', words: lvl(m[2]) + 'undervoltage' };
  if (/^59G|^59N|^59YN|^59Z/.test(n)) return { family: 'overvoltage', level: '', words: 'zero sequence (ground) overvoltage' };
  if (/^59Q/.test(n)) return { family: 'overvoltage', level: '', words: 'negative sequence overvoltage' };
  if ((m = n.match(/^59(PP|AB|BC|CA|P|S|[ABC])?(\d)?/))) return { family: 'overvoltage', level: m[2] || '', words: lvl(m[2]) + 'overvoltage' };
  if (/^5[01](G|N)/.test(n)) return { family: 'overcurrent', words: 'ground overcurrent' };
  if (/^5[01]Q/.test(n)) return { family: 'overcurrent', words: 'negative sequence overcurrent' };
  if (/^5[01]/.test(n)) return { family: 'overcurrent', words: 'phase overcurrent' };
  if (/^81/.test(n)) return { family: 'frequency', words: 'frequency' };
  if (/^(46|47)/.test(n)) return { family: 'unbalance', words: 'unbalance' };
  if (/^32/.test(n)) return { family: 'power', words: 'directional power' };
  if (/^(67|21)/.test(n)) return { family: 'overcurrent', words: 'directional / distance fault' };
  return null;
}

// Split an equation at its top-level ORs (parentheses respected).
function serSplitTopOr(eq) {
  const s = String(eq || '').split('#')[0];
  const out = []; let depth = 0, start = 0;
  const re = /\(|\)|\bOR\b|\+/g; let m;
  while ((m = re.exec(s))) {
    if (m[0] === '(') depth++;
    else if (m[0] === ')') depth--;
    else if (depth === 0) { out.push(s.slice(start, m.index)); start = m.index + m[0].length; }
  }
  out.push(s.slice(start));
  return out.map(t => t.trim()).filter(Boolean);
}
function serTokens(eq) {
  return (String(eq || '').split('#')[0].toUpperCase().match(/[A-Z_][A-Z0-9_]*|\d+[A-Z][A-Z0-9_]*/g) || [])
    .filter(t => !/^(AND|OR|NOT|R_TRIG|F_TRIG)$/.test(t));
}

// analyzeSER(S, P?) — P is an optional parsed CEV from the same relay; its settings (TR, SV
// equations and their # comments) let the trip be traced through the logic by name.
function analyzeSER(S, P) {
  const rows = S.rows;
  const R = { site: S.site, device: S.device, fid: S.fid, serial: S.serial, first: rows[0], last: rows[rows.length - 1], fileName: S.fileName, rows,
              exportedAt: S.exportedAt, clockAheadMin: S.clockAheadMin, clock: S.clock || null,
              trips: [], powerUps: [], match: null, focus: null, notes: [] };
  const fmt = r => `${r.date} ${r.time}`;
  const svInfo = {};
  if (P && P.svSettings) for (const sv of P.svSettings) {
    const [eq, ...c] = String(sv.equation || '').split('#');
    svInfo[sv.label] = { eq: eq.trim(), comment: c.join('#').trim(), pu: sv.pickupDelay };
  }
  const trEq = P && P.tripEquation ? P.tripEquation : '';

  // Does this SER belong to the same relay as the CEV?
  if (P) {
    const pf = String(P.fid || '').trim(), sf = String(S.fid || '').trim();
    R.match = /^SEL-/i.test(pf) && /^SEL-/i.test(sf) ? pf === sf : null;   // some CEVs keep only the literal "FID"
  }

  rows.forEach((r, i) => { if (/powered up/i.test(r.text)) R.powerUps.push({ row: r, idx: i, offMs: i > 0 ? r.ms - rows[i - 1].ms : null }); });

  const stateBefore = (name, idx) => {     // last known state of a bit before row idx (null = unknown)
    for (let j = idx - 1; j >= 0; j--) if (rows[j].element === name) return rows[j].state;
    for (let j = idx; j < rows.length; j++) if (rows[j].element === name) return rows[j].state ? 0 : 1; // first change tells what it was
    return null;
  };

  rows.forEach((r, i) => {
    if (r.element !== 'TRIP' || r.state !== 1) return;
    const t = r.ms;
    const T = { row: r, idx: i, time: fmt(r), retrip: false, powerUpMs: null, via: [], path: [], elements: [], also: [], breakerOpen: null,
                powerLoss: null, families: [] };
    // A trip within a second of "Relay Powered Up" is the power-up re-trip.
    const pu = R.powerUps.filter(p => p.row.ms <= t && t - p.row.ms <= 1000).pop();
    if (pu) { T.retrip = true; T.powerUpMs = t - pu.row.ms; }
    // What asserted with the TRIP (same instant, ±8 ms): the SVnnT / SVnn / input that carried it.
    const near = rows.filter(x => x !== r && x.state === 1 && Math.abs(x.ms - t) <= 8 && !/^(OUT\d+|TRIP|LT\d+|SG\d+)$/.test(x.element));
    const nearNames = new Set(near.map(x => x.element));
    // Trace through TR when settings are known.
    if (trEq) {
      for (const term of serSplitTopOr(trEq)) {
        const toks = serTokens(term);
        if (toks.some(k => nearNames.has(k) || nearNames.has(k + 'T') || nearNames.has(k.replace(/T$/, '')))) T.via.push(term.replace(/\s+/g, ' '));
      }
    }
    // Walk SV → its inputs that asserted at that instant.
    const seen = new Set();
    const walk = (name, depth) => {
      if (seen.has(name) || depth > 4) return; seen.add(name);
      const base = name.replace(/T$/, '');
      const info = svInfo[base];
      T.path.push({ name: base, comment: info ? info.comment : '', eq: info ? info.eq : '' });
      if (!info) return;
      for (const k of serTokens(info.eq)) {
        const hit = rows.find(x => x.element === k && x.state === 1 && x.ms <= t + 8 && t - x.ms <= 3000);
        if (hit) walk(k, depth + 1);
      }
    };
    const svHits = near.filter(x => /^SV\d+T?$/.test(x.element)).map(x => x.element.replace(/T$/, ''));
    const startSv = [...new Set(svHits)];
    if (startSv.length) startSv.forEach(s => walk(s, 0));
    else near.filter(x => /^(IN\d+|REMTRIP|RB\d+|PB\d+)/.test(x.element)).forEach(x => T.path.push({ name: x.element, comment: '', eq: '' }));
    // Protection elements around the trip: asserted in the 3 s before, or already on.
    const lo = t - 3000;
    const elementsMap = new Map();
    rows.forEach((x, j) => {
      if (x.ms < lo || x.ms > t + 8 || !serElementMeaning(x.element)) return;
      if (/T$/.test(x.element) && serElementMeaning(x.element.replace(/T$/, ''))) { /* keep timed bits too */ }
      const e = elementsMap.get(x.element) || { name: x.element, meaning: serElementMeaning(x.element), firstAssertMs: null, onAtTrip: null };
      // The assertion that was still standing at the trip (an element that chattered earlier
      // is timed from its last pickup, not its first).
      if (x.state === 1) e.firstAssertMs = x.ms;
      elementsMap.set(x.element, e);
    });
    for (const e of elementsMap.values()) {
      e.onAtTrip = stateBefore(e.name, i + 1) === 1;
      if (!e.onAtTrip) e.firstAssertMs = null;   // picked up and dropped out again before the trip
      e.leadMs = e.firstAssertMs != null ? t - e.firstAssertMs : null;
      T.elements.push(e);
    }
    T.elements.sort((a, b) => (b.leadMs ?? -1) - (a.leadMs ?? -1));
    // Timers that picked up before the trip but timed out after it (would have tripped anyway).
    for (const sv of Object.keys(svInfo)) {
      const pk = rows.find(x => x.element === sv && x.state === 1 && x.ms <= t && t - x.ms <= 3000);
      const to = rows.find(x => x.element === sv + 'T' && x.state === 1 && x.ms > t && x.ms - t <= 2000);
      if (pk && to && !startSv.includes(sv)) T.also.push({ name: sv, comment: svInfo[sv].comment, pickupLeadMs: t - pk.ms, timeoutAfterMs: to.ms - t });
    }
    // Breaker: when 52A dropped after the trip.
    const open = rows.find(x => x.element === '52A' && x.state === 0 && x.ms >= t - 8 && x.ms - t <= 5000);
    if (open) T.breakerOpen = { row: open, afterMs: open.ms - t };
    const was52A = stateBefore('52A', i);
    T.breakerWasClosed = was52A === 1;
    // Relay power loss: many inputs dropping at one instant, then "Relay Powered Up".
    const nextPu = R.powerUps.find(p => p.row.ms > t);
    if (nextPu && nextPu.row.ms - t <= 10 * 60 * 1000) {
      const prev = rows[nextPu.idx - 1];
      const drops = rows.filter(x => x.state === 0 && /^IN\d+$/.test(x.element) && Math.abs(x.ms - prev.ms) <= 2);
      T.powerLoss = { lastRow: prev, inputsDropped: drops.length, powerUp: nextPu.row, darkMs: nextPu.row.ms - prev.ms,
                      upsAlarm: rows.some(x => x.element === 'SV12' && x.state === 1 && x.ms >= t - 50 && x.ms <= prev.ms) };
    }
    T.families = [...new Set(T.elements.filter(e => e.firstAssertMs != null || e.onAtTrip).map(e => e.meaning.family))];
    R.trips.push(T);
  });

  // Which trip is the real one? With a CEV: the last non-re-trip trip before the CEV's time.
  // Without: the most recent non-re-trip trip.
  const cevMs = P && P.timestamp && isFinite(P.timestamp.year)
    ? Date.UTC(P.timestamp.year, P.timestamp.month - 1, P.timestamp.day, P.timestamp.hour, P.timestamp.min, P.timestamp.sec || 0, P.timestamp.msec || 0) : null;
  const pool = R.trips.filter(x => !x.retrip && (cevMs == null || x.row.ms <= cevMs + 1000));
  R.focus = pool.length ? pool[pool.length - 1] : (R.trips.length ? R.trips[R.trips.length - 1] : null);
  if (cevMs != null) {
    const cevTrip = R.trips.filter(x => Math.abs(x.row.ms - cevMs) <= 2000).pop();
    R.cevTrip = cevTrip || null;
    if (!cevTrip) R.notes.push('No TRIP in the SER lines up with the CEV time. Check the SER covers the CEV (and is from the same relay).');
  }
  if (R.match === false) R.notes.push(`The SER FID (${S.fid}) does not match the CEV FID (${P.fid}). It may be from a different relay.`);
  R.summary = serSummary(R);
  return R;
}

// Event Analyzer banner card (an HTML string; banner.js inserts it under the cause detail).
function buildSerBlock(A) {
  const R = A && A.ser;
  if (!R) return '';
  const e = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const S = R.summary;
  return `<div style="margin:0 0 14px;padding:10px 12px;border-radius:6px;background:rgba(59,130,246,.10);border:1px solid rgba(96,165,250,.35);color:#dbeafe;font-size:12.5px;line-height:1.55;">
    <div style="font-weight:700;margin-bottom:4px;">\u{1F4DC} ${e(S.headline)}</div>
    ${S.lines.map(l => `<div>${e(l)}</div>`).join('')}
    ${S.causeWords ? `<div style="margin-top:6px;opacity:.85;">For the WO: device tripped due to ${e(S.causeWords)}.</div>` : ''}
    ${R.clock ? `<div style="margin-top:6px;opacity:.85;">\u{1F552} Relay clock: ${R.clockAheadMin ? 'about ' + e(serOffsetWords(R.clockAheadMin)) + ' this PC' : 'within a minute of this PC'}, so it reads about <b>${e(serRelayNow(R))}</b> now. From the SER header (${e(R.exportedAt)}) vs when ${e(R.fileName)} was saved; wrong if the file was saved later.${A.ser && A.serClockSent ? ' Sent to Site Notes as this site’s relay clock.' : ''}</div>` : ''}
    ${R.notes.map(n => `<div style="margin-top:6px;color:#fde68a;">${e(n)}</div>`).join('')}
    <details style="margin-top:6px;"><summary style="cursor:pointer;opacity:.85;">SER rows around the trip</summary>${serTimelineHtml(R)}</details>
  </div>`;
}

function serOffsetWords(min) {
  const a = Math.abs(min), h = Math.floor(a / 60), m = a % 60;
  return [h ? `${h} h` : '', m ? `${m} min` : ''].filter(Boolean).join(' ') + (min > 0 ? ' ahead of' : ' behind');
}

// The SER rows from 3 s before the focus trip to the re-trip after power-up (or 5 s after).
function serTimelineHtml(R) {
  const T = R.focus;
  if (!T) return '';
  const e = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const rt = R.trips.find(x => x.retrip && x.row.ms > T.row.ms);
  const hi = rt ? rt.row.ms + 100 : T.row.ms + 5000;
  const key = new Set([...T.path.map(p => p.name), ...T.elements.map(x => x.name), 'TRIP', '52A', '52B']);
  const rows = R.rows.filter(r => r.ms >= T.row.ms - 3000 && r.ms <= hi && !/^OUT\d+$/.test(r.element));
  return `<table style="margin-top:6px;border-collapse:collapse;font-family:'DM Mono',monospace;font-size:11.5px;">${rows.map(r => {
    const d = r.ms - T.row.ms;
    const strong = key.has(r.element) || r.text;
    const st = r.text ? e(r.text) : (r.state ? 'Asserted' : 'Deasserted');
    return `<tr style="${strong ? 'color:#fff;font-weight:600;' : 'opacity:.7;'}${r === T.row || (rt && r === rt.row) ? 'background:rgba(239,68,68,.18);' : ''}">
      <td style="padding:1px 10px 1px 0;">${e(r.time)}</td><td style="padding:1px 10px 1px 0;text-align:right;">${d >= 0 ? '+' : ''}${Math.abs(d) >= 1000 ? (d / 1000).toFixed(1) + ' s' : d + ' ms'}</td>
      <td style="padding:1px 10px 1px 0;">${e(r.element)}</td><td>${st}</td></tr>`;
  }).join('')}</table>`;
}

// Shown on a CEV that is only the power-up re-trip into an open breaker, when no SER is loaded:
// the record cannot say what opened the breaker, the SER can.
function buildSerPromptBlock(P, A) {
  const c = A && A.tripCause;
  if (!c || !c.alreadyOpenTrip || A.ser) return '';
  const e = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const site = String((P && P.settings && (P.settings.RID || P.settings.TID)) || '').trim() || 'SITE';
  const t = P && P.timestamp;
  const day = t && t.year ? `${t.year}-${String(t.month).padStart(2, '0')}-${String(t.day).padStart(2, '0')}` : 'date';
  const name = `${site} SER ${day}.txt`;
  return `<div style="margin:0 0 14px;padding:10px 12px;border-radius:6px;background:rgba(234,179,8,.10);border:1px solid rgba(234,179,8,.45);color:#fef3c7;font-size:12.5px;line-height:1.6;">
    <div style="font-weight:700;margin-bottom:4px;">\u{1F4CB} Get the SER: this record can't show what opened the breaker</div>
    <ol style="margin:4px 0 6px 18px;padding:0;">
      <li>In QuickSet, connect to the relay and open the Terminal.</li>
      <li>Log in at ACC, type <b>SER</b> and press Enter.</li>
      <li>Copy the whole output (from the site name line to the last row) into Notepad and save it next to this CEV as <b>${e(name)}</b>. Save it right away: the save time is used to estimate the relay's clock offset.</li>
      <li>Drop the .txt on this page, or <a href="#" onclick="pickSerFile();return false;" style="color:#fde047;">choose it here</a>.</li>
    </ol>
    <div style="opacity:.8;">The SER shows which element picked up, which SV carried it to TRIP, when 52A dropped and when the relay lost and regained power.</div>
  </div>`;
}

// A relay-clock row time (SER rows and CEV stamps are kept as Date.UTC of the relay's wall
// clock) moved onto this PC's clock: "04:45:23". '' when the offset is unknown.
function serOurClock(R, relayWallMs) {
  if (!R || !R.clock || relayWallMs == null) return '';
  const d = new Date(relayWallMs - R.clock.aheadMs), p = n => String(n).padStart(2, '0');
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}
// What the relay clock reads right now, from the offset: "07:41:12".
function serRelayNow(R) {
  if (!R || !R.clock) return '';
  const d = new Date(Date.now() + R.clock.aheadMs), p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// Plain-text result, used by both the Event Analyzer card and the Site FO Note.
function serSummary(R) {
  const T = R.focus;
  if (!T) return { headline: 'No TRIP found in this SER.', lines: [], causeWords: '', cause: '', bits: [] };
  const sec = ms => ms >= 1000 ? (ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + ' s' : Math.round(ms) + ' ms';
  const named = p => p.comment ? `${p.name} (${p.comment.toLowerCase()})` : p.name;
  const lines = [];
  const oc = ms => { const s = serOurClock(R, ms); return s ? ` (≈ ${s} our clock)` : ''; };
  const pathTxt = T.path.length ? T.path.map(named).join(' ← ') : '';
  lines.push(`TRIP at ${T.time} relay clock${oc(T.row.ms)}${pathTxt ? ' via ' + pathTxt : ''}.`);
  if (T.via.length) lines.push(`Trip equation term: ${T.via.join('  |  ')}`);
  const els = T.elements.filter(e => e.firstAssertMs != null || e.onAtTrip);
  if (els.length) lines.push('Protection elements: ' + els.map(e => `${e.name} (${e.meaning.words}) ${e.leadMs != null ? (e.leadMs > 0 ? sec(e.leadMs) + ' before' : 'at') + ' the trip' : 'already on'}`).join('; ') + '.');
  else lines.push('No 27/59/50/51/81 elements asserted in the 3 s before the trip.');
  for (const a of T.also) lines.push(`${named(a)} picked up ${sec(a.pickupLeadMs)} before and timed out ${sec(a.timeoutAfterMs)} after the trip: it would have tripped too.`);
  if (T.breakerOpen) lines.push(`52A dropped ${T.breakerOpen.afterMs <= 0 ? 'at' : sec(T.breakerOpen.afterMs) + ' after'} the trip (${T.breakerOpen.row.time}).`);
  if (T.powerLoss) lines.push(`Relay lost power at ${T.powerLoss.lastRow.time}${T.powerLoss.inputsDropped >= 3 ? ` (${T.powerLoss.inputsDropped} inputs dropped at once)` : ''}${T.powerLoss.upsAlarm ? ', SV12 (UPS / power supply alarm) asserted' : ''}; powered back up at ${T.powerLoss.powerUp.time}${oc(T.powerLoss.powerUp.ms)}, ${sec(T.powerLoss.darkMs)} later.`);
  const rt = R.trips.find(x => x.retrip && x.row.ms > T.row.ms);
  if (rt) lines.push(`The TRIP at ${rt.row.time} is the relay re-tripping ${sec(rt.powerUpMs)} after power-up into the already-open breaker${rt.path.length ? ' (' + rt.path.map(p => p.name).join(' ← ') + ')' : ''}.`);
  // Cause words for the FO note.
  const fams = T.families;
  // One phrase per family with its levels ("level 1 and 2 undervoltage").
  const byFam = new Map();
  for (const e of els) {
    const k = e.meaning.words.replace(/^level \d+ /, '');
    if (!byFam.has(k)) byFam.set(k, new Set());
    if (e.meaning.level) byFam.get(k).add(e.meaning.level);
  }
  const elWords = [...byFam.entries()].map(([k, lv]) => (lv.size ? `level ${[...lv].sort().join(' and ')} ` : '') + k);
  const driver = T.path.length ? T.path[T.path.length - 1] : null;
  const ext = driver && /^IN\d+$/.test(driver.name);
  let causeWords = '';
  if (ext) {
    const svc = T.path.find(p => p.comment);
    causeWords = `external trip input ${driver.name}${svc ? ' (' + svc.comment.toLowerCase() + ', ' + svc.name + ')' : ''}` + (elWords.length ? ` while ${elWords.join(' and ')} (${els.map(e => e.name).join(', ')}) ${els.length > 1 ? 'were' : 'was'} asserted` : '');
  } else if (elWords.length) {
    const svs = T.path.filter(p => /^SV\d+$/.test(p.name)).map(p => p.name);
    causeWords = elWords.join(' and ') + ` (${els.map(e => e.name).join(', ')})` + (svs.length ? ` via ${svs.join(' ← ')}` : '');
  } else if (T.path.length) {
    causeWords = 'internal logic via ' + T.path.map(named).join(' ← ');
  }
  const cause = fams.includes('overcurrent') ? 'overcurrent' : fams.includes('undervoltage') ? 'undervoltage' : fams.includes('overvoltage') ? 'overvoltage'
    : fams.includes('frequency') ? 'frequency' : '';
  const headline = `SER: trip at ${T.time}${driver ? ' via ' + named(T.path[0]) : ''}${elWords.length ? ' during ' + elWords.join(' / ') : ''}`;
  return { headline, lines, causeWords, cause, tripOurClock: serOurClock(R, T.row.ms), powerUpOurClock: T.powerLoss ? serOurClock(R, T.powerLoss.powerUp.ms) : '', bits: els.map(e => e.name), sv: T.path.length && /^SV/.test(T.path[0].name) ? T.path[0].name : '',
           powerUpTime: (T.powerLoss && T.powerLoss.powerUp.time) || (rt && R.powerUps.filter(p => p.row.ms <= rt.row.ms).pop()?.row.time) || '' };
}

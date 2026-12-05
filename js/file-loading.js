

let ALL_EVENTS = []; // Array of { parsed, analysis, fileName }
let CURRENT_IDX = 0;
let LOADED_FILES = []; // the raw File objects from the last drop/browse
let LOAD_ERRORS = [];  // per-file parse errors from the last load

function getTimestampMs(ts) {
  return new Date(ts.year, ts.month - 1, ts.day, ts.hour, ts.min, ts.sec, ts.msec).getTime();
}

function formatTimestamp(ts) {
  return `${ts.month}/${ts.day}/${ts.year} ${String(ts.hour).padStart(2,'0')}:${String(ts.min).padStart(2,'0')}:${String(ts.sec).padStart(2,'0')}.${ts.msec}`;
}

// ══════════════════════════════════════════════════════════════════════
// .evzip / .zip SUPPORT — read a zip archive with zero external dependencies, using only
// browser-native APIs. SEL bundles an event into a single .evzip, which is just a standard
// ZIP. What is inside depends on the relay:
//   * SEL-751, SEL-651R and similar  →  one or more plain-text .CEV files
//   * SEL-851                        →  a COMTRADE set: .cfg + binary .dat + .hdr
// Rather than pull in a JS zip library — an extra dependency for a distributable tool, and a
// possible corporate-proxy headache since it'd need to load from a CDN — this parses the ZIP
// central directory by hand and inflates entries with the browser's built-in
// DecompressionStream, so the tool stays self-contained.
//
// Entries are returned as RAW BYTES. An SEL-851 .dat is BINARY32 sample data; decoding it as
// UTF-8 replaces every invalid byte sequence with U+FFFD and destroys the record beyond
// recovery. Callers that want text use entryText(), which decodes on demand.
// ══════════════════════════════════════════════════════════════════════

function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => resolve(e.target.result);
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsText(file);
  });
}

function readFileAsArrayBuffer(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => resolve(e.target.result);
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsArrayBuffer(file);
  });
}

async function unzipEntries(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  const bytes = new Uint8Array(arrayBuffer);

  // Locate the End Of Central Directory record (signature 0x06054b50). It sits at the
  // very end of the file, but may be preceded by a variable-length comment field, so
  // scan backward from the end rather than assuming a fixed offset.
  let eocdOffset = -1;
  const scanFloor = Math.max(0, bytes.length - 65557); // max comment length (64K) + EOCD record size
  for (let i = bytes.length - 22; i >= scanFloor; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocdOffset = i; break; }
  }
  if (eocdOffset === -1) throw new Error('Not a valid ZIP archive');

  const entryCount = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);

  const entries = [];
  for (let i = 0; i < entryCount; i++) {
    if (view.getUint32(cdOffset, true) !== 0x02014b50) throw new Error('Malformed ZIP central directory');
    const method = view.getUint16(cdOffset + 10, true);
    const compSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);
    const name = new TextDecoder('utf-8').decode(bytes.slice(cdOffset + 46, cdOffset + 46 + nameLen));
    entries.push({ name, method, compSize, localHeaderOffset });
    cdOffset += 46 + nameLen + extraLen + commentLen;
  }

  const out = [];
  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue; // directory entry, skip
    const lh = entry.localHeaderOffset;
    if (view.getUint32(lh, true) !== 0x04034b50) throw new Error(`Malformed local file header for ${entry.name}`);
    const lhNameLen = view.getUint16(lh + 26, true);
    const lhExtraLen = view.getUint16(lh + 28, true);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const compData = bytes.slice(dataStart, dataStart + entry.compSize);

    let outBytes;
    if (entry.method === 0) {
      outBytes = compData; // stored — no compression
    } else if (entry.method === 8) {
      if (typeof DecompressionStream === 'undefined') {
        throw new Error('This browser cannot open ZIP files. Use a recent Chrome, Edge, or Firefox.');
      }
      const stream = new Blob([compData]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      outBytes = new Uint8Array(await new Response(stream).arrayBuffer());
    } else {
      throw new Error(`Unsupported ZIP compression method (${entry.method}) for ${entry.name}`);
    }
    out.push({ name: entry.name, bytes: outBytes });
  }
  return out;
}

// Decode a ZIP entry to text on demand. Latin-1 is used rather than UTF-8 because SEL writes
// these files in a single-byte encoding and latin-1 never throws away a byte, so a stray
// high-byte character cannot corrupt the rest of a settings or event file.
function entryText(entry) {
  if (entry._text === undefined) entry._text = new TextDecoder('latin1').decode(entry.bytes);
  return entry._text;
}

// ── Form6 bundle helpers: classify .txt files (settings vs one-line fault summary vs
// unrecognized) and pick the best-matching settings.txt for a given .cfg/.dat pair when
// several bundles are dropped at once (matched by date + hour token in the filename, since
// ProView names settings.txt truncated to the hour rather than matching the .cfg/.dat exactly). ──
function classifyForm6Txt(text) {
  const lines = text.split(/\r?\n/).filter(l => l.length);
  const tabLines = lines.filter(l => l.includes('\t')).length;
  if (tabLines > 10) return 'settings';
  if (lines.length <= 3 && /fault/i.test(text)) return 'summary';
  return 'unknown';
}
function pickBestMatch(cfgName, candidates) {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  const m = cfgName.match(/(\d{4}-\d{2}-\d{2})[_ ](\d{2})/);
  if (m) {
    const [, date, hour] = m;
    const exact = candidates.find(c => c.name.includes(date) && c.name.includes(`_${hour}_`));
    if (exact) return exact;
  }
  return candidates[0];
}

// Attach parsed SER exports to CEV events: same FID, else same site name (RID), else the only SER.
function attachSer(events, serFiles) {
  for (const r of events) {
    if (r.parsed.format === 'form6' || r.parsed.format === 'sel851' || !r.analysis) continue;
    const fid = String(r.parsed.fid || '').trim();
    const rid = String((r.parsed.settings && r.parsed.settings.RID) || '').trim().toUpperCase();
    const S = serFiles.find(s => /^SEL-/i.test(fid) && s.fid === fid && (!rid || !s.site || s.site.toUpperCase() === rid))
      || serFiles.find(s => rid && s.site && s.site.toUpperCase() === rid)
      || (serFiles.length === 1 ? serFiles[0] : null);
    if (S) { try { r.analysis.ser = analyzeSER(S, r.parsed); } catch (e) { console.error('SER analysis failed', e); } }
  }
}

// "Choose it here" link in the SV28 Get-the-SER prompt.
function pickSerFile() {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = '.txt,.TXT';
  inp.addEventListener('change', () => { if (inp.files.length) processFiles(inp.files); });
  inp.click();
}

function processFiles(files) {
  const fileArray = Array.from(files);
  const prevLoaded = typeof LOADED_FILES !== 'undefined' ? LOADED_FILES : [];
  const results = [];
  const errors = [];
  const serFiles = [];   // parsed QuickSet SER exports (analyze-ser.js)
  const faceplates = []; // QuickSet Device Overview screenshots (faceplate.js)
  // Kept as-loaded so "Report a bug" can bundle the exact files the user dropped.
  LOADED_FILES = fileArray;
  LOAD_ERRORS = errors;

  const finish = () => {
    if (results.length === 0 && (serFiles.length || faceplates.length) && typeof ALL_EVENTS !== 'undefined' && ALL_EVENTS && ALL_EVENTS.length &&
        document.getElementById('analysis-screen').style.display === 'block') {
      // SER or faceplate dropped onto events already open: attach to them instead of starting over.
      LOADED_FILES = (prevLoaded || []).concat(fileArray);
      if (serFiles.length) attachSer(ALL_EVENTS, serFiles);
      if (faceplates.length) {
        const used = attachFaceplates(ALL_EVENTS, faceplates);
        // Dropped onto an open event but its file name names another site: it was meant for this one.
        if (!used.length) {
          const F = faceplates.sort((a, b) => (b.capturedAt || 0) - (a.capturedAt || 0))[0];
          F.site = (ALL_EVENTS[CURRENT_IDX].parsed.settings || {}).RID || F.site;
          attachFaceplates([ALL_EVENTS[CURRENT_IDX]], [F]);
          const X = ALL_EVENTS[CURRENT_IDX].analysis.faceplate;
          if (X) X.st.notes.unshift(`The screenshot's file name (${F.fileName}) does not name this relay; attached to the open event because it was dropped onto it.`);
        }
      }
      if (errors.length) console.warn('Some files had errors:', errors);
      selectEvent(CURRENT_IDX);
      if (typeof siteNotesOnEventsLoaded === 'function') siteNotesOnEventsLoaded();   // sends the SER's relay clock
      return;
    }
    if (results.length === 0 && faceplates.length && !serFiles.length) {
      // Faceplate on its own: show the reading; it needs a record of the same relay to simulate.
      const F = faceplates[0];
      const box = document.getElementById('errorMsg');
      box.innerHTML = `<div style="text-align:left;">
        <div style="margin-bottom:6px;font-weight:700;">📷 ${fpEsc(F.fileName)} — ${fpEsc(F.model || 'QuickSet faceplate')}, ${fpEsc(fpWhen(F.capturedAt))}</div>
        <div style="margin-bottom:4px;"><b>Lit:</b> ${fpLitList(F) || 'none'}</div>
        <div style="margin-bottom:4px;"><b>On:</b> ${fpEsc(F.bits.filter(b => b.on && b.label !== 'NA').map(b => b.label).join(', ') || 'none')}</div>
        <div style="margin-bottom:8px;"><b>Meter:</b> ${fpEsc(fpMeterLine(F))}</div>
        <div style="opacity:.8;">Drop it with a CEV from this relay (or onto one already open) to check whether a close would work with these conditions.</div></div>`;
      box.style.display = 'block';
      return;
    }
    if (results.length === 0 && serFiles.length) {
      // SER on its own: no waveform to show, so give the SER reading on the upload screen.
      const R = analyzeSER(serFiles[0], null);
      const box = document.getElementById('errorMsg');
      box.innerHTML = `<div style="text-align:left;">
        <div style="margin-bottom:8px;opacity:.8;">${serFiles[0].fileName.replace(/</g, '&lt;')} (${(R.site || 'SER').replace(/</g, '&lt;')}, ${serFiles[0].rows.length} rows, ${R.trips.length} trip${R.trips.length === 1 ? '' : 's'})</div>
        ${buildSerBlock({ ser: R })}
        <div style="opacity:.8;">Drop the CEV with this SER to see the waveforms and trace the trip through the relay's settings.</div></div>`;
      box.style.display = 'block';
      return;
    }
    if (results.length === 0) {
      document.getElementById('errorReportLink').style.display = 'block';
      document.getElementById('errorMsg').textContent = 'Failed to parse file(s): ' + errors.join('; ');
      document.getElementById('errorMsg').style.display = 'block';
      return;
    }
    // Sort by timestamp chronologically
    results.sort((a, b) => getTimestampMs(a.parsed.timestamp) - getTimestampMs(b.parsed.timestamp));

    // Analyze each event with context from the previous event
    for (let i = 0; i < results.length; i++) {
      const prevEvt = i > 0 ? results[i - 1] : null;
      const fmt = results[i].parsed.format;
      results[i].analysis =
        fmt === 'form6'  ? analyzeForm6(results[i].parsed) :
        fmt === 'sel851' ? analyzeSel851(results[i].parsed) :
                           analyzeCEV(results[i].parsed, prevEvt);
    }

    reconcileVnomAcrossEvents(results);

    // SER exports dropped alongside: attach the one from the same relay to each CEV.
    if (serFiles.length) attachSer(results, serFiles);
    // Faceplate screenshots: present conditions for the close-readiness check.
    if (faceplates.length && typeof attachFaceplates === 'function') attachFaceplates(results, faceplates);

    ALL_EVENTS = results;
    CURRENT_IDX = 0;

    document.getElementById('upload-screen').style.display = 'none';
    document.getElementById('analysis-screen').style.display = 'block';
    document.getElementById('errorMsg').style.display = 'none';
    document.getElementById('errorReportLink').style.display = 'none';

    renderEventSelector();
    selectEvent(0);
    maybeStartTour();
    if (typeof siteNotesOnEventsLoaded === 'function') siteNotesOnEventsLoaded();

    if (errors.length) console.warn('Some files had errors:', errors);
  };

  const cfgFiles = fileArray.filter(f => /\.cfg$/i.test(f.name));
  const otherFiles = fileArray.filter(f => !/\.cfg$/i.test(f.name));

  Promise.all([
    // ── Form6 COMTRADE bundles: one per .cfg, paired with its exact-name .dat and the
    // best-matching settings.txt/summary.txt among whatever .txt files were dropped alongside.
    // .evt files dropped in the same batch are intentionally ignored — everything needed is in
    // the COMTRADE pair + settings.txt (see the .evt discussion this tool's chat history covers).
    ...cfgFiles.map(async cfgFile => {
      try {
        const stem = cfgFile.name.replace(/\.cfg$/i, '');
        const datFile = fileArray.find(f => f.name.replace(/\.dat$/i, '') === stem && /\.dat$/i.test(f.name));
        if (!datFile) { errors.push(`${cfgFile.name}: no matching .dat file`); return; }
        const cfgText = await readFileAsText(cfgFile);

        // Same bundle, two very different relays. The .cfg names the device on its first line
        // and states the data file format near the end. An SEL-851 writes BINARY32; Eaton's
        // ProView writes ASCII. Either marker alone is enough to route correctly, and a loose
        // .hdr alongside settles it outright.
        const hdrFile = fileArray.find(f => f.name.replace(/\.hdr$/i, '') === stem && /\.hdr$/i.test(f.name));
        const isSel851 = !!hdrFile
          || /^SEL-?8\d\d/i.test(cfgText.split(/\r?\n/)[0] || '')
          || /\bBINARY(32)?\b/i.test(cfgText);
        if (isSel851) {
          const datBytes = new Uint8Array(await readFileAsArrayBuffer(datFile));
          const hdrText = hdrFile ? await readFileAsText(hdrFile) : null;
          const parsed = parseSel851Bundle(cfgText, datBytes, hdrText, cfgFile.name);
          // Kept so Site Notes can be sent the event itself (see site-notes-link.js).
          const source = { kind: 'files', name: cfgFile.name, group: 'files:' + stem, files: [cfgFile, datFile, hdrFile].filter(Boolean) };
          results.push({ parsed, fileName: cfgFile.name, source });
          return;
        }

        const datText = await readFileAsText(datFile);
        const txtFiles = fileArray.filter(f => /\.txt$/i.test(f.name));
        const txtWithContent = await Promise.all(txtFiles.map(async f => ({ name: f.name, text: await readFileAsText(f) })));
        const settingsCandidates = txtWithContent.filter(t => classifyForm6Txt(t.text) === 'settings');
        const summaryCandidates = txtWithContent.filter(t => classifyForm6Txt(t.text) === 'summary');
        const settingsMatch = pickBestMatch(cfgFile.name, settingsCandidates);
        // Fault summary .txt shares the exact same basename as the .cfg/.dat (unlike settings.txt)
        const summaryMatch = summaryCandidates.find(t => t.name.replace(/\.txt$/i, '') === stem) || pickBestMatch(cfgFile.name, summaryCandidates);
        const parsed = parseForm6Bundle(cfgText, datText, settingsMatch?.text, summaryMatch?.text, cfgFile.name);
        results.push({ parsed, fileName: cfgFile.name });
      } catch (err) {
        errors.push(`${cfgFile.name}: ${err.message}`);
        console.error(`Error processing Form6 bundle for ${cfgFile.name}:`, err);
      }
    }),
    // ── Existing SEL CEV / .evzip handling — unchanged, applied to everything that isn't a
    // .cfg/.dat/.txt already consumed above as part of a Form6 bundle. ──
    ...otherFiles.filter(f => !/\.(dat|txt|hdr)$/i.test(f.name) || cfgFiles.length === 0).map(async file => {
    const isArchive = /\.(evzip|zip)$/i.test(file.name);
    try {
      if (isArchive) {
        // .evzip is SEL's bundle format: a plain ZIP containing one or more .CEV files
        // (e.g. all shots of a recloser sequence, or multiple relays' records of one
        // fault). Unzip it and feed each contained event file through the same parser,
        // exactly as if the user had dropped each .CEV individually.
        const buf = await readFileAsArrayBuffer(file);
        const entries = await unzipEntries(buf);

        // An .evzip from an SEL-851 holds a COMTRADE set, not CEV. Check for that first: a
        // .cfg present alongside a matching .dat is unambiguous, and the .dat must never be
        // handed to the CEV parser, which would read binary sample data as text.
        const sel851Bundles = findSel851Bundle(entries);
        if (sel851Bundles) {
          const source = { kind: 'evzip', name: file.name, group: 'evzip:' + file.name, bytes: new Uint8Array(buf) };
          for (const b of sel851Bundles) {
            try {
              const parsed = parseSel851Bundle(entryText(b.cfg), b.dat.bytes, b.hdr ? entryText(b.hdr) : null, b.cfg.name);
              results.push({ parsed, fileName: b.cfg.name, source });
            } catch (err) {
              errors.push(`${file.name} → ${b.cfg.name}: ${err.message}`);
              console.error(`Error processing SEL-851 bundle ${b.cfg.name}:`, err);
            }
          }
          return;
        }

        const cevEntries = entries.filter(e => /\.(cev|txt)$/i.test(e.name));
        if (cevEntries.length === 0) {
          const listed = entries.map(e => e.name).join(', ') || 'nothing';
          errors.push(`${file.name}: no readable event record (contains ${listed}). Needs a .CEV, or a .cfg with matching .dat.`);
          return;
        }
        for (const entry of cevEntries) {
          try {
            const parsed = parseCEV(entryText(entry), entry.name);
            results.push({ parsed, fileName: entry.name });
          } catch (err) {
            errors.push(`${file.name} → ${entry.name}: ${err.message}`);
          }
        }
      } else if (typeof fpIsImageFile === 'function' && fpIsImageFile(file)) {
        // A screenshot: read it as a QuickSet Device Overview (faceplate.js).
        const F = await fpReadFile(file);
        if (F) faceplates.push(F);
        else errors.push(`${file.name}: not a QuickSet Device Overview screenshot (no Contact I/O boxes found)`);
        return;
      } else if (/\.evt$/i.test(file.name)) {
        // Proprietary Eaton binary — nothing usable beyond the plain-text fault-summary line,
        // and that's only recoverable if a matching .cfg/.dat/.txt bundle covers this event
        // instead. Skip silently rather than failing the whole batch.
        return;
      } else {
        const text = await readFileAsText(file);
        // A QuickSet SER export (.txt): kept aside and attached to the CEVs in finish().
        if (typeof isSerText === 'function' && isSerText(text)) { serFiles.push(parseSER(text, file.name, file.lastModified)); return; }
        const parsed = parseCEV(text, file.name);
        results.push({ parsed, fileName: file.name });
      }
    } catch (err) {
      errors.push(`${file.name}: ${err.message}`);
      console.error(`Error processing ${file.name}:`, err);
    }
    }),
  ]).then(finish);
}
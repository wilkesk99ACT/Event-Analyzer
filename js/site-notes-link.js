// ══════════════════════════════════════════════════════════════════════
// SITE NOTES LINK — past trips at this site, and new trips sent back
// ══════════════════════════════════════════════════════════════════════
// Site Notes (site-notes.html + sites.json, in the "Site Notes" folder on SharePoint that every
// operator syncs through OneDrive) keeps a trip history for each site. This reads that history
// for the site the loaded event came from, and sends an event that is not in it yet back to
// Site Notes.
//
// Access: the operator picks the Site Notes folder once. The browser keeps the folder handle in
// this page's IndexedDB. On later visits Edge and Chrome either allow it straight away (when
// "Allow on every visit" was chosen) or ask with one "Allow" click; no file window again.
//
// Sending: this page never writes sites.json. Site Notes keeps the whole file open and saves it
// on a timer, so a second writer would lose one side's changes. A new trip goes into the
// Imports folder as a standard CEV inbox file (the format the Fiix CEV fetcher writes), with
// the event file itself in it. Site Notes picks analyzer inbox files up on its own while it is
// open, reads the event with its own copy of this analyzer, records the trip, saves, and
// deletes the inbox file. Its usual rules apply there too: duplicates, 18 months, 30 trips.
//
// What is sent, without asking: a trip event at a site that was matched with confidence, that
// is not in the site's history yet, and that is new enough for Site Notes to keep. An event
// already in the history but recorded before Site Notes kept measured values is sent again so
// those values get filled in.

const SN_DB_NAME = 'event-analyzer-site-notes';
const SN_INBOX_TYPE = 'site-notes-cev-inbox';
const SN_KEEP_MONTHS = 18;   // keep in step with TRIP_KEEP_MONTHS in Site Notes
const SN_KEEP_MAX = 30;      // keep in step with TRIP_KEEP_MAX in Site Notes
const SN_FIIX_WO_URL = 'https://actps.macmms.com/?wo=';

const SN = {
  supported: typeof window.showDirectoryPicker === 'function',
  dir: null,          // FileSystemDirectoryHandle of the Site Notes folder
  perm: null,         // 'granted' | 'prompt' | 'denied'
  doc: null,          // sites.json as last read
  docStamp: null,     // its lastModified, to read it again only when it changed
  sent: {},           // trip key -> { t, site, file }: what this browser has sent
  picks: {},          // relay key -> site id: sites chosen by hand
  results: [],        // per ALL_EVENTS index: { match, decision }
  busy: false,
  error: null,
  ready: null,        // promise: IndexedDB read on page load
};

// ── IndexedDB ──
function snIdb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(SN_DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function snGet(k) {
  try {
    const db = await snIdb();
    return await new Promise(res => {
      const r = db.transaction('kv').objectStore('kv').get(k);
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(undefined);
    });
  } catch (e) { return undefined; }
}
async function snSet(k, v) {
  try {
    const db = await snIdb();
    db.transaction('kv', 'readwrite').objectStore('kv').put(v, k);
  } catch (e) { /* private window, storage off */ }
}

SN.ready = (async () => {
  if (!SN.supported) return;
  SN.dir = (await snGet('dir')) || null;
  SN.sent = (await snGet('sent')) || {};
  SN.picks = (await snGet('picks')) || {};
  if (SN.dir) {
    try { SN.perm = await SN.dir.queryPermission({ mode: 'readwrite' }); }
    catch (e) { SN.perm = 'prompt'; }
  }
})();

// ── Small helpers, written to match Site Notes' own so keys line up ──
const snNorm = v => String(v || '').trim().toUpperCase();
function snEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function snTsText(t) {
  if (!t || !t.year) return '';
  const p = n => String(n).padStart(2, '0');
  return `${t.year}-${p(t.month)}-${p(t.day)} ${p(t.hour)}:${p(t.min)}:${p(t.sec)}.${String(t.msec || 0).padStart(3, '0')}`;
}
function snTsMs(t) {
  if (!t || !t.year) return null;
  const d = new Date(t.year, (t.month || 1) - 1, t.day || 1, t.hour || 0, t.min || 0, t.sec || 0, t.msec || 0);
  return isNaN(d) ? null : d.getTime();
}
function snCutoffMs() {
  const d = new Date();
  d.setMonth(d.getMonth() - SN_KEEP_MONTHS);
  return d.getTime();
}

// The relay identity Site Notes records for an event. An SEL-851 has no TID or RID; Site Notes
// translates Dev.Loc and Dev.Id to them, so the same is done here.
function snEventIds(P) {
  const S = P.settings || {};
  const is851 = P.format === 'sel851';
  const tid = String((is851 ? S['Dev.Loc'] : S.TID) || '').trim();
  const rid = String((is851 ? (S['Dev.Id'] || 'SEL-851') : S.RID) || '').trim();
  return { tid, rid, serial: String(P.serialNumber || '').trim(), at: snTsText(P.timestamp), atMs: snTsMs(P.timestamp) };
}
const snRelayKey = ids => `${snNorm(ids.serial)}|${snNorm(ids.tid)}|${snNorm(ids.rid)}`;
const snTripKey = ids => `${snNorm(ids.tid)}|${ids.at}`;
const snSameTrip = (t, ids) => t.at === ids.at && (!t.tid || !ids.tid || snNorm(t.tid) === snNorm(ids.tid));

// ── Access ──
async function snConnect() {
  try {
    let dir = await window.showDirectoryPicker({ id: 'site-notes', mode: 'readwrite' });
    // Accept the Site Notes folder itself, or the folder above it (ARCC - DG_Tools).
    if (!(await snHasFile(dir, 'sites.json'))) {
      let sub = null;
      try { sub = await dir.getDirectoryHandle('Site Notes'); } catch (e) { /* not there */ }
      if (sub && await snHasFile(sub, 'sites.json')) dir = sub;
      else {
        SN.error = `"${dir.name}" has no sites.json in it. Pick the "Site Notes" folder (the one with site-notes.html and sites.json).`;
        renderSiteNotesBar();
        return;
      }
    }
    SN.dir = dir; SN.perm = 'granted'; SN.error = null; SN.doc = null; SN.docStamp = null;
    await snSet('dir', dir);
    await snProcessAll();
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    SN.error = 'Could not open that folder: ' + (e && e.message);
    renderSiteNotesBar();
  }
}
async function snHasFile(dir, name) {
  try { await dir.getFileHandle(name); return true; } catch (e) { return false; }
}

async function snReconnect() {
  if (!SN.dir) return snConnect();
  try { SN.perm = await SN.dir.requestPermission({ mode: 'readwrite' }); }
  catch (e) { SN.perm = 'prompt'; }
  if (SN.perm === 'granted') { SN.error = null; await snProcessAll(); }
  else renderSiteNotesBar();
}

async function snForget() {
  SN.dir = null; SN.perm = null; SN.doc = null; SN.docStamp = null; SN.results = [];
  await snSet('dir', null);
  renderSiteNotesBar();
}

// ── sites.json ──
async function snLoadDoc() {
  const fh = await SN.dir.getFileHandle('sites.json');
  const f = await fh.getFile();
  if (SN.doc && SN.docStamp === f.lastModified) return SN.doc;
  const doc = JSON.parse(await f.text());
  if (!doc || !Array.isArray(doc.sites)) throw new Error('sites.json has no "sites" list.');
  SN.doc = doc;
  SN.docStamp = f.lastModified;
  return doc;
}

// ── Which site an event is from ──
//   trip      the event is already in a site's trip history
//   picked    the operator chose the site for this relay before
//   serial    one site's saved relay has this serial number
//   tid+rid   one site's saved relay has this TID and RID
//   tid       one site's saved relay has this TID (RID differs): asked before sending
function snMatchSite(doc, ids) {
  const sites = doc.sites;
  for (const s of sites) {
    const t = (s.trips || []).find(x => snSameTrip(x, ids));
    if (t && ids.at) return { site: s, how: 'trip', trip: t };
  }
  const pick = SN.picks[snRelayKey(ids)];
  if (pick) {
    const s = sites.find(x => x.id === pick);
    if (s) return { site: s, how: 'picked' };
  }
  const withRelay = sites.filter(s => s.relay);
  if (ids.serial) {
    const c = withRelay.filter(s => snNorm(s.relay.serial) === snNorm(ids.serial));
    if (c.length === 1) return { site: c[0], how: 'serial' };
  }
  let candidates = [];
  if (ids.tid) {
    const both = withRelay.filter(s => snNorm(s.relay.tid) === snNorm(ids.tid) && snNorm(s.relay.rid) === snNorm(ids.rid));
    if (both.length === 1) return { site: both[0], how: 'tid+rid' };
    const tidOnly = withRelay.filter(s => snNorm(s.relay.tid) === snNorm(ids.tid));
    if (!both.length && tidOnly.length === 1) return { site: tidOnly[0], how: 'tid', confirm: true };
    candidates = both.length ? both : tidOnly;
  }
  return { site: null, candidates };
}

function snIsTrip(P, A) {
  const c = A && A.tripCause;
  if (c) return !c.isEventReport;
  const want = new Set(['TRIP', 'TRIP3P', 'TR', 'TRIPA', 'TRIPB', 'TRIPC']);
  return (P.digitalTransitions || []).some(t => (t.changes || []).some(ch => ch.asserted && want.has(ch.label)));
}

// What to do with one loaded event. Pure: reads SN and the match, writes nothing.
function snDecide(evt, m) {
  const P = evt.parsed, A = evt.analysis;
  if (P.format === 'form6') return { state: 'unsupported' };
  if (!m.site) return { state: m.candidates && m.candidates.length ? 'ambiguous' : 'nomatch' };
  if (m.confirm) return { state: 'confirm' };
  const ids = snEventIds(P);
  const key = snTripKey(ids);
  const existing = (m.site.trips || []).find(t => snSameTrip(t, ids));
  const sent = SN.sent[key];
  if (existing) {
    // Recorded before Site Notes kept measured values: send once more to fill them in.
    const canMeasure = (P.analogData || []).length > 0;
    // Same for the fault summary (fault-severity.js), kept since 2026-12-10.
    const faultStale = typeof FAULT_SUMMARY_VERSION !== 'undefined' && existing.faultV !== FAULT_SUMMARY_VERSION;
    if ((!existing.meas || faultStale) && canMeasure && !(sent && sent.refresh)) return { state: 'send', refresh: true, trip: existing };
    return { state: 'catalogued', trip: existing, measPending: !existing.meas && !!(sent && sent.refresh) };
  }
  if (sent && sent.site === m.site.id) return { state: 'sent', sent };
  if (P.format !== 'sel851' && !snIsTrip(P, A)) return { state: 'notTrip' };
  if (ids.atMs != null && ids.atMs < snCutoffMs()) return { state: 'old' };
  const kept = (m.site.trips || []).filter(t => t.atMs != null);
  if (kept.length >= SN_KEEP_MAX && ids.atMs != null && ids.atMs < Math.min(...kept.map(t => t.atMs))) return { state: 'full' };
  return { state: 'send' };
}

// ── The run: match every loaded event, send what is new ──
async function snProcessAll() {
  if (!SN.dir || SN.perm !== 'granted' || !ALL_EVENTS.length || SN.busy) { renderSiteNotesBar(); return; }
  SN.busy = true; SN.error = null;
  renderSiteNotesBar();
  try {
    const doc = await snLoadDoc();
    SN.results = ALL_EVENTS.map(evt => {
      const ids = snEventIds(evt.parsed);
      const match = snMatchSite(doc, ids);
      return { ids, match, decision: snDecide(evt, match) };
    });
    await snSendPending();
    // Keep the file itself too (the newest 3 opened here, per site), apart from the trip.
    try { await snStoreAnalyzed(); }
    catch (e) { console.warn('Site Notes link: could not store the event file', e); }
  } catch (e) {
    console.error('Site Notes link', e);
    SN.error = 'Could not read Site Notes: ' + (e && e.message);
  } finally {
    SN.busy = false;
    renderSiteNotesBar();
  }
}

async function snSendPending() {
  const items = [];
  const doneSources = new Set();
  const sentNow = [];
  for (let i = 0; i < ALL_EVENTS.length; i++) {
    const r = SN.results[i];
    if (!r || r.decision.state !== 'send') continue;
    const evt = ALL_EVENTS[i];
    const src = evt.source;
    // One .evzip can hold several events; send the file once.
    if (src && src.group) {
      if (doneSources.has(src.group)) { sentNow.push(i); continue; }
      doneSources.add(src.group);
    }
    const it = await snInboxItem(evt, r.match.site);
    if (!it) { r.decision = { state: 'nosource' }; continue; }
    items.push(it);
    sentNow.push(i);
  }
  // A SER loaded with the event gives the relay's clock (header time vs when the .txt was
  // saved). Send it as a clock-only item: Site Notes keeps it as the site's relay clock
  // reading, the same as one read by Get-RelayCevs, and shows trips on our clock beside it.
  const clockKeys = [];
  for (let i = 0; i < ALL_EVENTS.length; i++) {
    const r = SN.results[i], evt = ALL_EVENTS[i];
    const R = evt.analysis && evt.analysis.ser;
    if (!r || !r.match || !r.match.site || r.match.confirm || !R || !R.clock) continue;
    const key = 'clock:' + r.match.site.id + ':' + R.clock.checked;
    if (SN.sent[key] || clockKeys.some(k => k.key === key)) { evt.analysis.serClockSent = true; continue; }
    items.push({ siteId: r.match.site.id, siteName: r.match.site.name, from: 'Analyzer', added: new Date().toISOString(),
                 clockOnly: true, clockReads: R.clock.reads, clockDate: R.clock.date, clockChecked: R.clock.checked,
                 entry: 'SER ' + R.fileName, clockSource: 'from the SER export header (' + R.fileName + '), saved ' + new Date(R.clock.checked).toLocaleString() });
    clockKeys.push({ key, evt, site: r.match.site.id });
  }
  if (!items.length) return;
  const name = await snWriteInbox(items);
  for (const c of clockKeys) { SN.sent[c.key] = { t: new Date().toISOString(), site: c.site, file: name }; c.evt.analysis.serClockSent = true; }
  const t = new Date().toISOString();
  for (const i of sentNow) {
    const r = SN.results[i];
    SN.sent[snTripKey(r.ids)] = { t, site: r.match.site.id, file: name, refresh: !!r.decision.refresh };
    r.decision = { state: 'sent', sent: SN.sent[snTripKey(r.ids)], justNow: true, refresh: r.decision.refresh };
  }
  // Keep the log small: anything older than Site Notes keeps can go.
  const cut = Date.now() - (SN_KEEP_MONTHS + 1) * 31 * 864e5;
  for (const [k, v] of Object.entries(SN.sent)) if (Date.parse(v.t) < cut) delete SN.sent[k];
  await snSet('sent', SN.sent);
}

// One inbox item in the fetcher's format: the event file itself, read again by Site Notes.
async function snInboxItem(evt, site) {
  const P = evt.parsed;
  const base = { siteId: site.id, siteName: site.name, from: 'Analyzer', added: new Date().toISOString() };
  const src = evt.source;
  if (P.format === 'sel851') {
    let bytes = null, name = evt.fileName;
    if (src && src.kind === 'evzip') { bytes = src.bytes; name = src.name; }
    else if (src && src.kind === 'files') {
      const files = await Promise.all(src.files.map(async f => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })));
      bytes = snStoredZip(files);
      name = src.name.replace(/\.cfg$/i, '') + '.evzip';
    }
    if (!bytes) return null;
    return Object.assign(base, { kind: 'evzip', fileName: name, gz: await snGzipB64(bytes) });
  }
  const text = (src && src.text) || P.raw;
  if (!text) return null;
  return Object.assign(base, { fileName: evt.fileName, text });
}

// ── Stored event files: Site Notes/Events ──
// Site Notes keeps the newest event files of each site on disk, as they came:
// the 3 newest from Fiix (the Fiix CEV Fetcher saves those) and the 3 newest
// opened here. Same folder and index.json as the fetcher writes:
//   Site Notes/Events/<site> [<id>]/<date> <file name>
//   Site Notes/Events/index.json  { sites: { <id>: { folder, files: [...] } } }
// A file opened here is source "analyzer". Only analyzer files are removed
// here, and only the ones this code saved, so the Fiix set is never touched.
const SN_EVENTS_KEEP = 3;
const SN_EVENTS_TYPE = 'site-notes-event-files';
const snSafeName = s => String(s || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ')
  .trim().replace(/[. ]+$/, '').slice(0, 80);

// The event file's bytes: {name, kind, bytes} or null.
async function snEventFile(evt) {
  const P = evt.parsed, src = evt.source;
  if (P.format === 'sel851') {
    if (src && src.kind === 'evzip') return { name: src.name, kind: 'evzip', bytes: src.bytes };
    if (src && src.kind === 'files') {
      const files = await Promise.all(src.files.map(async f => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })));
      return { name: src.name.replace(/\.cfg$/i, '') + '.evzip', kind: 'evzip', bytes: snStoredZip(files) };
    }
    return null;
  }
  const text = (src && src.text) || P.raw;
  if (!text) return null;
  // CEVs are ASCII; a char above 255 means the text was decoded as UTF-8.
  let bytes;
  if (/[^\x00-\xff]/.test(text)) bytes = new TextEncoder().encode(text);
  else { bytes = new Uint8Array(text.length); for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i); }
  return { name: evt.fileName || 'event.cev', kind: 'cev', bytes };
}

async function snStoreAnalyzed() {
  const want = new Map();   // siteId -> [{evt, ids}]
  const groups = new Set();
  for (let i = 0; i < ALL_EVENTS.length; i++) {
    const r = SN.results[i], evt = ALL_EVENTS[i];
    if (!r || !r.match || !r.match.site || r.match.confirm || evt.parsed.format === 'form6') continue;
    const src = evt.source;
    // opened from Site Notes: that file is stored already
    if (typeof SN_OPENED_NAMES !== 'undefined' && (SN_OPENED_NAMES.has(evt.fileName) || (src && SN_OPENED_NAMES.has(src.name)))) continue;
    if (src && src.group) { if (groups.has(src.group)) continue; groups.add(src.group); }   // one file per .evzip
    if (!r.ids.at) continue;
    const k = r.match.site.id;
    if (!want.has(k)) want.set(k, []);
    want.get(k).push({ evt, ids: r.ids, site: r.match.site });
  }
  if (!want.size) return;
  const dir = await SN.dir.getDirectoryHandle('Events', { create: true });
  const read = async () => {
    try {
      const j = JSON.parse(await (await (await dir.getFileHandle('index.json')).getFile()).text());
      if (j && j.type === SN_EVENTS_TYPE && j.sites && typeof j.sites === 'object') return j;
    } catch (e) { /* none yet */ }
    return { type: SN_EVENTS_TYPE, version: 1, sites: {} };
  };
  // Write the files first, then read index.json again just before writing it,
  // so a fetcher run that wrote it meanwhile is not lost.
  const plan = new Map();
  const idx0 = await read();
  for (const [siteId, list] of want) {
    const ent0 = idx0.sites[siteId] || {};
    const folder = ent0.folder || `${snSafeName(list[0].site.name) || 'Site'} [${siteId}]`;
    const have = (ent0.files || []).filter(f => f.source === 'analyzer');
    const recs = [];
    let fdir = null;
    for (const { evt, ids } of list) {
      const key = `${snNorm(ids.tid)}|${ids.at}`;
      if (have.some(f => f.key === key)) continue;
      // Only worth writing when it would be among the newest analyzer files.
      const newer = have.concat(recs).filter(f => (f.at || '') > ids.at).length;
      if (newer >= SN_EVENTS_KEEP) continue;
      const f = await snEventFile(evt);
      if (!f) continue;
      fdir = fdir || await dir.getDirectoryHandle(folder, { create: true });
      const base = `${ids.at.slice(0, 10)} ${snSafeName(f.name) || 'event.' + f.kind}`;
      const taken = new Set((ent0.files || []).concat(recs).map(x => String(x.saved).toLowerCase()));
      let saved = base, n = 2;
      while (taken.has(saved.toLowerCase())) {
        const dot = base.lastIndexOf('.');
        saved = dot > 0 ? `${base.slice(0, dot)} (${n})${base.slice(dot)}` : `${base} (${n})`; n++;
      }
      const fh = await fdir.getFileHandle(saved, { create: true });
      const w = await fh.createWritable();
      await w.write(f.bytes); await w.close();
      const info = evt.parsed.eventInfo || {};
      recs.push({ source: 'analyzer', key, name: f.name, saved, size: f.bytes.byteLength, kind: f.kind,
        at: ids.at, event: info.eventType || null, ref: info.refNum != null && info.refNum !== '' ? Number(info.refNum) || null : null,
        settings: !!evt.parsed.settingsText, tid: ids.tid || null, savedAt: new Date().toISOString() });
    }
    if (recs.length) plan.set(siteId, { folder, name: list[0].site.name, recs });
  }
  if (!plan.size) return;
  const idx = await read();
  for (const [siteId, p] of plan) {
    const ent = idx.sites[siteId] || (idx.sites[siteId] = { files: [], bad: [] });
    ent.folder = ent.folder || p.folder; ent.name = p.name; ent.files = ent.files || [];
    const fdir = await dir.getDirectoryHandle(ent.folder, { create: true });
    const others = ent.files.filter(f => f.source !== 'analyzer');
    let mine = ent.files.filter(f => f.source === 'analyzer');
    for (const r of p.recs) if (!mine.some(f => f.key === r.key)) mine.push(r);
    mine.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    for (const f of mine.slice(SN_EVENTS_KEEP)) { try { await fdir.removeEntry(f.saved); } catch (e) { /* gone */ } }
    ent.files = others.concat(mine.slice(0, SN_EVENTS_KEEP));
  }
  idx.keep = SN_EVENTS_KEEP; idx.updated = new Date().toISOString();
  const fh = await dir.getFileHandle('index.json', { create: true });
  const w = await fh.createWritable();
  await w.write(JSON.stringify(idx, null, 1)); await w.close();
}

async function snWriteInbox(items) {
  const imports = await SN.dir.getDirectoryHandle('Imports', { create: true });
  const d = new Date(), p = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const name = `cev-inbox-analyzer-${stamp}-${Math.random().toString(36).slice(2, 6)}.json`;
  const doc = { type: SN_INBOX_TYPE, source: 'Event Analyzer', created: d.toISOString(), items };
  const fh = await imports.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(JSON.stringify(doc));
  await w.close();
  return name;
}

async function snGzipB64(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  const buf = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

// A ZIP with no compression, for an SEL-851 event that was loaded as loose .cfg/.dat/.hdr files.
// Site Notes reads SEL-851 events only as .evzip, so the three files are packed into one.
let SN_CRC_TABLE = null;
function snCrc32(b) {
  if (!SN_CRC_TABLE) {
    SN_CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      SN_CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xFFFFFFFF;
  for (let i = 0; i < b.length; i++) c = SN_CRC_TABLE[(c ^ b[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function snStoredZip(files) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), data = f.bytes, crc = snCrc32(data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true);
    lh.setUint16(26, name.length, true);
    parts.push(new Uint8Array(lh.buffer), name, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
    ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true);
    ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((a, b) => a + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
  let o = 0;
  for (const a of all) { out.set(a, o); o += a.length; }
  return out;
}

// ── Choosing the site by hand ──
async function snUsePickedSite(siteId) {
  const r = SN.results[CURRENT_IDX];
  if (!r || !siteId) return;
  // Every loaded event from the same relay goes to the same site.
  SN.picks[snRelayKey(r.ids)] = siteId;
  await snSet('picks', SN.picks);
  await snProcessAll();
}
function snPickFromInput() {
  const inp = document.getElementById('snSiteInput');
  if (!inp || !SN.doc) return;
  const name = inp.value.trim();
  const s = SN.doc.sites.find(x => x.name === name) || SN.doc.sites.find(x => x.name.toLowerCase() === name.toLowerCase());
  if (!s) { inp.setCustomValidity('Pick a site from the list.'); inp.reportValidity(); return; }
  snUsePickedSite(s.id);
}
async function snResend() {
  const r = SN.results[CURRENT_IDX];
  if (!r) return;
  delete SN.sent[snTripKey(r.ids)];
  await snSet('sent', SN.sent);
  await snProcessAll();
}

// ── The bar under the banner ──
function snTripsFor(site) {
  const cut = snCutoffMs();
  return (site.trips || []).filter(t => t.atMs == null || t.atMs >= cut).sort((a, b) => (b.atMs || 0) - (a.atMs || 0));
}
function snCauseGroup(t) {
  const txt = String((t.cause && t.cause.text) || 'Unknown').replace(/\s*\((?:via |Phase |Three-Phase|[A-C]{1,3}\b)[^)]*\)\s*$/, '').trim();
  return txt || 'Unknown';
}

function renderSiteNotesBar() {
  const bar = document.getElementById('siteNotesBar');
  if (!bar) return;
  const btn = (label, fn, cls = '') => `<button class="btn btn-small ${cls}" onclick="${fn}">${label}</button>`;
  let html = '';
  if (!SN.supported) {
    html = `<span class="sn-muted">📒 Site Notes trip history needs Edge or Chrome.</span>`;
  } else if (!SN.dir) {
    html = `<span>📒 <b>Site Notes</b>: see this site's past trips, and record new trips automatically.</span>
      ${btn('Connect the Site Notes folder', 'snConnect()', 'btn-accent')}
      <span class="sn-muted">One time: pick the "Site Notes" folder in your OneDrive.</span>`;
  } else if (SN.perm !== 'granted') {
    html = `<span>📒 <b>Site Notes</b> is connected. The browser needs you to allow it again.</span>
      ${btn('Allow Site Notes', 'snReconnect()', 'btn-accent')}
      <span class="sn-muted">Choose "Allow on every visit" to skip this next time.</span>`;
  } else if (SN.busy) {
    html = `<span>📒 Reading Site Notes…</span>`;
  } else if (SN.error) {
    html = `<span class="sn-error">📒 ${snEsc(SN.error)}</span>${btn('Try again', 'snProcessAll()')}${btn('Pick the folder again', 'snConnect()')}`;
  } else {
    html = snBarForEvent();
  }
  if (SN.error && SN.supported && !SN.dir) html += `<div class="sn-error">${snEsc(SN.error)}</div>`;
  bar.innerHTML = html;
  bar.style.display = 'flex';
  // the trend beside the measured value reads the same match
  if (typeof renderMeasTrend === 'function') renderMeasTrend();
}

function snBarForEvent() {
  const r = SN.results[CURRENT_IDX];
  if (!r) return `<span>📒 Site Notes is connected.</span>`;
  const d = r.decision, m = r.match;
  const parts = [];
  if (m.site) {
    const list = snTripsFor(m.site);
    const last = list[0];
    parts.push(`<span>📒 <b>${snEsc(m.site.name)}</b>${m.how === 'picked' ? ' <span class="sn-muted">(chosen by hand)</span>' : ''}</span>`);
    parts.push(`<span class="sn-muted">${list.length ? `${list.length} trip${list.length === 1 ? '' : 's'} in ${SN_KEEP_MONTHS} months · last ${snEsc(String(last.at || '').slice(0, 10))}: ${snEsc(snCauseGroup(last))}` : `No trips recorded in ${SN_KEEP_MONTHS} months`}</span>`);
    if (list.length) parts.push(`<button class="btn btn-small btn-accent" onclick="openSiteTrips()">Past trips (${list.length})</button>`);
  }
  const status = {
    catalogued: d.measPending
      ? '✓ This event is in the site\'s trip history. Its measured values were sent and are added the next time Site Notes is open.'
      : '✓ This event is in the site\'s trip history.',
    sent: d.justNow
      ? (d.refresh ? '↻ Sent to Site Notes again, to add its measured values and fault summary.' : '➜ New trip: sent to Site Notes. It is recorded the next time Site Notes is open.')
      : `➜ Sent to Site Notes ${snEsc(String((d.sent && d.sent.t) || '').slice(0, 10))}; not recorded yet. It is recorded the next time Site Notes is open.`,
    notTrip: 'Not a trip (event report only). Nothing to record.',
    old: `Not sent: older than the ${SN_KEEP_MONTHS} months Site Notes keeps.`,
    full: `Not sent: older than the ${SN_KEEP_MAX} newest trips Site Notes keeps for this site.`,
    unsupported: 'Eaton Form 6 events are not recorded in Site Notes.',
    nosource: 'Not sent: the event file is not available to send. Load the .CEV or .evzip again.',
  }[d.state];
  if (status) parts.push(`<span class="sn-status sn-${d.state}">${status}</span>`);
  if (d.state === 'sent' && !d.justNow) parts.push(`<button class="btn btn-small" onclick="snResend()" title="Write the inbox file again, for example when it was deleted before Site Notes read it">Send again</button>`);

  if (d.state === 'confirm') {
    parts.push(`<span class="sn-status">Matched by TID ${snEsc(r.ids.tid)} only (the RID is different). Is this event from ${snEsc(m.site.name)}?</span>`);
    parts.push(`<button class="btn btn-small btn-accent" onclick="snUsePickedSite('${snEsc(m.site.id)}')">Yes, record it there</button>`);
  }
  if (d.state === 'ambiguous' || d.state === 'nomatch' || d.state === 'confirm') {
    const cands = (m.candidates || []).map(s => s.name);
    const relay = [r.ids.tid && `TID ${r.ids.tid}`, r.ids.rid && `RID ${r.ids.rid}`].filter(Boolean).join(', ');
    if (d.state !== 'confirm') {
      parts.push(`<span>📒 ${d.state === 'ambiguous'
        ? `${cands.length} sites have this relay (${snEsc(relay)}). Which one is it?`
        : `No site in Site Notes has this relay${relay ? ` (${snEsc(relay)})` : ''}. Which site is it?`}</span>`);
    }
    const opts = [...cands, ...SN.doc.sites.map(s => s.name).filter(n => !cands.includes(n)).sort()];
    parts.push(`<input id="snSiteInput" class="sn-input" list="snSiteList" placeholder="Type a site name…"
        onkeydown="if(event.key==='Enter') snPickFromInput()" oninput="this.setCustomValidity('')">
      <datalist id="snSiteList">${opts.map(n => `<option value="${snEsc(n)}">`).join('')}</datalist>
      <button class="btn btn-small" onclick="snPickFromInput()">Use this site</button>`);
  } else if (m.site && m.how !== 'trip') {
    parts.push(`<button class="btn btn-small btn-link" onclick="snChangeSite()" title="Use when the event was matched to the wrong site">Wrong site?</button>`);
  }
  return parts.join('');
}

function snChangeSite() {
  const r = SN.results[CURRENT_IDX];
  if (!r) return;
  r.decision = { state: 'nomatch' };
  r.match = { site: null, candidates: [] };
  const bar = document.getElementById('siteNotesBar');
  bar.innerHTML = snBarForEvent();
  const inp = document.getElementById('snSiteInput');
  if (inp) inp.focus();
}

// ── Past trips ──
function snEnsureModal() {
  let el = document.getElementById('siteTripsModal');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'siteTripsModal';
  el.className = 'help-overlay';
  el.style.display = 'none';
  el.onclick = e => { if (e.target === el) closeSiteTrips(); };
  el.innerHTML = `<div class="help-modal" style="width:min(97vw,1300px);max-width:none;">
    <div class="help-modal-header"><span id="siteTripsTitle">Past trips</span><button class="btn" onclick="closeSiteTrips()">Close</button></div>
    <div class="help-modal-body" id="siteTripsBody"></div></div>`;
  document.body.appendChild(el);
  return el;
}
function closeSiteTrips() {
  const el = document.getElementById('siteTripsModal');
  if (el) el.style.display = 'none';
}

// A stand-in for the event Site Notes saved for the site, so bit tooltips and the logic tree
// can read the relay's own settings. Same idea as tripStubParsed in Site Notes.
function snStubParsed(site, t) {
  const r = site.relay;
  const stub = { format: t && t.format, device: t && t.device, settings: {}, digitalLabels: [], digitalTransitions: [],
    initialDigitalState: [], analogData: [], analogChannels: [], analogColIndex: {}, svSettings: [],
    eventInfo: { freq: 60 }, raw: '' };
  if (r && (!t || !t.tid || !r.tid || snNorm(t.tid) === snNorm(r.tid))) {
    Object.assign(stub, r, { analogData: [], raw: r.settingsText || '', eventInfo: Object.assign({ freq: 60 }, r.eventInfo || {}) });
  }
  return stub;
}

// The fingerprint Site Notes keeps of the settings at each trip (settingsSig there; keep in step).
function snSettingsSig(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  let h1 = 0x811c9dc5, h2 = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = (h2 * 31 + c) >>> 0;
  }
  return h1.toString(36) + h2.toString(36) + s.length.toString(36);
}

// What normal is at the site, to colour measured values (tripMeasTone). Same as siteMeasRef in
// Site Notes: nominal phase-to-neutral voltage from VNOM × PTR, rated current from the site's AC
// rating at that voltage, and the relay's frequency.
function snSiteMeasRef(site) {
  const r = site.relay, st = (r && r.settings) || {}, auto = site.auto || {};
  const vnom = Number(st.VNOM), ptr = Number(st.PTRY) || Number(st.PTRZ);
  let vNomKv = null;
  if (vnom && ptr) vNomKv = (vnom * ptr) / (r.vnomIsPhaseToPhase === true ? Math.sqrt(3) : 1) / 1000;
  const kw = Number(auto.inverter_ac_kw) || (Number(auto.mw_ac) ? Number(auto.mw_ac) * 1000 : 0);
  return { vNomKv, iRated: vNomKv && kw ? kw / (3 * vNomKv) : null, fNom: Number(r && r.eventInfo && r.eventInfo.freq) || 60 };
}

// The line under a trip's heading: the element that tripped, its value at the trip, its extreme
// in the record, and the pickup. Same as the trip cards in Site Notes.
function snMeasLineHTML(om) {
  if (!om) return '';
  const mult = v => v != null && isFinite(v) ? ` <small>(${Number(v).toFixed(2)}×)</small>` : '';
  return `<div class="sn-meas-line">
    <span class="tml-q"><b>${snEsc(om.element)}</b> ${snEsc(mpQtyName(om.quantity))}</span>
    <span class="tml-v"><label>At the trip</label><b>${mpFmt(om.trip)}</b> ${snEsc(om.unit)}${mult(om.multTrip)}</span>
    <span class="tml-v"><label>${om.kind === 'min' ? 'Lowest' : 'Highest'}</label><b>${mpFmt(om.peak)}</b> ${snEsc(om.unit)}${mult(om.multPeak)}</span>
    <span class="tml-v tml-pk"><label>Pickup</label>${mpFmt(om.pickup)} ${snEsc(om.unit)}</span></div>`;
}

// The trip logic, left to right. The chain starts at the tripping element when the chain itself
// only names SVs (the 27P2 behind SV09 is in the logic tree, not in the chain).
function snChainHTML(site, t) {
  const om = t.meas && t.meas.op;
  const seen = new Set();
  let steps = (t.chain || []).filter(c => { if (seen.has(c.label)) return false; seen.add(c.label); return true; });
  if (!steps.length) return '';
  if (om && !steps.some(c => String(c.label).replace(/[PT]$/, '') === om.element || c.label === om.bit))
    steps = [{ label: om.bit || om.element, desc: 'The protection element that started it' }].concat(steps);
  const P = snStubParsed(site, t);
  const r851 = t.format === 'sel851' && site.relay && site.relay.format === 'sel851' ? site.relay : null;
  const n851 = c => { const o = r851 && r851.nameMap && r851.nameMap[c.label]; return o && o.length ? ` (SEL-851: ${o.join(', ')})` : ''; };
  return `<div class="sn-chain">${steps.map((c, i) =>
    `<span class="sn-step${i === steps.length - 1 ? ' last' : ''}" title="${snEsc((c.desc || '') + n851(c))}">${typeof tt === 'function' ? tt(c.label, P) : snEsc(c.label)}${c.delay ? `<small> ${snEsc(c.delay)} cyc</small>` : ''}</span>`).join('<span class="sn-arrow">→</span>')}</div>`;
}

// The event analyzer's own SEL-851 check, as Site Notes keeps it with the trip.
function snCheckHTML(ck) {
  if (!ck || !ck.headline) return '';
  const order = { error: 0, check: 1, info: 2, ok: 3 };
  const items = (ck.findings || []).slice().sort((a, b) => (order[a.level] ?? 9) - (order[b.level] ?? 9))
    .map(f => `<li><b>${snEsc(f.title)}.</b> ${snEsc(f.detail || '')}</li>`).join('');
  return `<div class="sn-check ${ck.level === 'error' ? 'error' : ck.level === 'check' ? 'check' : ''}">
    <b>${snEsc(ck.headline)}</b>${ck.detail ? `<div class="sn-muted">${snEsc(ck.detail)}</div>` : ''}${items ? `<ul>${items}</ul>` : ''}</div>`;
}

// For each element with two or more measured trips, the same small charts as the Trip history
// card in Site Notes. A dot opens that trip below.
function snHistoryChartsHTML(list, ids) {
  if (typeof mpChartHTML !== 'function') return '';
  const byEl = new Map();
  for (const t of list) {
    const o = t.meas && t.meas.op;
    if (!o) continue;
    if (!byEl.has(o.element)) byEl.set(o.element, []);
    byEl.get(o.element).push(t);
  }
  let html = '', charted = false;
  for (const [name, ts] of [...byEl].sort((a, b) => b[1].length - a[1].length)) {
    if (ts.length < 2) continue;
    const latest = ts[0], op = latest.meas.op;
    const trips = ts.slice().reverse().map(t => ({ at: t.at, ms: t.atMs, m: t.meas, cause: t.cause && t.cause.text, cur: snSameTrip(t, ids) }));
    const charts = mpCharts(op).map(c => mpChartHTML(c, trips, { W: 230, H: 60 }, false)).filter(Boolean).join('');
    if (!charts) continue;
    charted = true;
    html += `<div class="sn-th-group"><div class="sn-th-head"><b>${snEsc(name)}</b> <span>${snEsc(mpQtyName(op.quantity))}</span>
      <span class="sn-th-n">${ts.length} trips · last ${snEsc(String(latest.at || '').slice(0, 10))}</span></div>
      <div class="mp-charts">${charts}</div></div>`;
  }
  return charted ? html + mpLegendHTML(null, true, list.some(t => snSameTrip(t, ids))) : '';
}

// focusAt: the relay stamp of one trip to open and scroll to (a dot clicked in the charts).
// Without it the event open now is open, or else the newest trip.
function openSiteTrips(focusAt) {
  const r = SN.results[CURRENT_IDX];
  if (!r || !r.match.site) return;
  const site = r.match.site;
  const list = snTripsFor(site);
  const modal = snEnsureModal();
  document.getElementById('siteTripsTitle').textContent = `${site.name} — trips`;

  let html = `<p class="sn-muted" style="margin-top:0">Trips recorded in Site Notes in the last ${SN_KEEP_MONTHS} months, newest first.
    A site keeps at most ${SN_KEEP_MAX}. Times are as the relay stamped them. The event open now is marked.</p>`;

  // how often each cause happened
  const groups = new Map();
  for (const t of list) { const g = snCauseGroup(t); groups.set(g, (groups.get(g) || 0) + 1); }
  const curCause = ANALYSIS && ANALYSIS.tripCause && ANALYSIS.tripCause.causeText;
  html += `<div class="sn-chips">${[...groups].sort((a, b) => b[1] - a[1]).map(([g, n]) =>
    `<span class="sn-chip${curCause && snCauseGroup({ cause: { text: curCause } }) === g ? ' same' : ''}">${snEsc(g)} × ${n}</span>`).join('')}</div>`;

  html += `<div id="snTripCharts">${snHistoryChartsHTML(list, r.ids)}</div>`;

  const ref = snSiteMeasRef(site);
  // The event open now, measured the same way, for side-by-side reading.
  const curMeas = typeof tripMeasurements === 'function' ? tripMeasurements(PARSED, ANALYSIS) : null;
  if (curMeas && r.decision.state !== 'catalogued') {
    html += `<details class="sn-trip current" data-at="${snEsc(r.ids.at || '')}"><summary><span class="sn-when">${snEsc(r.ids.at)}</span>
      <span class="sn-what"><b>This event:</b> ${snEsc(curCause || PARSED.eventInfo.eventType || 'Event')}</span>
      <span class="sn-ev">Not in Site Notes yet</span>
      ${curMeas.op ? `<div class="sn-glance">${snMeasLineHTML(curMeas.op)}</div>` : ''}</summary>
      <div class="sn-inner"><h4>Measured values</h4><div class="sn-meas">${tripMeasHTML(curMeas, snEsc, ref)}</div></div></details>`;
  }

  const relaySet = site.relay ? snSettingsSig(site.relay.settingsText) : '';
  for (const t of list) {
    const isCur = snSameTrip(t, r.ids);
    const src = t.src || {};
    const rows = [
      ['Relay stamp', t.at],
      ['Cause detail', t.cause && t.cause.detail, true],
      ['Trip equation', t.cause && t.cause.equation ? t.cause.equation + (t.cause.equationText ? ' := ' + t.cause.equationText : '') : null, true],
      ['Immediate cause', t.cause && t.cause.immediate],
      ['Event', t.ev], ['Targets', t.targets], ['Shot', t.shot],
      ['Relay', [t.tid, t.rid].filter(Boolean).join(' / ')], ['File', t.file],
    ].filter(([, v]) => v != null && v !== '');
    let srcHtml = '';
    if (src.workOrder || src.workOrderId) {
      const label = `WO ${snEsc(src.workOrder || src.workOrderId)}${src.workOrderCreated ? ` (${snEsc(src.workOrderCreated)})` : ''}`;
      srcHtml = src.workOrderId ? `<a href="${SN_FIIX_WO_URL}${encodeURIComponent(src.workOrderId)}" target="_blank" rel="noopener">${label}</a>` : label;
    } else if (src.from === 'Analyzer') srcHtml = `Sent from the Event Analyzer ${snEsc(String(src.added || '').slice(0, 10))}`;
    else if (src.from === 'Relay') srcHtml = `Pulled from the relay${src.entry ? ` (${snEsc(src.entry)})` : ''}`;
    else if (src.from === 'Drop') srcHtml = `Dropped on the site ${snEsc(String(src.added || '').slice(0, 10))}`;
    const meas = t.meas && t.meas.q ? tripMeasHTML(t.meas, snEsc, ref)
      : isCur && curMeas ? `<div class="sn-muted">Measured from the event open now (not in Site Notes yet).</div>${tripMeasHTML(curMeas, snEsc, ref)}`
      : t.meas && t.meas.none ? `<div class="sn-muted">The event file has no analog data that could be measured.</div>`
      : `<div class="sn-muted">No measured values: recorded before Site Notes kept them.</div>`;
    const notes = [];
    if (t.cause && t.cause.crossEvent) notes.push('The condition was already there when this record began. It may have started in an earlier event.');
    if (t.borrowedSettings) notes.push('This CEV has no settings section. The cause was traced with the settings saved for this site.');
    if (t.noSettings) notes.push('This CEV has no settings section and the site has no saved settings, so the cause could not be traced.');
    if (t.settingsSig && relaySet && t.settingsSig !== relaySet) notes.push('The relay settings at this trip are different from the settings saved for this site. The trip logic above is from the settings at the trip.');
    if (t.perPhase && !t.perPhase.causeIsPhaseElement) notes.push(`This trip came through ${snEsc(t.perPhase.equation)}. The phase letter comes from where the settings put the logic, not from a faulted phase.`);
    const ev = [t.ev, t.targets && t.targets !== t.ev ? 'targets ' + t.targets : null,
      t.tid && site.relay && site.relay.tid && snNorm(t.tid) !== snNorm(site.relay.tid) ? 'TID ' + t.tid : null].filter(Boolean).join(' · ');
    // Shown before the card is opened: the trip logic and the measured value of the element that tripped.
    const glance = snChainHTML(site, t) + snMeasLineHTML(t.meas && t.meas.op);
    html += `<details class="sn-trip${isCur ? ' current' : ''}" data-at="${snEsc(t.at || '')}">
      <summary><span class="sn-when">${snEsc(t.at || 'date not known')}</span>
        <span class="sn-what">${isCur ? '<b>This event:</b> ' : ''}${snEsc((t.cause && t.cause.text) || 'Trip')}</span>
        <span class="sn-ev">${snEsc(ev)}</span>
        ${glance ? `<div class="sn-glance">${glance}</div>` : ''}</summary>
      <div class="sn-inner">
        <div class="sn-grid">${rows.map(([k, v, wide]) => `<div${wide ? ' class="wide"' : ''}><label>${snEsc(k)}</label><div${k === 'Cause detail' ? '' : ' class="mono"'}>${snEsc(v)}</div></div>`).join('')}
          ${srcHtml ? `<div><label>${src.workOrder || src.workOrderId ? 'Fiix work order' : 'Source'}</label><div>${srcHtml}</div></div>` : ''}</div>
        <h4>Measured values</h4><div class="sn-meas">${meas}</div>
        ${notes.map(n => `<p class="sn-muted">${n}</p>`).join('')}
        ${t.check ? `<h4>Event analyzer check (SEL-851)</h4>${snCheckHTML(t.check)}` : ''}
      </div></details>`;
  }
  const body = document.getElementById('siteTripsBody');
  body.innerHTML = html;
  // a dot in the charts opens that trip
  const charts = document.getElementById('snTripCharts');
  if (charts) charts.onclick = e => { const d = e.target.closest('circle[data-at]'); if (d) snFocusTrip(d.dataset.at); };
  modal.style.display = 'flex';
  const cards = [...body.querySelectorAll('details.sn-trip')];
  const want = focusAt && cards.find(c => c.dataset.at === focusAt);
  if (want) snFocusTrip(focusAt);
  else { const first = cards.find(c => c.classList.contains('current')) || cards[0]; if (first) first.open = true; }
}
function snFocusTrip(at) {
  const card = [...document.querySelectorAll('#siteTripsBody details.sn-trip')].find(c => c.dataset.at === at);
  if (!card) return;
  card.open = true;
  card.classList.add('focus');
  card.scrollIntoView({ block: 'start', behavior: 'smooth' });
  setTimeout(() => card.classList.remove('focus'), 1800);
}

// ── Hooks called by the rest of the page ──
// After a load: ask for access while the drop or click that loaded the files may still count as
// a user action (it often does not, and then the bar shows an "Allow" button instead).
async function siteNotesOnEventsLoaded() {
  SN.results = [];
  await SN.ready;
  if (SN.dir && SN.perm !== 'granted') {
    try {
      SN.perm = await SN.dir.queryPermission({ mode: 'readwrite' });
      if (SN.perm !== 'granted') SN.perm = await SN.dir.requestPermission({ mode: 'readwrite' });
    } catch (e) { SN.perm = 'prompt'; }
  }
  await snProcessAll();
}

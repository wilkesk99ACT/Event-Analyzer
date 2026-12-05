// ══════════════════════════════════════════════════════════════════════
// QUICKSET FACEPLATE SCREENSHOT READER
// ══════════════════════════════════════════════════════════════════════
// Reads a screenshot of QuickSet's HMI "Device Overview" page (the DG Hotkeys Ctrl+Alt+F
// capture, "<Site>_<model>_<MMDDYY>_<HHMM>_faceplate.png") into present conditions:
//   * Contact I/O and User-Defined Target boxes: label (a relay word bit) and on/off
//   * Front-panel LEDs: label and colour
//   * Metering: currents, voltages, frequency, power
// Those feed the close-readiness check ("would a close work now") in place of the last sample
// of a trip record, which still carries the trip conditions.
//
// No OCR library: QuickSet draws its text with the same few Windows fonts every time, so each
// character is matched against a library of glyphs taken from real captures (faceplate-glyphs.js,
// built from the 49 captures in OneDrive\screenshots, 12/05). A character the library has not
// seen reads as "?", and a value with a "?" in it is not used.

const FP_BOX_H = 14;            // contact box height at 100 % display scale
const FP_WIN_ABOVE = 12;        // glyph window: rows above the baseline (incl. baseline row)
const FP_WIN_BELOW = 3;         // ... and below it (descenders)
const FP_INK_ON = 0.3;          // ink level that counts as part of a character
const FP_INK_SPLIT = 0.5;       // ... and that separates characters left to right

// ── Image access ──
async function fpImageData(blob) {
  const bm = await createImageBitmap(blob);
  const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(bm.width, bm.height) : Object.assign(document.createElement('canvas'), { width: bm.width, height: bm.height });
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(bm, 0, 0);
  return x.getImageData(0, 0, bm.width, bm.height);
}
function fpRGB(im, x, y) { const i = (y * im.width + x) * 4; return [im.data[i], im.data[i + 1], im.data[i + 2]]; }
function fpIs(im, x, y, r, g, b) { const i = (y * im.width + x) * 4; return im.data[i] === r && im.data[i + 1] === g && im.data[i + 2] === b; }
function fpLum(im, x, y) { const i = (y * im.width + x) * 4; return 0.299 * im.data[i] + 0.587 * im.data[i + 1] + 0.114 * im.data[i + 2]; }

// "Banner_sel751_120526_0713_faceplate.png" → site, model, capture time (local clock).
function fpParseFileName(name) {
  const base = String(name || '').replace(/\.[a-z]+$/i, '');
  const m = /^(.*?)_(sel[\w-]*?)?_?(\d{6})_(\d{4})_faceplate$/i.exec(base);
  if (!m) return { site: base.replace(/_?faceplate$/i, '').replace(/_/g, ' ').trim(), model: null, capturedAt: null };
  const [mo, d, y] = [m[3].slice(0, 2), m[3].slice(2, 4), m[3].slice(4, 6)].map(Number);
  const [hh, mm] = [m[4].slice(0, 2), m[4].slice(2, 4)].map(Number);
  const t = new Date(2000 + y, mo - 1, d, hh, mm);
  return { site: m[1].replace(/_/g, ' ').trim(), model: m[2] ? m[2].toUpperCase().replace(/^SEL-?/, 'SEL-') : null, capturedAt: isNaN(t) ? null : t };
}

// ── Contact / target boxes ──
// QuickSet draws each as a sunken box about 22 × 14 px: dark top/left edge, grey and dark
// bottom/right edge, filled red when the bit is on and white when off. Found by shape, not exact
// colour, so captures resized by display scaling (soft edges) still read.
function fpFindBoxes(im) {
  const W = im.width, H = im.height, out = [];
  // Grey/black only: a red fill is dark by luminance but not an edge.
  const dark = (x, y) => { if (x < 0 || x >= W) return false; const i = (y * W + x) * 4; return im.data[i] < 135 && im.data[i + 1] < 135 && im.data[i + 2] < 135; };
  const used = new Set();
  for (let y = 1; y < H - 12; y++) {
    let x = 0;
    while (x < W) {
      if (!dark(x, y)) { x++; continue; }
      let x1 = x; while (x1 + 1 < W && dark(x1 + 1, y)) x1++;
      const len = x1 - x + 1;
      if (len >= 17 && len <= 32 && !dark(x + (len >> 1), y - 1)) {
        // Bottom edge: a dark row of about the same span 10–20 rows down.
        let yb = null;
        for (let d = 10; d <= 20 && y + d < H; d++) {
          let n = 0; for (let xx = x + 2; xx <= x1 - 2; xx++) if (dark(xx, y + d)) n++;
          if (n >= len - 5) { yb = y + d; break; }
        }
        if (yb != null) {
          // Left and right edges dark the whole way down; inside not dark.
          let l = 0, r = 0, inner = 0;
          for (let yy = y; yy <= yb; yy++) {
            if (dark(x - 1, yy) || dark(x, yy) || dark(x + 1, yy)) l++;
            if (dark(x1 + 1, yy) || dark(x1, yy) || dark(x1 - 1, yy)) r++;
          }
          const cx = (x + x1) >> 1, cy = (y + yb) >> 1;
          for (let yy = y + 3; yy <= yb - 3; yy++) for (let xx = x + 4; xx <= x1 - 4; xx++) if (dark(xx, yy)) inner++;
          const h = yb - y + 1;
          const key = (x >> 2) + ',' + (y >> 2);
          if (l >= h - 2 && r >= h - 2 && inner <= 2 && !used.has(key)) {
            const fill = fpRGB(im, cx, cy + 2);
            const name = fpColorName(fill);
            out.push({ x0: x, y0: y, x1, y1: yb, fill, color: name, on: name !== 'off' });
            used.add(key);
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) used.add(((x >> 2) + dx) + ',' + ((y >> 2) + dy));
          }
        }
      }
      x = x1 + 1;
    }
  }
  // Keep the I/O and target grid: rows from the top while each is within 150 px of the last.
  // That drops the TXD/RXD lights in QuickSet's status bar.
  out.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const keep = [];
  for (const bx of out) {
    if (keep.length && bx.y0 - keep[keep.length - 1].y0 > 150) break;
    keep.push(bx);
  }
  return keep;
}
// By hue: the 751 draws lit LEDs in pastel (255,147,147 red; 255,255,144 yellow), the 651R in
// full colour. White, grey and silver read as off.
function fpColorName([r, g, b]) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  if (mx - mn < 60 || mx < 120) return 'off';
  if (g === mx && g - r > 50 && g - b > 50) return 'green';
  if (r === mx && b < r - 60) {
    const gr = (g - b) / Math.max(1, r - b);       // 0 = pure red, 1 = yellow
    return gr > 0.8 ? 'yellow' : gr > 0.3 ? 'amber' : 'red';
  }
  if (b === mx && b - r > 50 && b - g > 50) return 'blue';
  return 'off';
}

// ── Front panel ──
// The front-panel picture is one large block of a model's own blue. Its bounding box anchors
// the LED layout table for that model (faceplate-layouts below). Part of it may be cut off
// when the QuickSet window was short.
const FP_PANEL_COLORS = [
  { model: 'SEL-751', rgb: [2, 66, 119] },
  { model: 'SEL-651R', rgb: [0, 0, 128] },
];
function fpFindPanel(im, yStart) {
  const W = im.width, H = im.height;
  let best = null;
  for (const pc of FP_PANEL_COLORS) {
    const near = (x, y) => { const i = (y * W + x) * 4; return Math.abs(im.data[i] - pc.rgb[0]) < 14 && Math.abs(im.data[i + 1] - pc.rgb[1]) < 14 && Math.abs(im.data[i + 2] - pc.rgb[2]) < 14; };
    let x0 = W, x1 = -1, y0 = H, y1 = -1, rows = 0;
    for (let y = Math.max(0, yStart | 0); y < H; y++) {
      let run = 0, bestRun = 0, bestStart = 0, start = 0, last = -1;
      for (let x = 0; x < W; x++) {
        if (near(x, y)) { if (!run) start = x; run++; if (run > bestRun) { bestRun = run; bestStart = start; } last = x; } else run = 0;
      }
      if (bestRun >= 200) { rows++; if (y < y0) y0 = y; y1 = y; if (bestStart < x0) x0 = bestStart; if (bestStart + bestRun - 1 > x1) x1 = bestStart + bestRun - 1; }
    }
    if (rows >= 20 && (!best || rows > best.rows)) best = { model: pc.model, x0, y0, x1, y1, rows, cut: y1 >= H - 45 };
  }
  return best;
}

// LEDs: round blobs 11–18 px across inside the panel.
//   on the panel blue: a white (off) or coloured (on) disc
//   on the white button labels: a grey ring (off) or a coloured disc (on)
function fpFindLeds(im, panel) {
  if (!panel) return [];
  const W = im.width, x0 = panel.x0, y0 = panel.y0, x1 = Math.min(panel.x1, W - 1), y1 = Math.min(panel.y1, im.height - 1);
  const pc = FP_PANEL_COLORS.find(p => p.model === panel.model).rgb;
  const pw = x1 - x0 + 1, ph = y1 - y0 + 1;
  const cls = new Uint8Array(pw * ph);       // 0 panel, 1 white, 2 other
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
    const i = ((y0 + y) * W + (x0 + x)) * 4, r = im.data[i], g = im.data[i + 1], b = im.data[i + 2];
    cls[y * pw + x] = (Math.abs(r - pc[0]) < 40 && Math.abs(g - pc[1]) < 40 && Math.abs(b - pc[2]) < 40) ? 0
      : (r > 225 && g > 225 && b > 225) ? 1 : 2;
  }
  const comps = (want) => {
    const seen = new Uint8Array(pw * ph), out = [];
    for (let s = 0; s < pw * ph; s++) {
      if (seen[s] || !want(cls[s])) continue;
      const st = [s]; seen[s] = 1; let n = 0, ax = pw, bx = -1, ay = ph, by = -1;
      while (st.length) {
        const p = st.pop(), px = p % pw, py = (p / pw) | 0; n++;
        if (px < ax) ax = px; if (px > bx) bx = px; if (py < ay) ay = py; if (py > by) by = py;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const qx = px + dx, qy = py + dy; if (qx < 0 || qy < 0 || qx >= pw || qy >= ph) continue;
          const q = qy * pw + qx; if (!seen[q] && want(cls[q])) { seen[q] = 1; st.push(q); }
        }
      }
      const w = bx - ax + 1, h = by - ay + 1;
      if (w >= 11 && w <= 18 && h >= 11 && h <= 18 && Math.abs(w - h) <= 2) out.push({ ax, ay, bx, by, n, fill: n / (w * h) });
    }
    return out;
  };
  const leds = [];
  const add = (c, ctx) => {
    const cx = x0 + ((c.ax + c.bx) >> 1), cy = y0 + ((c.ay + c.by) >> 1);
    if (leds.some(l => Math.abs(l.x - cx) <= 4 && Math.abs(l.y - cy) <= 4)) return;
    let r = 0, g = 0, b = 0, k = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const [R, G, B] = fpRGB(im, cx + dx, cy + dy); r += R; g += G; b += B; k++; }
    const avg = [r / k, g / k, b / k].map(Math.round);
    leds.push({ x: cx, y: cy, r: (c.bx - c.ax + 1) / 2, ctx, rgb: avg, color: fpColorName(avg) });
  };
  // Discs on the panel blue (white or coloured).
  for (const c of comps(v => v !== 0)) if (c.fill >= 0.6) add(c, 'panel');
  // Rings/discs on white: anything not white and not panel blue.
  for (const c of comps(v => v === 2)) if (c.fill >= 0.25) add(c, 'button');
  return leds.sort((a, b) => a.y - b.y || a.x - b.x);
}

// ── Text ──
// Ink map of a rectangle: 0 = background, 1 = text, whatever the two colours are (black on
// white, white on the faceplate blue, blue on the white button labels).
function fpInk(im, x0, y0, x1, y1) {
  x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(im.width - 1, x1); y1 = Math.min(im.height - 1, y1);
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  if (w <= 0 || h <= 0) return null;
  const L = new Float32Array(w * h);
  const hist = new Map();
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = ((y0 + y) * im.width + (x0 + x)) * 4;
    L[y * w + x] = 0.299 * im.data[i] + 0.587 * im.data[i + 1] + 0.114 * im.data[i + 2];
    const k = (im.data[i] >> 3) << 10 | (im.data[i + 1] >> 3) << 5 | (im.data[i + 2] >> 3);
    hist.set(k, (hist.get(k) || 0) + 1);
  }
  let bgK = 0, bgN = -1; for (const [k, n] of hist) if (n > bgN) { bgN = n; bgK = k; }
  const bgL = 0.299 * ((bgK >> 10) << 3) + 0.587 * (((bgK >> 5) & 31) << 3) + 0.114 * ((bgK & 31) << 3);
  // Text is whichever side of the background the extreme pixels sit on.
  let lo = 255, hi = 0; for (const v of L) { if (v < lo) lo = v; if (v > hi) hi = v; }
  const dark = (bgL - lo) >= (hi - bgL);
  const span = Math.max(40, dark ? bgL - lo : hi - bgL);
  const ink = new Float32Array(w * h);
  for (let i = 0; i < L.length; i++) ink[i] = Math.max(0, Math.min(1, (dark ? bgL - L[i] : L[i] - bgL) / span));
  return { x0, y0, w, h, ink };
}

// Lines → clusters (one character, or a few touching ones) → text, with each character's x.
// Returns [{ y, x0, x1, text, chars:[{ch, x0, x1}] }] top to bottom.
function fpReadText(im, x0, y0, x1, y1, opts) {
  const M = fpInk(im, x0, y0, x1, y1);
  if (!M) return [];
  const { w, h, ink } = M;
  const on = (x, y) => ink[y * w + x] >= FP_INK_ON;
  if (opts && opts.dropEdge) {
    // Shapes crossing the top or bottom of the region (a pushbutton ring, the TARGET RESET
    // circle) are not text; left alone they join every row into one band.
    const st = [];
    for (let x = 0; x < w; x++) { if (on(x, 0)) st.push(x); if (on(x, h - 1)) st.push((h - 1) * w + x); }
    while (st.length) {
      const i = st.pop(); if (ink[i] < FP_INK_ON) continue;
      ink[i] = 0; const x = i % w, y = (i / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = x + dx, Y = y + dy; if (X >= 0 && Y >= 0 && X < w && Y < h && ink[Y * w + X] >= FP_INK_ON) st.push(Y * w + X);
      }
    }
  }
  const rowHas = []; for (let y = 0; y < h; y++) { let a = false; for (let x = 0; x < w && !a; x++) a = on(x, y); rowHas.push(a); }
  const lines = [];
  for (let y = 0; y < h;) {
    if (!rowHas[y]) { y++; continue; }
    let yb = y; while (yb + 1 < h && rowHas[yb + 1]) yb++;
    lines.push([y, yb]); y = yb + 1;
  }
  const out = [];
  for (const [ly0, ly1] of lines) {
    if (ly1 - ly0 + 1 > FP_WIN_ABOVE + FP_WIN_BELOW) continue;     // big header text, not ours
    // Columns split on a stronger ink level than lines: ClearType's coloured fringes join
    // neighbouring characters at the faint level.
    const colHas = []; for (let x = 0; x < w; x++) { let a = false; for (let y = ly0; y <= ly1 && !a; y++) a = ink[y * w + x] >= FP_INK_SPLIT; colHas.push(a); }
    const cl = [];
    for (let x = 0; x < w;) {
      if (!colHas[x]) { x++; continue; }
      let xb = x; while (xb + 1 < w && colHas[xb + 1]) xb++;
      let top = ly1, bot = ly0;
      for (let yy = ly0; yy <= ly1; yy++) for (let xx = x; xx <= xb; xx++) if (on(xx, yy)) { if (yy < top) top = yy; if (yy > bot) bot = yy; }
      cl.push({ x0: x, x1: xb, top, bot });
      x = xb + 1;
    }
    if (!cl.length) continue;
    // Segments: text more than 12 px apart is separate (two columns can sit a few rows apart
    // in one band, like the 651R's "FREQ (Hz)" beside the CZ row). Each gets its own baseline.
    const segs = [];
    for (const c of cl) {
      const s = segs[segs.length - 1];
      if (s && c.x0 - s[s.length - 1].x1 - 1 <= 12) s.push(c); else segs.push([c]);
    }
    for (const seg of segs) {
      // Header text (a bigger font) and rules are not ours.
      const hs = seg.map(c => c.bot - c.top + 1).sort((a, b) => a - b);
      if (hs[hs.length >> 1] >= 12 || seg.some(c => c.x1 - c.x0 + 1 > 40)) continue;
      // Baseline: the bottom row most full-height characters share ("." "-" "=" and
      // descenders don't vote).
      const cnt = new Map();
      for (const c of seg) if (c.bot - c.top >= 5) cnt.set(c.bot, (cnt.get(c.bot) || 0) + 1);
      if (!cnt.size) for (const c of seg) cnt.set(c.bot, (cnt.get(c.bot) || 0) + 1);
      let base = ly1, bn = -1; for (const [b, n] of cnt) if (n > bn || (n === bn && b < base)) { bn = n; base = b; }
      const chars = [];
      let prevX1 = null;
      for (const c of seg) {
        const key = fpGlyphKey(ink, w, h, c.x0, c.x1, base);
        const gap = prevX1 == null ? 0 : c.x0 - prevX1 - 1;
        chars.push({ ch: fpMatchGlyph(key, c.x1 - c.x0 + 1), x0: M.x0 + c.x0, x1: M.x0 + c.x1, gap, key });
        prevX1 = c.x1;
      }
      let text = '';
      chars.forEach((c, i) => { if (i && c.gap >= 5) text += ' '; text += c.ch; });
      out.push({ y: M.y0 + base, x0: chars[0].x0, x1: chars[chars.length - 1].x1, text, chars });
    }
  }
  return out.sort((a, b) => a.y - b.y || a.x0 - b.x0);
}

// A cluster as a string: width, then ink in 4 levels row by row over a fixed window around the
// baseline, so "." "-" and "'" differ by where they sit.
function fpGlyphKey(ink, w, h, cx0, cx1, base) {
  let s = (cx1 - cx0 + 1) + ':';
  for (let y = base - FP_WIN_ABOVE + 1; y <= base + FP_WIN_BELOW; y++) {
    for (let x = cx0; x <= cx1; x++) {
      const v = (y < 0 || y >= h) ? 0 : ink[y * w + x];
      s += v < 0.15 ? '0' : v < 0.45 ? '1' : v < 0.75 ? '2' : '3';
    }
  }
  return s;
}

// Library lookup: exact key first, then the nearest key of the same width.
let _fpIndex = null;
function fpGlyphIndex() {
  if (_fpIndex) return _fpIndex;
  const lib = (typeof FP_GLYPHS !== 'undefined' && FP_GLYPHS) || {};
  const exact = new Map(), byW = new Map();
  for (const [key, ch] of Object.entries(lib)) {
    exact.set(key, ch);
    const w = parseInt(key, 10);
    if (!byW.has(w)) byW.set(w, []);
    byW.get(w).push([key.slice(key.indexOf(':') + 1), ch]);
  }
  return (_fpIndex = { exact, byW });
}
function fpMatchGlyph(key, w) {
  const ix = fpGlyphIndex();
  const hit = ix.exact.get(key);
  if (hit != null) return hit;
  const cand = ix.byW.get(w);
  if (!cand) return '?';
  const body = key.slice(key.indexOf(':') + 1);
  // Near match: close to one character and clearly further from every other. Some different
  // characters are only ~10 % apart (P/F, 0/8, B/8), so the bar is tight.
  let best = null, bestD = Infinity, mass = 0;
  const bestBy = new Map();
  for (let i = 0; i < body.length; i++) mass += +body[i];
  for (const [b, ch] of cand) {
    let d = 0, m2 = 0;
    for (let i = 0; i < b.length; i++) { d += Math.abs(+b[i] - +body[i]); m2 += +b[i]; }
    d /= Math.max(1, mass + m2);
    if (!bestBy.has(ch) || d < bestBy.get(ch)) bestBy.set(ch, d);
    if (d < bestD) { bestD = d; best = ch; }
  }
  let second = Infinity; for (const [ch, d] of bestBy) if (ch !== best && d < second) second = d;
  return bestD <= 0.06 && bestD < second * 0.6 ? best : '?';
}

// ══ The reader ══
// Box label: the text just above the box that starts at its left edge, stopping short of the
// next box's label. Labels never hold spaces.
function fpBoxLabel(im, b, boxes) {
  const next = boxes.filter(o => Math.abs(o.y0 - b.y0) < 4 && o.x0 > b.x0).sort((p, q) => p.x0 - q.x0)[0];
  const xr = next ? next.x0 - 3 : b.x0 + 70;
  const lines = fpReadText(im, b.x0 - 4, b.y0 - 18, xr, b.y0 - 1).filter(l => Math.abs(l.x0 - b.x0) <= 6);
  const ln = lines.sort((p, q) => q.y - p.y)[0];
  return ln ? ln.text.replace(/\s+/g, '') : null;
}

// Front-panel LED and pushbutton wording seen on the fleet's QuickSet captures. Reads with
// unknown glyphs snap to the one entry they fit; 751 pushbutton text is configurable, so a
// read that fits nothing is kept as read.
const FP_LED_WORDS = [
  'ENABLED', 'TRIP', 'INST OC', 'PHASE OC', 'GND/NEU OC', 'NEG.SEQ. OC', 'O/U FREQ', 'BRKR FAIL',
  'AUX', 'AUX 1', 'AUX 2', 'AUX 3', 'AUX 4', 'RECL RESET', 'RECL LOCKOUT', 'LOCK', 'DISABLED',
  'BLOCK CLOSE', 'CLOSE', 'BREAKER CLOSED', 'BREAKER OPEN',
  'SUPPLY', 'BATTERY PROBLEM', 'A FAULT', 'B FAULT', 'C FAULT', 'GROUND', 'SEF', 'FAST CURVE',
  'DELAY CURVE', 'HIGH CURRENT', 'OVER/UNDER FREQUENCY', 'OVER/UNDER VOLTAGE', '79 RESET',
  '79 CYCLE', '79 LOCKOUT', 'ABOVE MIN TRIP', 'COLD LOAD SCHEME ON', 'REVERSE POWER',
  'VAY ON', 'VBY ON', 'VCY ON', 'VAZ ON', 'VBZ ON', 'VCZ ON',
  'GROUND ENABLED', 'RECLOSE ENABLED', 'REMOTE ENABLED', 'ALT SETTINGS', 'FAST CURVE ENABLED',
  'PUSH BUTTONS LOCKED', 'HOT LINE TAG', 'RECLOSER CLOSED CLOSE', 'RECLOSER OPEN TRIP',
];
function fpSnapLabel(raw) {
  if (!raw) return raw;
  const s = raw.replace(/\s+/g, '');
  const exact = FP_LED_WORDS.find(w => w.replace(/\s+/g, '') === s);
  if (exact) return exact;
  if (!s.includes('?')) return raw;
  const known = s.replace(/\?/g, '').length;
  if (known < 2) return raw;
  const re = new RegExp('^' + s.split('?').map(p => p.replace(/[.*+^${}()|[\]\\/]/g, '\\$&')).join('.{1,5}') + '$');
  const hits = FP_LED_WORDS.filter(w => re.test(w.replace(/\s+/g, '')));
  return hits.length === 1 ? hits[0] : raw;
}

// LED label. On the panel blue: the one or two lines beside it. In a pushbutton's white label:
// on the 751 each button has a top and a bottom LED, each with its own line and the button's
// name between them; on the 651R one LED heads a block of up to three lines.
function fpLedLabels(im, leds, panel) {
  const pc = FP_PANEL_COLORS.find(p => p.model === panel.model).rgb;
  const isPanel = (x, y) => { const [r, g, b] = fpRGB(im, x, y); return Math.abs(r - pc[0]) < 40 && Math.abs(g - pc[1]) < 40 && Math.abs(b - pc[2]) < 40; };
  const H = im.height;
  for (const led of leds) {
    const right = leds.filter(o => o !== led && o.x > led.x + 20 && Math.abs(o.y - led.y) < 25).sort((p, q) => p.x - q.x)[0];
    let xr = Math.min(right ? right.x - 10 : led.x + 175, panel.x1 - 3);
    const x0 = Math.round(led.x + led.r + 3), ly = Math.round(led.y);
    const near = (lines) => lines.filter(l => l.x0 <= led.x + 26 && !/^\?+$/.test(l.text));
    if (led.ctx === 'panel') {
      // Stop at the first tall structure to the right (a pushbutton, a divider): a column
      // that is not panel blue for 13+ rows running. One line of text is about 10 tall.
      for (let x = x0 + 4; x < xr; x++) {
        let run = 0, worst = 0;
        for (let y = Math.max(0, ly - 16); y <= Math.min(H - 1, ly + 16); y++) { if (!isPanel(x, y)) { run++; if (run > worst) worst = run; } else run = 0; }
        if (worst >= 13) { xr = x - 2; break; }
      }
      led.rect = [x0, ly - 16, Math.round(xr), ly + 18];
      const ls = led.lines = near(fpReadText(im, ...led.rect, { dropEdge: true })).filter(l => l.y >= led.y - 8 && l.y <= led.y + 16);
      led.label = ls.map(l => l.text).join(' ').trim() || null;
      continue;
    }
    // In a pushbutton's white label box: find the box, read inside it.
    const lx = Math.round(led.x);
    let top = Math.round(led.y - led.r - 1); while (top > 0 && !isPanel(lx, top)) top--;
    let bot = Math.round(led.y + led.r + 1); while (bot < H - 1 && !isPanel(lx, bot)) bot++;
    let rx = Math.round(led.x + led.r + 2); while (rx < im.width - 1 && !isPanel(rx, top + 2)) rx++;
    led.rect = [x0, top + 2, Math.min(rx - 2, xr), bot - 2];
    const ls = led.lines = near(fpReadText(im, ...led.rect));
    const below = leds.find(o => o !== led && o.ctx === 'button' && Math.abs(o.x - led.x) <= 3 && o.y > led.y && o.y < bot);
    const above = leds.find(o => o !== led && o.ctx === 'button' && Math.abs(o.x - led.x) <= 3 && o.y < led.y && o.y > top);
    if (below || above) {
      // SEL-751: top LED, button name, bottom LED, one line each.
      const t = above || led, b = below || led;
      led.label = ls.filter(l => Math.abs(l.y - (led.y + 4)) <= 5).map(l => l.text).join(' ').trim() || null;
      led.button = ls.filter(l => l.y > t.y + 9 && l.y < b.y - 1).map(l => l.text).join(' ').trim() || null;
      led.pos = above ? 'bottom' : 'top';
    } else {
      led.label = ls.map(l => l.text).join(' ').trim() || null;
    }
  }
  return leds;
}

// Metering block: text between the top of the page and the first box label, read as rows.
function fpReadMeter(im, boxes) {
  const gx0 = Math.min(...boxes.map(b => b.x0)), gy0 = Math.min(...boxes.map(b => b.y0));
  const segs = fpReadText(im, gx0 - 8, Math.max(80, gy0 - 270), gx0 + 640, gy0 - 20);
  // Rows: segments whose baselines are within 2 px, left to right.
  const rows = [];
  for (const s of segs.sort((a, b) => a.y - b.y || a.x0 - b.x0)) {
    const r = rows.find(r => Math.abs(r.y - s.y) <= 2);
    if (r) r.segs.push(s); else rows.push({ y: s.y, segs: [s] });
  }
  const M = {}, raw = [];
  const num = (s) => { if (s == null || /x/i.test(s)) return null; const v = parseFloat(s); return Number.isFinite(v) ? v : null; };
  const N = '(-?[0-9.x]+)';
  for (const r of rows) {
    r.segs.sort((a, b) => a.x0 - b.x0);
    const t = r.segs.map(s => s.text).join('  ');
    raw.push(t);
    if (/\?/.test(t) && !/[0-9]/.test(t)) continue;
    let m;
    // SEL-751: "IA = 0.05 A", "VAB =23747.47 V", "P = -2.46 kW", "UBV = 0.51 %"
    const re751 = new RegExp('\\b(IA|IB|IC|IN|IG|VAB|VBC|VCA|VA|VB|VC|VS|UBI|UBV|PF|P|Q|S)\\s*=\\s*' + N + '\\s*(kVAR|kVA|kW|kV|V|A|%)?', 'g');
    while ((m = re751.exec(t))) { const v = num(m[2]); if (!/\?/.test(m[0])) M[m[1]] = { v, unit: m[3] || null }; }
    // SEL-651R table: "A 0.00 A  A 63.03°  AY 0.559 kV  AY 0.00°"
    if ((m = /^\s*([ABCN])\s+(-?[0-9.x]+)\s*A\b/.exec(t))) M['I' + m[1]] = { v: num(m[2]), unit: 'A' };
    const angs = [...t.matchAll(/\b([ABCN]|[ABC][YZ])\s+(-?[0-9.x]+)\s*°/g)];
    for (const a of angs) M[(a[1].length === 1 ? 'I' : 'V') + a[1] + '_ANG'] = { v: num(a[2]), unit: '°' };
    for (const a of t.matchAll(/\b([ABC][YZ])\s+(-?[0-9.x]+)\s*kV/g)) M['V' + a[1]] = { v: num(a[2]), unit: 'kV' };
    if ((m = /FREQ\s*(?:\(Hz\))?\s+(-?[0-9.x]+)/.exec(t))) M.FREQ = { v: num(m[1]), unit: 'Hz' };
  }
  return { values: M, raw };
}

// Everything on one capture. Returns null when the picture is not a QuickSet Device Overview.
function fpReadFaceplate(im, fileName) {
  const meta = fpParseFileName(fileName);
  const boxes = fpFindBoxes(im);
  if (boxes.length < 4) return null;
  // Sections: Contact I/O, then User-Defined Targets, split at the larger gap between rows.
  const rowYs = [...new Set(boxes.map(b => b.y0))].sort((a, b) => a - b);
  let secBreak = Infinity;
  for (let i = 1; i < rowYs.length; i++) if (rowYs[i] - rowYs[i - 1] > 50) { secBreak = rowYs[i]; break; }
  const bits = boxes.map(b => ({ label: fpBoxLabel(im, b, boxes), on: b.on, color: b.color, section: b.y0 >= secBreak ? 'target' : 'io', x: b.x0, y: b.y0 }));
  const panel = fpFindPanel(im, Math.max(...boxes.map(b => b.y1)));
  const leds = panel ? fpLedLabels(im, fpFindLeds(im, panel), panel) : [];
  for (const l of leds) { l.label = fpSnapLabel(l.label); l.button = fpSnapLabel(l.button); }
  const meter = fpReadMeter(im, boxes);
  const unread = bits.filter(b => !b.label || /\?/.test(b.label)).length;
  const model = (panel && panel.model) || meta.model || (bits.some(b => /^RCCL|^52A3P$/.test(b.label || '')) ? 'SEL-651R' : null);
  return {
    fileName, site: meta.site, model, capturedAt: meta.capturedAt ? meta.capturedAt.getTime() : null,
    bits, leds: leds.map(l => ({ label: l.label || null, button: l.button || null, pos: l.pos || null, color: l.color, on: l.color !== 'off', ctx: l.ctx, x: l.x, y: l.y })),
    meter: meter.values, meterRaw: meter.raw,
    panelCut: !!(panel && panel.y1 >= im.height - 50),
    quality: { bits: bits.length, unread, leds: leds.length, unreadLeds: leds.filter(l => /\?/.test((l.label || '') + (l.button || '')) || (!l.label && !l.button)).length },
  };
}

// ════════════════════════════════════════════════════════════════════════════
// PRESENT CONDITIONS — a faceplate reading laid over a CEV record
// ════════════════════════════════════════════════════════════════════════════
// The bits the close-readiness simulator should start from, now:
//   • every faceplate input/output/target that the record also carries;
//   • voltage elements (A.voltageRows) worked out from the meter: primary / PT ratio against
//     the secondary pickup. The 751 page shows phase-to-phase only, so its phase-to-neutral is
//     taken as VLL/√3 (balanced) unless the relay is set DELTA; the 651R shows each phase-to-
//     neutral voltage with its angle, so sequence quantities come out exactly;
//   • overcurrent elements (A.protectionRows) the same way from the currents.
// Element bits are set both picked up and timed out: a capture is a steady state.
function fpPresentState(F, P, A) {
  const labels = new Set(P.digitalLabels || []);
  const S = P.settings || {};
  const set = new Map(), notes = [], elements = [], shown = [];
  for (const b of F.bits || []) {
    if (!b.label || b.label === 'NA' || /\?/.test(b.label) || !labels.has(b.label)) continue;
    set.set(b.label, !!b.on); shown.push(b.label);
  }
  const M = F.meter || {};
  const val = (k) => (M[k] && M[k].v != null && Number.isFinite(M[k].v) ? M[k].v : null);
  const CD = (A && A.cursorData) || {};
  const num = (x) => { const v = parseFloat(x); return Number.isFinite(v) && v > 0 ? v : null; };
  const gs = (n) => { const v = typeof ctSetting === 'function' ? ctSetting(P, n) : null; return v != null ? v : S[n]; };
  const CTR = num(CD.CTR) || num(gs('CTR')) || 1, CTRN = num(gs('CTRN')) || CTR;
  const PTRY = num(CD.PTRY) || num(gs('PTRY')) || num(gs('PTR')) || 1, PTRZ = num(CD.PTRZ) || num(gs('PTRZ')) || PTRY;
  const V = { Y: {}, Z: {} };
  const ph = (mag, deg) => ({ re: mag * Math.cos(deg * Math.PI / 180), im: mag * Math.sin(deg * Math.PI / 180) });
  const add = (...z) => z.reduce((s, c) => ({ re: s.re + c.re, im: s.im + c.im }), { re: 0, im: 0 });
  const rot = (c, deg) => { const r = deg * Math.PI / 180; return { re: c.re * Math.cos(r) - c.im * Math.sin(r), im: c.re * Math.sin(r) + c.im * Math.cos(r) }; };
  const abs = (c) => Math.hypot(c.re, c.im);
  const sub = (a, b) => ({ re: a.re - b.re, im: a.im - b.im });
  // Phase rotation: PHROT := ACB swaps positive and negative sequence. Without the setting,
  // read it off the voltage angles (B lagging A by ~120° = ABC, leading = ACB).
  let acb = /ACB/i.test(String(gs('PHROT') || ''));
  if (!gs('PHROT')) {
    for (const T of ['Z', 'Y']) {
      const a = val(`VA${T}_ANG`), b = val(`VB${T}_ANG`), m = val(`VA${T}`), n = val(`VB${T}`);
      if (a == null || b == null || !(m > 0.2) || !(n > 0.2)) continue;
      acb = ((b - a) % 360 + 360) % 360 < 180; break;
    }
  }
  const seq = (o, a, b, c) => {          // a, b, c phasors in secondary units
    o.ab = abs(sub(a, b)); o.bc = abs(sub(b, c)); o.ca = abs(sub(c, a));
    o.zero = abs(add(a, b, c));            // 3V0 / 3I0
    const p = abs(add(a, rot(b, 120), rot(c, 240))) / 3, q = abs(add(a, rot(b, 240), rot(c, 120))) / 3;
    o.pos = acb ? q : p; o.neg = acb ? p : q;
  };
  if (F.model === 'SEL-651R') {
    for (const T of ['Y', 'Z']) {
      const ptr = T === 'Y' ? PTRY : PTRZ;
      const p = {};
      for (const L of 'ABC') { const m = val(`V${L}${T}`); if (m != null) p[L] = ph(m * 1000 / ptr, val(`V${L}${T}_ANG`) || 0); }
      if (Object.keys(p).length < 3) continue;
      const o = V[T];
      for (const L of 'ABC') o[L] = abs(p[L]);
      // Sequence quantities need the angles; without them (all taken as 0°) V1 would read ~0.
      if ('ABC'.split('').every(L => val(`V${L}${T}_ANG`) != null)) seq(o, p.A, p.B, p.C);
    }
  } else {
    const o = V.Y;
    const ab = val('VAB'), bc = val('VBC'), ca = val('VCA');
    if (ab != null && bc != null && ca != null) {
      o.ab = ab / PTRY; o.bc = bc / PTRY; o.ca = ca / PTRY;
      const delta = /DELTA/i.test(String(S.DELTA_Y || ''));
      if (val('VA') != null) { o.A = val('VA') / PTRY; o.B = val('VB') / PTRY; o.C = val('VC') / PTRY; }
      else if (delta) { o.A = o.ab; o.B = o.bc; o.C = o.ca; }
      else {
        o.A = o.ab / Math.sqrt(3); o.B = o.bc / Math.sqrt(3); o.C = o.ca / Math.sqrt(3);
        notes.push('The 751 page shows phase-to-phase voltage only; phase voltages taken as VLL/√3 (balanced).');
      }
    }
  }
  for (const T of ['Y', 'Z']) {
    const o = V[T];
    if (o.A != null) { o.minPhase = Math.min(o.A, o.B, o.C); o.maxPhase = Math.max(o.A, o.B, o.C); }
    if (o.ab != null) { o.minPP = Math.min(o.ab, o.bc, o.ca); o.maxPP = Math.max(o.ab, o.bc, o.ca); }
  }
  const skippedV = [];
  for (const row of (A && A.voltageRows) || []) {
    const v = (V[row.term || 'Y'] || {})[row.kind];
    if (v == null) { skippedV.push(row.element); continue; }
    const on = row.type === 'UV' ? v < row.pickup : v > row.pickup;
    set.set(row.element, on); set.set(row.element + 'T', on);
    elements.push({ el: row.element, on, meas: v, pickup: row.pickup, unit: 'V sec', type: row.type });
  }
  if (skippedV.length) notes.push(`Not worked out from the meter (no ${F.model === 'SEL-751' ? 'phase angles on the 751 page' : 'reading'}): ${skippedV.join(', ')}; left at the record's state.`);
  // Currents, secondary amps.
  const I = {};
  const ia = val('IA'), ib = val('IB'), ic = val('IC');
  if (ia != null && ib != null && ic != null) {
    I.maxPhaseI = Math.max(ia, ib, ic) / CTR;
    if (val('IA_ANG') != null) { const s = {}; seq(s, ph(ia / CTR, val('IA_ANG')), ph(ib / CTR, val('IB_ANG') || 0), ph(ic / CTR, val('IC_ANG') || 0)); I.groundI = s.zero; I.negSeq3I = 3 * s.neg; }
  }
  if (val('IG') != null) I.groundI = val('IG') / CTR;
  if (val('IN') != null) I.neutralI = val('IN') / CTRN;
  for (const row of (A && A.protectionRows) || []) {
    const v = I[row.seriesKey];
    if (v == null) continue;
    const on = v >= row.pickup;
    for (const b of [row.el, row.el + 'P', row.el + 'T']) set.set(b, on);
    elements.push({ el: row.el, on, meas: v, pickup: row.pickup, unit: 'A sec', type: 'OC' });
  }
  // Breaker from the LEDs, where the panel says it.
  const lit = (re) => (F.leds || []).some(l => l.on && re.test(`${l.label || ''} ${l.button || ''}`));
  let breaker = lit(/BREAKER CLOSED|RECLOSER CLOSED/) ? true : lit(/BREAKER OPEN|RECLOSER OPEN/) ? false : null;
  if (breaker == null && set.has('52A3P')) breaker = set.get('52A3P');
  // Relay word bits that follow from the above (only those this record carries).
  const derive = (bit, on, why) => {
    if (!labels.has(bit) || on == null || set.has(bit)) return;
    set.set(bit, on); elements.push({ el: bit, on, meas: null, why });
  };
  for (const T of ['Y', 'Z']) {
    const all = (pre) => ['A', 'B', 'C'].every(p => set.has(`${pre}${T}${p}1`)) ? ['A', 'B', 'C'].every(p => set.get(`${pre}${T}${p}1`)) : null;
    derive(`3P27${T}`, all('27'), `27${T}A1, 27${T}B1 and 27${T}C1 all picked up`);
    derive(`3P59${T}`, all('59'), `59${T}A1, 59${T}B1 and 59${T}C1 all picked up`);
  }
  if (breaker != null) derive('3PO', !breaker, 'breaker open per the faceplate');
  const b81 = num(gs('27B81P')), freq = val('FREQ');
  // Frequency is tracked on the live terminal (with the recloser open the site side reads 0
  // while the meter still shows a frequency), so supervise with the larger V1 of Y and Z.
  const lvl1 = (o) => (o.pos != null ? o.pos : o.minPhase != null ? o.minPhase : -1);
  const vt = lvl1(V.Z) > lvl1(V.Y) ? V.Z : V.Y;
  const vb = vt.pos != null ? vt.pos : vt.minPhase;
  const blk = b81 != null && vb != null ? vb < b81 : null;
  derive('27B81', blk, b81 != null && vb != null ? `${vt.pos != null ? 'V1' : 'lowest phase'}${vt === V.Z ? ' (Z)' : ''} ${vb.toFixed(1)} V vs 27B81P ${b81} V` : '');
  if (blk != null) derive('FREQOK', !blk && freq != null && freq > 40 && freq < 70, blk ? 'frequency blocked by 27B81 (voltage too low)' : 'voltage above 27B81P');
  if (freq != null && blk != null) {
    for (let i = 1; i <= 6; i++) {
      const p = num(P.freqElements && P.freqElements[`81D${i}P`]);
      if (p == null) continue;
      const on = !blk && (p < 60 ? freq <= p : freq >= p);
      for (const b of [`81D${i}`, `81D${i}T`]) if (labels.has(b)) set.set(b, on);
      elements.push({ el: `81D${i}`, on, meas: freq, pickup: p, unit: 'Hz', type: p < 60 ? 'UV' : 'OV' });
    }
  }
  // What changed against the record's last sample.
  const last = P.analogData && P.analogData.length ? P.analogData.length - 1 : 0;
  const diffs = [];
  for (const k of shown) {
    const was = typeof bitStateAtAnalogIdx === 'function' ? !!bitStateAtAnalogIdx(P, k, last).state : null;
    if (was != null && was !== set.get(k)) diffs.push({ bit: k, was, now: set.get(k) });
  }
  return { set, breaker, notes, elements, shown, diffs, V, I, capturedAt: F.capturedAt, fileName: F.fileName };
}

// ── Voltage now vs the relay's voltage settings, in primary kV per phase (phase-to-neutral) ──
// What the FO note states: "Utility voltage has returned to ~14.0 kV per phase. Relay settings
// show nominal voltage is ~13.2 kV with level 1 undervoltage at … and overvoltage at …".
function fpPhaseKV(F, pref) {
  const M = (F && F.meter) || {};
  const g = (k) => (M[k] && M[k].v != null && Number.isFinite(M[k].v) ? M[k].v : null);
  const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  if (F.model === 'SEL-651R') {
    // Two sets of PTs, one each side of the recloser. With the recloser open the site side reads
    // ~0 and only the utility side is live; once it closes both read the same. So the utility
    // voltage is the live side when one side is dead, else the protection terminal (pref).
    const T = {};
    for (const t of ['Y', 'Z']) {
      const v = ['A', 'B', 'C'].map(p => g(`V${p}${t}`));
      if (v.every(x => x != null)) T[t] = { kv: avg(v), min: Math.min(...v), max: Math.max(...v) };
    }
    if (!T.Y && !T.Z) return null;
    const dead = (a, b) => a && b && a.kv < 0.2 * b.kv && b.kv > 0.5;
    let t = T.Y && T.Z ? (dead(T.Y, T.Z) ? 'Z' : dead(T.Z, T.Y) ? 'Y' : (pref === 'Z' ? 'Z' : 'Y')) : (T.Y ? 'Y' : 'Z');
    const o = t === 'Y' ? 'Z' : 'Y';
    const deadSide = T[o] && dead(T[o], T[t]) ? o : null;
    return Object.assign({}, T[t], {
      term: t, other: T[o] ? Object.assign({ term: o }, T[o]) : null, deadSide,
      basis: `phase-to-neutral, ${t} terminal` + (deadSide ? ` (live side; ${o} terminal reads ~${T[o].kv.toFixed(1)} kV, recloser open)` : ''),
    });
  }
  const pn = ['VA', 'VB', 'VC'].map(g);
  if (pn.every(x => x != null)) return { kv: avg(pn) / 1000, min: Math.min(...pn) / 1000, max: Math.max(...pn) / 1000, basis: 'phase-to-neutral' };
  const pp = ['VAB', 'VBC', 'VCA'].map(g);
  if (pp.some(x => x == null)) return null;
  const r = Math.sqrt(3) * 1000;
  return { kv: avg(pp) / r, min: Math.min(...pp) / r, max: Math.max(...pp) / r, basis: 'phase-to-phase ÷ √3' };
}
function fpVoltageSettings(P, A) {
  if (!P || !A) return null;
  const S = P.settings || {};
  const gs = (n) => { const v = typeof ctSetting === 'function' ? ctSetting(P, n) : null; return v != null ? v : S[n]; };
  const num = (x) => { const v = parseFloat(x); return Number.isFinite(v) && v > 0 ? v : null; };
  const CD = A.cursorData || {};
  const is751 = /751/.test(String(P.fid || '')) || (A.voltageRows || []).some(r => /^(27|59)P\d$/.test(r.element));
  // The protection terminal: 651R sites put their UV/OV trip on whichever side faces the
  // utility (Y at some, Z at others). Count the 27/59 bits each terminal has in the logic.
  let term = 'Y';
  if (!is751) {
    const n = { Y: 0, Z: 0 };
    const logic = Object.values(S).filter(v => typeof v === 'string').join('\n') + '\n' +
      JSON.stringify([P.svSettings || [], P.latchSettings || []]);
    for (const m of logic.matchAll(/\b(?:3P)?(?:27|59)([YZ])[A-Z]*\d?\b/g)) n[m[1]]++;
    const has = (t) => (A.voltageRows || []).some(r => (r.term || 'Y') === t);
    if (n.Z > n.Y && has('Z')) term = 'Z';
    else if (!has('Y') && has('Z')) term = 'Z';
  }
  const ptr = term === 'Z' ? (num(gs('PTRZ')) || num(CD.PTRZ) || num(gs('PTRY')) || num(gs('PTR')))
                           : (num(gs('PTRY')) || num(gs('PTR')) || num(CD.PTRY));
  if (!ptr) return null;
  const phaseK = ['minPhase', 'maxPhase', 'A', 'B', 'C'], ppK = ['minPP', 'maxPP', 'ab', 'bc', 'ca'];
  const rows = (A.voltageRows || []).filter(r => (r.term || 'Y') === term);
  const lvl = (r) => { const m = /(\d)$/.exec(r.element); return m ? +m[1] : 9; };
  const vnom = num(gs('VNOM'));
  // VNOM: phase-to-phase on the 751, phase-to-neutral on the 651R. nomSec(kind) in the same
  // basis as a row's pickup.
  const nomSec = (pp) => vnom == null ? null : is751 ? (pp ? vnom : vnom / Math.sqrt(3)) : (pp ? vnom * Math.sqrt(3) : vnom);
  // The element that trips first on each side of nominal: the highest UV pickup below nominal,
  // the lowest OV pickup above it. (Level 1 isn't always it: a 651R may use 59Z1 below nominal
  // as a live-line check and 27Z3 above nominal as a healthy-voltage ceiling.) Without VNOM, the
  // lowest level.
  const pick = (type) => {
    for (const [kinds, f, how] of [[phaseK, 1, 'phase'], [ppK, 1 / Math.sqrt(3), 'phase-to-phase']]) {
      const nom = nomSec(how !== 'phase');
      let c = rows.filter(r => r.type === type && kinds.includes(r.kind));
      if (nom != null) {
        const side = c.filter(r => (type === 'UV' ? r.pickup < nom : r.pickup > nom));
        c = side.sort((a, b) => (type === 'UV' ? b.pickup - a.pickup : a.pickup - b.pickup) || lvl(a) - lvl(b));
      } else c.sort((a, b) => lvl(a) - lvl(b) || (type === 'UV' ? b.pickup - a.pickup : a.pickup - b.pickup));
      if (c[0]) return { element: c[0].element, level: lvl(c[0]), kv: c[0].pickup * ptr * f / 1000, sec: c[0].pickup, how };
    }
    return null;
  };
  let nomKV = vnom ? vnom * ptr / 1000 / (is751 ? Math.sqrt(3) : 1) : null;
  if (nomKV != null && (nomKV < 1 || nomKV > 100)) nomKV = null;
  return { nomKV, uv: pick('UV'), ov: pick('OV'), ptr, term: is751 ? null : term };
}

// Which faceplate goes with which record: same site name (file name vs the relay's RID), same
// model; else, when only one relay's records are open, the only faceplate.
function fpNorm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
function fpFaceplateFor(r, faceplates, single) {
  const P = r.parsed;
  const rid = fpNorm(P.settings && (P.settings.RID || P.settings.TID));
  const fid = `${P.fid || ''} ${P.device || ''}`.toUpperCase();   // 651R files: "FID" + "FID=SEL-651R-…"
  const model = /651R/.test(fid) ? 'SEL-651R' : /751/.test(fid) ? 'SEL-751' : null;
  const ok = faceplates.filter(F => !model || !F.model || F.model === model);
  const named = ok.filter(F => { const s = fpNorm(F.site); return s.length >= 3 && rid && (rid.includes(s) || s.includes(rid)); });
  const pool = named.length ? named : single && ok.length === 1 ? ok : [];
  return pool.sort((a, b) => (b.capturedAt || 0) - (a.capturedAt || 0))[0] || null;
}
function attachFaceplates(events, faceplates) {
  const relays = new Set(events.map(r => `${r.parsed.fid}|${r.parsed.settings && r.parsed.settings.RID}`));
  const out = [];
  for (const r of events) {
    if (!r.analysis || r.parsed.format === 'form6' || r.parsed.format === 'sel851') continue;
    const F = fpFaceplateFor(r, faceplates, relays.size === 1);
    if (!F) continue;
    const A = r.analysis;
    try {
      const st = fpPresentState(F, r.parsed, A);
      const vs = fpVoltageSettings(r.parsed, A);
      A.faceplate = { F, st, kv: fpPhaseKV(F, vs && vs.term), vs };
      const evMs = typeof getTimestampMs === 'function' ? getTimestampMs(r.parsed.timestamp) : null;
      if (F.capturedAt && evMs && F.capturedAt < evMs) st.notes.unshift('The faceplate was captured before this event; it shows conditions from before the record, not after.');
      if (typeof analyzeCloseReadiness === 'function') {
        A.closeReadiness = analyzeCloseReadiness(r.parsed, A, st);
        A.closeReadinessSkipped = null;
      }
      out.push(F);
    } catch (e) { console.error('faceplate attach failed', e); }
  }
  return out;
}

// ── Rendering ──
function fpEsc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function fpWhen(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(2)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function fpMeterLine(F) {
  const M = F.meter || {};
  const f = (k, d = 1) => (M[k] && M[k].v != null ? `${k} ${M[k].v.toFixed(d)}${M[k].unit ? ' ' + M[k].unit : ''}` : null);
  const parts = F.model === 'SEL-651R'
    ? ['VAY', 'VBY', 'VCY', 'VAZ', 'VBZ', 'VCZ'].map(k => f(k, 3)).concat(['IA', 'IB', 'IC', 'IN'].map(k => f(k, 1)), [f('FREQ', 2)])
    : ['VAB', 'VBC', 'VCA', 'VS'].map(k => M[k] && M[k].v != null ? `${k} ${(M[k].v / 1000).toFixed(2)} kV` : null).concat(['IA', 'IB', 'IC', 'IG'].map(k => f(k, 1)), [f('P', 1), f('FREQ', 2)]);
  return parts.filter(Boolean).join(' · ');
}
function fpLitList(F) {
  return (F.leds || []).filter(l => l.on).map(l => {
    const name = l.label || l.button || '?';
    const c = { red: 'var(--red)', green: 'var(--green)', amber: 'var(--yellow)', yellow: 'var(--yellow)', blue: 'var(--accent)' }[l.color] || 'var(--text-dim)';
    return `<span style="display:inline-flex;align-items:center;gap:4px;margin:2px 8px 2px 0;"><span style="width:9px;height:9px;border-radius:50%;background:${c};display:inline-block;"></span>${fpEsc(name)}</span>`;
  }).join('');
}
// "~13.6 kV per phase — within the relay's 27P1 11.9 kV / 59P1 14.5 kV (nominal ~13.2 kV)"
function fpVoltLine(X) {
  const V = X.vs, K = X.kv;
  if (!V || !K || (!V.uv && !V.ov)) return '';
  const low = V.uv && K.min <= V.uv.kv, high = V.ov && K.max >= V.ov.kv;
  const c = low || high ? 'var(--red)' : 'var(--green)';
  const lim = [V.uv && `${V.uv.element} ${V.uv.kv.toFixed(1)} kV`, V.ov && `${V.ov.element} ${V.ov.kv.toFixed(1)} kV`].filter(Boolean).join(' / ');
  const side = K.term ? ` on ${K.term}${K.deadSide ? ' (utility side)' : ''}` : '';
  const dead = K.deadSide ? `<div style="color:var(--text-dim);">${K.deadSide} terminal (site side) reads ~${K.other.kv.toFixed(1)} kV with the recloser open, as expected; it follows ${K.term} once the recloser closes.</div>` : '';
  const prot = V.term && K.term && V.term !== K.term && !K.deadSide ? ` (pickups are on the ${V.term} terminal)` : '';
  return `<div style="margin-top:3px;"><b style="color:${c};">~${K.kv.toFixed(1)} kV per phase${side}</b> (${K.min.toFixed(2)}–${K.max.toFixed(2)}) — ${low ? 'at or below the undervoltage pickup' : high ? 'at or above the overvoltage pickup' : 'within the voltage pickups'}: ${fpEsc(lim)}${V.nomKV ? `, nominal ~${V.nomKV.toFixed(1)} kV` : ''}${prot}.</div>${dead}`;
}
// Small block under the headline.
function buildFaceplateBlock(A) {
  const X = A && A.faceplate; if (!X) return '';
  const { F, st } = X;
  const brk = st.breaker == null ? '' : st.breaker ? ' · breaker <b>closed</b>' : ' · breaker <b>open</b>';
  return `<div style="margin:10px 0 6px;border:1px solid var(--border, #243042);border-radius:8px;padding:8px 12px;font-size:12px;">
    <div style="font-size:11px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;color:var(--text-muted);">📷 Present conditions — faceplate ${fpEsc(fpWhen(F.capturedAt))}${brk}</div>
    <div style="margin-top:4px;">${fpLitList(F) || '<span style="color:var(--text-muted);">No LEDs lit.</span>'}</div>
    <div style="margin-top:3px;color:var(--text-dim);">${fpEsc(fpMeterLine(F))}</div>
    ${fpVoltLine(X)}
    ${st.diffs.length ? `<div style="margin-top:3px;">Changed since the record's last sample: ${st.diffs.map(d => `${fpEsc(d.bit)} ${d.was ? 'on' : 'off'} → <b>${d.now ? 'on' : 'off'}</b>`).join(', ')}</div>` : ''}
  </div>`;
}
// Diagnostics card.
function buildFaceplateCard(P, A) {
  const X = A && A.faceplate; if (!X) return '';
  const { F, st } = X;
  const q = F.quality || {};
  const bits = (F.bits || []).filter(b => b.label && b.label !== 'NA');
  const chip = (b) => `<span style="display:inline-block;margin:2px 4px 2px 0;padding:1px 6px;border-radius:4px;font-size:11px;border:1px solid ${b.on ? 'var(--red)' : 'var(--border, #243042)'};color:${b.on ? 'var(--red)' : 'var(--text-dim)'};">${fpEsc(b.label)}</span>`;
  const els = st.elements.filter(e => e.on || e.type !== 'OC');
  return `<div class="card"><div class="card-header">📷 Present Conditions — QuickSet faceplate</div>
    <div style="font-size:11.5px;color:var(--text-muted);margin-bottom:6px;">${fpEsc(F.fileName)} · ${fpEsc(F.model || '')} · captured ${fpEsc(fpWhen(F.capturedAt))}${q.unread ? ` · ${q.unread} bit label(s) unreadable` : ''}${F.panelCut ? ' · front panel cut off' : ''}</div>
    <div style="font-size:12px;margin-bottom:6px;"><b>Lit:</b> ${fpLitList(F) || 'none'}</div>
    <div style="font-size:12px;margin-bottom:6px;"><b>Meter:</b> ${fpEsc(fpMeterLine(F))}${fpVoltLine(X)}</div>
    <div style="font-size:12px;margin-bottom:6px;"><b>Inputs/outputs/targets</b> (on in red):<br>${bits.map(chip).join('')}</div>
    ${st.diffs.length ? `<div style="font-size:12px;margin-bottom:6px;"><b>Changed since the record's last sample:</b> ${st.diffs.map(d => `${fpEsc(d.bit)} ${d.was ? 'on' : 'off'} → <b>${d.now ? 'on' : 'off'}</b>`).join(', ')}</div>` : `<div style="font-size:12px;margin-bottom:6px;color:var(--text-dim);">No faceplate bit differs from the record's last sample.</div>`}
    ${els.length ? `<details><summary style="cursor:pointer;font-size:11.5px;color:var(--accent);">Elements worked out from the meter (${els.length})</summary>
      <table class="data-table" style="margin-top:6px;"><thead><tr><th>Element</th><th>Measured</th><th>Pickup</th><th>Now</th></tr></thead><tbody>
      ${els.map(e => `<tr><td>${fpEsc(e.el)}</td>${e.meas == null ? `<td colspan="2" style="color:var(--text-dim);">${fpEsc(e.why)}</td>` : `<td>${e.meas.toFixed(2)} ${e.unit}</td><td>${e.type === 'UV' ? '&lt; ' : '&gt; '}${e.pickup} ${e.unit}</td>`}<td style="color:${e.on ? 'var(--red)' : 'var(--green)'};">${e.on ? 'picked up' : 'off'}</td></tr>`).join('')}
      </tbody></table></details>` : ''}
    ${st.notes.length ? `<div style="margin-top:6px;">${st.notes.map(n => `<div style="font-size:11px;color:var(--text-muted);">• ${fpEsc(n)}</div>`).join('')}</div>` : ''}
  </div>`;
}

function fpIsImageFile(f) { return /\.(png|jpe?g|bmp|gif|webp)$/i.test(f && f.name || '') || /^image\//.test(f && f.type || ''); }
async function fpReadFile(file) {
  const im = await fpImageData(file);
  const R = fpReadFaceplate(im, file.name);
  if (R && !R.capturedAt && file.lastModified) R.capturedAt = file.lastModified;
  return R;
}

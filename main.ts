// png-squeeze-01-run-20261127: squeeze 1280x720 screenshots into the smallest lossless PNG.
//
// Strategy, all written from scratch in this file (Node 22, stdlib only, no network):
//   1. Decode the input PNG to RGBA.
//   2. Analyse the image (opaque? grey? how many distinct colours?).
//   3. Try the lossless forms the checker accepts: palette (colour type 3, two entry
//      orders), grey (0) / grey+alpha (4) / RGB (2) / RGBA (6), with a tRNS key when the
//      image has exactly one fully-transparent value and no other partial alpha.
//   4. For each form, try the filter choices (every row one fixed filter, the
//      minimum-sum heuristic, the fewest-distinct-pairs heuristic, and per-row brute
//      force scored by a real deflate of the trial row against the preceding 32 KiB),
//      screening each by a zlib level 6 deflate of the whole filtered image.
//   5. Re-compress the winner as hard as zlib allows (level 9, several strategies)
//      and keep the smallest stream. Everything deterministic: no clock, no randomness.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309, PNG's) and PNG chunk assembly.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA (bit depth 8, not interlaced, colour types 0, 2, 3, 4, 6).
// ---------------------------------------------------------------------------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0 || !(header.colourType in CHANNELS)) {
        throw new Error('unsupported IHDR');
      }
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`unexpected chunk ${type}`);
  }
  if (!ended || !header || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// PNG row filters.
// ---------------------------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** Sum of a filtered row's bytes read as signed values, absolute. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------------------------------------------------------------------------
// Image analysis: opaque? grey? distinct colours (at most 256)?
// ---------------------------------------------------------------------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([key, count]) => ({
        r: (key >>> 24) & 0xff,
        g: (key >>> 16) & 0xff,
        b: (key >>> 8) & 0xff,
        a: key & 0xff,
        word: key,
        count,
      }));
  return { opaque, grey, colours };
}

/**
 * The one fully-transparent value (grey sample or RGB triple) the image may key by
 * tRNS instead of an alpha channel: every pixel opaque or that exact value at alpha
 * 0, and no opaque pixel of the same value. Null when there is none.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Palette forms.
// ---------------------------------------------------------------------------
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
  }
  return { plte, trns, indices };
}

// ---------------------------------------------------------------------------
// Filtered data for every filter choice of one form, in a single pass: the
// five trial rows are computed once per row and every choice (a fixed filter,
// or 'minsum', 'pairs' or 'brute') picks from them. Brute force scores each
// trial row by a real deflate at level 4 against the 32 KiB written before it
// in that choice's own output, and keeps the smallest.
// ---------------------------------------------------------------------------
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

function filteredMulti(samples, width, height, bpp, choices) {
  const stride = width * bpp;
  const raws = choices.map(() => new Uint8Array(height * (stride + 1)));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trial[t].subarray(1));
    for (let c = 0; c < choices.length; c++) {
      const choice = choices[c];
      const raw = raws[c];
      if (typeof choice === 'number') {
        raw.set(trial[choice], at);
        continue;
      }
      const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      let type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        let cost;
        if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
        else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
        else {
          cost = deflateSync(
            trial[t],
            before.length === 0
              ? { level: BRUTE_LEVEL, memLevel: 9 }
              : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
          ).length;
        }
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
      raw.set(trial[type], at);
    }
  }
  return raws;
}

// ---------------------------------------------------------------------------
// Forms and screening.
// ---------------------------------------------------------------------------
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const FILTERS = Object.freeze({
  palette: Object.freeze([0]),
  paletteByLuminance: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 4, 'minsum', 'pairs', 'brute']),
});

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** Screen every form/filter choice; return the winner's data. Two stages: rank
 * all choices by a cheap level-1 deflate, then re-weigh the best three at
 * level 6, so the costly full deflates run only where they can win. */
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    const raws = filteredMulti(form.samples, width, height, form.bpp, form.filters);
    const ranked = form.filters.map((choice, i) => {
      const z = deflateSync(raws[i], { level: 1, memLevel: 8 });
      return { choice, data: raws[i], bytes: z.length + chunks };
    });
    ranked.sort((a, b) => a.bytes - b.bytes);
    for (const entry of ranked.slice(0, 3)) {
      const z = deflateSync(entry.data, SCREEN);
      const bytes = z.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice: entry.choice, data: entry.data, zlib: new Uint8Array(z.buffer, z.byteOffset, z.length), bytes };
      }
    }
  }
  return best;
}

/** Re-compress the winner's filtered data as hard as zlib allows; keep the smallest. */
function hardest(data, screenZlib) {
  let best = screenZlib;
  for (const opts of [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  ]) {
    const z = deflateSync(data, opts);
    if (z.length < best.length) best = z;
  }
  // The optimal-parse deflate, kept only when it is smaller and inflates back
  // to exactly the input; any failure falls back to zlib's stream.
  try {
    const raw = deflateOptimal(data);
    if (process.env.MAKEFUN_DEBUG) {
      process.stderr.write(`[opt] raw=${raw === null ? 'null' : raw.length} best-zlib=${best.length}\n`);
    }
    if (raw !== null) {
      const wrapped = zlibWrap(raw, data);
      if (wrapped.length < best.length) {
        const back = inflateSync(wrapped);
        if (back.length === data.length && Buffer.compare(Buffer.from(data), back) === 0) best = wrapped;
        else if (process.env.MAKEFUN_DEBUG) process.stderr.write('[opt] verify FAILED\n');
      }
    }
  } catch (err) {
    if (process.env.MAKEFUN_DEBUG) process.stderr.write(`[opt] error: ${err && err.message}\n`);
    // Keep zlib's stream.
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Optimal-parse deflate (zopfli-style), written from scratch in this file.
// Produces a raw deflate stream for the given bytes; the caller wraps it in a
// zlib header/adler and keeps it only when it beats zlib's own stream and
// inflates back to exactly the input. Deterministic: no clock, no randomness.
// ---------------------------------------------------------------------------

// Length and distance code tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Code index of a match length (3..258) and of a distance (1..32768), precomputed.
const LEN_CODE = (() => {
  const t = new Uint8Array(259);
  for (let L = 3; L <= 258; L++) {
    let c = 28;
    while (c > 0 && L < LEN_BASE[c]) c--;
    t[L] = c;
  }
  return t;
})();
const DIST_CODE = (() => {
  const t = new Uint8Array(32769);
  for (let D = 1; D <= 32768; D++) {
    let c = 29;
    while (c > 0 && D < DIST_BASE[c]) c--;
    t[D] = c;
  }
  return t;
})();

// Fixed Huffman code lengths (RFC 1951).
const FIXED_LITLEN = (() => {
  const l = new Uint8Array(288);
  for (let s = 0; s < 288; s++) l[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return l;
})();
const FIXED_DIST = new Uint8Array(30).fill(5);

/** Canonical Huffman codes for `lengths` (Uint8Array), or null when the lengths do not form a usable code. */
function canonicalCodes(lengths) {
  let max = 0;
  let symbols = 0;
  for (const l of lengths) {
    if (l > 0) {
      symbols++;
      if (l > max) max = l;
    }
  }
  if (symbols === 0) return null;
  if (symbols === 1) {
    // A single code is written with one bit (RFC 1951 3.2.7).
    if (max !== 1) return null;
    const codes = new Uint32Array(lengths.length);
    return codes;
  }
  const blCount = new Array(max + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  let kraft = 0;
  for (let l = 1; l <= max; l++) kraft += blCount[l] / (1 << l);
  if (Math.abs(kraft - 1) > 1e-9) return null;
  const nextCode = new Array(max + 1).fill(0);
  let code = 0;
  for (let l = 1; l <= max; l++) {
    code = (code + blCount[l - 1]) << 1;
    nextCode[l] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = nextCode[l]++;
  }
  return codes;
}

/**
 * Length-limited Huffman code lengths by the package-merge algorithm: the
 * shortest lengths for the most frequent symbols, every length at most
 * `maxBits`, the Kraft sum exactly 1. Returns null when infeasible.
 */
function lengthLimitedLengths(freq, maxBits) {
  const m = freq.length;
  const lengths = new Uint8Array(m);
  const syms = [];
  for (let s = 0; s < m; s++) if (freq[s] > 0) syms.push(s);
  const k = syms.length;
  if (k === 0) return lengths;
  if (k === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  if (k > 1 << maxBits) return null;
  const order = [...syms].sort((a, b) => freq[a] - freq[b] || a - b);
  const orig = order.map((s) => ({ w: freq[s], members: [s] }));
  let cur = orig;
  for (let round = 0; round < maxBits - 1; round++) {
    const packaged = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      packaged.push({ w: cur[i].w + cur[i + 1].w, members: cur[i].members.concat(cur[i + 1].members) });
    }
    const merged = [];
    let a = 0;
    let b = 0;
    while (a < packaged.length && b < orig.length) {
      if (packaged[a].w <= orig[b].w) merged.push(packaged[a++]);
      else merged.push(orig[b++]);
    }
    while (a < packaged.length) merged.push(packaged[a++]);
    while (b < orig.length) merged.push(orig[b++]);
    cur = merged;
  }
  const take = cur.slice(0, 2 * k - 2);
  const count = new Uint8Array(m);
  for (const item of take) for (const s of item.members) count[s]++;
  for (const s of syms) lengths[s] = count[s];
  return lengths;
}

// Bit-reversal table for one byte.
const REV8 = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let r = 0;
    for (let b = 0; b < 8; b++) r = (r << 1) | ((i >> b) & 1);
    t[i] = r;
  }
  return t;
})();

/** Writes bits into a growing byte array: fields LSB-first, Huffman codes MSB-first. */
class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  put(value, count) {
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  putCode(code, len) {
    const rev = (REV8[code & 0xff] << 8) | REV8[(code >> 8) & 0xff];
    this.put((rev >> (16 - len)) & ((1 << len) - 1), len);
  }
  finish() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
    return Uint8Array.from(this.bytes);
  }
}

/** Adler-32 of bytes (zlib's checksum). */
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** Run-length encoding of a code-length sequence with symbols 16/17/18 (RFC 1951). */
function rleLengths(lengths) {
  const ops = [];
  let i = 0;
  const n = lengths.length;
  while (i < n) {
    const v = lengths[i];
    if (v === 0) {
      let run = 0;
      while (i + run < n && lengths[i + run] === 0) run++;
      let r = run;
      while (r >= 3) {
        if (r >= 11) {
          const take = Math.min(r, 138);
          ops.push({ sym: 18, extra: take - 11, bits: 7 });
          r -= take;
        } else {
          const take = Math.min(r, 10);
          ops.push({ sym: 17, extra: take - 3, bits: 3 });
          r -= take;
        }
      }
      for (let k = 0; k < r; k++) ops.push({ sym: 0, extra: 0, bits: 0 });
      i += run;
    } else {
      ops.push({ sym: v, extra: 0, bits: 0 });
      let run = 1;
      while (i + run < n && lengths[i + run] === v) run++;
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        ops.push({ sym: 16, extra: take - 3, bits: 2 });
        r -= take;
      }
      for (let k = 0; k < r; k++) ops.push({ sym: v, extra: 0, bits: 0 });
      i += run;
    }
  }
  return ops;
}

/**
 * Longest match at every position, from hash chains: for each position the
 * longest match (smallest distance on a tie) and the most recent match of
 * length at least 3 (smallest distance). Deterministic: fixed chain cap and
 * fixed early-exit length, never the clock.
 */
function buildMatches(data) {
  const n = data.length;
  const len = new Uint16Array(n);
  const dist = new Uint16Array(n);
  const altLen = new Uint16Array(n);
  const altDist = new Uint16Array(n);
  const HASH_SIZE = 1 << 18;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const MAX_CHAIN = 128;
  const NICE_LEN = 128;
  const hashAt = (i) => (Math.imul(((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) >>> 0, 2654435761) >>> 14) & 0x3ffff;
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = hashAt(i);
      const maxLen = Math.min(258, n - i);
      let bestLen = 0;
      let bestDist = 0;
      let aLen = 0;
      let aDist = 0;
      let j = head[h];
      let steps = 0;
      let first = true;
      while (j >= 0 && i - j <= 32768 && steps < MAX_CHAIN) {
        steps++;
        if (bestLen >= maxLen) break;
        // Quick reject: to beat bestLen the byte just past it must match.
        // (Starting the compare at bestLen without checking the bytes before
        // it would report matches that only share a tail.)
        if (bestLen > 0 && data[j + bestLen] !== data[i + bestLen]) {
          first = false;
          j = prev[j];
          continue;
        }
        let k = 0;
        while (k < maxLen && data[j + k] === data[i + k]) k++;
        if (first) {
          if (k >= 3) {
            aLen = k;
            aDist = i - j;
          }
          first = false;
        }
        if (k > bestLen) {
          bestLen = k;
          bestDist = i - j;
          if (bestLen >= NICE_LEN) break;
        }
        j = prev[j];
      }
      if (bestLen >= 3) {
        len[i] = bestLen;
        dist[i] = bestDist;
      }
      if (aLen >= 3) {
        altLen[i] = aLen;
        altDist[i] = aDist;
      }
      prev[i] = head[h];
      head[h] = i;
    }
  }
  return { len, dist, altLen, altDist };
}

/** Cost of a length and of a distance under a code-length table. */
function lenCostByLen(lenLen) {
  const t = new Int32Array(259);
  for (let L = 3; L <= 258; L++) t[L] = lenLen[257 + LEN_CODE[L]] + LEN_EXTRA[LEN_CODE[L]];
  return t;
}
function distCostByDist(distLen) {
  const t = new Int32Array(32769);
  for (let D = 1; D <= 32768; D++) t[D] = distLen[DIST_CODE[D]] + DIST_EXTRA[DIST_CODE[D]];
  return t;
}

/**
 * Cheapest path through one block under the given code lengths: at each
 * position a literal, or a match (lengths tried: longest, longest-1,
 * longest-2, 3) at either candidate distance. Returns the operations and
 * their cost in bits.
 */
function parseBlock(data, start, end, litLen, lenLen, distLen, m) {
  const INF = 1e9;
  const lenCost = lenCostByLen(lenLen);
  const distCost = distCostByDist(distLen);
  const bl = end - start;
  const cost = new Int32Array(bl + 1).fill(INF);
  const prevPos = new Int32Array(bl + 1);
  const decLen = new Uint16Array(bl + 1);
  const decDist = new Uint16Array(bl + 1);
  cost[0] = 0;
  for (let i = 0; i < bl; i++) {
    const c = cost[i];
    if (c === INF) continue;
    const p = start + i;
    const lc = litLen[data[p]];
    if (lc > 0) {
      const nc = c + lc;
      if (nc < cost[i + 1]) {
        cost[i + 1] = nc;
        prevPos[i + 1] = i;
        decLen[i + 1] = 1;
        decDist[i + 1] = 0;
      }
    }
    const rem = bl - i;
    if (rem >= 3 && p + 2 < data.length) {
      for (let cand = 0; cand < 2; cand++) {
        const L0 = cand === 0 ? m.len[p] : m.altLen[p];
        const D = cand === 0 ? m.dist[p] : m.altDist[p];
        if (L0 < 3 || D === 0) continue;
        const dc = distCost[D];
        if (dc >= INF || dc <= 0) continue;
        const maxL = Math.min(L0, rem);
        for (const L of [maxL, maxL - 1, maxL - 2, 3]) {
          if (L < 3 || L > maxL) continue;
          const lcc = lenCost[L];
          if (lcc <= 0) continue;
          const nc = c + lcc + dc;
          if (nc < cost[i + L]) {
            cost[i + L] = nc;
            prevPos[i + L] = i;
            decLen[i + L] = L;
            decDist[i + L] = D;
          }
        }
      }
    }
  }
  const ops = [];
  let j = bl;
  while (j > 0) {
    const i = prevPos[j];
    const L = decLen[j];
    if (L === 1) ops.push({ lit: data[start + i] });
    else ops.push({ len: L, dist: decDist[j] });
    j = i;
  }
  ops.reverse();
  return { ops, cost: cost[bl] };
}

function countFreqs(ops) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (const op of ops) {
    if (op.lit !== undefined) litFreq[op.lit]++;
    else {
      litFreq[257 + LEN_CODE[op.len]]++;
      distFreq[DIST_CODE[op.dist]]++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

/** Bits a parse costs under fixed Huffman tables. */
function fixedBits(ops) {
  let bits = 3;
  for (const op of ops) {
    if (op.lit !== undefined) bits += FIXED_LITLEN[op.lit];
    else {
      const lc = LEN_CODE[op.len];
      bits += FIXED_LITLEN[257 + lc] + LEN_EXTRA[lc];
      const dc = DIST_CODE[op.dist];
      bits += 5 + DIST_EXTRA[dc];
    }
  }
  return bits + FIXED_LITLEN[256];
}

/** Emit one block's operations with fixed Huffman codes. */
const FIXED_LIT_CODE = canonicalCodes(FIXED_LITLEN);
function emitFixed(w, ops, last) {
  w.put(last ? 1 : 0, 1);
  w.put(1, 2);
  for (const op of ops) {
    if (op.lit !== undefined) w.putCode(FIXED_LIT_CODE[op.lit], FIXED_LITLEN[op.lit]);
    else {
      const lc = LEN_CODE[op.len];
      w.putCode(FIXED_LIT_CODE[257 + lc], FIXED_LITLEN[257 + lc]);
      w.put(op.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE[op.dist];
      w.putCode(dc, 5); // fixed distance codes are 5-bit Huffman codes, MSB-first
      w.put(op.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.putCode(FIXED_LIT_CODE[256], FIXED_LITLEN[256]);
}

/** Emit one block's operations with dynamic Huffman codes. Returns false when the code is unusable. */
function emitDynamic(w, ops, last, litLen, distLen) {
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  if (litCode === null || distCode === null) return false;
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  const rle = rleLengths(all);
  const clFreq = new Uint32Array(19);
  for (const op of rle) clFreq[op.sym]++;
  const clLen = lengthLimitedLengths(clFreq, 7);
  if (clLen === null) return false;
  const clCode = canonicalCodes(clLen);
  if (clCode === null) return false;
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[ORDER[hclen - 1]] === 0) hclen--;
  w.put(last ? 1 : 0, 1);
  w.put(2, 2);
  w.put(hlit - 257, 5);
  w.put(hdist - 1, 5);
  w.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.put(clLen[ORDER[k]], 3);
  for (const op of rle) {
    w.putCode(clCode[op.sym], clLen[op.sym]);
    if (op.bits > 0) w.put(op.extra, op.bits);
  }
  for (const op of ops) {
    if (op.lit !== undefined) w.putCode(litCode[op.lit], litLen[op.lit]);
    else {
      const lc = LEN_CODE[op.len];
      w.putCode(litCode[257 + lc], litLen[257 + lc]);
      w.put(op.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE[op.dist];
      w.putCode(distCode[dc], distLen[dc]);
      w.put(op.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.putCode(litCode[256], litLen[256]);
  return true;
}

/** Add a frequency of 1 to every symbol the next parse could need but the given
 * parse never used: every byte present in the block, and every length and
 * distance a candidate match could take. */
function addPhantoms(data, start, end, m, litFreq, distFreq) {
  const present = new Uint8Array(256);
  for (let p = start; p < end; p++) present[data[p]] = 1;
  for (let b = 0; b < 256; b++) if (present[b] && litFreq[b] === 0) litFreq[b] = 1;
  for (let p = start; p < end; p++) {
    for (const L0 of [m.len[p], m.altLen[p]]) {
      if (L0 < 3) continue;
      for (const L of [L0, L0 - 1, L0 - 2, 3]) {
        if (L >= 3 && p + L <= end) {
          const s = 257 + LEN_CODE[Math.min(L, 258)];
          if (litFreq[s] === 0) litFreq[s] = 1;
        }
      }
    }
    for (const D of [m.dist[p], m.altDist[p]]) {
      if (D > 0) {
        const s = DIST_CODE[D];
        if (distFreq[s] === 0) distFreq[s] = 1;
      }
    }
  }
}

/**
 * Optimal-parse deflate of `data` as a raw deflate stream (no zlib wrapper),
 * or null when it cannot be built. Three passes per block: fixed costs, then
 * the dynamic code of the previous pass's parse, twice. The block is emitted
 * with the code of its final parse's own frequencies, fixed or dynamic,
 * whichever is smaller in bits.
 */
function deflateOptimal(data) {
  const n = data.length;
  if (n === 0) return null;
  const m = buildMatches(data);
  const BLOCK = 524288;
  const w = new BitWriter();
  for (let start = 0; start < n; start += BLOCK) {
    const end = Math.min(n, start + BLOCK);
    const last = end === n;
    const pass1 = parseBlock(data, start, end, FIXED_LITLEN, FIXED_LITLEN, FIXED_DIST, m);
    let ops = pass1.ops;
    let litLen = null;
    let distLen = null;
    for (let iter = 0; iter < 2; iter++) {
      const { litFreq, distFreq } = countFreqs(ops);
      addPhantoms(data, start, end, m, litFreq, distFreq);
      const ll = lengthLimitedLengths(litFreq, 15);
      const dl = lengthLimitedLengths(distFreq, 15);
      if (ll === null || dl === null) break;
      litLen = ll;
      distLen = dl;
      const pass = parseBlock(data, start, end, litLen, litLen, distLen, m);
      if (pass.cost >= 1e9) break;
      ops = pass.ops;
    }
    const hasMatch = ops.some((op) => op.len !== undefined);
    if (litLen === null || distLen === null || !hasMatch) {
      emitFixed(w, pass1.ops, last);
      continue;
    }
    // The code of the final parse's own frequencies.
    const { litFreq, distFreq } = countFreqs(ops);
    addPhantoms(data, start, end, m, litFreq, distFreq);
    const finalLitLen = lengthLimitedLengths(litFreq, 15);
    const finalDistLen = lengthLimitedLengths(distFreq, 15);
    if (finalLitLen === null || finalDistLen === null) {
      emitFixed(w, pass1.ops, last);
      continue;
    }
    litLen = finalLitLen;
    distLen = finalDistLen;
    // Cost the dynamic emission against the fixed one.
    let dynBits = 3 + 5 + 5 + 4;
    let hlit = 286;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    const all = new Uint8Array(hlit + hdist);
    all.set(litLen.subarray(0, hlit), 0);
    all.set(distLen.subarray(0, hdist), hlit);
    const rle = rleLengths(all);
    const clFreq = new Uint32Array(19);
    for (const op of rle) clFreq[op.sym]++;
    const clLen = lengthLimitedLengths(clFreq, 7);
    if (clLen === null) {
      emitFixed(w, pass1.ops, last);
      continue;
    }
    const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    let hclen = 19;
    while (hclen > 4 && clLen[ORDER[hclen - 1]] === 0) hclen--;
    dynBits += hclen * 3;
    for (const op of rle) dynBits += clLen[op.sym] + op.bits;
    let usable = true;
    for (const op of ops) {
      if (op.lit !== undefined) {
        if (litLen[op.lit] === 0) usable = false;
        dynBits += litLen[op.lit];
      } else {
        const lc = LEN_CODE[op.len];
        const dc = DIST_CODE[op.dist];
        if (litLen[257 + lc] === 0 || distLen[dc] === 0) usable = false;
        dynBits += litLen[257 + lc] + LEN_EXTRA[lc];
        dynBits += distLen[dc] + DIST_EXTRA[dc];
      }
    }
    dynBits += litLen[256];
    if (!usable || dynBits >= fixedBits(pass1.ops)) {
      emitFixed(w, pass1.ops, last);
      continue;
    }
    if (!emitDynamic(w, ops, last, litLen, distLen)) emitFixed(w, pass1.ops, last);
  }
  return w.finish();
}

/** Wrap a raw deflate stream in a zlib stream. */
function zlibWrap(raw, data) {
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(2 + raw.length, adler32(data));
  return out;
}

// ---------------------------------------------------------------------------
// Main: answer every instance in /input as /output/<id>/image.png.
// ---------------------------------------------------------------------------
function encode(rgba, width, height) {
  const winner = screen(rgba, width, height);
  const idat = hardest(winner.data, winner.zlib);
  return pngOfForm(width, height, winner.form, new Uint8Array(idat.buffer, idat.byteOffset, idat.length));
}

for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  let out;
  try {
    const image = decodePng(new Uint8Array(readFileSync(inPath)));
    out = encode(image.rgba, image.width, image.height);
  } catch {
    // Fall back to the input file itself: it is a valid stored PNG in format.
    out = readFileSync(inPath);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}

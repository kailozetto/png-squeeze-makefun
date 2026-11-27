// png-squeeze: re-encode each screenshot PNG losslessly, as small as possible.
//
// For every instance the program decodes the stored RGBA PNG, then tries the
// lossless layouts the checker accepts (palette, grey, grey+alpha, RGB, RGBA),
// filters every row with a per-row search, deflates each candidate with zlib
// level 9 under more than one strategy, and writes the smallest result.
// Everything is a pure function of the input bytes: two runs agree exactly.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as ZC } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC32 ----------
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

// ---------- PNG decode (bit depth 8, colour types 0/2/3/4/6) ----------
interface Image {
  width: number;
  height: number;
  rgba: Uint8Array; // width*height*4
}
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function decodePng(buf: Uint8Array): Image {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  while (pos + 8 <= buf.length) {
    const len = dv.getUint32(pos);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = dv.getUint32(pos + 8);
      height = dv.getUint32(pos + 12);
      colorType = buf[pos + 17];
    } else if (type === 'PLTE') palette = data.slice();
    else if (type === 'tRNS') trns = data.slice();
    else if (type === 'IDAT') {
      idat.push(data.slice());
      idatLen += len;
    } else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const joined = new Uint8Array(idatLen);
  let off = 0;
  for (const part of idat) {
    joined.set(part, off);
    off += part.length;
  }
  const raw = inflateSync(joined);
  const channels = colorType === 0 || colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 2 ? 3 : 4;
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const row = raw.slice(rowStart + 1, rowStart + 1 + stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? row[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      if (filter === 1) row[i] = (row[i] + a) & 0xff;
      else if (filter === 2) row[i] = (row[i] + b) & 0xff;
      else if (filter === 3) row[i] = (row[i] + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) row[i] = (row[i] + paeth(a, b, c)) & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const s = x * channels;
      const d = (y * width + x) * 4;
      if (colorType === 6) {
        rgba[d] = row[s];
        rgba[d + 1] = row[s + 1];
        rgba[d + 2] = row[s + 2];
        rgba[d + 3] = row[s + 3];
      } else if (colorType === 2) {
        rgba[d] = row[s];
        rgba[d + 1] = row[s + 1];
        rgba[d + 2] = row[s + 2];
        rgba[d + 3] = 255;
      } else if (colorType === 0) {
        rgba[d] = rgba[d + 1] = rgba[d + 2] = row[s];
        rgba[d + 3] = 255;
      } else if (colorType === 4) {
        rgba[d] = rgba[d + 1] = rgba[d + 2] = row[s];
        rgba[d + 3] = row[s + 1];
      } else {
        // palette
        const idx = row[s];
        rgba[d] = palette![idx * 3];
        rgba[d + 1] = palette![idx * 3 + 1];
        rgba[d + 2] = palette![idx * 3 + 2];
        rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev = row;
  }
  return { width, height, rgba };
}

// ---------- filtering ----------
// Filter one image given as rows of `bpp`-byte pixels; returns the filtered
// stream (filter byte + filtered row bytes) for the chosen per-row mode.
type FilterMode = 'msad' | 'mdl' | 'pairs' | 'none' | 'sub' | 'up' | 'paeth';

function filterImage(
  rows: Uint8Array, // height * stride, unfiltered scanlines without filter bytes
  width: number,
  height: number,
  stride: number,
  bpp: number,
  mode: FilterMode,
): Uint8Array {
  const out = new Uint8Array(height * (stride + 1));
  const fixed = mode === 'none' ? 0 : mode === 'sub' ? 1 : mode === 'up' ? 2 : mode === 'paeth' ? 4 : -1;
  const cand = new Uint8Array(stride);
  const counts = new Int32Array(256);
  const pairSeen = new Int32Array(65536);
  let pairStamp = 0;
  // MDL mode: a running byte histogram of the filtered stream so far; a row's
  // cost is its code length under the histogram including the row itself,
  // which tracks what the deflate Huffman stage will actually pay.
  const global = new Float64Array(256).fill(1);
  let globalTotal = 256;
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = rows.subarray(y * stride, (y + 1) * stride);
    let bestFilter = 0;
    let bestCost = Infinity;
    let bestRow: Uint8Array | null = null;
    const firstF = fixed >= 0 ? fixed : 0;
    const lastF = fixed >= 0 ? fixed : 4;
    for (let f = firstF; f <= lastF; f++) {
      let cost = 0;
      if (mode === 'mdl' || mode === 'pairs') counts.fill(0);
      if (mode === 'pairs') pairStamp++;
      for (let i = 0; i < stride; i++) {
        const x = row[i];
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        let v: number;
        if (f === 0) v = x;
        else if (f === 1) v = (x - a) & 0xff;
        else if (f === 2) v = (x - b) & 0xff;
        else if (f === 3) v = (x - ((a + b) >> 1)) & 0xff;
        else v = (x - paeth(a, b, c)) & 0xff;
        cand[i] = v;
        if (mode === 'msad') cost += v < 128 ? v : 256 - v;
        else if (mode === 'mdl') counts[v]++;
        else if (mode === 'pairs' && i > 0) {
          const pair = (cand[i - 1] << 8) | v;
          if (pairSeen[pair] !== pairStamp) {
            pairSeen[pair] = pairStamp;
            cost++;
          }
        }
      }
      if (mode === 'mdl') {
        cost = 0;
        const denom = globalTotal + stride;
        for (let i = 0; i < 256; i++) {
          const n = counts[i];
          if (n > 0) cost -= n * Math.log2((global[i] + n) / denom);
        }
      }
      if (cost < bestCost) {
        bestCost = cost;
        bestFilter = f;
        bestRow = cand.slice();
      }
    }
    if (mode === 'mdl') {
      // fold the chosen row into the running histogram
      for (let i = 0; i < stride; i++) global[bestRow![i]]++;
      globalTotal += stride;
    }
    const o = y * (stride + 1);
    out[o] = bestFilter;
    out.set(bestRow!, o + 1);
    prev = row;
  }
  return out;
}

// ---------- PNG encode ----------
function encodePng(
  width: number,
  height: number,
  colorType: number,
  extra: Uint8Array[], // PLTE / tRNS chunks already built, in order
  idatData: Uint8Array,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  const parts: Uint8Array[] = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...extra,
    chunk('IDAT', idatData),
    chunk('IEND', new Uint8Array(0)),
  ];
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// Try one pixel layout; returns the smallest complete PNG for it. Unfiltered
// rows are a real candidate: on flat, few-colour content the raw stream's
// repeated pixels give the deflate match finder far more than filtering does.
function tryLayout(
  width: number,
  height: number,
  colorType: number,
  rows: Uint8Array,
  bpp: number,
  extra: Uint8Array[],
): Uint8Array {
  const stride = width * bpp;
  const isPalette = colorType === 3;
  // memLevel 8 sometimes beats 9 outright (it changes zlib's match search),
  // so the strong streams are weighed at both.
  const D9 = ZC.Z_DEFAULT_STRATEGY;
  const F9 = ZC.Z_FILTERED;
  const plan: [FilterMode, { level: number; memLevel: number; strategy: number }[]][] = isPalette
    ? [
        ['none', [{ level: 9, memLevel: 9, strategy: D9 }]],
        ['msad', [{ level: 9, memLevel: 9, strategy: F9 }]],
        ['mdl', [{ level: 9, memLevel: 9, strategy: F9 }, { level: 9, memLevel: 9, strategy: D9 }]],
      ]
    : [
        ['none', [{ level: 9, memLevel: 9, strategy: D9 }, { level: 9, memLevel: 8, strategy: D9 }]],
        ['paeth', [{ level: 9, memLevel: 8, strategy: F9 }, { level: 9, memLevel: 8, strategy: D9 }]],
        ['msad', [{ level: 9, memLevel: 9, strategy: F9 }, { level: 9, memLevel: 8, strategy: F9 }]],
        ['mdl', [{ level: 9, memLevel: 9, strategy: F9 }, { level: 9, memLevel: 8, strategy: F9 }]],
      ];
  let best: Uint8Array | null = null;
  for (const [mode, optsList] of plan) {
    const filtered = filterImage(rows, width, height, stride, bpp, mode);
    for (const o of optsList) {
      const z = deflateSync(filtered, o);
      const png = encodePng(width, height, colorType, extra, z);
      if (!best || png.length < best.length) best = png;
    }
  }
  return best!;
}

// ---------- per-image optimisation ----------
function squeeze(img: Image): Uint8Array {
  const { width, height, rgba } = img;
  const npix = width * height;
  const hist = new Map<number, number>();
  let allOpaque = true;
  let allGrey = true;
  // tRNS-key candidacy: every non-opaque pixel fully transparent, all sharing
  // one RGB value that no opaque pixel uses.
  let trnsKey = -1;
  let trnsKeyOk = true;
  const opaqueRgb = new Set<number>();
  for (let i = 0; i < npix; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    hist.set(key, (hist.get(key) ?? 0) + 1);
    const rgb = (r << 16) | (g << 8) | b;
    if (a === 255) opaqueRgb.add(rgb);
    else if (a !== 0) trnsKeyOk = false;
    else if (trnsKey === -1) trnsKey = rgb;
    else if (trnsKey !== rgb) trnsKeyOk = false;
  }
  if (trnsKeyOk && trnsKey >= 0 && opaqueRgb.has(trnsKey)) trnsKeyOk = false;

  let best: Uint8Array | null = null;
  const consider = (png: Uint8Array) => {
    if (!best || png.length < best.length) best = png;
  };

  // Palette layout when the colour count allows it.
  if (hist.size <= 256) {
    const entries = [...hist.entries()];
    const orderings: [number, number][][] = [];
    // A: partial-alpha entries first (short tRNS), then by frequency.
    orderings.push(
      entries
        .slice()
        .sort((p, q) => {
          const pa = (p[0] & 0xff) < 255 ? 0 : 1;
          const qa = (q[0] & 0xff) < 255 ? 0 : 1;
          return pa - qa || q[1] - p[1];
        })
        .map((e) => e),
    );
    // B: by frequency alone.
    orderings.push(entries.slice().sort((p, q) => q[1] - p[1]).map((e) => e));
    // C: by colour value (keeps similar colours adjacent for the filters).
    orderings.push(entries.slice().sort((p, q) => p[0] - q[0]).map((e) => e));
    // D: partial-alpha first by alpha, then by luminance (the scale's order).
    orderings.push(
      entries
        .slice()
        .sort((p, q) => {
          const pa = (p[0] & 0xff) < 255 ? 0 : 1;
          const qa = (q[0] & 0xff) < 255 ? 0 : 1;
          if (pa !== qa) return pa - qa;
          if (pa === 0 && (p[0] & 0xff) !== (q[0] & 0xff)) return (p[0] & 0xff) - (q[0] & 0xff);
          const lp = 299 * ((p[0] >>> 24) & 0xff) + 587 * ((p[0] >>> 16) & 0xff) + 114 * ((p[0] >>> 8) & 0xff);
          const lq = 299 * ((q[0] >>> 24) & 0xff) + 587 * ((q[0] >>> 16) & 0xff) + 114 * ((q[0] >>> 8) & 0xff);
          return lp - lq || p[0] - q[0];
        })
        .map((e) => e),
    );
    const seenOrders = new Set<string>();
    for (const ord of orderings) {
      const sig = ord.map((e) => e[0]).join(',');
      if (seenOrders.has(sig)) continue;
      seenOrders.add(sig);
      const indexOf = new Map<number, number>();
      const plte = new Uint8Array(ord.length * 3);
      let lastAlpha = -1;
      ord.forEach(([key], idx) => {
        indexOf.set(key, idx);
        plte[idx * 3] = (key >>> 24) & 0xff;
        plte[idx * 3 + 1] = (key >>> 16) & 0xff;
        plte[idx * 3 + 2] = (key >>> 8) & 0xff;
        if ((key & 0xff) < 255) lastAlpha = idx;
      });
      const rows = new Uint8Array(npix);
      for (let i = 0; i < npix; i++) {
        const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
        rows[i] = indexOf.get(key)!;
      }
      const extra: Uint8Array[] = [chunk('PLTE', plte)];
      if (lastAlpha >= 0) {
        const trns = new Uint8Array(lastAlpha + 1);
        ord.forEach(([key], idx) => {
          if (idx <= lastAlpha) trns[idx] = key & 0xff;
        });
        extra.push(chunk('tRNS', trns));
      }
      consider(tryLayout(width, height, 3, rows, 1, extra));
    }
  }

  if (allGrey && allOpaque) {
    const rows = new Uint8Array(npix);
    for (let i = 0; i < npix; i++) rows[i] = rgba[i * 4];
    consider(tryLayout(width, height, 0, rows, 1, []));
  } else if (allGrey) {
    const rows = new Uint8Array(npix * 2);
    for (let i = 0; i < npix; i++) {
      rows[i * 2] = rgba[i * 4];
      rows[i * 2 + 1] = rgba[i * 4 + 3];
    }
    consider(tryLayout(width, height, 4, rows, 2, []));
  }

  if (allOpaque) {
    const rows = new Uint8Array(npix * 3);
    for (let i = 0; i < npix; i++) {
      rows[i * 3] = rgba[i * 4];
      rows[i * 3 + 1] = rgba[i * 4 + 1];
      rows[i * 3 + 2] = rgba[i * 4 + 2];
    }
    consider(tryLayout(width, height, 2, rows, 3, []));
  } else if (trnsKeyOk && trnsKey >= 0) {
    // One transparent colour and everything else opaque: key it with tRNS and
    // drop the alpha channel entirely.
    if (allGrey) {
      const rows = new Uint8Array(npix);
      for (let i = 0; i < npix; i++) rows[i] = rgba[i * 4];
      const trns = new Uint8Array([0, (trnsKey >> 8) & 0xff]);
      consider(tryLayout(width, height, 0, rows, 1, [chunk('tRNS', trns)]));
    } else {
      const rows = new Uint8Array(npix * 3);
      for (let i = 0; i < npix; i++) {
        rows[i * 3] = rgba[i * 4];
        rows[i * 3 + 1] = rgba[i * 4 + 1];
        rows[i * 3 + 2] = rgba[i * 4 + 2];
      }
      const trns = new Uint8Array([
        0, (trnsKey >> 16) & 0xff,
        0, (trnsKey >> 8) & 0xff,
        0, trnsKey & 0xff,
      ]);
      consider(tryLayout(width, height, 2, rows, 3, [chunk('tRNS', trns)]));
    }
    consider(tryLayout(width, height, 6, rgba, 4, []));
  } else {
    consider(tryLayout(width, height, 6, rgba, 4, []));
  }

  return best!;
}

// ---------- main ----------
const ids = readdirSync(INPUT_DIR).sort();
for (const id of ids) {
  const img = decodePng(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const png = squeeze(img);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}

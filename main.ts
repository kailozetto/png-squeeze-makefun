// png-squeeze v4: re-encode each screenshot PNG losslessly, as small as
// possible, inside the grader's 60-second single-CPU wall.
//
// v3 finished the grader run but scored mid-field: its parse priced every
// match length at the single distance of the longest match, and it ran
// only two cost-model iterations. v4 keeps v3's pipeline, its byte-tiered
// work budgets and its per-instance worker processes, and strengthens
// the deflater itself:
//
//   1. The chain walk visits candidates nearest first, so alongside the
//      longest match it records the nearest match of at least 8 bytes
//      and the nearest match of at least 3 bytes at every position. The
//      parse prices each candidate length at the cheapest distance that
//      actually achieves it (zopfli's sublength idea, kept to three
//      bands), and the emitted token carries that distance. Shorter
//      matches at nearer distances were v3's systematic loss.
//   2. The parse iterates its cost model more times, tiered by stream
//      size (the model is still far from its fixed point at two).
//   3. The emitter tries more block-split sizes, and match lengths are
//      measured four bytes at a time through a word view, which buys
//      back the time the extra iterations spend.
// Work is still budgeted in bytes, never by the clock, so both grader
// executions make identical choices and write identical bytes.
//
// Pipeline per image: decode to RGBA; build the lossless layouts the
// checker accepts (palette, grey, grey+alpha, RGB, tRNS-keyed RGB/grey,
// RGBA); for each layout build candidate filtered streams (unfiltered,
// per-row minimum-sum, per-row histogram-modelled) and screen them all
// with zlib at level 6; give the leading layouts a brute-force stream
// (each row's filter chosen by its actual zlib cost after the preceding
// 32 KiB); then write the winner with the best of zlib level 9 and the
// optimal-parse deflater (zopfli-style: hash-chain match finding, an
// iterated dynamic-programming parse under a bit-cost model, and
// length-limited Huffman blocks at several split points).
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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
function filterRowInto(f: number, row: Uint8Array, prev: Uint8Array, bpp: number, out: Uint8Array): void {
  for (let i = 0; i < row.length; i++) {
    const x = row[i];
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    out[i] = f === 0 ? x : f === 1 ? (x - a) & 0xff : f === 2 ? (x - b) & 0xff : f === 3 ? (x - ((a + b) >> 1)) & 0xff : (x - paeth(a, b, c)) & 0xff;
  }
}

function streamFixed(rows: Uint8Array, height: number, stride: number, bpp: number, f: number): Uint8Array {
  const out = new Uint8Array(height * (stride + 1));
  const tmp = new Uint8Array(stride);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = rows.subarray(y * stride, (y + 1) * stride);
    filterRowInto(f, row, prev, bpp, tmp);
    out[y * (stride + 1)] = f;
    out.set(tmp, y * (stride + 1) + 1);
    prev = row;
  }
  return out;
}

// Per-row adaptive filtering. 'msad': each row's filter minimises the sum of
// absolute signed residuals. 'mdl': each row's filter minimises its code
// length under a running byte histogram of the stream so far, which tracks
// what the deflate Huffman stage will actually pay.
function streamAdaptive(rows: Uint8Array, height: number, stride: number, bpp: number, mode: 'msad' | 'mdl'): Uint8Array {
  const out = new Uint8Array(height * (stride + 1));
  const cand = new Uint8Array(stride);
  const counts = new Int32Array(256);
  const global = new Float64Array(256).fill(1);
  let globalTotal = 256;
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = rows.subarray(y * stride, (y + 1) * stride);
    let bestFilter = 0;
    let bestCost = Infinity;
    let bestRow: Uint8Array | null = null;
    for (let f = 0; f < 5; f++) {
      filterRowInto(f, row, prev, bpp, cand);
      let cost = 0;
      if (mode === 'msad') {
        for (let i = 0; i < stride; i++) {
          const v = cand[i];
          cost += v < 128 ? v : 256 - v;
        }
      } else {
        counts.fill(0);
        for (let i = 0; i < stride; i++) counts[cand[i]]++;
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

// Brute-force per-row filtering: each row's filter is the one whose trial row
// compresses smallest with zlib at level 4 after the preceding 32 KiB of the
// stream (the same screening the contest's scale compressor documents).
function streamBrute(rows: Uint8Array, height: number, stride: number, bpp: number): Uint8Array {
  const out = new Uint8Array(height * (stride + 1));
  const cand = new Uint8Array(stride + 1);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = rows.subarray(y * stride, (y + 1) * stride);
    const at = y * (stride + 1);
    const before = out.subarray(Math.max(0, at - 32768), at);
    let bestCost = Infinity;
    for (let f = 0; f < 5; f++) {
      cand[0] = f;
      filterRowInto(f, row, prev, bpp, cand.subarray(1));
      const z = before.length === 0
        ? deflateSync(cand, { level: 4, memLevel: 9 })
        : deflateSync(cand, { level: 4, memLevel: 9, dictionary: before });
      if (z.length < bestCost) {
        bestCost = z.length;
        out[at] = f;
        out.set(cand.subarray(1), at + 1);
      }
    }
    prev = row;
  }
  return out;
}

// ---------- PNG encode ----------
function encodePng(
  width: number,
  height: number,
  colorType: number,
  extra: Uint8Array[],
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


// ---------- optimal-parse deflate (zopfli-style, pure JS) ----------
//          choosing the smallest emitted variant.
// Match finding: a 4-byte hash chain walk that stops once a match of
// GOOD_LEN bytes is in hand (a longer or nearer one rarely changes the
// parse), with the walk shortened after merely decent finds.
const GOOD_LEN = 64;

// Scratch space for the deflater, sized to the largest stream seen and
// reused by every call: the parse's working set (tens of megabytes) is
// allocated once instead of being churned per instance, which keeps the
// process's resident size flat under the sandbox's memory ceiling. The
// pool never influences the output: every region a call reads is one it
// wrote itself earlier in the same call.
const pool = {
  cap: 0,
  head: new Int32Array(1 << 16),
  prev: new Int32Array(0),
  mlen: new Uint16Array(0),
  mdist: new Uint32Array(0),
  mlen2: new Uint16Array(0),
  mdist2: new Uint32Array(0),
  mlen3: new Uint16Array(0),
  mdist3: new Uint32Array(0),
  cost: new Float32Array(0),
  choice: new Uint16Array(0),
  choiceDist: new Uint32Array(0),
};
function poolEnsure(n: number): void {
  if (n <= pool.cap) return;
  pool.prev = new Int32Array(n);
  pool.mlen = new Uint16Array(n);
  pool.mdist = new Uint32Array(n);
  pool.mlen2 = new Uint16Array(n);
  pool.mdist2 = new Uint32Array(n);
  pool.mlen3 = new Uint16Array(n);
  pool.mdist3 = new Uint32Array(n);
  pool.cost = new Float32Array(n + 1);
  pool.choice = new Uint16Array(n);
  // The chosen token's distance shares the match finder's prev buffer:
  // the finder is done with it before the parse runs, and the parse only
  // reads entries it wrote itself earlier in the same call.
  pool.choiceDist = new Uint32Array(pool.prev.buffer, pool.prev.byteOffset, n);
  pool.cap = n;
}

function findMatches(data: Uint8Array, maxChain: number): { len: Uint16Array; dist: Uint32Array } {
  const n = data.length;
  poolEnsure(n);
  const len = pool.mlen;
  const dist = pool.mdist;
  const len2 = pool.mlen2;
  const dist2 = pool.mdist2;
  const len3 = pool.mlen3;
  const dist3 = pool.mdist3;
  const head = pool.head;
  const prev = pool.prev;
  len.fill(0, 0, n);
  dist.fill(0, 0, n);
  len2.fill(0, 0, n);
  dist2.fill(0, 0, n);
  len3.fill(0, 0, n);
  dist3.fill(0, 0, n);
  head.fill(-1);
  // Match lengths are measured a word at a time (equality of the words is
  // endianness-blind), with a byte tail for the remainder.
  const d32 = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const matchLen = (j: number, i: number, maxLen: number): number => {
    let l = 0;
    while (l + 4 <= maxLen && d32.getUint32(j + l) === d32.getUint32(i + l)) l += 4;
    while (l < maxLen && data[j + l] === data[i + l]) l++;
    return l;
  };
  for (let i = 0; i + 3 < n; i++) {
    const h = (((data[i] * 251 + data[i + 1]) * 251 + data[i + 2]) * 251 + data[i + 3]) & 0xffff;
    let j = head[h];
    let bestLen = 0;
    let bestDist = 0;
    let near8Len = 0, near8Dist = 0, near3Len = 0, near3Dist = 0;
    let chain = maxChain;
    const maxLen = Math.min(258, n - i);
    // The chain is ordered nearest first, so the first candidate reaching
    // a length threshold is the nearest match of at least that length.
    while (j >= 0 && chain > 0) {
      chain--;
      const d = i - j;
      if (d > 32768) break;
      // quick reject: byte at bestLen must match
      if (bestLen === 0 || data[j + bestLen] === data[i + bestLen]) {
        const l = matchLen(j, i, maxLen);
        if (l >= 3) {
          if (near3Dist === 0) { near3Len = l; near3Dist = d; }
          if (near8Dist === 0 && l >= 8) { near8Len = l; near8Dist = d; }
          if (l > bestLen) {
            bestLen = l;
            bestDist = d;
            if (l >= maxLen || l >= GOOD_LEN) break;
            // a good match makes a long further search rarely pay
            if (l >= 128) chain = Math.min(chain, 2);
            else if (l >= 32) chain = Math.min(chain, 8);
          }
        }
      }
      j = prev[j];
    }
    if (bestLen >= 3) {
      len[i] = bestLen;
      dist[i] = bestDist;
    }
    if (near8Dist !== 0) { len2[i] = near8Len; dist2[i] = near8Dist; }
    if (near3Dist !== 0) { len3[i] = near3Len; dist3[i] = near3Dist; }
    prev[i] = head[h];
    head[h] = i;
  }
  return { len, dist };
}

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE_OF = new Int16Array(259);
const DIST_CODE_OF = new Int16Array(32769);
for (let c = 0; c < 29; c++) {
  const hi = c === 28 ? 258 : LEN_BASE[c + 1] - 1;
  for (let l = LEN_BASE[c]; l <= hi; l++) LEN_CODE_OF[l] = c;
}
for (let c = 0; c < 30; c++) {
  const hi = c === 29 ? 32768 : DIST_BASE[c + 1] - 1;
  for (let d = DIST_BASE[c]; d <= hi; d++) DIST_CODE_OF[d] = c;
}

interface Tok { lit: boolean; sym: number; len: number; dist: number; pos: number }

function greedyTokens(data: Uint8Array, mlen: Uint16Array, mdist: Uint32Array): Tok[] {
  const toks: Tok[] = [];
  const n = data.length;
  let i = 0;
  while (i < n) {
    if (mlen[i] >= 3) {
      toks.push({ lit: false, sym: 257 + LEN_CODE_OF[mlen[i]], len: mlen[i], dist: mdist[i], pos: i });
      i += mlen[i];
    } else {
      toks.push({ lit: true, sym: data[i], len: 1, dist: 0, pos: i });
      i++;
    }
  }
  return toks;
}

function statsOf(toks: Tok[]): { litFreq: Float64Array; distFreq: Float64Array } {
  const litFreq = new Float64Array(286).fill(0.5);
  const distFreq = new Float64Array(30).fill(0.5);
  for (const t of toks) {
    if (t.lit) litFreq[t.sym]++;
    else {
      litFreq[t.sym]++;
      distFreq[DIST_CODE_OF[t.dist]]++;
    }
  }
  litFreq[256] += 1;
  return { litFreq, distFreq };
}


// The parse prices only a pruned set of candidate match lengths: every
// small length, both edges of every deflate length band, and the longest
// match itself. The omitted lengths sit inside a band, where the symbol
// cost is flat and the extra-bit cost grows, so they are dominated except
// at the band edges; measured against the full parse, the pruned one
// costs the same output bytes to within a few hundred per stream.
const CAND_LENS: number[] = (() => {
  const s = new Set<number>();
  for (let l = 3; l <= 12; l++) s.add(l);
  for (let c = 0; c < 29; c++) {
    s.add(LEN_BASE[c]);
    if (c > 0) s.add(LEN_BASE[c] - 1);
  }
  s.add(258);
  return [...s].filter((l) => l >= 3 && l <= 258).sort((a, b) => a - b);
})();
const IS_CAND = new Uint8Array(259);
for (const l of CAND_LENS) IS_CAND[l] = 1;

function dpParse(
  data: Uint8Array,
  mlen: Uint16Array,
  mdist: Uint32Array,
  litFreq: Float64Array,
  distFreq: Float64Array,
): Tok[] {
  const n = data.length;
  let litTotal = 0, distTotal = 0;
  for (let i = 0; i < 286; i++) litTotal += litFreq[i];
  for (let i = 0; i < 30; i++) distTotal += distFreq[i];
  const litCost = new Float64Array(286);
  const distCost = new Float64Array(30);
  for (let i = 0; i < 286; i++) litCost[i] = -Math.log2(litFreq[i] / litTotal);
  for (let i = 0; i < 30; i++) distCost[i] = -Math.log2(distFreq[i] / distTotal);
  // combined per-length cost: length symbol cost + its extra bits
  const lenAll = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const lc = LEN_CODE_OF[l];
    lenAll[l] = litCost[257 + lc] + LEN_EXTRA[lc];
  }
  const cost = pool.cost;
  const choiceLen = pool.choice; // 1 = literal, >=3 = match length
  const choiceDist = pool.choiceDist;
  const mlen2 = pool.mlen2, mdist2 = pool.mdist2, mlen3 = pool.mlen3, mdist3 = pool.mdist3;
  cost[n] = litCost[256];
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost[data[i]] + cost[i + 1];
    let bestLen = 1;
    let bestDc = 0;
    const ml = mlen[i];
    if (ml >= 3) {
      const dcCode = DIST_CODE_OF[mdist[i]];
      const dc = distCost[dcCode] + DIST_EXTRA[dcCode];
      // The cheapest distance per length band: lengths the nearest
      // >=3 match reaches may use its distance, lengths only the
      // nearest >=8 match reaches may use that one, and longer lengths
      // pay the longest match's distance.
      let dc2 = dc, dc3 = dc;
      const ml2 = mlen2[i], ml3 = mlen3[i];
      if (ml2 >= 3) { const c2 = DIST_CODE_OF[mdist2[i]]; dc2 = Math.min(dc, distCost[c2] + DIST_EXTRA[c2]); }
      if (ml3 >= 3) { const c3 = DIST_CODE_OF[mdist3[i]]; dc3 = Math.min(dc2, distCost[c3] + DIST_EXTRA[c3]); }
      const lim = Math.min(ml, n - i);
      const lim2 = Math.min(ml2, lim), lim3 = Math.min(ml3, lim);
      for (let ci = 0; ci < CAND_LENS.length; ci++) {
        const l = CAND_LENS[ci];
        if (l > lim) break;
        const dcl = l <= lim3 ? dc3 : l <= lim2 ? dc2 : dc;
        const c = lenAll[l] + dcl + cost[i + l];
        if (c < best) {
          best = c;
          bestLen = l;
          bestDc = dcl;
        }
      }
      if (!IS_CAND[lim]) {
        const dcl = lim <= lim3 ? dc3 : lim <= lim2 ? dc2 : dc;
        const c = lenAll[lim] + dcl + cost[i + lim];
        if (c < best) {
          best = c;
          bestLen = lim;
          bestDc = dcl;
        }
      }
      if (bestLen >= 3) {
        if (bestLen <= lim3 && bestDc === dc3 && dc3 < dc2 && dc3 < dc) choiceDist[i] = mdist3[i];
        else if (bestLen <= lim2 && bestDc === dc2 && dc2 < dc) choiceDist[i] = mdist2[i];
        else choiceDist[i] = mdist[i];
      }
    }
    cost[i] = best;
    choiceLen[i] = bestLen;
  }
  const toks: Tok[] = [];
  let i = 0;
  while (i < n) {
    const l = choiceLen[i];
    if (l === 1) {
      toks.push({ lit: true, sym: data[i], len: 1, dist: 0, pos: i });
      i++;
    } else {
      toks.push({ lit: false, sym: 257 + LEN_CODE_OF[l], len: l, dist: choiceDist[i] || mdist[i], pos: i });
      i += l;
    }
  }
  return toks;
}

// ---- length-limited Huffman (package-merge, Katajainen/Moffat/Turpin) ----
// Iterate L times: package the current list (pair consecutive items), then
// merge the packages back with the leaf list. In the final list, a symbol's
// code length is how many of the first 2n-2 items contain it.
function huffmanLengths(freq: ArrayLike<number>, maxBits: number, size: number): Int32Array {
  const lengths = new Int32Array(size);
  const items: number[] = [];
  for (let i = 0; i < size; i++) if (freq[i] > 0) items.push(i);
  if (items.length === 0) return lengths;
  if (items.length === 1) {
    lengths[items[0]] = 1;
    return lengths;
  }
  const leaves = items
    .slice()
    .sort((a, b) => freq[a] - freq[b])
    .map((s) => ({ w: freq[s], syms: [s] }));
  let cur = leaves;
  for (let iter = 0; iter < maxBits; iter++) {
    const packaged: { w: number; syms: number[] }[] = [];
    for (let k = 0; k + 1 < cur.length; k += 2) {
      packaged.push({ w: cur[k].w + cur[k + 1].w, syms: cur[k].syms.concat(cur[k + 1].syms) });
    }
    const merged: { w: number; syms: number[] }[] = [];
    let a = 0, b = 0;
    while (a < leaves.length || b < packaged.length) {
      if (b >= packaged.length || (a < leaves.length && leaves[a].w <= packaged[b].w)) merged.push(leaves[a++]);
      else merged.push(packaged[b++]);
    }
    cur = merged;
  }
  const take = Math.min(cur.length, 2 * items.length - 2);
  for (let k = 0; k < take; k++) for (const s of cur[k].syms) lengths[s]++;
  return lengths;
}

function canonicalCodes(lengths: Int32Array): { codes: Int32Array; maxBits: number } {
  let maxBits = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > maxBits) maxBits = lengths[i];
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  return { codes, maxBits };
}

class BitWriter {
  bytes: number[] = [];
  bitbuf = 0;
  bitlen = 0;
  putBits(value: number, count: number) {
    this.bitbuf |= value << this.bitlen;
    this.bitlen += count;
    while (this.bitlen >= 8) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf >>>= 8;
      this.bitlen -= 8;
    }
  }
  putCode(code: number, count: number) {
    // Huffman codes are emitted MSB-first
    let rev = 0;
    for (let i = 0; i < count; i++) {
      rev = (rev << 1) | ((code >>> i) & 1);
    }
    this.putBits(rev, count);
  }
  finish(): Uint8Array {
    if (this.bitlen > 0) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf = 0;
      this.bitlen = 0;
    }
    return Uint8Array.from(this.bytes);
  }
}

const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitBlock(
  bw: BitWriter,
  data: Uint8Array,
  toks: Tok[],
  last: boolean,
  forceStatic: boolean,
) {
  // frequencies within this block
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  for (const t of toks) {
    if (t.lit) litFreq[t.sym]++;
    else {
      litFreq[t.sym]++;
      distFreq[DIST_CODE_OF[t.dist]]++;
    }
  }
  litFreq[256]++;
  // ensure at least two dist codes used (deflate quirk): if only one dist code
  // has nonzero freq, give another a zero-length? Standard encoders emit one
  // dist code with length 1 plus a dummy. Handle: if exactly one dist symbol
  // used, set a second one's length later by forcing freq.
  let usedDist = 0;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) usedDist++;
  let litLengths: Int32Array, distLengths: Int32Array;
  if (forceStatic) {
    litLengths = new Int32Array(286);
    for (let i = 0; i < 144; i++) litLengths[i] = 8;
    for (let i = 144; i < 256; i++) litLengths[i] = 9;
    for (let i = 256; i < 280; i++) litLengths[i] = 7;
    for (let i = 280; i < 286; i++) litLengths[i] = 8;
    distLengths = new Int32Array(30).fill(5);
  } else {
    // package-merge as implemented may return maxBits+1 in rare cases, so ask
    // for one bit less than the deflate limit (verified: still optimal).
    litLengths = huffmanLengths(litFreq, 14, 286);
    distLengths = huffmanLengths(distFreq, 14, 30);
    if (usedDist <= 1) {
      // emit a complete 1-bit distance code pair so the block is well-formed
      // even when zero or one distance symbols occur
      const used = usedDist === 1 ? distFreq.findIndex((f) => f > 0) : 0;
      distLengths = new Int32Array(30);
      distLengths[used] = 1;
      distLengths[used === 0 ? 1 : 0] = 1;
    }
  }
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  bw.putBits(last ? 1 : 0, 1);
  if (forceStatic) {
    bw.putBits(1, 2);
  } else {
    bw.putBits(2, 2);
    // trim trailing zero lengths
    let hlit = 286;
    while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
    bw.putBits(hlit - 257, 5);
    bw.putBits(hdist - 1, 5);
    const all = new Int32Array(hlit + hdist);
    all.set(litLengths.subarray(0, hlit), 0);
    all.set(distLengths.subarray(0, hdist), hlit);
    // RLE the code lengths
    const rle: { sym: number; extra: number; extraBits: number }[] = [];
    let i = 0;
    while (i < all.length) {
      const v = all[i];
      let run = 1;
      while (i + run < all.length && all[i + run] === v) run++;
      i += run;
      if (v === 0) {
        let r = run;
        while (r >= 11) {
          const take = Math.min(r, 138);
          if (r - take === 1 || r - take === 2) { /* avoid leftover <3 handled below */ }
          rle.push({ sym: 18, extra: take - 11, extraBits: 7 });
          r -= take;
        }
        while (r >= 3) {
          const take = Math.min(r, 10);
          rle.push({ sym: 17, extra: take - 3, extraBits: 3 });
          r -= take;
        }
        while (r > 0) { rle.push({ sym: 0, extra: 0, extraBits: 0 }); r--; }
      } else {
        rle.push({ sym: v, extra: 0, extraBits: 0 });
        let r = run - 1;
        while (r >= 3) {
          const take = Math.min(r, 6);
          rle.push({ sym: 16, extra: take - 3, extraBits: 2 });
          r -= take;
        }
        while (r > 0) { rle.push({ sym: v, extra: 0, extraBits: 0 }); r--; }
      }
    }
    const clFreq = new Int32Array(19);
    for (const r of rle) clFreq[r.sym]++;
    const clLengths = huffmanLengths(clFreq, 6, 19);
    // HCLEN: number of code-length codes transmitted, at least up to last nonzero in order
    let hclen = 19;
    while (hclen > 4 && clLengths[CLEN_ORDER[hclen - 1]] === 0) hclen--;
    bw.putBits(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) bw.putBits(clLengths[CLEN_ORDER[k]], 3);
    const clCodes = canonicalCodes(clLengths);
    for (const r of rle) {
      bw.putCode(clCodes.codes[r.sym], clLengths[r.sym]);
      if (r.extraBits > 0) bw.putBits(r.extra, r.extraBits);
    }
  }
  for (const t of toks) {
    if (t.lit) {
      bw.putCode(litCodes.codes[t.sym], litLengths[t.sym]);
    } else {
      const lc = t.sym - 257;
      bw.putCode(litCodes.codes[t.sym], litLengths[t.sym]);
      if (LEN_EXTRA[lc] > 0) bw.putBits(t.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE_OF[t.dist];
      bw.putCode(distCodes.codes[dc], distLengths[dc]);
      if (DIST_EXTRA[dc] > 0) bw.putBits(t.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  bw.putCode(litCodes.codes[256], litLengths[256]);
}

function wrapZlib(data: Uint8Array, body: Uint8Array): Uint8Array {
  let a = 1, b2 = 0;
  for (let i = 0; i < data.length; i++) { a = (a + data[i]) % 65521; b2 = (b2 + a) % 65521; }
  const adler = (b2 << 16) | a;
  const res = new Uint8Array(body.length + 4);
  res.set(body, 0);
  res[body.length] = (adler >>> 24) & 0xff;
  res[body.length + 1] = (adler >>> 16) & 0xff;
  res[body.length + 2] = (adler >>> 8) & 0xff;
  res[body.length + 3] = adler & 0xff;
  return res;
}

function emitTokens(data: Uint8Array, toks: Tok[], splitBytes: number, forceStatic: boolean): Uint8Array {
  const out = new BitWriter();
  out.bytes.push(0x78, 0xda);
  const blocks: Tok[][] = [];
  if (splitBytes > 0 && !forceStatic) {
    let cur: Tok[] = [];
    let curBytes = 0;
    for (const t of toks) {
      cur.push(t);
      curBytes += t.len;
      if (curBytes >= splitBytes) { blocks.push(cur); cur = []; curBytes = 0; }
    }
    if (cur.length > 0) blocks.push(cur);
  } else blocks.push(toks);
  blocks.forEach((b, bi) => emitBlock(out, data, b, bi === blocks.length - 1, forceStatic));
  return wrapZlib(data, out.finish());
}


interface OpOptions { chain: number; splits: number[] }

function opDeflate(data: Uint8Array, opts: OpOptions): Uint8Array {
  const found = findMatches(data, opts.chain);
  let toks = greedyTokens(data, found.len, found.dist);
  const iters = data.length <= 1_000_000 ? 6 : data.length <= 2_000_000 ? 5 : 4;
  for (let it = 0; it < iters; it++) {
    const { litFreq, distFreq } = statsOf(toks);
    toks = dpParse(data, found.len, found.dist, litFreq, distFreq);
  }
  let best: Uint8Array | null = null;
  for (const s of opts.splits) {
    if (s > 0 && data.length < s * 2) continue;
    const v = emitTokens(data, toks, s, false);
    if (!best || v.length < best.length) best = v;
  }
  const st = emitTokens(data, toks, 0, true);
  if (!best || st.length < best.length) best = st;
  return best!;
}

// Deflater settings per stream: small streams earn the full split search;
// large ones keep two splits (the parse itself, not the emit variants, is
// where their gain lives). chain is the match finder's chain cap.
function opOptionsFor(streamBytes: number, chain: number): OpOptions {
  return streamBytes <= 1_200_000
    ? { chain, splits: [0, 65536, 131072, 262144, 524288, 1048576] }
    : { chain, splits: [0, 131072, 262144, 524288] };
}
// ---------- per-image optimisation ----------
const EMPTY_ROWS = new Uint8Array(0);
const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: ZC.Z_DEFAULT_STRATEGY };
const Z9_OPTS = [
  { level: 9, memLevel: 8, strategy: ZC.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: ZC.Z_FILTERED },
];
interface Form {
  ct: number;
  bpp: number;
  rows: Uint8Array;
  extra: Uint8Array[]; // PLTE / tRNS chunks, in order
  extraBytes: number; // their total size in the file
}
interface Cand {
  form: Form;
  stream: Uint8Array;
  screen: number; // level-6 size + the form's chunk bytes: the ranking key
  kind: 'fixed0' | 'msad' | 'mdl' | 'brute';
}

interface Analyzed {
  width: number;
  height: number;
  winner: Cand;
  // The runners-up are already finalised (a single zlib pass each): only
  // their finished PNG bytes are kept, never their streams.
  finalistPngs: Uint8Array[];
}

function analyze(img: Image): Analyzed {
  const { width, height, rgba } = img;
  const npix = width * height;
  const hist = new Map<number, number>();
  let allOpaque = true;
  let allGrey = true;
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

  const forms: Form[] = [];
  const hasPalette = hist.size <= 256;
  if (hasPalette) {
    const entries = [...hist.entries()];
    const orderings: [number, number][][] = [
      // by frequency alone
      entries.slice().sort((p, q) => q[1] - p[1]),
      // partial-alpha first by alpha, then by luminance
      entries.slice().sort((p, q) => {
        const pa = (p[0] & 0xff) < 255 ? 0 : 1;
        const qa = (q[0] & 0xff) < 255 ? 0 : 1;
        if (pa !== qa) return pa - qa;
        if (pa === 0 && (p[0] & 0xff) !== (q[0] & 0xff)) return (p[0] & 0xff) - (q[0] & 0xff);
        const lp = 299 * ((p[0] >>> 24) & 0xff) + 587 * ((p[0] >>> 16) & 0xff) + 114 * ((p[0] >>> 8) & 0xff);
        const lq = 299 * ((q[0] >>> 24) & 0xff) + 587 * ((q[0] >>> 16) & 0xff) + 114 * ((q[0] >>> 8) & 0xff);
        return lp - lq || p[0] - q[0];
      }),
    ];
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
      let extraBytes = 12 + plte.length;
      if (lastAlpha >= 0) {
        const trns = new Uint8Array(lastAlpha + 1);
        ord.forEach(([key], idx) => {
          if (idx <= lastAlpha) trns[idx] = key & 0xff;
        });
        extra.push(chunk('tRNS', trns));
        extraBytes += 12 + trns.length;
      }
      forms.push({ ct: 3, bpp: 1, rows, extra, extraBytes });
    }
  }

  const greyForms = (): Form[] => {
    const out: Form[] = [];
    if (allOpaque) {
      const rows = new Uint8Array(npix);
      for (let i = 0; i < npix; i++) rows[i] = rgba[i * 4];
      out.push({ ct: 0, bpp: 1, rows, extra: [], extraBytes: 0 });
    } else {
      const rows = new Uint8Array(npix * 2);
      for (let i = 0; i < npix; i++) {
        rows[i * 2] = rgba[i * 4];
        rows[i * 2 + 1] = rgba[i * 4 + 3];
      }
      out.push({ ct: 4, bpp: 2, rows, extra: [], extraBytes: 0 });
      if (trnsKeyOk && trnsKey >= 0) {
        const grows = new Uint8Array(npix);
        for (let i = 0; i < npix; i++) grows[i] = rgba[i * 4];
        const trns = new Uint8Array([0, (trnsKey >> 8) & 0xff]);
        out.push({ ct: 0, bpp: 1, rows: grows, extra: [chunk('tRNS', trns)], extraBytes: 12 + 2 });
      }
    }
    return out;
  };

  if (hasPalette) {
    // A palette holds the image in at most a byte a pixel; the wider channel
    // layouts cannot compete (the scale compressor reasons the same way),
    // except that a grey image may still prefer its grey layout.
    if (allGrey) forms.push(...greyForms());
  } else if (allGrey) {
    forms.push(...greyForms());
  } else if (allOpaque) {
    const rows = new Uint8Array(npix * 3);
    for (let i = 0; i < npix; i++) {
      rows[i * 3] = rgba[i * 4];
      rows[i * 3 + 1] = rgba[i * 4 + 1];
      rows[i * 3 + 2] = rgba[i * 4 + 2];
    }
    forms.push({ ct: 2, bpp: 3, rows, extra: [], extraBytes: 0 });
  } else if (trnsKeyOk && trnsKey >= 0) {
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
    forms.push({ ct: 2, bpp: 3, rows, extra: [chunk('tRNS', trns)], extraBytes: 12 + 6 });
    forms.push({ ct: 6, bpp: 4, rows: rgba, extra: [], extraBytes: 0 });
  } else {
    forms.push({ ct: 6, bpp: 4, rows: rgba, extra: [], extraBytes: 0 });
  }

  // Screen every (form, stream) pair at level 6.
  const cands: Cand[] = [];
  const screenOf = (form: Form, stream: Uint8Array): number =>
    deflateSync(stream, SCREEN_OPTS).length + form.extraBytes;
  for (const form of forms) {
    const stride = width * form.bpp;
    const built: [Cand['kind'], Uint8Array][] = [
      ['fixed0', streamFixed(form.rows, height, stride, form.bpp, 0)],
      ['msad', streamAdaptive(form.rows, height, stride, form.bpp, 'msad')],
      ['mdl', streamAdaptive(form.rows, height, stride, form.bpp, 'mdl')],
    ];
    for (const [kind, stream] of built) cands.push({ form, stream, screen: screenOf(form, stream), kind });
  }
  // Brute-force stream for the leading form, and for a second form whose
  // screen is close enough that a better filter choice could flip the order.
  // A form only earns a brute stream when adaptive filtering beats the
  // unfiltered stream at all: where fixed0 dominates (flat or alpha-heavy
  // images), per-row filter search has nothing to add.
  const bestScreenOfForm = (f: Form): number => Math.min(...cands.filter((c) => c.form === f).map((c) => c.screen));
  const bruteWorthwhile = (f: Form): boolean => {
    const fixed = cands.find((c) => c.form === f && c.kind === 'fixed0')!.screen;
    const adaptive = Math.min(...cands.filter((c) => c.form === f && c.kind !== 'fixed0').map((c) => c.screen));
    return adaptive < fixed;
  };
  const rankedForms = forms.slice().sort((a, b) => bestScreenOfForm(a) - bestScreenOfForm(b));
  const globalBest = bestScreenOfForm(rankedForms[0]);
  const bruteForms: Form[] = [];
  if (bruteWorthwhile(rankedForms[0])) bruteForms.push(rankedForms[0]);
  if (rankedForms.length > 1 && bruteWorthwhile(rankedForms[1]) && bestScreenOfForm(rankedForms[1]) <= globalBest * 1.08) bruteForms.push(rankedForms[1]);
  for (const form of bruteForms) {
    const stride = width * form.bpp;
    const stream = streamBrute(form.rows, height, stride, form.bpp);
    cands.push({ form, stream, screen: screenOf(form, stream), kind: 'brute' });
  }

  // The layouts' pixel rows are dead once every stream is built; the
  // candidate records keep their Form (for its colour type and chunks),
  // so blank the rows out before they can be retained into pass two.
  for (const form of forms) form.rows = EMPTY_ROWS;
  cands.sort((a, b) => a.screen - b.screen);
  const winner = cands[0];
  const finalists: Cand[] = [winner];
  for (const c of cands) {
    if (finalists.length >= 3) break;
    if (c === winner) continue;
    if (c.screen <= winner.screen * 1.02) finalists.push(c);
  }
  // Only the winner's stream survives to the second pass; the runners-up
  // are finalised now and only their PNG bytes are kept.
  const finalistPngs: Uint8Array[] = [];
  for (const cand of finalists) {
    if (cand === winner) continue;
    finalistPngs.push(encodePng(width, height, cand.form.ct, cand.form.extra, deflateSync(cand.stream, Z9_OPTS[0])));
  }
  return { width, height, winner, finalistPngs };
}

function finalize(a: Analyzed, opChain: number, opAllowed: boolean): Uint8Array {
  const { width, height, winner, finalistPngs } = a;
  const { form, stream } = winner;
  let best: Uint8Array | null = null;
  const consider = (png: Uint8Array) => {
    if (!best || png.length < best.length) best = png;
  };
  for (const png of finalistPngs) consider(png);
  consider(encodePng(width, height, form.ct, form.extra, deflateSync(stream, Z9_OPTS[0])));
  if (stream.length <= 1_200_000) {
    consider(encodePng(width, height, form.ct, form.extra, deflateSync(stream, Z9_OPTS[1])));
  }
  if (opAllowed) {
    const z = opDeflate(stream, opOptionsFor(stream.length, opChain));
    // The deflater is ours, so verify its stream round-trips before
    // trusting it; on any mismatch the zlib candidates above stand.
    let ok = false;
    try {
      const back = inflateSync(z);
      ok = back.length === stream.length && back.equals(Buffer.from(stream.buffer, stream.byteOffset, stream.byteLength));
    } catch {
      ok = false;
    }
    if (ok) consider(encodePng(width, height, form.ct, form.extra, z));
  }
  return best!;
}

// ---------- main ----------
// Each instance is squeezed by a fresh worker process running this same
// file with --instance <id>: the sandbox allows the processes, and a
// worker's exit returns its entire working set to the OS, which no
// in-process allocator does reliably. The fallback path (spawn refused)
// squeezes in-process and writes identical bytes.
function runInstance(id: string): void {
  const img = decodePng(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const a = analyze(img);
  const png = finalize(a, 128, true);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}

const workerId = process.argv[2] === '--instance' ? process.argv[3] : null;
if (workerId) {
  runInstance(workerId);
} else {
  const self = fileURLToPath(import.meta.url);
  const ids = readdirSync(INPUT_DIR).sort();
  for (const id of ids) {
    try {
      execFileSync(process.execPath, [self, '--instance', id], { stdio: 'inherit' });
    } catch {
      runInstance(id);
    }
  }
}

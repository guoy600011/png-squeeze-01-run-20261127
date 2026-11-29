// Squeeze screenshots into the smallest PNG, losslessly (Node 22, standard library only).
//
// The house baseline paints every row with the Paeth filter and stops there. This entry
// first asks what the image actually is, then picks the smallest legal encoding:
//   - at most 256 distinct colours  -> palette (colour type 3), tRNS only when needed
//   - every pixel grey (r = g = b)  -> grey (type 0), or grey + alpha (type 4)
//   - fully opaque                  -> RGB (type 2)
//   - anything else                 -> RGBA (type 6)
// For the chosen pixel layout it filters every row with whichever of the five PNG
// filters leaves the cheapest row behind (minimum sum of absolute signed residuals,
// the heuristic libpng calls MSAD), then deflates the filtered stream at level 9 under
// three zlib strategies and keeps the smallest file. Colour-type candidates are also
// raced against each other when more than one is legal. Everything is a pure function
// of the input bytes: no clock, no randomness, so two runs write identical files.
//
// Local run:  MAKEFUN_INPUT_DIR=<practice/input> MAKEFUN_OUTPUT_DIR=out node main.ts

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------- CRC32 ----------
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

// ---------- Decode the stored input PNG ----------
interface Image {
  width: number;
  height: number;
  rgba: Buffer; // width*height*4
}
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function decodePng(buf: Buffer): Image {
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colourType = 0;
  const idat: Buffer[] = [];
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]!; colourType = data[9]!;
    } else if (type === 'PLTE') palette = Buffer.from(data);
    else if (type === 'tRNS') trns = Buffer.from(data);
    else if (type === 'IDAT') idat.push(Buffer.from(data));
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error(`unsupported bit depth ${bitDepth}`);
  const channels = colourType === 6 ? 4 : colourType === 2 ? 3 : colourType === 4 ? 2 : 1;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++]!;
    const row = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const v = raw[rp++]!;
      const a = x >= channels ? row[x - channels]! : 0;
      const b = prev ? prev[x]! : 0;
      const c = prev && x >= channels ? prev[x - channels]! : 0;
      let val: number;
      switch (filter) {
        case 0: val = v; break;
        case 1: val = v + a; break;
        case 2: val = v + b; break;
        case 3: val = v + ((a + b) >> 1); break;
        case 4: val = v + paeth(a, b, c); break;
        default: throw new Error(`bad filter ${filter}`);
      }
      row[x] = val & 0xff;
    }
  }
  // Normalise to RGBA.
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0, n = width * height; i < n; i++) {
    const s = i * channels, d = i * 4;
    if (colourType === 6) { out.copy(rgba, d, s, s + 4); }
    else if (colourType === 2) { rgba[d] = out[s]!; rgba[d + 1] = out[s + 1]!; rgba[d + 2] = out[s + 2]!; rgba[d + 3] = 255; }
    else if (colourType === 0) { const g = out[s]!; rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = trns && n === -1 ? 0 : 255; }
    else if (colourType === 4) { const g = out[s]!; rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = out[s + 1]!; }
    else if (colourType === 3) {
      const idx = out[s]!;
      rgba[d] = palette![idx * 3] ?? 0; rgba[d + 1] = palette![idx * 3 + 1] ?? 0; rgba[d + 2] = palette![idx * 3 + 2] ?? 0;
      rgba[d + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- Filtering ----------
function filterRow(filter: number, row: Buffer, prev: Buffer | null, bpp: number, out: Buffer): void {
  for (let x = 0; x < row.length; x++) {
    const v = row[x]!;
    const a = x >= bpp ? row[x - bpp]! : 0;
    const b = prev ? prev[x]! : 0;
    const c = prev && x >= bpp ? prev[x - bpp]! : 0;
    let f: number;
    switch (filter) {
      case 0: f = v; break;
      case 1: f = v - a; break;
      case 2: f = v - b; break;
      case 3: f = v - ((a + b) >> 1); break;
      default: f = v - paeth(a, b, c);
    }
    out[x] = f & 0xff;
  }
}
function rowCost(buf: Buffer): number {
  let cost = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i]!;
    cost += v < 128 ? v : 256 - v;
  }
  return cost;
}
const ENT_W = new Float64Array(4096);
for (let c = 1; c < 4096; c++) ENT_W[c] = c * Math.log2(c);
/** Estimated bits to code this row's bytes under their own histogram (zopflipng's proxy). */
function rowEntropy(buf: Buffer, hist: Int32Array): number {
  hist.fill(0);
  for (let i = 0; i < buf.length; i++) hist[buf[i]!]!++;
  let bits = 0;
  for (let s = 0; s < 256; s++) { const c = hist[s]!; if (c) bits += ENT_W[c]!; }
  // total = n*log2(n) - sum(c*log2(c)); caller compares rows of equal length, so the
  // n*log2(n) term is constant and can be dropped: cost = -sum(c*log2 c), lower is better
  return -bits;
}
type FilterMode = 'msad' | 'entropy' | 'paeth' | 'up' | 'sub' | 'avg' | 'none';
/** Filter a whole image; per-row modes choose the cheapest filter per row by their proxy. */
function filterImage(pixels: Buffer, width: number, height: number, bpp: number, mode: FilterMode): Buffer {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  const candidate = Buffer.alloc(stride);
  const hist = new Int32Array(256);
  const fixed = mode === 'paeth' ? 4 : mode === 'up' ? 2 : mode === 'sub' ? 1 : mode === 'avg' ? 3 : mode === 'none' ? 0 : -1;
  for (let y = 0; y < height; y++) {
    const row = pixels.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;
    let bestFilter = fixed, bestCost = Infinity;
    if (fixed < 0) {
      for (let f = 0; f <= 4; f++) {
        filterRow(f, row, prev, bpp, candidate);
        const cost = mode === 'entropy' ? rowEntropy(candidate, hist) : rowCost(candidate);
        if (cost < bestCost) { bestCost = cost; bestFilter = f; }
      }
    }
    const o = y * (stride + 1);
    out[o] = bestFilter;
    filterRow(bestFilter, row, prev, bpp, out.subarray(o + 1, o + 1 + stride));
  }
  return out;
}


// ---------- Custom deflate (zopfli-lite) ----------
// zlib's longest-match heuristic leaves a few percent on the table. This encoder
// tokenises with a cost model instead: symbol costs are -log2 of the frequencies a
// first greedy pass actually produces, matches are scored by bits saved against the
// literals they cover, a lazy step compares taking a match now against one byte
// later, and the token stream is re-parsed once under its own statistics. Blocks
// are split where a fresh dynamic Huffman table pays for itself. The result is
// raced against zlib and verified by inflating it back before it can win.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSymbol(len: number): number {
  let s = 28;
  while (LEN_BASE[s]! > len) s--;
  return 257 + s;
}
function distSymbol(dist: number): number {
  let s = 29;
  while (DIST_BASE[s]! > dist) s--;
  return s;
}

interface Tokens { kind: Uint8Array; lit: Uint8Array; len: Int32Array; dist: Int32Array; n: number; }
function newTokens(cap: number): Tokens {
  return { kind: new Uint8Array(cap), lit: new Uint8Array(cap), len: new Int32Array(cap), dist: new Int32Array(cap), n: 0 };
}

// Hash-chain match finding over the whole buffer (built once per parse).
class Matcher {
  head: Int32Array; prev: Int32Array; data: Buffer; n: number;
  insertedUpTo = 0;
  constructor(data: Buffer) {
    this.data = data; this.n = data.length;
    this.head = new Int32Array(1 << 15).fill(-1);
    this.prev = new Int32Array(this.n).fill(-1);
  }
  /** Insert every position < upto (positions inside taken matches included). */
  ensureInserted(upto: number): void {
    while (this.insertedUpTo < upto && this.insertedUpTo + 2 < this.n) {
      this.insert(this.insertedUpTo);
      this.insertedUpTo++;
    }
  }
  hash(i: number): number {
    const d = this.data;
    return ((d[i]! << 10) ^ (d[i + 1]! << 5) ^ d[i + 2]!) & 0x7fff;
  }
  insert(i: number): void {
    const h = this.hash(i);
    this.prev[i] = this.head[h]!;
    this.head[h] = i;
  }
  /** Longest match at i against positions already inserted before i was added is NOT
   *  maintained; callers use a Matcher built over the full buffer and only accept
   *  candidates j < i (the chain from head contains later positions too, skip them). */
  matchLen(j: number, i: number): number {
    const d = this.data, n = this.n;
    const max = Math.min(258, n - i);
    let l = 0;
    while (l < max && d[j + l] === d[i + l]) l++;
    return l;
  }
}

/**
 * Shortest-path (optimal) parse under the given symbol costs. Match candidates
 * come from the hash chains, with the continuation shortcut: a match that covered
 * position i-1 with length L also covers i with length at least L-1 at the same
 * distance, so most positions need no chain walk at all.
 */
// Length-symbol table and the DP's evaluation lengths: within one length
// symbol band the match cost is constant, so only each band's top length can
// ever win, plus every small length (bands are wide at the top, narrow below).
const LEN_SYM = new Int32Array(259);
for (let L = 3; L <= 258; L++) LEN_SYM[L] = lenSymbol(L);
const EVAL_L: number[] = (() => {
  const tops = new Set<number>();
  for (let L = 3; L <= 258; L++) {
    const s = LEN_SYM[L]!;
    if (L === 258 || LEN_SYM[L + 1] !== s) tops.add(L);
  }
  for (let L = 3; L <= 12; L++) tops.add(L);
  return [...tops].sort((a, b) => b - a);
})();

function parseOptimal(data: Buffer, litCost: Float64Array, distCost: Float64Array, seed?: Tokens): Tokens {
  const n = data.length;
  const d = data;
  const m = new Matcher(data);
  // Per-call cost parts: LEN_PART[L] is the full cost of a length-L match's
  // length side; DIST_PART memoises the distance side per distance.
  const LEN_PART = new Float64Array(259);
  for (let L = 3; L <= 258; L++) {
    const s = LEN_SYM[L]!;
    LEN_PART[L] = litCost[s]! + LEN_EXTRA[s - 257]!;
  }
  const DIST_PART = new Float64Array(32769).fill(NaN);
  const distPart = (dist: number): number => {
    let v = DIST_PART[dist]!;
    if (Number.isNaN(v)) {
      const s = distSymbol(dist);
      v = distCost[s]! + DIST_EXTRA[s]!;
      DIST_PART[dist] = v;
    }
    return v;
  };
  const bestLen = new Int32Array(n);
  const bestDist = new Int32Array(n);
  const altLen = new Int32Array(n);
  const altDist = new Int32Array(n);
  // Matches from an existing (lazy) parse, offered as a third candidate at
  // their positions: the DP's own chain walk can miss a long match buried
  // under more recent same-hash positions, and the seed guarantees the DP
  // never starts from worse candidates than the parse it refines.
  const seedLen = new Int32Array(n);
  const seedDist = new Int32Array(n);
  if (seed) {
    let pos = 0;
    for (let t = 0; t < seed.n && pos < n; t++) {
      if (seed.kind[t] === 1) { seedLen[pos] = seed.len[t]!; seedDist[pos] = seed.dist[t]!; pos += seed.len[t]!; }
      else pos += 1;
    }
  }
  let prevDist = 0, prevLen = 0;
  for (let i = 0; i < n; i++) {
    m.ensureInserted(i);
    let bl = 0, bd = 0, al = 0, ad = 0, altPer = Infinity;
    if (prevLen > 1 && prevDist > 0) {
      // Continuation of the previous position's match: its first prevLen-1
      // bytes are already known equal, so only the extension is compared.
      const j = i - prevDist;
      const max = Math.min(258, n - i);
      let l = prevLen - 1;
      while (l < max && d[j + l] === d[i + l]) l++;
      if (l >= 3) { bl = l; bd = prevDist; }
    }
    if (bl < 258) {
      let j = m.head[m.hash(i)]!;
      let walked = 0;
      while (j >= 0 && walked < 36) {
        if (j < i) {
          const dist = i - j;
          if (dist <= 32768) {
            // Quick reject: a candidate whose byte at offset bl differs cannot
            // beat the current best, and with no distance edge it is not worth
            // an alternative slot either — skip its full comparison.
            if (bl < 3 || d[j + bl] === d[i + bl] || dist < bd) {
              const l = m.matchLen(j, i);
              if (l >= 3) {
                if (l > bl) { bl = l; bd = dist; }
                const per = (LEN_PART[l]! + distPart(dist)) / l;
                if (per < altPer) { altPer = per; al = l; ad = dist; }
              }
            }
          }
        }
        j = m.prev[j]!;
        walked++;
        if (bl >= 258 && ad > 0 && ad <= bd) break;
      }
    }
    if (ad === bd) { al = 0; ad = 0; }
    bestLen[i] = bl; bestDist[i] = bd;
    altLen[i] = al; altDist[i] = ad;
    prevLen = bl; prevDist = bd;
  }
  const dp = new Float64Array(n + 1);
  const choiceLen = new Int32Array(n);
  const choiceDist = new Int32Array(n);
  dp[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost[d[i]!]! + dp[i + 1]!;
    let cl = 0, cd = 0;
    for (let cand = 0; cand < 3; cand++) {
      const bl = cand === 0 ? bestLen[i]! : cand === 1 ? altLen[i]! : seedLen[i]!;
      const bd = cand === 0 ? bestDist[i]! : cand === 1 ? altDist[i]! : seedDist[i]!;
      if (bl < 3) continue;
      const dpart = distPart(bd);
      for (const L of EVAL_L) {
        if (L > bl) continue;
        const c = LEN_PART[L]! + dpart + dp[i + L]!;
        if (c < best) { best = c; cl = L; cd = bd; }
      }
    }
    dp[i] = best;
    choiceLen[i] = cl; choiceDist[i] = cd;
  }
  const t = newTokens(Math.max(16, n >> 2));
  const push = (kind: number, lit: number, len: number, dist: number) => {
    if (t.n === t.kind.length) {
      const nk = new Uint8Array(t.kind.length * 2), nl = new Uint8Array(t.lit.length * 2);
      const nn = new Int32Array(t.len.length * 2), nd = new Int32Array(t.dist.length * 2);
      nk.set(t.kind); nl.set(t.lit); nn.set(t.len); nd.set(t.dist);
      t.kind = nk; t.lit = nl; t.len = nn; t.dist = nd;
    }
    t.kind[t.n] = kind; t.lit[t.n] = lit; t.len[t.n] = len; t.dist[t.n] = dist; t.n++;
  };
  let i = 0;
  while (i < n) {
    if (choiceLen[i]! >= 3) { push(1, 0, choiceLen[i]!, choiceDist[i]!); i += choiceLen[i]!; }
    else { push(0, d[i]!, 0, 0); i++; }
  }
  return t;
}

function tokenStats(t: Tokens): { litFreq: Float64Array; distFreq: Float64Array } {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  for (let i = 0; i < t.n; i++) {
    if (t.kind[i] === 0) litFreq[t.lit[i]!]!++;
    else {
      litFreq[lenSymbol(t.len[i]!)]!++;
      distFreq[distSymbol(t.dist[i]!)]!++;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}
function costsFromFreq(freq: Float64Array, floor: number): Float64Array {
  let total = 0;
  for (let i = 0; i < freq.length; i++) total += freq[i]!;
  const costs = new Float64Array(freq.length);
  for (let i = 0; i < freq.length; i++) {
    costs[i] = freq[i]! > 0 ? -Math.log2(freq[i]! / total) : floor;
  }
  return costs;
}

/** Parse data into tokens. With costs == null: plain greedy longest-match. */
function parseTokens(data: Buffer, m: Matcher, litCost: Float64Array | null, distCost: Float64Array | null, litPrefix: Float64Array | null): Tokens {
  const n = data.length;
  const t = newTokens(Math.max(16, n >> 2));
  const push = (kind: number, lit: number, len: number, dist: number) => {
    if (t.n === t.kind.length) {
      const nk = new Uint8Array(t.kind.length * 2), nl = new Uint8Array(t.lit.length * 2);
      const nn = new Int32Array(t.len.length * 2), nd = new Int32Array(t.dist.length * 2);
      nk.set(t.kind); nl.set(t.lit); nn.set(t.len); nd.set(t.dist);
      t.kind = nk; t.lit = nl; t.len = nn; t.dist = nd;
    }
    t.kind[t.n] = kind; t.lit[t.n] = lit; t.len[t.n] = len; t.dist[t.n] = dist; t.n++;
  };
  const matchCost = (len: number, dist: number): number => {
    const ls = lenSymbol(len), ds = distSymbol(dist);
    return litCost![ls]! + LEN_EXTRA[ls - 257]! + distCost![ds]! + DIST_EXTRA[ds]!;
  };
  const bestMatch = (i: number, limit: number): { len: number; dist: number; saved: number } => {
    let bestLen = 0, bestDist = 0, bestSaved = -Infinity;
    if (i + 2 >= n) return { len: 0, dist: 0, saved: -Infinity };
    let j = m.head[m.hash(i)]!;
    let walked = 0;
    const litSum = litPrefix ? (L: number) => litPrefix[i + L]! - litPrefix[i]! : (_L: number) => 0;
    while (j >= 0 && walked < limit) {
      if (j < i) {
        const dist = i - j;
        if (dist <= 32768) {
          const l = m.matchLen(j, i);
          if (l >= 3) {
            if (litCost === null) {
              if (l > bestLen) { bestLen = l; bestDist = dist; if (l >= 258) break; }
            } else {
              const saved = litSum(l) - matchCost(l, dist);
              if (saved > bestSaved) { bestSaved = saved; bestLen = l; bestDist = dist; }
            }
          }
        }
      }
      j = m.prev[j]!;
      walked++;
    }
    return { len: bestLen, dist: bestDist, saved: bestSaved };
  };
  let i = 0;
  while (i < n) {
    m.ensureInserted(i);
    const limit = 32;
    const b = bestMatch(i, limit);
    if (b.len >= 3) {
      if (litCost !== null && i + 1 < n) {
        // lazy: one literal now, then a match at i+1, if that totals cheaper
        m.ensureInserted(i + 1);
        const b2 = bestMatch(i + 1, limit);
        if (b2.len >= 3) {
          const nowCost = matchCost(b.len, b.dist) - (litPrefix![i + b.len]! - litPrefix![i]!);
          const laterSaved = (litPrefix![i + 1 + b2.len]! - litPrefix![i + 1]!) - matchCost(b2.len, b2.dist);
          if (laterSaved - litCost![data[i]!]! > -nowCost) {
            push(0, data[i]!, 0, 0); i++; continue;
          }
        }
      }
      push(1, 0, b.len, b.dist);
      i += b.len;
    } else {
      push(0, data[i]!, 0, 0); i++;
    }
  }
  return t;
}

// Huffman code lengths limited to `limit` bits, by package-merge (Katajainen):
// limit-1 rounds of packaging the current list and merging it back with the
// leaves; a symbol's length is how often it appears in the first 2K-2 nodes.
function huffmanLengths(freq: Float64Array, limit: number): Int32Array {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i]! > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]!] = 1; return lengths; }
  interface PMNode { weight: number; symbols: number[]; }
  const leaves: PMNode[] = syms.map(s => ({ weight: freq[s]!, symbols: [s] }));
  leaves.sort((a, b) => a.weight - b.weight);
  let current: PMNode[] = leaves;
  for (let round = 0; round < limit - 1; round++) {
    const packaged: PMNode[] = [];
    for (let i = 0; i + 1 < current.length; i += 2) {
      packaged.push({ weight: current[i]!.weight + current[i + 1]!.weight, symbols: [...current[i]!.symbols, ...current[i + 1]!.symbols] });
    }
    const merged: PMNode[] = [];
    let a = 0, b = 0;
    while (a < leaves.length || b < packaged.length) {
      if (b >= packaged.length || (a < leaves.length && leaves[a]!.weight <= packaged[b]!.weight)) merged.push(leaves[a++]!);
      else merged.push(packaged[b++]!);
    }
    current = merged;
  }
  const take = 2 * syms.length - 2;
  for (let i = 0; i < Math.min(take, current.length); i++) {
    for (const s of current[i]!.symbols) lengths[s]!++;
  }
  return lengths;
}
function canonicalCodes(lengths: Int32Array): { codes: Int32Array; maxBits: number } {
  let maxBits = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i]! > maxBits) maxBits = lengths[i]!;
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]! > 0) blCount[lengths[i]!]!++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]!) << 1; nextCode[b] = code; }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]! > 0) codes[i] = nextCode[lengths[i]!]!++;
  return { codes, maxBits };
}

class BitWriter {
  bytes: number[] = []; acc = 0; bits = 0;
  write(value: number, count: number): void {
    this.acc |= value << this.bits;
    this.bits += count;
    while (this.bits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.bits -= 8; }
  }
  writeCode(code: number, count: number): void {
    // Huffman codes are written MSB-first
    let rev = 0;
    for (let i = 0; i < count; i++) { rev = (rev << 1) | ((code >>> i) & 1); }
    this.write(rev, count);
  }
  finish(): Buffer {
    if (this.bits > 0) this.bytes.push(this.acc & 0xff);
    return Buffer.from(this.bytes);
  }
}

const FIXED_LIT_LEN = new Int32Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Int32Array(30).fill(5);

/** Exact bit cost of encoding tokens [from, to) with the given code lengths. */
function tokensBitCost(t: Tokens, from: number, to: number, litLen: Int32Array, distLen: Int32Array): number {
  let bits = litLen[256]!;
  for (let i = from; i < to; i++) {
    if (t.kind[i] === 0) bits += litLen[t.lit[i]!]!;
    else {
      const ls = lenSymbol(t.len[i]!), ds = distSymbol(t.dist[i]!);
      bits += litLen[ls]! + LEN_EXTRA[ls - 257]! + distLen[ds]! + DIST_EXTRA[ds]!;
    }
  }
  return bits;
}
function blockStats(t: Tokens, from: number, to: number): { litFreq: Float64Array; distFreq: Float64Array } {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  for (let i = from; i < to; i++) {
    if (t.kind[i] === 0) litFreq[t.lit[i]!]!++;
    else { litFreq[lenSymbol(t.len[i]!)]!++; distFreq[distSymbol(t.dist[i]!)]!++; }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}
/** Header size in bits for a dynamic block with these code lengths (approximate: exact RLE is computed at write time; this upper-bounds it). */
function dynHeaderBits(litLen: Int32Array, distLen: Int32Array): number {
  let hlit = 288;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = [...litLen.subarray(0, hlit), ...distLen.subarray(0, hdist)];
  // RLE upper bound: runs encoded greedily
  let bits = 14; // HLIT/HDIST/HCLEN fields are added by caller as constant 5+5+4
  const clFreq = new Float64Array(19);
  let i = 0;
  const seq: number[] = [];
  while (i < all.length) {
    const v = all[i]!;
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); seq.push(18); clFreq[18]!++; r -= take; }
      if (r >= 3) { seq.push(17); clFreq[17]!++; r = 0; }
      while (r-- > 0) { seq.push(0); clFreq[0]!++; }
    } else {
      seq.push(v); clFreq[v]!++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); seq.push(16); clFreq[16]!++; r -= take; }
      while (r-- > 0) { seq.push(v); clFreq[v]!++; }
    }
    i += run;
  }
  const clLen = huffmanLengths(clFreq, 7);
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]!] === 0) hclen--;
  bits += hclen * 3;
  // cost of the RLE sequence itself
  let j = 0;
  const seqArr = seq;
  let extra = 0;
  // recompute extras by walking the same run logic is overkill; approximate extras as 2 bits per RLE symbol
  for (const s of seqArr) { bits += clLen[s]!; if (s >= 16) extra += 2; }
  bits += extra;
  return bits;
}

function writeTokens(w: BitWriter, t: Tokens, from: number, to: number, litCodes: { codes: Int32Array }, litLen: Int32Array, distCodes: { codes: Int32Array }, distLen: Int32Array): void {
  for (let i = from; i < to; i++) {
    if (t.kind[i] === 0) {
      w.writeCode(litCodes.codes[t.lit[i]!]!, litLen[t.lit[i]!]!);
    } else {
      const ls = lenSymbol(t.len[i]!), ds = distSymbol(t.dist[i]!);
      w.writeCode(litCodes.codes[ls]!, litLen[ls]!);
      if (LEN_EXTRA[ls - 257]! > 0) w.write(t.len[i]! - LEN_BASE[ls - 257]!, LEN_EXTRA[ls - 257]!);
      w.writeCode(distCodes.codes[ds]!, distLen[ds]!);
      if (DIST_EXTRA[ds]! > 0) w.write(t.dist[i]! - DIST_BASE[ds]!, DIST_EXTRA[ds]!);
    }
  }
  w.writeCode(litCodes.codes[256]!, litLen[256]!);
}

function deflateCustom(data: Buffer): Buffer {
  // pass 1: greedy tokens -> stats -> costs (each pass needs a FRESH Matcher:
  // its chains must contain only positions before the parse head)
  let tokens = parseTokens(data, new Matcher(data), null, null, null);
  let stats = tokenStats(tokens);
  let litCost = costsFromFreq(stats.litFreq, 30);
  let distCost = costsFromFreq(stats.distFreq, 30);
  // passes 2-3: cost-driven lazy parses under refreshed statistics (iterating
  // lets the symbol costs converge toward the parse they produce)
  const lazyIters = data.length > 1_200_000 ? 1 : 2;
  for (let iter = 0; iter < lazyIters; iter++) {
    const litPrefix = new Float64Array(data.length + 1);
    for (let i = 0; i < data.length; i++) litPrefix[i + 1] = litPrefix[i]! + litCost[data[i]!]!;
    tokens = parseTokens(data, new Matcher(data), litCost, distCost, litPrefix);
    stats = tokenStats(tokens);
    litCost = costsFromFreq(stats.litFreq, 30);
    distCost = costsFromFreq(stats.distFreq, 30);
  }
  const bigStream = data.length > 1_200_000;
  const splitSet = bigStream ? [4] : (tokens.n > 400_000 ? [2, 8] : [2, 4, 8]);
  let best = emitTokens(tokens, data, splitSet);
  // Finisher: optimal-parse DP under the converged costs, then once more under
  // the DP's own statistics. Lazy parsing decides match by match; the DP prices
  // every position against the whole tail, which is where the reference-class
  // encoders get their edge. Big streams get one round to hold the time budget.
  const rounds = data.length <= 1_200_000 ? 2 : 0;
  for (let r = 0; r < rounds; r++) {
    tokens = parseOptimal(data, litCost, distCost, tokens);
    stats = tokenStats(tokens);
    litCost = costsFromFreq(stats.litFreq, 30);
    distCost = costsFromFreq(stats.distFreq, 30);
    const buf = emitTokens(tokens, data, splitSet);
    if (buf.length < best.length) best = buf;
  }
  return best;
}

function emitTokens(tokens: Tokens, data: Buffer, splitParts: number[] = [2, 4, 8]): Buffer {
  // block splitting: try several uniform splits by token count, keep the cheapest total
  const total = tokens.n;
  const candidates: number[][] = [[total]];
  for (const parts of splitParts) {
    if (total < parts * 200) continue;
    const cuts: number[] = [];
    for (let p = 1; p < parts; p++) cuts.push(Math.floor(total * p / parts));
    candidates.push([...cuts, total]);
  }
  let bestBuf: Buffer | null = null;
  for (const cuts of candidates) {
    const w = new BitWriter();
    let prev = 0;
    const bounds = [...cuts];
    for (let b = 0; b < bounds.length; b++) {
      const to = bounds[b]!;
      const isLast = b === bounds.length - 1;
      const bs = blockStats(tokens, prev, to);
      const litLen = huffmanLengths(bs.litFreq, 15);
      const distLen = huffmanLengths(bs.distFreq, 15);
      if (distLen.every(l => l === 0)) distLen[0] = 1;
      const dynCost = 3 + 5 + 5 + 4 + dynHeaderBits(litLen, distLen) + tokensBitCost(tokens, prev, to, litLen, distLen);
      const fixCost = 3 + tokensBitCost(tokens, prev, to, FIXED_LIT_LEN, FIXED_DIST_LEN);
      w.write(isLast ? 1 : 0, 1);
      if (dynCost <= fixCost) {
        w.write(2, 2);
        let hlit = 288;
        while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
        let hdist = 30;
        while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
        w.write(hlit - 257, 5); w.write(hdist - 1, 5);
        // code-length lengths via RLE
        const all: number[] = [...litLen.subarray(0, hlit), ...distLen.subarray(0, hdist)];
        const seq: { sym: number; extra: number; extraBits: number }[] = [];
        const clFreq = new Float64Array(19);
        let i = 0;
        while (i < all.length) {
          const v = all[i]!;
          let run = 1;
          while (i + run < all.length && all[i + run] === v) run++;
          if (v === 0) {
            let r = run;
            while (r >= 11) { const take = Math.min(r, 138); seq.push({ sym: 18, extra: take - 11, extraBits: 7 }); clFreq[18]!++; r -= take; }
            if (r >= 3) { seq.push({ sym: 17, extra: r - 3, extraBits: 3 }); clFreq[17]!++; r = 0; }
            while (r-- > 0) { seq.push({ sym: 0, extra: 0, extraBits: 0 }); clFreq[0]!++; }
          } else {
            seq.push({ sym: v, extra: 0, extraBits: 0 }); clFreq[v]!++;
            let r = run - 1;
            while (r >= 3) { const take = Math.min(r, 6); seq.push({ sym: 16, extra: take - 3, extraBits: 2 }); clFreq[16]!++; r -= take; }
            while (r-- > 0) { seq.push({ sym: v, extra: 0, extraBits: 0 }); clFreq[v]!++; }
          }
          i += run;
        }
        const clLen = huffmanLengths(clFreq, 7);
        { // a lone code-length symbol would leave the code incomplete; give an
          // unused symbol a 1-bit code alongside it
          let used = 0, only = -1;
          for (let s = 0; s < 19; s++) if (clLen[s]! > 0) { used++; only = s; }
          if (used === 1) { const other = only === 18 ? 0 : 18; clLen[only] = 1; clLen[other] = 1; }
        }
        const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
        let hclen = 19;
        while (hclen > 4 && clLen[CL_ORDER[hclen - 1]!] === 0) hclen--;
        w.write(hclen - 4, 4);
        for (let c = 0; c < hclen; c++) w.write(clLen[CL_ORDER[c]!]!, 3);
        const clCodes = canonicalCodes(clLen);
        for (const s of seq) {
          w.writeCode(clCodes.codes[s.sym]!, clLen[s.sym]!);
          if (s.extraBits) w.write(s.extra, s.extraBits);
        }
        writeTokens(w, tokens, prev, to, canonicalCodes(litLen), litLen, canonicalCodes(distLen), distLen);
      } else {
        w.write(1, 2);
        writeTokens(w, tokens, prev, to, canonicalCodes(FIXED_LIT_LEN), FIXED_LIT_LEN, canonicalCodes(FIXED_DIST_LEN), FIXED_DIST_LEN);
      }
      prev = to;
    }
    const buf = w.finish();
    // zlib streams need the adler32 trailer
    let a = 1, bb = 0;
    for (let i = 0; i < data.length; i++) { a = (a + data[i]!) % 65521; bb = (bb + a) % 65521; }
    const adler = Buffer.alloc(4);
    adler.writeUInt32BE(((bb << 16) | a) >>> 0, 0);
    const full = Buffer.concat([Buffer.from([0x78, 0x9c]), buf, adler]);
    if (bestBuf === null || full.length < bestBuf.length) bestBuf = full;
  }
  return bestBuf!;
}

// ---------- Encode ----------
// Work budget for the custom deflate across the whole run, in filtered bytes:
// past this, later instances keep their (still raced) zlib result. Deterministic:
// it depends only on the inputs, never on the clock.
let customBudget = 20_000_000;

function encodePng(width: number, height: number, colourType: number, pixels: Buffer, bpp: number, palette: Buffer | null, trns: Buffer | null): Buffer {
  const modes: FilterMode[] = ['paeth', 'sub', 'entropy', 'msad', 'up', 'avg', 'none'];
  const streams: { filtered: Buffer; z: Buffer }[] = [];
  let best: Buffer | null = null;
  for (const mode of modes) {
    const filtered = filterImage(pixels, width, height, bpp, mode);
    const z = deflateSync(filtered, { level: 9, strategy: 0, memLevel: 9 });
    streams.push({ filtered, z });
    if (best === null || z.length < best.length) best = z;
  }
  // deep race on the two most promising streams: another zlib strategy, and the
  // custom cost-model deflate (verified by inflating it back before it can win)
  streams.sort((a, b) => a.z.length - b.z.length);
  for (let si = 0; si < Math.min(2, streams.length); si++) {
    const s = streams[si]!;
    const z2 = deflateSync(s.filtered, { level: 9, strategy: 2, memLevel: 9 });
    if (z2.length < best!.length) best = z2;
    if (si === 0 && bpp >= 3) {
      const z1 = deflateSync(s.filtered, { level: 9, strategy: 1, memLevel: 9 });
      if (z1.length < best!.length) best = z1;
    }
    if (si === 0 && s.filtered.length <= 3_000_000 && customBudget >= s.filtered.length) {
      customBudget -= s.filtered.length;
      try {
        const c = deflateCustom(s.filtered);
        if (c.length < best!.length && inflateSync(c).equals(s.filtered)) best = c;
      } catch { /* keep the zlib result */ }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = colourType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (palette) parts.push(chunk('PLTE', palette));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', best!));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------- Choose the layout ----------
function squeeze(img: Image): Buffer {
  const { width, height, rgba } = img;
  const n = width * height;
  const colourCount = new Map<number, number>();
  let allGrey = true, allOpaque = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4]!, g = rgba[i * 4 + 1]!, b = rgba[i * 4 + 2]!, a = rgba[i * 4 + 3]!;
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    const key = (r << 24) | (g << 16) | (b << 8) | a;
    colourCount.set(key, (colourCount.get(key) ?? 0) + 1);
    if (colourCount.size > 256 && !allGrey) break;
  }
  const candidates: Buffer[] = [];

  if (colourCount.size <= 256 && !allGrey) {
    // Palette ordered by frequency: the commonest colours get the small indices that
    // filter and deflate cheapest, and equal neighbours share index runs.
    const entries = [...colourCount.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0]);
    const palette = Buffer.alloc(entries.length * 3);
    const trnsArr: number[] = [];
    const indexOf = new Map<number, number>();
    entries.forEach(([key, _count], idx) => {
      indexOf.set(key, idx);
      palette[idx * 3] = (key >>> 24) & 0xff;
      palette[idx * 3 + 1] = (key >>> 16) & 0xff;
      palette[idx * 3 + 2] = (key >>> 8) & 0xff;
      trnsArr.push(key & 0xff);
    });
    let trns: Buffer | null = null;
    let lastNonOpaque = -1;
    trnsArr.forEach((a, i) => { if (a !== 255) lastNonOpaque = i; });
    if (lastNonOpaque >= 0) trns = Buffer.from(trnsArr.slice(0, lastNonOpaque + 1));
    const indices = Buffer.alloc(n);
    for (let i = 0; i < n; i++) {
      const key = (rgba[i * 4]! << 24) | (rgba[i * 4 + 1]! << 16) | (rgba[i * 4 + 2]! << 8) | rgba[i * 4 + 3]!;
      indices[i] = indexOf.get(key)!;
    }
    candidates.push(encodePng(width, height, 3, indices, 1, palette, trns));
  }

  if (allGrey) {
    if (allOpaque) {
      const grey = Buffer.alloc(n);
      for (let i = 0; i < n; i++) grey[i] = rgba[i * 4]!;
      candidates.push(encodePng(width, height, 0, grey, 1, null, null));
    } else {
      const ga = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i++) { ga[i * 2] = rgba[i * 4]!; ga[i * 2 + 1] = rgba[i * 4 + 3]!; }
      candidates.push(encodePng(width, height, 4, ga, 2, null, null));
    }
  }

  if (allOpaque && !allGrey) {
    const rgb = Buffer.alloc(n * 3);
    for (let i = 0; i < n; i++) { rgb[i * 3] = rgba[i * 4]!; rgb[i * 3 + 1] = rgba[i * 4 + 1]!; rgb[i * 3 + 2] = rgba[i * 4 + 2]!; }
    candidates.push(encodePng(width, height, 2, rgb, 3, null, null));
  }

  if (candidates.length === 0) {
    candidates.push(encodePng(width, height, 6, rgba, 4, null, null));
  } else if (!allOpaque && !allGrey && colourCount.size > 256) {
    candidates.push(encodePng(width, height, 6, rgba, 4, null, null));
  }

  candidates.sort((a, b) => a.length - b.length);
  return candidates[0]!;
}

// ---------- Main ----------
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(INPUT_DIR).sort()) {
  const src = join(INPUT_DIR, id, 'image.png');
  let img: Image;
  try {
    img = decodePng(readFileSync(src));
  } catch {
    continue; // not an instance directory
  }
  const out = squeeze(img);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
  process.stdout.write(`${id}: ${out.length} bytes\n`);
}

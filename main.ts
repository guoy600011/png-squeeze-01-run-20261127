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
/** Filter a whole image, choosing the cheapest filter per row by MSAD. */
function filterImage(pixels: Buffer, width: number, height: number, bpp: number): Buffer {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  const candidate = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const row = pixels.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;
    let bestFilter = 0, bestCost = Infinity;
    for (let f = 0; f <= 4; f++) {
      filterRow(f, row, prev, bpp, candidate);
      const cost = rowCost(candidate);
      if (cost < bestCost) { bestCost = cost; bestFilter = f; }
    }
    const o = y * (stride + 1);
    out[o] = bestFilter;
    filterRow(bestFilter, row, prev, bpp, out.subarray(o + 1, o + 1 + stride));
  }
  return out;
}

// ---------- Encode ----------
function encodePng(width: number, height: number, colourType: number, pixels: Buffer, bpp: number, palette: Buffer | null, trns: Buffer | null): Buffer {
  const filtered = filterImage(pixels, width, height, bpp);
  let best: Buffer | null = null;
  for (const strategy of [0, 2, 1]) { // Z_DEFAULT_STRATEGY, Z_FILTERED, Z_RLE-ish order of promise
    const z = deflateSync(filtered, { level: 9, strategy, memLevel: 9 });
    if (best === null || z.length < best.length) best = z;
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

  if (colourCount.size <= 256) {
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

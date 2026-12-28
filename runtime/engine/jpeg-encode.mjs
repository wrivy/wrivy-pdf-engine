// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only AND IJG
//
// Baseline JPEG encoder (used by document optimization and image recompression):
// grayscale (1 component) or RGB (3 components -> YCbCr, optional 4:2:0 subsampling), standard Huffman tables (ISO/IEC 10918-1 Annex K).
/*!
 * Forward 8x8 AA&N DCT butterfly factorization (`fdctQuant`) follows
 * Independent JPEG Group (`jfdctflt.c`) / `stb_image_write` (public domain).
 * This software is based in part on the work of the Independent JPEG Group.
 */
// The output is a plain DCT stream without JFIF or Adobe segments (PDF DCTDecode does not need them;
// 3 components are decoded as YCbCr, which is what we write). Deterministic: the same input gives the same bytes (deterministic replay depends on this).

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42,
  49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];
const Q_LUMA = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112,
  100, 103, 99,
];
const Q_CHROMA = (() => {
  const q = new Array(64).fill(99);
  const top = [
    [17, 18, 24, 47],
    [18, 21, 26, 66],
    [24, 26, 56, 99],
    [47, 66, 99, 99],
  ];
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) q[y * 8 + x] = top[y][x];
  return q;
})();
const DC_LUMA_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_CHROMA_BITS = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const DC_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_LUMA_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
const AC_LUMA_VALS = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81,
  0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18,
  0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
  0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75,
  0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99,
  0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
  0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5,
  0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
];
const AC_CHROMA_BITS = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77];
const AC_CHROMA_VALS = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08,
  0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25,
  0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47,
  0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74,
  0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97,
  0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba,
  0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe2, 0xe3, 0xe4,
  0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
];
const AAN = [1.0, 1.387039845, 1.306562965, 1.175875602, 1.0, 0.785694958, 0.5411961, 0.275899379];

/** Huffman table (bits / vals) -> code and code length for each symbol */
function huffCodes(bits, vals) {
  const code = new Uint16Array(256),
    size = new Uint8Array(256);
  let c = 0,
    k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < bits[len - 1]; i++) {
      code[vals[k]] = c++;
      size[vals[k]] = len;
      k++;
    }
    c <<= 1;
  }
  return { code, size };
}
const HT = {
  dcL: huffCodes(DC_LUMA_BITS, DC_VALS),
  dcC: huffCodes(DC_CHROMA_BITS, DC_VALS),
  acL: huffCodes(AC_LUMA_BITS, AC_LUMA_VALS),
  acC: huffCodes(AC_CHROMA_BITS, AC_CHROMA_VALS),
};

/** IJG quality 1-100 -> quantization table (natural order) */
function scaledQuant(base, quality) {
  const q = Math.max(1, Math.min(100, Math.round(quality)));
  const scale = q < 50 ? 5000 / q : 200 - q * 2;
  return base.map((v) => Math.max(1, Math.min(255, Math.floor((v * scale + 50) / 100))));
}
function divisors(quant) {
  const d = new Float64Array(64);
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) d[r * 8 + c] = 1 / (quant[r * 8 + c] * AAN[r] * AAN[c] * 8);
  return d;
}

class BitWriter {
  constructor(size) {
    this.buf = new Uint8Array(Math.max(1024, size));
    this.len = 0;
    this.acc = 0;
    this.n = 0;
  }
  _byte(b) {
    if (this.len + 2 > this.buf.length) {
      const nb = new Uint8Array(this.buf.length * 2);
      nb.set(this.buf);
      this.buf = nb;
    }
    this.buf[this.len++] = b;
  }
  bytes(arr) {
    for (const b of arr) this._byte(b);
  }
  word(v) {
    this._byte((v >> 8) & 255);
    this._byte(v & 255);
  }
  bits(code, size) {
    // acc holds at most 7 + 16 bits, safely within 32 bits
    this.acc = (this.acc << size) | (code & ((1 << size) - 1));
    this.n += size;
    while (this.n >= 8) {
      const b = (this.acc >> (this.n - 8)) & 255;
      this._byte(b);
      if (b === 0xff) this._byte(0);
      this.n -= 8;
    }
    this.acc &= (1 << this.n) - 1;
  }
  flush() {
    if (this.n > 0) this.bits(0x7f, 8 - this.n); // Pad the last byte with 1 bits
  }
  result() {
    return this.buf.slice(0, this.len);
  }
}

const blk = new Float64Array(64);
/** In-place AAN FDCT (rows, then columns); output quantized by divisors into out (natural order, Int32) */
function fdctQuant(data, div, out) {
  for (let i = 0; i < 64; i += 8) {
    const d0 = data[i], d1 = data[i + 1], d2 = data[i + 2], d3 = data[i + 3];
    const d4 = data[i + 4], d5 = data[i + 5], d6 = data[i + 6], d7 = data[i + 7];
    const t0 = d0 + d7, t7 = d0 - d7, t1 = d1 + d6, t6 = d1 - d6;
    const t2 = d2 + d5, t5 = d2 - d5, t3 = d3 + d4, t4 = d3 - d4;
    let t10 = t0 + t3;
    const t13 = t0 - t3;
    let t11 = t1 + t2;
    let t12 = t1 - t2;
    data[i] = t10 + t11;
    data[i + 4] = t10 - t11;
    const z1 = (t12 + t13) * 0.707106781;
    data[i + 2] = t13 + z1;
    data[i + 6] = t13 - z1;
    t10 = t4 + t5;
    t11 = t5 + t6;
    t12 = t6 + t7;
    const z5 = (t10 - t12) * 0.382683433;
    const z2 = 0.5411961 * t10 + z5;
    const z4 = 1.306562965 * t12 + z5;
    const z3 = t11 * 0.707106781;
    const z11 = t7 + z3, z13 = t7 - z3;
    data[i + 5] = z13 + z2;
    data[i + 3] = z13 - z2;
    data[i + 1] = z11 + z4;
    data[i + 7] = z11 - z4;
  }
  for (let i = 0; i < 8; i++) {
    const d0 = data[i], d1 = data[i + 8], d2 = data[i + 16], d3 = data[i + 24];
    const d4 = data[i + 32], d5 = data[i + 40], d6 = data[i + 48], d7 = data[i + 56];
    const t0 = d0 + d7, t7 = d0 - d7, t1 = d1 + d6, t6 = d1 - d6;
    const t2 = d2 + d5, t5 = d2 - d5, t3 = d3 + d4, t4 = d3 - d4;
    let t10 = t0 + t3;
    const t13 = t0 - t3;
    let t11 = t1 + t2;
    let t12 = t1 - t2;
    data[i] = t10 + t11;
    data[i + 32] = t10 - t11;
    const z1 = (t12 + t13) * 0.707106781;
    data[i + 16] = t13 + z1;
    data[i + 48] = t13 - z1;
    t10 = t4 + t5;
    t11 = t5 + t6;
    t12 = t6 + t7;
    const z5 = (t10 - t12) * 0.382683433;
    const z2 = 0.5411961 * t10 + z5;
    const z4 = 1.306562965 * t12 + z5;
    const z3 = t11 * 0.707106781;
    const z11 = t7 + z3, z13 = t7 - z3;
    data[i + 40] = z13 + z2;
    data[i + 24] = z13 - z2;
    data[i + 8] = z11 + z4;
    data[i + 56] = z11 - z4;
  }
  for (let k = 0; k < 64; k++) out[k] = Math.round(data[k] * div[k]);
}

const qblk = new Int32Array(64);
function encodeBlock(bw, data, div, prevDC, dc, ac) {
  fdctQuant(data, div, qblk);
  const diff = qblk[0] - prevDC;
  writeValue(bw, dc, 0, diff, true);
  let run = 0;
  for (let k = 1; k < 64; k++) {
    const v = qblk[ZIGZAG[k]];
    if (v === 0) {
      run++;
      continue;
    }
    while (run > 15) {
      bw.bits(ac.code[0xf0], ac.size[0xf0]);
      run -= 16;
    }
    writeValue(bw, ac, run, v, false);
    run = 0;
  }
  if (run > 0) bw.bits(ac.code[0], ac.size[0]);
  return qblk[0];
}
function writeValue(bw, table, run, v, isDC) {
  const a = Math.abs(v);
  let cat = 0;
  while (a >> cat) cat++;
  const sym = isDC ? cat : (run << 4) | cat;
  bw.bits(table.code[sym], table.size[sym]);
  if (cat) bw.bits(v < 0 ? v + (1 << cat) - 1 : v, cat);
}

function writeDHT(bw, cls, id, bits, vals) {
  bw.word(0xffc4);
  bw.word(2 + 1 + 16 + vals.length);
  bw.bytes([(cls << 4) | id]);
  bw.bytes(bits);
  bw.bytes(vals);
}

/**
 * samples: Uint8Array / Uint8ClampedArray, n=1 (grayscale) or n=3 (RGB), rows packed tightly, no alpha.
 * opts.quality 1-100 (default 75); opts.subsample: 4:2:0 for RGB (on by default when quality < 90).
 * Returns the JPEG bytes (Uint8Array).
 */
export function encodeJPEG(samples, width, height, n, opts = {}) {
  if (!(n === 1 || n === 3)) throw new Error("encodeJPEG: only 1 or 3 components are supported");
  if (!(width > 0 && height > 0 && width < 65536 && height < 65536)) throw new Error("encodeJPEG: wrong dimensions");
  const quality = opts.quality ?? 75;
  const sub = n === 3 && (opts.subsample ?? quality < 90);
  const qL = scaledQuant(Q_LUMA, quality),
    qC = scaledQuant(Q_CHROMA, quality);
  const divL = divisors(qL),
    divC = divisors(qC);
  const bw = new BitWriter((width * height * n) / 6);
  bw.word(0xffd8);
  // DQT
  bw.word(0xffdb);
  bw.word(2 + (n === 3 ? 130 : 65));
  bw.bytes([0]);
  bw.bytes(ZIGZAG.map((z) => qL[z]));
  if (n === 3) {
    bw.bytes([1]);
    bw.bytes(ZIGZAG.map((z) => qC[z]));
  }
  // SOF0
  bw.word(0xffc0);
  bw.word(8 + 3 * n);
  bw.bytes([8]);
  bw.word(height);
  bw.word(width);
  bw.bytes([n]);
  if (n === 1) bw.bytes([1, 0x11, 0]);
  else bw.bytes([1, sub ? 0x22 : 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]);
  // DHT
  writeDHT(bw, 0, 0, DC_LUMA_BITS, DC_VALS);
  writeDHT(bw, 1, 0, AC_LUMA_BITS, AC_LUMA_VALS);
  if (n === 3) {
    writeDHT(bw, 0, 1, DC_CHROMA_BITS, DC_VALS);
    writeDHT(bw, 1, 1, AC_CHROMA_BITS, AC_CHROMA_VALS);
  }
  // SOS
  bw.word(0xffda);
  bw.word(6 + 2 * n);
  bw.bytes([n]);
  if (n === 1) bw.bytes([1, 0x00]);
  else bw.bytes([1, 0x00, 2, 0x11, 3, 0x11]);
  bw.bytes([0, 63, 0]);

  const W = width,
    H = height;
  const px = (x, y) => (Math.min(y, H - 1) * W + Math.min(x, W - 1)) * n;
  let pY = 0,
    pCb = 0,
    pCr = 0;
  if (n === 1) {
    for (let by = 0; by < H; by += 8)
      for (let bx = 0; bx < W; bx += 8) {
        for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) blk[y * 8 + x] = samples[px(bx + x, by + y)] - 128;
        pY = encodeBlock(bw, blk, divL, pY, HT.dcL, HT.acL);
      }
  } else {
    const mcu = sub ? 16 : 8;
    // Y / Cb / Cr of one MCU (full resolution)
    const Y = new Float64Array(mcu * mcu),
      Cb = new Float64Array(mcu * mcu),
      Cr = new Float64Array(mcu * mcu);
    for (let my = 0; my < H; my += mcu)
      for (let mx = 0; mx < W; mx += mcu) {
        for (let y = 0; y < mcu; y++)
          for (let x = 0; x < mcu; x++) {
            const i = px(mx + x, my + y);
            const r = samples[i],
              g = samples[i + 1],
              b = samples[i + 2];
            const k = y * mcu + x;
            Y[k] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
            Cb[k] = -0.168735892 * r - 0.331264108 * g + 0.5 * b;
            Cr[k] = 0.5 * r - 0.418687589 * g - 0.081312411 * b;
          }
        if (sub) {
          for (const [ox, oy] of [
            [0, 0],
            [8, 0],
            [0, 8],
            [8, 8],
          ]) {
            for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) blk[y * 8 + x] = Y[(oy + y) * 16 + ox + x];
            pY = encodeBlock(bw, blk, divL, pY, HT.dcL, HT.acL);
          }
          for (let y = 0; y < 8; y++)
            for (let x = 0; x < 8; x++) {
              const k = y * 32 + x * 2;
              blk[y * 8 + x] = (Cb[k] + Cb[k + 1] + Cb[k + 16] + Cb[k + 17]) / 4;
            }
          pCb = encodeBlock(bw, blk, divC, pCb, HT.dcC, HT.acC);
          for (let y = 0; y < 8; y++)
            for (let x = 0; x < 8; x++) {
              const k = y * 32 + x * 2;
              blk[y * 8 + x] = (Cr[k] + Cr[k + 1] + Cr[k + 16] + Cr[k + 17]) / 4;
            }
          pCr = encodeBlock(bw, blk, divC, pCr, HT.dcC, HT.acC);
        } else {
          for (let k = 0; k < 64; k++) blk[k] = Y[k];
          pY = encodeBlock(bw, blk, divL, pY, HT.dcL, HT.acL);
          for (let k = 0; k < 64; k++) blk[k] = Cb[k];
          pCb = encodeBlock(bw, blk, divC, pCb, HT.dcC, HT.acC);
          for (let k = 0; k < 64; k++) blk[k] = Cr[k];
          pCr = encodeBlock(bw, blk, divC, pCr, HT.dcC, HT.acC);
        }
      }
  }
  bw.flush();
  bw.word(0xffd9);
  return bw.result();
}

/** Area-average downscaling (n components, no alpha): dw x dh <= sw x sh */
export function downsample(samples, sw, sh, n, dw, dh) {
  dw = Math.max(1, Math.round(dw));
  dh = Math.max(1, Math.round(dh));
  const out = new Uint8Array(dw * dh * n);
  const fx = sw / dw,
    fy = sh / dh;
  const acc = new Float64Array(n);
  for (let y = 0; y < dh; y++) {
    const y0 = y * fy,
      y1 = y0 + fy;
    const iy0 = Math.floor(y0),
      iy1 = Math.min(sh, Math.ceil(y1));
    for (let x = 0; x < dw; x++) {
      const x0 = x * fx,
        x1 = x0 + fx;
      const ix0 = Math.floor(x0),
        ix1 = Math.min(sw, Math.ceil(x1));
      acc.fill(0);
      let wsum = 0;
      for (let yy = iy0; yy < iy1; yy++) {
        const wy = Math.min(yy + 1, y1) - Math.max(yy, y0);
        if (wy <= 0) continue;
        for (let xx = ix0; xx < ix1; xx++) {
          const wx = Math.min(xx + 1, x1) - Math.max(xx, x0);
          if (wx <= 0) continue;
          const w = wx * wy,
            i = (yy * sw + xx) * n;
          for (let c = 0; c < n; c++) acc[c] += samples[i + c] * w;
          wsum += w;
        }
      }
      const o = (y * dw + x) * n;
      for (let c = 0; c < n; c++) out[o + c] = Math.round(acc[c] / wsum);
    }
  }
  return out;
}

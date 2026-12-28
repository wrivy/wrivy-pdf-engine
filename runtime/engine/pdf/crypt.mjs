// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { encodePDFDoc } from "./util.mjs";
// PDF Standard Security Handler (revisions 2-6): MD5, RC4, AES-128/256,
// SHA-256/384/512. Synchronous (the engine is synchronous).

// ---------------------------------------------------------------- MD5
const MD5_S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const MD5_K = Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);
export function md5(data) {
  const n = data.length,
    padded = new Uint8Array(((n + 72) >> 6) << 6);
  padded.set(data);
  padded[n] = 0x80;
  const bits = n * 8;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, bits >>> 0, true);
  dv.setUint32(padded.length - 4, Math.floor(bits / 2 ** 32), true);
  let a0 = 0x67452301,
    b0 = 0xefcdab89 | 0,
    c0 = 0x98badcfe | 0,
    d0 = 0x10325476;
  const M = new Int32Array(16);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = dv.getInt32(off + i * 4, true);
    let A = a0,
      B = b0,
      C = c0,
      D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) (F = (B & C) | (~B & D)), (g = i);
      else if (i < 32) (F = (D & B) | (~D & C)), (g = (5 * i + 1) & 15);
      else if (i < 48) (F = B ^ C ^ D), (g = (3 * i + 5) & 15);
      else (F = C ^ (B | ~D)), (g = (7 * i) & 15);
      const s = MD5_S[(i >> 4) * 4 + (i & 3)];
      F = (F + A + MD5_K[i] + M[g]) | 0;
      A = D;
      D = C;
      C = B;
      B = (B + ((F << s) | (F >>> (32 - s)))) | 0;
    }
    a0 = (a0 + A) | 0;
    b0 = (b0 + B) | 0;
    c0 = (c0 + C) | 0;
    d0 = (d0 + D) | 0;
  }
  const out = new Uint8Array(16),
    ov = new DataView(out.buffer);
  ov.setInt32(0, a0, true);
  ov.setInt32(4, b0, true);
  ov.setInt32(8, c0, true);
  ov.setInt32(12, d0, true);
  return out;
}

// ---------------------------------------------------------------- RC4
export function rc4(key, data) {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i++) S[i] = i;
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + S[i] + key[i % key.length]) & 255;
    const t = S[i];
    S[i] = S[j];
    S[j] = t;
  }
  const out = new Uint8Array(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 255;
    j = (j + S[i]) & 255;
    const t = S[i];
    S[i] = S[j];
    S[j] = t;
    out[k] = data[k] ^ S[(S[i] + S[j]) & 255];
  }
  return out;
}

// ---------------------------------------------------------------- SHA-2
const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
function shaPad(data, block, lenBytes) {
  const n = data.length,
    total = Math.ceil((n + 1 + lenBytes) / block) * block,
    p = new Uint8Array(total);
  p.set(data);
  p[n] = 0x80;
  const dv = new DataView(p.buffer),
    bits = n * 8;
  dv.setUint32(total - 4, bits >>> 0);
  dv.setUint32(total - 8, Math.floor(bits / 2 ** 32));
  return p;
}
export function sha256(data) {
  const p = shaPad(data, 64, 8),
    dv = new DataView(p.buffer);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const W = new Uint32Array(64);
  for (let off = 0; off < p.length; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const w15 = W[i - 15],
        w2 = W[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K256[i] + W[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    H[0] += a;
    H[1] += b;
    H[2] += c;
    H[3] += d;
    H[4] += e;
    H[5] += f;
    H[6] += g;
    H[7] += h;
  }
  const out = new Uint8Array(32),
    ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, H[i]);
  return out;
}
// SHA-512 constants as hi/lo pairs.
const K512 = (() => {
  const hex = `428a2f98d728ae22 7137449123ef65cd b5c0fbcfec4d3b2f e9b5dba58189dbbc 3956c25bf348b538
59f111f1b605d019 923f82a4af194f9b ab1c5ed5da6d8118 d807aa98a3030242 12835b0145706fbe
243185be4ee4b28c 550c7dc3d5ffb4e2 72be5d74f27b896f 80deb1fe3b1696b1 9bdc06a725c71235
c19bf174cf692694 e49b69c19ef14ad2 efbe4786384f25e3 0fc19dc68b8cd5b5 240ca1cc77ac9c65
2de92c6f592b0275 4a7484aa6ea6e483 5cb0a9dcbd41fbd4 76f988da831153b5 983e5152ee66dfab
a831c66d2db43210 b00327c898fb213f bf597fc7beef0ee4 c6e00bf33da88fc2 d5a79147930aa725
06ca6351e003826f 142929670a0e6e70 27b70a8546d22ffc 2e1b21385c26c926 4d2c6dfc5ac42aed
53380d139d95b3df 650a73548baf63de 766a0abb3c77b2a8 81c2c92e47edaee6 92722c851482353b
a2bfe8a14cf10364 a81a664bbc423001 c24b8b70d0f89791 c76c51a30654be30 d192e819d6ef5218
d69906245565a910 f40e35855771202a 106aa07032bbd1b8 19a4c116b8d2d0c8 1e376c085141ab53
2748774cdf8eeb99 34b0bcb5e19b48a8 391c0cb3c5c95a63 4ed8aa4ae3418acb 5b9cca4f7763e373
682e6ff3d6b2b8a3 748f82ee5defb2fc 78a5636f43172f60 84c87814a1f0ab72 8cc702081a6439ec
90befffa23631e28 a4506cebde82bde9 bef9a3f7b2c67915 c67178f2e372532b ca273eceea26619c
d186b8c721c0c207 eada7dd6cde0eb1e f57d4f7fee6ed178 06f067aa72176fba 0a637dc5a2c898a6
113f9804bef90dae 1b710b35131c471b 28db77f523047d84 32caab7b40c72493 3c9ebe0a15c9bebc
431d67c49c100d4c 4cc5d4becb3e42b6 597f299cfc657e2a 5fcb6fab3ad6faec 6c44198c4a475817`
    .split(/\s+/)
    .filter(Boolean);
  const k = new Uint32Array(160);
  hex.forEach((h, i) => {
    k[i * 2] = parseInt(h.slice(0, 8), 16);
    k[i * 2 + 1] = parseInt(h.slice(8), 16);
  });
  return k;
})();
function sha512core(data, init, outLen) {
  const p = shaPad(data, 128, 16),
    dv = new DataView(p.buffer);
  const H = Uint32Array.from(init);
  const W = new Uint32Array(160);
  // 64-bit helpers on (hi, lo) pairs.
  const rotr = (hi, lo, n) =>
    n < 32
      ? [(hi >>> n) | (lo << (32 - n)), (lo >>> n) | (hi << (32 - n))]
      : [(lo >>> (n - 32)) | (hi << (64 - n)), (hi >>> (n - 32)) | (lo << (64 - n))];
  const shr = (hi, lo, n) => [hi >>> n, (lo >>> n) | (hi << (32 - n))];
  for (let off = 0; off < p.length; off += 128) {
    for (let i = 0; i < 32; i++) W[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 80; i++) {
      const h15 = W[(i - 15) * 2],
        l15 = W[(i - 15) * 2 + 1],
        h2 = W[(i - 2) * 2],
        l2 = W[(i - 2) * 2 + 1];
      const a1 = rotr(h15, l15, 1),
        a8 = rotr(h15, l15, 8),
        a7 = shr(h15, l15, 7);
      const s0h = a1[0] ^ a8[0] ^ a7[0],
        s0l = a1[1] ^ a8[1] ^ a7[1];
      const b19 = rotr(h2, l2, 19),
        b61 = rotr(h2, l2, 61),
        b6 = shr(h2, l2, 6);
      const s1h = b19[0] ^ b61[0] ^ b6[0],
        s1l = b19[1] ^ b61[1] ^ b6[1];
      let lo = (W[(i - 16) * 2 + 1] >>> 0) + (s0l >>> 0) + (W[(i - 7) * 2 + 1] >>> 0) + (s1l >>> 0);
      let hi = W[(i - 16) * 2] + s0h + W[(i - 7) * 2] + s1h + Math.floor(lo / 2 ** 32);
      W[i * 2] = hi >>> 0;
      W[i * 2 + 1] = lo >>> 0;
    }
    let ah = H[0], al = H[1], bh = H[2], bl = H[3], ch = H[4], cl = H[5], dh = H[6], dl = H[7];
    let eh = H[8], el = H[9], fh = H[10], fl = H[11], gh = H[12], gl = H[13], hh = H[14], hl = H[15];
    for (let i = 0; i < 80; i++) {
      const e14 = rotr(eh, el, 14),
        e18 = rotr(eh, el, 18),
        e41 = rotr(eh, el, 41);
      const S1h = e14[0] ^ e18[0] ^ e41[0],
        S1l = e14[1] ^ e18[1] ^ e41[1];
      const chh = (eh & fh) ^ (~eh & gh),
        chl = (el & fl) ^ (~el & gl);
      let t1l = (hl >>> 0) + (S1l >>> 0) + (chl >>> 0) + K512[i * 2 + 1] + W[i * 2 + 1];
      let t1h = hh + S1h + chh + K512[i * 2] + W[i * 2] + Math.floor(t1l / 2 ** 32);
      t1l >>>= 0;
      const a28 = rotr(ah, al, 28),
        a34 = rotr(ah, al, 34),
        a39 = rotr(ah, al, 39);
      const S0h = a28[0] ^ a34[0] ^ a39[0],
        S0l = a28[1] ^ a34[1] ^ a39[1];
      const mjh = (ah & bh) ^ (ah & ch) ^ (bh & ch),
        mjl = (al & bl) ^ (al & cl) ^ (bl & cl);
      let t2l = (S0l >>> 0) + (mjl >>> 0);
      let t2h = S0h + mjh + Math.floor(t2l / 2 ** 32);
      t2l >>>= 0;
      hh = gh; hl = gl; gh = fh; gl = fl; fh = eh; fl = el;
      let nl = (dl >>> 0) + t1l;
      eh = (dh + t1h + Math.floor(nl / 2 ** 32)) >>> 0;
      el = nl >>> 0;
      dh = ch; dl = cl; ch = bh; cl = bl; bh = ah; bl = al;
      nl = t1l + t2l;
      ah = (t1h + t2h + Math.floor(nl / 2 ** 32)) >>> 0;
      al = nl >>> 0;
    }
    const add = (i, h, l) => {
      const lo = H[i + 1] + (l >>> 0);
      H[i] = (H[i] + h + Math.floor(lo / 2 ** 32)) >>> 0;
      H[i + 1] = lo >>> 0;
    };
    add(0, ah, al); add(2, bh, bl); add(4, ch, cl); add(6, dh, dl);
    add(8, eh, el); add(10, fh, fl); add(12, gh, gl); add(14, hh, hl);
  }
  const out = new Uint8Array(64),
    ov = new DataView(out.buffer);
  for (let i = 0; i < 16; i++) ov.setUint32(i * 4, H[i]);
  return out.slice(0, outLen);
}
const SHA512_INIT = [
  0x6a09e667, 0xf3bcc908, 0xbb67ae85, 0x84caa73b, 0x3c6ef372, 0xfe94f82b, 0xa54ff53a, 0x5f1d36f1,
  0x510e527f, 0xade682d1, 0x9b05688c, 0x2b3e6c1f, 0x1f83d9ab, 0xfb41bd6b, 0x5be0cd19, 0x137e2179,
];
const SHA384_INIT = [
  0xcbbb9d5d, 0xc1059ed8, 0x629a292a, 0x367cd507, 0x9159015a, 0x3070dd17, 0x152fecd8, 0xf70e5939,
  0x67332667, 0xffc00b31, 0x8eb44a87, 0x68581511, 0xdb0c2e0d, 0x64f98fa7, 0x47b5481d, 0xbefa4fa4,
];
export const sha512 = (d) => sha512core(d, SHA512_INIT, 64);
export const sha384 = (d) => sha512core(d, SHA384_INIT, 48);

// ---------------------------------------------------------------- AES
const SBOX = new Uint8Array(256),
  INV = new Uint8Array(256);
(() => {
  let p = 1,
    q = 1;
  do {
    p = p ^ ((p << 1) & 0xff) ^ (p & 0x80 ? 0x1b : 0);
    q ^= q << 1;
    q ^= q << 2;
    q ^= q << 4;
    q &= 0xff;
    if (q & 0x80) q ^= 0x09;
    const x = q ^ ((q << 1) | (q >> 7)) ^ ((q << 2) | (q >> 6)) ^ ((q << 3) | (q >> 5)) ^ ((q << 4) | (q >> 4));
    SBOX[p] = (x ^ 0x63) & 0xff;
  } while (p !== 1);
  SBOX[0] = 0x63;
  for (let i = 0; i < 256; i++) INV[SBOX[i]] = i;
})();
const xt = (a) => ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;
const mul = (a, b) => {
  let r = 0;
  while (b) {
    if (b & 1) r ^= a;
    a = xt(a);
    b >>= 1;
  }
  return r;
};
function expandKey(key) {
  const nk = key.length / 4,
    nr = nk + 6,
    w = new Uint8Array(16 * (nr + 1));
  w.set(key);
  let rcon = 1;
  for (let i = nk; i < 4 * (nr + 1); i++) {
    let t = w.slice((i - 1) * 4, i * 4);
    if (i % nk === 0) {
      t = Uint8Array.of(SBOX[t[1]] ^ rcon, SBOX[t[2]], SBOX[t[3]], SBOX[t[0]]);
      rcon = xt(rcon);
    } else if (nk > 6 && i % nk === 4) t = t.map((v) => SBOX[v]);
    for (let k = 0; k < 4; k++) w[i * 4 + k] = w[(i - nk) * 4 + k] ^ t[k];
  }
  return { w, nr };
}
function encryptBlock(s, { w, nr }) {
  s = Uint8Array.from(s);
  for (let i = 0; i < 16; i++) s[i] ^= w[i];
  for (let r = 1; r <= nr; r++) {
    for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]];
    const t = s.slice();
    for (let c = 0; c < 4; c++) for (let row = 0; row < 4; row++) s[c * 4 + row] = t[((c + row) % 4) * 4 + row];
    if (r !== nr)
      for (let c = 0; c < 4; c++) {
        const a0 = s[c * 4], a1 = s[c * 4 + 1], a2 = s[c * 4 + 2], a3 = s[c * 4 + 3];
        s[c * 4] = xt(a0) ^ xt(a1) ^ a1 ^ a2 ^ a3;
        s[c * 4 + 1] = a0 ^ xt(a1) ^ xt(a2) ^ a2 ^ a3;
        s[c * 4 + 2] = a0 ^ a1 ^ xt(a2) ^ xt(a3) ^ a3;
        s[c * 4 + 3] = xt(a0) ^ a0 ^ a1 ^ a2 ^ xt(a3);
      }
    for (let i = 0; i < 16; i++) s[i] ^= w[r * 16 + i];
  }
  return s;
}
function decryptBlock(s, { w, nr }) {
  s = Uint8Array.from(s);
  for (let i = 0; i < 16; i++) s[i] ^= w[nr * 16 + i];
  for (let r = nr - 1; r >= 0; r--) {
    const t = s.slice();
    for (let c = 0; c < 4; c++) for (let row = 0; row < 4; row++) s[((c + row) % 4) * 4 + row] = t[c * 4 + row];
    for (let i = 0; i < 16; i++) s[i] = INV[s[i]];
    for (let i = 0; i < 16; i++) s[i] ^= w[r * 16 + i];
    if (r !== 0)
      for (let c = 0; c < 4; c++) {
        const a0 = s[c * 4], a1 = s[c * 4 + 1], a2 = s[c * 4 + 2], a3 = s[c * 4 + 3];
        s[c * 4] = mul(a0, 14) ^ mul(a1, 11) ^ mul(a2, 13) ^ mul(a3, 9);
        s[c * 4 + 1] = mul(a0, 9) ^ mul(a1, 14) ^ mul(a2, 11) ^ mul(a3, 13);
        s[c * 4 + 2] = mul(a0, 13) ^ mul(a1, 9) ^ mul(a2, 14) ^ mul(a3, 11);
        s[c * 4 + 3] = mul(a0, 11) ^ mul(a1, 13) ^ mul(a2, 9) ^ mul(a3, 14);
      }
  }
  return s;
}
/** AES-CBC encrypt; `pad` adds PKCS#5 padding. */
export function aesEncrypt(key, iv, data, pad = true) {
  const k = expandKey(key);
  let n = data.length;
  const padLen = pad ? 16 - (n % 16) : (16 - (n % 16)) % 16;
  const src = new Uint8Array(n + padLen);
  src.set(data);
  if (pad) src.fill(padLen, n);
  const out = new Uint8Array(src.length);
  let prev = iv;
  for (let off = 0; off < src.length; off += 16) {
    const blk = src.slice(off, off + 16);
    for (let i = 0; i < 16; i++) blk[i] ^= prev[i];
    prev = encryptBlock(blk, k);
    out.set(prev, off);
  }
  return out;
}
/** AES-CBC decrypt; `unpad` strips PKCS#5 padding (tolerantly). */
export function aesDecrypt(key, iv, data, unpad = true) {
  const k = expandKey(key);
  const n = data.length - (data.length % 16);
  const out = new Uint8Array(n);
  let prev = iv;
  for (let off = 0; off < n; off += 16) {
    const blk = data.subarray(off, off + 16);
    const d = decryptBlock(blk, k);
    for (let i = 0; i < 16; i++) out[off + i] = d[i] ^ prev[i];
    prev = blk;
  }
  if (unpad && n) {
    const p = out[n - 1];
    if (p >= 1 && p <= 16) return out.subarray(0, n - p);
  }
  return out;
}
export const aesEncryptECB = (key, block) => encryptBlock(block, expandKey(key));

export function randomBytes(n) {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}

// ---------------------------------------------------------------- handler
const PAD = Uint8Array.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);
const cat = (...parts) => {
  const n = parts.reduce((s, p) => s + p.length, 0),
    out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) out.set(p, o), (o += p.length);
  return out;
};
const padPassword = (pw) => {
  const out = new Uint8Array(32);
  const b = pw.subarray(0, 32);
  out.set(b);
  out.set(PAD.subarray(0, 32 - b.length), b.length);
  return out;
};
const le32 = (v) => Uint8Array.of(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255);
const eq = (a, b, n) => {
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
};

/** Algorithm 2.B (revision 6 hash); R5 is plain SHA-256. */
function hashR6(password, salt, udata, r) {
  let K = sha256(cat(password, salt, udata));
  if (r < 6) return K;
  for (let i = 0; ; i++) {
    const unit = cat(password, K, udata),
      K1 = new Uint8Array(unit.length * 64);
    for (let k = 0; k < 64; k++) K1.set(unit, k * unit.length);
    const E = aesEncrypt(K.subarray(0, 16), K.subarray(16, 32), K1, false);
    let mod = 0;
    for (let k = 0; k < 16; k++) mod += E[k];
    mod %= 3;
    K = mod === 0 ? sha256(E) : mod === 1 ? sha384(E) : sha512(E);
    if (i >= 63 && E[E.length - 1] <= i - 31) break;
  }
  return K.subarray(0, 32);
}

const utf8 = (s) => new TextEncoder().encode(s);

function normalizeEncryptDict(encrypt) {
  if (!encrypt || typeof encrypt.holdsDictionary !== "function") return encrypt || {};
  const d = encrypt.dereference();
  if (!d.holdsDictionary()) return {};
  const cfOut = {};
  const cfDict = d.lookup("CF");
  if (cfDict.holdsDictionary()) {
    cfDict.eachEntry((entry, key) => {
      if (entry.holdsDictionary()) {
        cfOut[key] = {
          CFM: entry.lookup("CFM").nameValue() || "None",
          AuthEvent: entry.lookup("AuthEvent").nameValue() || "DocOpen",
          Length: entry.lookup("Length").holdsNumber() ? entry.lookup("Length").numberValue() : 0,
        };
      }
    });
  }
  const em = d.lookup("EncryptMetadata");
  return {
    Filter: d.lookup("Filter").nameValue() || "Standard",
    V: d.lookup("V").holdsNumber() ? d.lookup("V").numberValue() : 0,
    R: d.lookup("R").holdsNumber() ? d.lookup("R").numberValue() : 2,
    Length: d.lookup("Length").holdsNumber() ? d.lookup("Length").numberValue() : 40,
    P: d.lookup("P").holdsNumber() ? d.lookup("P").numberValue() | 0 : 0,
    EncryptMetadata: em.holdsBoolean() ? em.boolValue() : true,
    StmF: d.lookup("StmF").nameValue() || "Identity",
    StrF: d.lookup("StrF").nameValue() || "Identity",
    CF: cfOut,
    O: d.lookup("O").byteValue(),
    U: d.lookup("U").byteValue(),
    OE: d.lookup("OE").byteValue(),
    UE: d.lookup("UE").byteValue(),
    Perms: d.lookup("Perms").byteValue(),
  };
}

export class StandardSecurity {
  /** `encrypt` is either a `PdfValue` dictionary or plain JS Encrypt spec; `id0` is the first file ID bytes. */
  constructor(encrypt, id0) {
    this._rawDict = encrypt && typeof encrypt.holdsDictionary === "function" ? encrypt.dereference() : null;
    encrypt = normalizeEncryptDict(encrypt);
    this.e = encrypt;
    this.id0 = id0 || new Uint8Array(0);
    this.v = encrypt.V || 0;
    this.r = encrypt.R || 2;
    this.length = this.v === 1 ? 40 : encrypt.Length || 40;
    if (this.r >= 5) this.length = 256;
    this.P = encrypt.P | 0;
    this.encryptMetadata = encrypt.EncryptMetadata !== false;
    // Crypt filter methods for streams / strings.
    const cfm = (name) => {
      if (this.v < 4) return "V2";
      if (!name || name === "Identity") return "None";
      const cf = encrypt.CF?.[name];
      const m = cf?.CFM || "None";
      if (cf?.Length && m === "V2") this.length = cf.Length <= 32 ? cf.Length * 8 : cf.Length;
      return m;
    };
    this.stmMethod = cfm(encrypt.StmF);
    this.strMethod = cfm(encrypt.StrF);
    this.key = null;
  }
  get supported() {
    return this.e.Filter === "Standard" && [1, 2, 4, 5].includes(this.v);
  }
  computeKey(pw) {
    const n = this.r === 2 ? 5 : this.length >> 3;
    let h = md5(
      cat(
        padPassword(pw),
        this.e.O.subarray(0, 32),
        le32(this.P),
        this.id0,
        this.r >= 4 && !this.encryptMetadata ? Uint8Array.of(255, 255, 255, 255) : new Uint8Array(0),
      ),
    );
    if (this.r >= 3) for (let i = 0; i < 50; i++) h = md5(h.subarray(0, n));
    return h.slice(0, n);
  }
  computeU(key) {
    if (this.r === 2) return rc4(key, PAD);
    let x = rc4(key, md5(cat(PAD, this.id0)));
    for (let i = 1; i <= 19; i++)
      x = rc4(
        key.map((b) => b ^ i),
        x,
      );
    return x;
  }
  isAuthenticated() {
    return Boolean(this.key);
  }
  summary() {
    if (!this.supported) return "Unsupported";
    if (this.v === 5 || this.stmMethod === "AESV3") return "AES-256";
    if (this.stmMethod === "AESV2") return "AES-128";
    return `RC4-${this.length}`;
  }
  /** Authenticate `password` and return `{ ok: boolean, role: "none" | "user" | "owner" }`. */
  unlock(password = "") {
    const role = this._verifyPassword(password ?? "");
    this.role = role;
    return { ok: role !== "none", role };
  }
  _verifyPassword(password) {
    // Revisions 2-4 take PDFDocEncoding passwords, 5-6 UTF-8.
    let pw =
      typeof password !== "string" ? password : this.r >= 5 ? utf8(password) : encodePDFDoc(password);
    if (this.r >= 5) {
      pw = pw.subarray(0, 127);
      const U = this.e.U,
        O = this.e.O;
      if (eq(hashR6(pw, O.subarray(32, 40), U.subarray(0, 48), this.r), O, 32)) {
        const k = hashR6(pw, O.subarray(40, 48), U.subarray(0, 48), this.r);
        this.key = aesDecrypt(k, new Uint8Array(16), this.e.OE, false).slice(0, 32);
        return "owner";
      }
      if (eq(hashR6(pw, U.subarray(32, 40), new Uint8Array(0), this.r), U, 32)) {
        const k = hashR6(pw, U.subarray(40, 48), new Uint8Array(0), this.r);
        this.key = aesDecrypt(k, new Uint8Array(16), this.e.UE, false).slice(0, 32);
        return "user";
      }
      return "none";
    }
    // Owner password first: it decrypts O into the user password.
    const n = this.r === 2 ? 5 : this.length >> 3;
    let h = md5(padPassword(pw));
    if (this.r >= 3) for (let i = 0; i < 50; i++) h = md5(h);
    const okey = h.slice(0, n);
    let user = this.e.O.subarray(0, 32);
    if (this.r === 2) user = rc4(okey, user);
    else
      for (let i = 19; i >= 0; i--)
        user = rc4(
          okey.map((b) => b ^ i),
          user,
        );
    const tryUser = (p) => {
      const key = this.computeKey(p),
        u = this.computeU(key);
      if (eq(u, this.e.U, this.r === 2 ? 32 : 16)) {
        this.key = key;
        return true;
      }
      return false;
    };
    if (tryUser(user)) return "owner";
    if (tryUser(pw)) return "user";
    return "none";
  }
  objectKey(num, gen, aes) {
    if (this.r >= 5) return this.key;
    const k = cat(
      this.key,
      Uint8Array.of(num & 255, (num >> 8) & 255, (num >> 16) & 255, gen & 255, (gen >> 8) & 255),
      aes ? Uint8Array.of(0x73, 0x41, 0x6c, 0x54) : new Uint8Array(0),
    );
    return md5(k).subarray(0, Math.min(16, this.key.length + 5));
  }
  _crypt(method, num, gen, data, decrypt) {
    if (method === "None") return data;
    if (method === "V2") return rc4(this.objectKey(num, gen, false), data);
    const key = this.objectKey(num, gen, true);
    if (decrypt) {
      if (data.length < 16) return new Uint8Array(0);
      return aesDecrypt(key, data.subarray(0, 16), data.subarray(16));
    }
    const iv = randomBytes(16);
    return cat(iv, aesEncrypt(key, iv, data));
  }
  decryptString(num, gen, data) {
    return this._crypt(this.strMethod, num, gen, data, true);
  }
  decryptStream(num, gen, data) {
    return this._crypt(this.stmMethod, num, gen, data, true);
  }
  encryptString(num, gen, data) {
    return this._crypt(this.strMethod, num, gen, data, false);
  }
  encryptStream(num, gen, data) {
    return this._crypt(this.stmMethod, num, gen, data, false);
  }
}

/** New AES-256 (R6) encryption parameters. Returns { dict (plain JS with
 * byte strings as Uint8Array), handler }. */
export function createAES256(userPassword = "", ownerPassword = "", permissions = -1) {
  if (userPassword && typeof userPassword === "object" && !(userPassword instanceof Uint8Array)) {
    const opts = userPassword;
    userPassword = opts.userPassword ?? "";
    ownerPassword = opts.ownerPassword ?? "";
    permissions = opts.permissions ?? -1;
  }
  const key = randomBytes(32);
  const up = utf8(userPassword).subarray(0, 127),
    op = utf8(ownerPassword || userPassword).subarray(0, 127);
  const uvs = randomBytes(8),
    uks = randomBytes(8);
  const U = cat(hashR6(up, uvs, new Uint8Array(0), 6), uvs, uks);
  const UE = aesEncrypt(hashR6(up, uks, new Uint8Array(0), 6), new Uint8Array(16), key, false);
  const ovs = randomBytes(8),
    oks = randomBytes(8);
  const O = cat(hashR6(op, ovs, U, 6), ovs, oks);
  const OE = aesEncrypt(hashR6(op, oks, U, 6), new Uint8Array(16), key, false);
  // Bits 1-2 must be 0, 7-8 and 13-32 must be 1 (ISO 32000-2 Table 22).
  let P = permissions | 0;
  P = (P & ~3) | 0xfffff0c0;
  P |= 0;
  const perms = cat(le32(P), Uint8Array.of(255, 255, 255, 255, 0x54, 0x61, 0x64, 0x62), randomBytes(4));
  const Perms = aesEncryptECB(key, perms);
  const dict = {
    Filter: "Standard",
    V: 5,
    R: 6,
    Length: 256,
    CF: { StdCF: { AuthEvent: "DocOpen", CFM: "AESV3", Length: 32 } },
    StmF: "StdCF",
    StrF: "StdCF",
    O,
    U,
    OE,
    UE,
    P,
    Perms,
    EncryptMetadata: true,
  };
  const handler = new StandardSecurity(dict, new Uint8Array(0));
  handler.key = key;
  return { dict, handler };
}

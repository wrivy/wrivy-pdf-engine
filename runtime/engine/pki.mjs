// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Minimal PKI tools for verifying PDF digital signatures (written for this engine; synchronous, pure JS: the engine runs
// synchronously in a worker, and node unit tests run it the same way).
// DER/BER parsing, SHA-1 (SHA-2 comes from pdf/crypt.mjs), RSA (PKCS#1 v1.5 / PSS) and ECDSA (P-256 / P-384 / P-521)
// signature verification, reading X.509 certificates and CMS SignedData. Verification only: no signing, no revocation
// checks (CRL/OCSP), and no trusted root certificate store.
import { sha256, sha384, sha512, md5 } from "./pdf/crypt.mjs";

// ------------------------------------------------------------------ DER / BER
/** Parses one TLV. Returns { tag, cls, cons, start, hdr, len, end, kids? } (kids only for constructed types) */
export function der(b, pos = 0, end = b.length) {
  if (!(b instanceof Uint8Array) || pos < 0 || pos >= end || end > b.length) {
    throw new Error("ASN.1 out of bounds");
  }
  const start = pos;
  let t = b[pos++];
  const cls = t >> 6,
    cons = !!(t & 0x20);
  let tag = t & 0x1f;
  if (tag === 0x1f) {
    tag = 0;
    let c,
      first = true;
    do {
      if (pos >= end) throw new Error("ASN.1 out of bounds");
      c = b[pos++];
      if (first && c === 0x80) throw new Error("ASN.1 non-minimal tag encoding");
      first = false;
      tag = tag * 128 + (c & 0x7f);
    } while (c & 0x80);
  }
  if (pos >= end) throw new Error("ASN.1 out of bounds");
  let len = b[pos++];
  let indefinite = false;
  if (len === 0x80) indefinite = true;
  else if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 6 || pos + n > end) throw new Error("ASN.1 length too long");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[pos++];
  }
  const hdr = pos - start;
  const node = { tag, cls, cons, start, hdr, len: 0, end: 0, b };
  if (indefinite) {
    if (!cons) throw new Error("ASN.1 indefinite length on a primitive type");
    node.kids = [];
    while (pos + 1 < end && !(b[pos] === 0 && b[pos + 1] === 0)) {
      const k = der(b, pos, end);
      node.kids.push(k);
      pos = k.end;
    }
    if (pos + 2 > end || b[pos] !== 0 || b[pos + 1] !== 0) {
      throw new Error("ASN.1 missing EOC");
    }
    node.len = pos - (start + hdr);
    node.end = pos + 2;
    node.indefinite = true;
    return node;
  }
  node.len = len;
  node.end = start + hdr + len;
  if (node.end > end) throw new Error("ASN.1 out of bounds");
  if (cons) {
    node.kids = [];
    let p = start + hdr;
    while (p < node.end) {
      const k = der(b, p, node.end);
      node.kids.push(k);
      p = k.end;
    }
  }
  return node;
}
export const val = (n) => n.b.subarray(n.start + n.hdr, n.start + n.hdr + n.len);
export const raw = (n) => n.b.subarray(n.start, n.end);
/** Contents of a primitive type; a BER constructed OCTET STRING (in segments) is joined */
export function octets(n) {
  if (!n.cons) return val(n);
  const parts = n.kids.map(octets);
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, o), (o += p.length);
  return out;
}
export function oid(n) {
  const v = val(n);
  if (v.length === 0 || (v[v.length - 1] & 0x80) !== 0) {
    throw new Error("ASN.1 invalid OID");
  }
  const subs = [];
  let x = 0n;
  let arcStart = true;
  for (let i = 0; i < v.length; i++) {
    const byte = v[i];
    if (arcStart && byte === 0x80) {
      throw new Error("ASN.1 non-minimal OID subidentifier");
    }
    x = (x << 7n) | BigInt(byte & 0x7f);
    if ((byte & 0x80) === 0) {
      subs.push(x);
      x = 0n;
      arcStart = true;
    } else {
      arcStart = false;
    }
  }
  const s0 = subs[0];
  const first = s0 < 40n ? 0n : s0 < 80n ? 1n : 2n;
  const second = first === 0n ? s0 : first === 1n ? s0 - 40n : s0 - 80n;
  const out = [first.toString(), second.toString()];
  for (let i = 1; i < subs.length; i++) out.push(subs[i].toString());
  return out.join(".");
}
export function bigint(bytes) {
  let x = 0n;
  for (const c of bytes) x = (x << 8n) | BigInt(c);
  return x;
}
function intNode(n) {
  return bigint(val(n));
}
function hex(bytes) {
  return [...bytes].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function timeOf(n) {
  const s = new TextDecoder().decode(val(n));
  let m;
  if (n.tag === 23 && (m = /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?Z$/.exec(s))) {
    const y = +m[1] < 50 ? 2000 + +m[1] : 1900 + +m[1];
    return new Date(Date.UTC(y, +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)));
  }
  if (n.tag === 24 && (m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)?(\d\d)?(?:[.,]\d+)?Z$/.exec(s)))
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +(m[5] || 0), +(m[6] || 0)));
  return null;
}
const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

function encodeDerLen(len) {
  if (len < 128) return [len];
  const bytes = [];
  let v = len;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>= 8;
  }
  return [0x80 | bytes.length, ...bytes];
}
function encodeDerTlv(tag, body) {
  const lenBytes = encodeDerLen(body.length);
  const out = new Uint8Array(1 + lenBytes.length + body.length);
  out[0] = tag;
  out.set(lenBytes, 1);
  out.set(body, 1 + lenBytes.length);
  return out;
}
function encodeOidDer(dotStr) {
  const parts = dotStr.split(".").map((s) => BigInt(s));
  const subs = [parts[0] * 40n + parts[1], ...parts.slice(2)];
  const body = [];
  for (const sub of subs) {
    if (sub === 0n) {
      body.push(0);
      continue;
    }
    const tmp = [];
    let v = sub;
    while (v > 0n) {
      tmp.unshift(Number(v & 0x7fn));
      v >>= 7n;
    }
    for (let i = 0; i < tmp.length - 1; i++) tmp[i] |= 0x80;
    body.push(...tmp);
  }
  return encodeDerTlv(0x06, body);
}
function buildCanonicalDigestInfo(hashOid, digest, withNull) {
  const oidTlv = encodeOidDer(hashOid);
  const algBody = withNull ? new Uint8Array([...oidTlv, 0x05, 0x00]) : oidTlv;
  const algSeq = encodeDerTlv(0x30, algBody);
  const oct = encodeDerTlv(0x04, digest);
  const diBody = new Uint8Array(algSeq.length + oct.length);
  diBody.set(algSeq, 0);
  diBody.set(oct, algSeq.length);
  return encodeDerTlv(0x30, diBody);
}
function isValidRsaPublicKey(key) {
  return (
    key?.kind === "rsa" &&
    typeof key.n === "bigint" &&
    typeof key.e === "bigint" &&
    key.n > 0n &&
    (key.n & 1n) === 1n &&
    key.bits >= 512 &&
    key.e >= 3n &&
    (key.e & 1n) === 1n &&
    key.e < key.n
  );
}
function isCanonicalPositiveDerInt(node) {
  if (node.cls !== 0 || node.cons || node.tag !== 2 || node.indefinite) return false;
  const expectedHdr = node.len < 128 ? 2 : node.len < 256 ? 3 : 4;
  if (node.hdr !== expectedHdr || node.b[node.start] !== 0x02) return false;
  const v = val(node);
  if (v.length === 0 || (v[0] & 0x80) !== 0) return false;
  if (v.length > 1 && v[0] === 0 && (v[1] & 0x80) === 0) return false;
  return true;
}

// ------------------------------------------------------------------ SHA-1
export function sha1(data) {
  const ml = data.length;
  const withPad = ((ml + 9 + 63) >> 6) << 6;
  const m = new Uint8Array(withPad);
  m.set(data);
  m[ml] = 0x80;
  const bits = ml * 8;
  const dv = new DataView(m.buffer);
  dv.setUint32(withPad - 4, bits >>> 0);
  dv.setUint32(withPad - 8, Math.floor(bits / 2 ** 32));
  let h0 = 0x67452301,
    h1 = 0xefcdab89,
    h2 = 0x98badcfe,
    h3 = 0x10325476,
    h4 = 0xc3d2e1f0;
  const w = new Int32Array(80);
  for (let o = 0; o < withPad; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getInt32(o + i * 4);
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (x << 1) | (x >>> 31);
    }
    let a = h0,
      b = h1,
      c = h2,
      d = h3,
      e = h4;
    for (let i = 0; i < 80; i++) {
      let f, k;
      if (i < 20) (f = (b & c) | (~b & d)), (k = 0x5a827999);
      else if (i < 40) (f = b ^ c ^ d), (k = 0x6ed9eba1);
      else if (i < 60) (f = (b & c) | (b & d) | (c & d)), (k = 0x8f1bbcdc);
      else (f = b ^ c ^ d), (k = 0xca62c1d6);
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = t;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
  }
  const out = new Uint8Array(20);
  const ov = new DataView(out.buffer);
  [h0, h1, h2, h3, h4].forEach((h, i) => ov.setInt32(i * 4, h));
  return out;
}

export const HASHES = {
  "1.3.14.3.2.26": ["SHA-1", sha1],
  "2.16.840.1.101.3.4.2.1": ["SHA-256", sha256],
  "2.16.840.1.101.3.4.2.2": ["SHA-384", sha384],
  "2.16.840.1.101.3.4.2.3": ["SHA-512", sha512],
  "1.2.840.113549.2.5": ["MD5", md5],
};
/** Signature algorithm OID -> { hash OID (may be null = given elsewhere), kind } */
const SIG_ALGS = {
  "1.2.840.113549.1.1.1": { kind: "rsa", hash: null },
  "1.2.840.113549.1.1.4": { kind: "rsa", hash: "1.2.840.113549.2.5" },
  "1.2.840.113549.1.1.5": { kind: "rsa", hash: "1.3.14.3.2.26" },
  "1.2.840.113549.1.1.11": { kind: "rsa", hash: "2.16.840.1.101.3.4.2.1" },
  "1.2.840.113549.1.1.12": { kind: "rsa", hash: "2.16.840.1.101.3.4.2.2" },
  "1.2.840.113549.1.1.13": { kind: "rsa", hash: "2.16.840.1.101.3.4.2.3" },
  "1.2.840.113549.1.1.10": { kind: "pss", hash: null },
  "1.2.840.10045.4.1": { kind: "ecdsa", hash: "1.3.14.3.2.26" },
  "1.2.840.10045.4.3.2": { kind: "ecdsa", hash: "2.16.840.1.101.3.4.2.1" },
  "1.2.840.10045.4.3.3": { kind: "ecdsa", hash: "2.16.840.1.101.3.4.2.2" },
  "1.2.840.10045.4.3.4": { kind: "ecdsa", hash: "2.16.840.1.101.3.4.2.3" },
  "1.2.840.10045.2.1": { kind: "ecdsa", hash: null },
};
export function algName(o) {
  return HASHES[o]?.[0] || { "1.2.840.113549.1.1.11": "sha256WithRSA", "1.2.840.113549.1.1.5": "sha1WithRSA", "1.2.840.113549.1.1.1": "RSA", "1.2.840.113549.1.1.10": "RSA-PSS", "1.2.840.10045.4.3.2": "ECDSA-SHA256", "1.2.840.10045.4.3.3": "ECDSA-SHA384" }[o] || o;
}

// ------------------------------------------------------------------ big integers
function modpow(b, e, m) {
  let r = 1n;
  b %= m;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}
function modinv(a, m) {
  let [r0, r1] = [((a % m) + m) % m, m],
    [s0, s1] = [1n, 0n];
  while (r1) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  return ((s0 % m) + m) % m;
}
function toBytes(x, len) {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) (out[i] = Number(x & 255n)), (x >>= 8n);
  return out;
}

// ------------------------------------------------------------------ public keys
const CURVES = {
  "1.2.840.10045.3.1.7": {
    name: "P-256",
    p: 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn,
    a: -3n,
    b: 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,
    n: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
    gx: 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n,
    gy: 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n,
  },
  "1.3.132.0.34": {
    name: "P-384",
    p: 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffffn,
    a: -3n,
    b: 0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aefn,
    n: 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n,
    gx: 0xaa87ca22be8b05378eb1c71ef320ad746e1d3b628ba79b9859f741e082542a385502f25dbf55296c3a545e3872760ab7n,
    gy: 0x3617de4a96262c6f5d9e98bf9292dc29f8f41dbd289a147ce9da3113b5f0b8c00a60b1ce1d7e819d7a431d7c90ea0e5fn,
  },
  "1.3.132.0.35": {
    name: "P-521",
    p: (1n << 521n) - 1n,
    a: -3n,
    b: 0x0051953eb9618e1c9a1f929a21a0b68540eea2da725b99b315f3b8b489918ef109e156193951ec7e937b1652c0bd3bb1bf073573df883d2c34f1ef451fd46b503f00n,
    n: 0x01fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffa51868783bf2f966b7fcc0148f709a5d03bb5c9b8899c47aebb6fb71e91386409n,
    gx: 0x00c6858e06b70404e9cd9e3ecb662395b4429c648139053fb521f828af606b4d3dbaa14b5e77efe75928fe1dc127a2ffa8de3348b3c1856a429bf97e7e31c2e5bd66n,
    gy: 0x011839296a789a3bc0045c8a5fb42c7d1bd998f54449579b446817afbd17273e662c97ee72995ef42640c550b9013fad0761353c7086a272c24088be94769fd16650n,
  },
};
/** SubjectPublicKeyInfo node -> { kind:"rsa", n, e } | { kind:"ec", curve, x, y } */
export function publicKey(spki) {
  const algo = spki.kids[0];
  const alg = oid(algo.kids[0]);
  const rawBitStr = val(spki.kids[1]);
  if (rawBitStr.length < 2 || rawBitStr[0] !== 0) return { kind: "unknown", alg };
  const bits = rawBitStr.subarray(1);
  if (alg === "1.2.840.113549.1.1.1" || alg === "1.2.840.113549.1.1.10") {
    const k = der(bits);
    const n = intNode(k.kids[0]);
    return { kind: "rsa", n, e: intNode(k.kids[1]), bits: n.toString(2).length };
  }
  if (alg === "1.2.840.10045.2.1") {
    const curve = CURVES[oid(algo.kids[1])];
    const coordLen = curve ? Math.ceil(curve.p.toString(2).length / 8) : 0;
    if (!curve || bits[0] !== 4 || bits.length !== 1 + 2 * coordLen) {
      return { kind: "ec", curve: null };
    }
    const x = bigint(bits.subarray(1, 1 + coordLen));
    const y = bigint(bits.subarray(1 + coordLen));
    const lhs = (y * y) % curve.p;
    const rhs = ((((x * x + curve.a) % curve.p) * x + curve.b) % curve.p + curve.p) % curve.p;
    if (x < 0n || x >= curve.p || y < 0n || y >= curve.p || lhs !== rhs) {
      return { kind: "ec", curve: null };
    }
    return { kind: "ec", curve, x, y };
  }
  return { kind: "unknown", alg };
}

// EC: Jacobian coordinates
function ecAdd(c, P, Q) {
  if (!P) return Q;
  if (!Q) return P;
  const p = c.p;
  const [X1, Y1, Z1] = P,
    [X2, Y2, Z2] = Q;
  const Z1Z1 = (Z1 * Z1) % p,
    Z2Z2 = (Z2 * Z2) % p;
  const U1 = (X1 * Z2Z2) % p,
    U2 = (X2 * Z1Z1) % p;
  const S1 = (((Y1 * Z2) % p) * Z2Z2) % p,
    S2 = (((Y2 * Z1) % p) * Z1Z1) % p;
  if (U1 === U2) return S1 === S2 ? ecDouble(c, P) : null;
  const H = (U2 - U1 + p) % p,
    R = (S2 - S1 + p) % p;
  const H2 = (H * H) % p,
    H3 = (H2 * H) % p;
  const U1H2 = (U1 * H2) % p;
  const X3 = (((R * R - H3 - 2n * U1H2) % p) + 2n * p) % p;
  const Y3 = (((R * ((U1H2 - X3 + p) % p) - S1 * H3) % p) + p) % p;
  const Z3 = (((H * Z1) % p) * Z2) % p;
  return [X3, Y3, Z3];
}
function ecDouble(c, P) {
  if (!P) return null;
  const p = c.p;
  const [X, Y, Z] = P;
  if (Y === 0n) return null;
  const YY = (Y * Y) % p,
    S = (4n * X * YY) % p;
  const ZZ = (Z * Z) % p;
  const M = (((3n * X * X + c.a * ZZ * ZZ) % p) + p) % p;
  const X3 = (((M * M - 2n * S) % p) + 2n * p) % p;
  const Y3 = (((M * ((S - X3 + p) % p) - 8n * YY * YY) % p) + 8n * p) % p;
  const Z3 = (2n * Y * Z) % p;
  return [X3, Y3, Z3];
}
function ecMul(c, P, k) {
  let R = null,
    A = P;
  while (k > 0n) {
    if (k & 1n) R = ecAdd(c, R, A);
    A = ecDouble(c, A);
    k >>= 1n;
  }
  return R;
}
function ecAffineX(c, P) {
  if (!P) return null;
  const zi = modinv(P[2], c.p);
  return (P[0] * zi * zi) % c.p;
}

function mgf1(seed, len, hashFn) {
  const out = new Uint8Array(len);
  let o = 0;
  for (let ctr = 0; o < len; ctr++) {
    const c = new Uint8Array(seed.length + 4);
    c.set(seed);
    new DataView(c.buffer).setUint32(seed.length, ctr);
    const h = hashFn(c);
    out.set(h.subarray(0, Math.min(h.length, len - o)), o);
    o += h.length;
  }
  return out;
}

/**
 * Verifies a signature. key = publicKey(...); sigAlg = AlgorithmIdentifier node; data = the original signed bytes;
 * digestOid = digest algorithm (used when the signature algorithm does not name a digest, e.g. rsaEncryption). Returns true / false.
 */
export function verifySignature(key, sigAlgNode, sig, data, digestOid) {
  const algOid = oid(sigAlgNode.kids[0]);
  const alg = SIG_ALGS[algOid];
  if (!alg) throw new Error(`unsupported signature algorithm ${algOid}`);
  if (alg.kind === "pss") {
    if (!isValidRsaPublicKey(key)) return false;
    // RFC 4055 §3.1 RSASSA-PSS-params: [0] hashAlgorithm, [1] maskGenAlgorithm, [2] saltLength, [3] trailerField
    let hashOid = "1.3.14.3.2.26",
      mgfHashOid = "1.3.14.3.2.26",
      salt = 20,
      trailer = 1;
    const params = sigAlgNode.kids[1];
    for (const k of params?.kids || []) {
      if (k.cls === 2 && k.tag === 0) {
        hashOid = oid(k.kids[0].kids[0]);
      } else if (k.cls === 2 && k.tag === 1) {
        const mgfSeq = k.kids[0];
        if (oid(mgfSeq.kids[0]) !== "1.2.840.113549.1.1.8") return false;
        mgfHashOid = mgfSeq.kids[1] ? oid(mgfSeq.kids[1].kids[0]) : "1.3.14.3.2.26";
      } else if (k.cls === 2 && k.tag === 2) {
        const sv = val(k.kids[0]);
        if (k.kids[0].tag !== 2 || sv.length === 0 || (sv[0] & 0x80) !== 0) return false;
        salt = Number(intNode(k.kids[0]));
      } else if (k.cls === 2 && k.tag === 3) {
        const tv = val(k.kids[0]);
        if (k.kids[0].tag !== 2 || tv.length === 0 || (tv[0] & 0x80) !== 0) return false;
        trailer = Number(intNode(k.kids[0]));
      }
    }
    if (trailer !== 1) return false;
    const H = HASHES[hashOid]?.[1];
    const mgfH = HASHES[mgfHashOid]?.[1];
    if (!H || !mgfH) throw new Error("unsupported PSS digest");
    const k = Math.ceil(key.bits / 8);
    if (sig.length !== k || salt < 0) return false;
    const s = bigint(sig);
    if (s < 0n || s >= key.n) return false;
    const mHash = H(data);
    const emBits = key.bits - 1;
    const emLen = Math.ceil(emBits / 8);
    const fullEm = toBytes(modpow(s, key.e, key.n), k);
    if (k > emLen && fullEm[0] !== 0) return false;
    const EM = k > emLen ? fullEm.subarray(1) : fullEm;
    const hLen = mHash.length;
    if (EM.length < hLen + salt + 2 || EM[EM.length - 1] !== 0xbc) return false;
    const topMask = 0xff >> (8 * EM.length - emBits);
    if ((EM[0] & ~topMask) !== 0) return false;
    const dbLen = EM.length - hLen - 1;
    const maskedDB = EM.subarray(0, dbLen),
      Hh = EM.subarray(dbLen, dbLen + hLen);
    const db = mgf1(Hh, dbLen, mgfH).map((x, i) => x ^ maskedDB[i]);
    db[0] &= topMask;
    let i = 0;
    while (i < dbLen - salt - 1 && db[i] === 0) i++;
    if (db[i] !== 1) return false;
    const saltBytes = db.subarray(dbLen - salt);
    const mp = new Uint8Array(8 + hLen + salt);
    mp.set(mHash, 8);
    mp.set(saltBytes, 8 + hLen);
    return sameBytes(H(mp), Hh);
  }
  const hashOid = alg.hash || digestOid;
  const H = HASHES[hashOid]?.[1];
  if (!H) throw new Error(`unsupported digest algorithm ${hashOid}`);
  const digest = H(data);
  if (alg.kind === "rsa") {
    if (!isValidRsaPublicKey(key)) return false;
    const k = Math.ceil(key.bits / 8);
    if (sig.length !== k) return false;
    const s = bigint(sig);
    if (s < 0n || s >= key.n) return false;
    const em = toBytes(modpow(s, key.e, key.n), k);
    if (em[0] !== 0 || em[1] !== 1) return false;
    let i = 2;
    while (i < em.length && em[i] === 0xff) i++;
    if (em[i] !== 0 || i < 10) return false;
    // RFC 8017 §9.2: compare decoded DigestInfo byte-for-byte against canonical DER
    // (accepting both explicit NULL parameters and omitted parameters, rejecting any BER malleability).
    const diBytes = em.subarray(i + 1);
    return (
      sameBytes(diBytes, buildCanonicalDigestInfo(hashOid, digest, true)) ||
      sameBytes(diBytes, buildCanonicalDigestInfo(hashOid, digest, false))
    );
  }
  if (alg.kind === "ecdsa") {
    if (key.kind !== "ec" || !key.curve) return false;
    const c = key.curve;
    let s0;
    try {
      s0 = der(sig);
    } catch {
      return false;
    }
    const expectedHdr = s0.len < 128 ? 2 : s0.len < 256 ? 3 : 4;
    if (
      s0.cls !== 0 ||
      !s0.cons ||
      s0.tag !== 16 ||
      s0.indefinite ||
      s0.hdr !== expectedHdr ||
      sig[0] !== 0x30 ||
      s0.end !== sig.length ||
      s0.kids.length !== 2 ||
      !isCanonicalPositiveDerInt(s0.kids[0]) ||
      !isCanonicalPositiveDerInt(s0.kids[1])
    ) {
      return false;
    }
    const r = intNode(s0.kids[0]),
      s = intNode(s0.kids[1]);
    if (r <= 0n || r >= c.n || s <= 0n || s >= c.n) return false;
    const nBits = c.n.toString(2).length;
    let e = bigint(digest);
    const dBits = digest.length * 8;
    if (dBits > nBits) e >>= BigInt(dBits - nBits);
    const w = modinv(s, c.n);
    const u1 = (e * w) % c.n,
      u2 = (r * w) % c.n;
    const G = [c.gx, c.gy, 1n],
      Q = [key.x, key.y, 1n];
    const X = ecAdd(c, ecMul(c, G, u1), ecMul(c, Q, u2));
    const x = ecAffineX(c, X);
    return x !== null && x % c.n === r;
  }
  return false;
}

// ------------------------------------------------------------------ X.509
const NAME_KEYS = { "2.5.4.3": "CN", "2.5.4.10": "O", "2.5.4.11": "OU", "2.5.4.6": "C", "2.5.4.7": "L", "2.5.4.8": "ST", "1.2.840.113549.1.9.1": "E" };
function strOf(n) {
  const v = val(n);
  if (n.tag === 30) {
    let s = "";
    for (let i = 0; i + 1 < v.length; i += 2) s += String.fromCharCode((v[i] << 8) | v[i + 1]);
    return s;
  }
  return new TextDecoder().decode(v);
}
export function nameOf(n) {
  const parts = {};
  for (const rdn of n.kids || [])
    for (const atv of rdn.kids || []) {
      const k = NAME_KEYS[oid(atv.kids[0])];
      if (k && !parts[k]) parts[k] = strOf(atv.kids[1]);
    }
  return parts;
}
export function nameText(p) {
  return ["CN", "OU", "O", "L", "ST", "C", "E"].filter((k) => p[k]).map((k) => `${k}=${p[k]}`).join(", ");
}
export function parseCert(bytes) {
  const c = der(bytes);
  const tbs = c.kids[0];
  let i = 0;
  const hasVer = tbs.kids[0].cls === 2 && tbs.kids[0].tag === 0;
  if (hasVer) i++;
  const serial = val(tbs.kids[i++]);
  i++; // signature alg in tbs
  const issuer = tbs.kids[i++];
  const validity = tbs.kids[i++];
  const subject = tbs.kids[i++];
  const spki = tbs.kids[i++];
  let ski = null,
    ca = false,
    keyUsage = null;
  for (const k of tbs.kids.slice(i)) {
    if (k.cls === 2 && k.tag === 3)
      for (const ext of k.kids[0].kids) {
        const id = oid(ext.kids[0]);
        const body = der(val(ext.kids[ext.kids.length - 1]));
        if (id === "2.5.29.14") ski = val(body);
        if (id === "2.5.29.19") ca = !!body.kids?.find((x) => x.tag === 1 && val(x)[0]);
        if (id === "2.5.29.15") keyUsage = hex(val(body));
      }
  }
  return {
    der: bytes,
    tbs: raw(tbs),
    sigAlg: c.kids[1],
    sig: val(c.kids[2]).subarray(1),
    serial,
    serialHex: hex(serial),
    issuerDer: raw(issuer),
    subjectDer: raw(subject),
    issuer: nameOf(issuer),
    subject: nameOf(subject),
    notBefore: timeOf(validity.kids[0]),
    notAfter: timeOf(validity.kids[1]),
    key: publicKey(spki),
    ski,
    ca,
    keyUsage,
    fingerprint: hex(sha256(bytes)),
  };
}

/** Walks up from the signer certificate to its issuers, verifying each level. Returns { chain: [cert...], status } */
export function buildChain(leaf, certs) {
  const chain = [leaf];
  let cur = leaf,
    status = "incomplete";
  for (let depth = 0; depth < 10; depth++) {
    const self = sameBytes(cur.issuerDer, cur.subjectDer);
    const issuer = self ? cur : certs.find((x) => x !== cur && sameBytes(x.subjectDer, cur.issuerDer));
    if (!issuer) {
      status = "incomplete";
      break;
    }
    let ok = false;
    try {
      ok = verifySignature(issuer.key, cur.sigAlg, cur.sig, cur.tbs);
    } catch {
      ok = false;
    }
    if (!ok) {
      status = "broken";
      break;
    }
    if (self) {
      status = "self_signed_root";
      break;
    }
    if (chain.includes(issuer)) break;
    chain.push(issuer);
    cur = issuer;
  }
  return { chain, status };
}

// ------------------------------------------------------------------ CMS
const OID_SIGNED_DATA = "1.2.840.113549.1.7.2";
const OID_MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
const OID_SIGNING_TIME = "1.2.840.113549.1.9.5";
const OID_TST_INFO = "1.2.840.113549.1.9.16.1.4";
const OID_TS_TOKEN = "1.2.840.113549.1.9.16.2.14";

/** CMS ContentInfo(SignedData) -> parsed result (not verified) */
export function parseCMS(bytes) {
  const ci = der(bytes);
  if (oid(ci.kids[0]) !== OID_SIGNED_DATA) throw new Error("not a CMS SignedData");
  const sd = ci.kids[1].kids[0];
  let i = 1; // version
  i++; // digestAlgorithms
  const encap = sd.kids[i++];
  const eContentType = oid(encap.kids[0]);
  const eContent = encap.kids[1] ? octets(encap.kids[1].kids[0]) : null;
  let certs = [];
  while (i < sd.kids.length && sd.kids[i].cls === 2) {
    if (sd.kids[i].tag === 0)
      certs = sd.kids[i].kids
        .filter((k) => k.tag === 16 && k.cls === 0)
        .map((k) => {
          try {
            return parseCert(raw(k));
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    i++;
  }
  const signerInfos = sd.kids[i];
  const si = signerInfos.kids[0];
  let j = 1;
  const sid = si.kids[j++];
  const digestAlg = oid(si.kids[j++].kids[0]);
  let signedAttrs = null;
  if (si.kids[j].cls === 2 && si.kids[j].tag === 0) signedAttrs = si.kids[j++];
  const sigAlg = si.kids[j++];
  const signature = val(si.kids[j++]);
  let unsignedAttrs = null;
  if (si.kids[j] && si.kids[j].cls === 2 && si.kids[j].tag === 1) unsignedAttrs = si.kids[j];
  const attr = (set, id) => set?.kids?.find((a) => oid(a.kids[0]) === id)?.kids[1]?.kids[0] ?? null;
  const md = attr(signedAttrs, OID_MESSAGE_DIGEST);
  const st = attr(signedAttrs, OID_SIGNING_TIME);
  const ts = attr(unsignedAttrs, OID_TS_TOKEN);
  // signedAttrs are verified as DER with the SET OF (0x31) tag
  let signedAttrsDer = null;
  if (signedAttrs) {
    signedAttrsDer = raw(signedAttrs).slice();
    signedAttrsDer[0] = 0x31;
  }
  // Signer: IssuerAndSerialNumber or [0] SubjectKeyIdentifier
  let signer = null;
  if (sid.cls === 2 && sid.tag === 0) signer = certs.find((c) => c.ski && sameBytes(c.ski, val(sid))) || null;
  else {
    const issuerDer = raw(sid.kids[0]),
      serial = val(sid.kids[1]);
    signer = certs.find((c) => sameBytes(c.issuerDer, issuerDer) && sameBytes(c.serial, serial)) || null;
  }
  return {
    eContentType,
    eContent,
    certs,
    signer,
    digestAlg,
    sigAlg,
    signature,
    messageDigest: md ? val(md) : null,
    signingTime: st ? timeOf(st) : null,
    signedAttrsDer,
    timestampToken: ts ? raw(ts) : null,
  };
}

/** RFC 3161 TSTInfo → { time, imprintAlg, imprint } */
export function parseTSTInfo(bytes) {
  const t = der(bytes);
  const mi = t.kids[2];
  return { imprintAlg: oid(mi.kids[0].kids[0]), imprint: val(mi.kids[1]), time: timeOf(t.kids[4]) };
}

/**
 * Verifies one CMS: content = the detached signed content (a detached signature must pass the ByteRange bytes, and
 * eContent must be empty; for an enveloping CMS pass content = null/undefined and eContent is used).
 * Returns { digestOk, signatureOk, signer, chain, chainStatus, signingTime, digestAlg, sigAlg, error? }
 */
export function verifyCMS(cmsBytes, content) {
  const c = parseCMS(cmsBytes);
  const sigAlgOid = oid(c.sigAlg.kids[0]);
  const H = HASHES[c.digestAlg]?.[1];
  const out = {
    digestAlg: algName(c.digestAlg),
    sigAlg: algName(sigAlgOid),
    signingTime: c.signingTime,
    certs: c.certs,
    signer: c.signer,
    eContentType: c.eContentType,
    eContent: c.eContent,
    timestampToken: c.timestampToken,
    digestOk: false,
    signatureOk: false,
    chain: [],
    chainStatus: "incomplete",
  };
  if (c.signer) {
    const ch = buildChain(c.signer, c.certs);
    out.chain = ch.chain;
    out.chainStatus = ch.status;
  }
  out.signatureValue = c.signature;
  if (!H) {
    out.error = `unsupported digest algorithm ${c.digestAlg}`;
    return out;
  }
  if (content != null && c.eContent != null) {
    out.error = "detached content provided but CMS contains embedded eContent";
    return out;
  }
  const signedContent = content ?? c.eContent;
  if (!(signedContent instanceof Uint8Array)) {
    out.error = "missing signed content";
    return out;
  }
  if (c.signedAttrsDer) {
    const sa = SIG_ALGS[sigAlgOid];
    if (sa?.hash && sa.hash !== c.digestAlg) {
      out.error = "SignerInfo digestAlgorithm does not match signatureAlgorithm";
      return out;
     }
    out.digestOk = !!c.messageDigest && sameBytes(H(signedContent), c.messageDigest);
  }
  if (!c.signer) {
    out.error = "signer certificate not found in the signature";
    return out;
  }
  try {
    const data = c.signedAttrsDer ?? signedContent;
    const rawSigOk = verifySignature(c.signer.key, c.sigAlg, c.signature, data, c.digestAlg);
    if (!c.signedAttrsDer) out.digestOk = rawSigOk;
    out.signatureOk = Boolean(rawSigOk && out.digestOk);
  } catch (e) {
    out.error = String(e?.message || e);
  }
  return out;
}
export { OID_TST_INFO, hex as toHex };

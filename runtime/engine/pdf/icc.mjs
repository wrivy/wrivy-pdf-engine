// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
/*! Portions of the LUT interpolation follow Little Color Management System
 * (Little CMS 2.16), src/cmsintrp.c, TetrahedralInterpFloat and Eval4InputsFloat.
 * Copyright (c) 1998-2023 Marti Maria Saguer. MIT license.
 * See licenses/LCMS2-INTERPOLATION-LICENSE.txt.
 * The remaining code is distributed under the repository LICENSE.
 */

// Colour conversion to sRGB for reporting text colours. Device CMYK is
// characterized by the CC0 "CGATS001Compat-v2-micro" profile (SWOP; shipped
// with PDF.js), ICC-based colour spaces use their embedded profiles
// (matrix/TRC or LUT based), Lab is converted from D50; all through the D50
// connection space to sRGB.
import { loadResource } from "./resources.mjs";
import { loadFunction } from "./functions.mjs";

const D50 = [0.9642, 1.0, 0.8249];
// Bradford-adapted XYZ (D50) -> linear sRGB. The published coefficients are
// rounded so that the D50 white lands up to 0.05% off neutral, which shows as
// one-level tints on greys (DeviceGray 0.5 -> 128,128,127); each row is
// normalized so the connection-space white maps exactly to sRGB white.
const XYZ_TO_SRGB = [
  [3.1338561, -1.6168667, -0.4906146],
  [-0.9787684, 1.9161415, 0.033454],
  [0.0719453, -0.2289914, 1.4052427],
].map((row) => {
  const w = row[0] * D50[0] + row[1] * D50[1] + row[2] * D50[2];
  return row.map((v) => v / w);
});
const gamma = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
const linear = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

export function xyzToSRGB(X, Y, Z) {
  const m = XYZ_TO_SRGB;
  return [0, 1, 2].map((i) => clamp01(gamma(Math.max(0, m[i][0] * X + m[i][1] * Y + m[i][2] * Z))));
}
export function labToXYZ(L, a, b) {
  const fy = (L + 16) / 116,
    fx = fy + a / 500,
    fz = fy - b / 200;
  const f = (t) => (t * t * t > 216 / 24389 ? t * t * t : (116 * t - 16) / (24389 / 27));
  return [D50[0] * f(fx), D50[1] * f(fy), D50[2] * f(fz)];
}

// ---------------------------------------------------------------------------
// ICC profiles

const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const s15 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) / 65536;
const tagName = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

/** Parse a profile into components -> XYZ (D50), or null when unusable. */
export function parseProfile(b) {
  if (!b || b.length < 132 || tagName(b, 36) !== "acsp") return null;
  const space = tagName(b, 16).trim(),
    pcs = tagName(b, 20).trim();
  const tags = new Map();
  const n = u32(b, 128);
  for (let i = 0; i < n && 132 + i * 12 + 12 <= b.length; i++) {
    const e = 132 + i * 12;
    tags.set(tagName(b, e), [u32(b, e + 4), u32(b, e + 8)]);
  }
  const inputs = { GRAY: 1, RGB: 3, CMYK: 4 }[space];
  if (!inputs) return null;
  const a2b = tags.get("A2B0") || tags.get("A2B1");
  if (a2b) {
    const lut = parseLut(b, a2b[0], inputs);
    if (lut) {
      const lab = pcs === "Lab";
      return { n: inputs, toXYZ: (c) => {
        const v = lut(c);
        return lab ? labToXYZ(v[0] * (65535 / 65280) * 100, v[1] * (65535 / 256) - 128, v[2] * (65535 / 256) - 128) : [v[0] * 2, v[1] * 2, v[2] * 2];
      } };
    }
  }
  if (inputs === 3 && tags.has("rXYZ") && tags.has("rTRC")) {
    const xyz = (t) => {
      const [o] = tags.get(t);
      return [s15(b, o + 8), s15(b, o + 12), s15(b, o + 16)];
    };
    const cols = [xyz("rXYZ"), xyz("gXYZ"), xyz("bXYZ")];
    const trc = ["rTRC", "gTRC", "bTRC"].map((t) => parseCurve(b, tags.get(t)?.[0]));
    if (trc.some((t) => !t)) return null;
    return { n: 3, toXYZ: (c) => {
      const l = c.map((v, i) => trc[i](clamp01(v)));
      return [0, 1, 2].map((k) => cols[0][k] * l[0] + cols[1][k] * l[1] + cols[2][k] * l[2]);
    } };
  }
  if (inputs === 1 && tags.has("kTRC")) {
    const trc = parseCurve(b, tags.get("kTRC")[0]);
    if (!trc) return null;
    return { n: 1, toXYZ: (c) => {
      const y = trc(clamp01(c[0]));
      return [D50[0] * y, y, D50[2] * y];
    } };
  }
  return null;
}

function parseCurve(b, o) {
  if (o === undefined || o + 12 > b.length) return null;
  const type = tagName(b, o);
  if (type === "curv") {
    const count = u32(b, o + 8);
    if (count === 0) return (v) => v;
    if (count === 1) {
      const g = ((b[o + 12] << 8) | b[o + 13]) / 256;
      return (v) => Math.pow(v, g);
    }
    const t = [];
    for (let i = 0; i < count; i++) t.push(((b[o + 12 + 2 * i] << 8) | b[o + 13 + 2 * i]) / 65535);
    return (v) => {
      const x = v * (t.length - 1),
        i = Math.min(Math.floor(x), t.length - 2);
      return t[i] + (x - i) * (t[i + 1] - t[i]);
    };
  }
  if (type === "para") {
    const fn = (b[o + 8] << 8) | b[o + 9];
    const p = [];
    for (let i = 0; i < 7; i++) p.push(s15(b, o + 12 + 4 * i));
    const [g, a, bb, c, d, e, f] = p;
    switch (fn) {
      case 0: return (x) => Math.pow(x, g);
      case 1: return (x) => (x >= -bb / a ? Math.pow(a * x + bb, g) : 0);
      case 2: return (x) => (x >= -bb / a ? Math.pow(a * x + bb, g) + c : c);
      case 3: return (x) => (x >= d ? Math.pow(a * x + bb, g) : c * x);
      case 4: return (x) => (x >= d ? Math.pow(a * x + bb, g) + e : c * x + f);
      default: return null;
    }
  }
  return null;
}

/** mft1 / mft2 lookup tables -> (components 0..1) -> outputs 0..1. */
function parseLut(b, o, inputs) {
  const type = tagName(b, o);
  if (type !== "mft2" && type !== "mft1") return null;
  const inC = b[o + 8],
    outC = b[o + 9],
    grid = b[o + 10];
  if (inC !== inputs || outC !== 3 || grid < 2) return null;
  const wide = type === "mft2";
  let p = o + (wide ? 52 : 48);
  const nin = wide ? (b[o + 48] << 8) | b[o + 49] : 256,
    nout = wide ? (b[o + 50] << 8) | b[o + 51] : 256;
  const read = (count) => {
    const out = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = wide ? ((b[p] << 8) | b[p + 1]) / 65535 : b[p] / 255;
      p += wide ? 2 : 1;
    }
    return out;
  };
  const itab = [];
  for (let i = 0; i < inC; i++) itab.push(read(nin));
  const clut = read(Math.pow(grid, inC) * outC);
  const otab = [];
  for (let i = 0; i < outC; i++) otab.push(read(nout));
  const curve = (t, v) => {
    const x = clamp01(v) * (t.length - 1),
      i = Math.min(Math.floor(x), t.length - 2);
    return t[i] + (x - i) * (t[i + 1] - t[i]);
  };
  const strides = [];
  for (let i = 0; i < inC; i++) strides.push(Math.pow(grid, inC - 1 - i));
  const tetra = (base, f, j, s) => {
    // 3D tetrahedral interpolation (input order matches strides s)
    const c = (dx, dy, dz) => clut[(base + dx * s[0] + dy * s[1] + dz * s[2]) * 3 + j];
    const [rx, ry, rz] = f;
    const c0 = c(0, 0, 0);
    let c1, c2, c3;
    if (rx >= ry && ry >= rz) {
      c1 = c(1, 0, 0) - c0; c2 = c(1, 1, 0) - c(1, 0, 0); c3 = c(1, 1, 1) - c(1, 1, 0);
    } else if (rx >= rz && rz >= ry) {
      c1 = c(1, 0, 0) - c0; c2 = c(1, 1, 1) - c(1, 0, 1); c3 = c(1, 0, 1) - c(1, 0, 0);
    } else if (rz >= rx && rx >= ry) {
      c1 = c(1, 0, 1) - c(0, 0, 1); c2 = c(1, 1, 1) - c(1, 0, 1); c3 = c(0, 0, 1) - c0;
    } else if (ry >= rx && rx >= rz) {
      c1 = c(1, 1, 0) - c(0, 1, 0); c2 = c(0, 1, 0) - c0; c3 = c(1, 1, 1) - c(1, 1, 0);
    } else if (ry >= rz && rz >= rx) {
      c1 = c(1, 1, 1) - c(0, 1, 1); c2 = c(0, 1, 0) - c0; c3 = c(0, 1, 1) - c(0, 1, 0);
    } else {
      c1 = c(1, 1, 1) - c(0, 1, 1); c2 = c(0, 1, 1) - c(0, 0, 1); c3 = c(0, 0, 1) - c0;
    }
    return c0 + c1 * rx + c2 * ry + c3 * rz;
  };
  return (comps) => {
    const g = comps.map((v, i) => curve(itab[i], v) * (grid - 1));
    const i0 = g.map((v) => Math.min(Math.floor(v), grid - 2));
    const fr = g.map((v, i) => v - i0[i]);
    const out = [0, 0, 0];
    for (let j = 0; j < 3; j++) {
      if (inC === 1) {
        const a = clut[i0[0] * 3 + j],
          bb = clut[(i0[0] + 1) * 3 + j];
        out[j] = a + fr[0] * (bb - a);
      } else if (inC === 3) {
        out[j] = tetra(i0[0] * strides[0] + i0[1] * strides[1] + i0[2] * strides[2], fr, j, strides);
      } else {
        // 4 inputs: linear along the first input between two 3D tetrahedra
        const s3 = strides.slice(1),
          f3 = fr.slice(1);
        const base = i0[1] * s3[0] + i0[2] * s3[1] + i0[3] * s3[2];
        const lo = tetra(i0[0] * strides[0] + base, f3, j, s3),
          hi = tetra((i0[0] + 1) * strides[0] + base, f3, j, s3);
        out[j] = lo + fr[0] * (hi - lo);
      }
    }
    return out.map((v, j) => curve(otab[j], v));
  };
}

let cmykProfile;
function deviceCMYK() {
  if (cmykProfile === undefined) cmykProfile = parseProfile(loadResource("icc/CGATS001Compat-v2-micro.icc")) || null;
  return cmykProfile;
}

const profiles = new WeakMap();
function embeddedProfile(cs) {
  if (!cs.pdf) return null;
  const arr = cs.pdf.isReference() ? cs.pdf.dereference() : cs.pdf;
  if (!arr.holdsList() || arr.lookup(0).nameValue() !== "ICCBased") return null;
  if (profiles.has(arr)) return profiles.get(arr);
  let p = null;
  try {
    p = parseProfile(arr.lookup(1).decodedBytes().asUint8Array());
    if (p && p.n !== cs.n) p = null;
  } catch {
    p = null;
  }
  profiles.set(arr, p);
  return p;
}

/** Colour (components in its colour space) -> sRGB [r, g, b] in 0..1. */
export function toSRGB(cs, c, depth = 0) {
  if (!cs || depth > 4) return [0, 0, 0];
  const v = (i) => (Number.isFinite(c?.[i]) ? c[i] : 0);
  switch (cs.type) {
    case "RGB": {
      const p = embeddedProfile(cs);
      if (p) return xyzToSRGB(...p.toXYZ([v(0), v(1), v(2)]));
      return [clamp01(v(0)), clamp01(v(1)), clamp01(v(2))];
    }
    case "Gray": {
      const p = embeddedProfile(cs);
      if (p) return xyzToSRGB(...p.toXYZ([v(0)]));
      const y = linear(clamp01(v(0)));
      return xyzToSRGB(D50[0] * y, y, D50[2] * y);
    }
    case "CMYK": {
      const p = embeddedProfile(cs) || deviceCMYK();
      if (p) return xyzToSRGB(...p.toXYZ([v(0), v(1), v(2), v(3)].map(clamp01)));
      const k = v(3);
      return [1 - Math.min(1, v(0) + k), 1 - Math.min(1, v(1) + k), 1 - Math.min(1, v(2) + k)];
    }
    case "Lab":
      return xyzToSRGB(...labToXYZ(v(0), v(1), v(2)));
    case "Indexed": {
      const base = cs.base;
      if (!base) return [0, 0, 0];
      const arr = cs.pdf ? (cs.pdf.isReference() ? cs.pdf.dereference() : cs.pdf) : null;
      const hival = arr ? arr.lookup(2).numberValue() : 255;
      const rawIdx = v(0);
      const index = Math.max(0, Math.min(hival, Math.round(rawIdx)));
      let table = null;
      if (arr) {
        const lk = arr.lookup(3);
        if (lk.holdsString()) {
          table = lk.byteValue();
        } else if (lk.hasStream()) table = lk.decodedBytes().asUint8Array();
      }
      if (!table) return [0, 0, 0];
      const n = base.n;
      const comps = [];
      for (let i = 0; i < n; i++) comps.push((table[index * n + i] ?? 0) / 255);
      if (base.type === "Lab") {
        // Lab lookup values are encoded over the space's ranges
        return toSRGB(base, [comps[0] * 100, comps[1] * 255 - 128, comps[2] * 255 - 128], depth + 1);
      }
      return toSRGB(base, comps, depth + 1);
    }
    case "Separation":
    case "DeviceN": {
      const alt = cs.base;
      const arr = cs.pdf ? (cs.pdf.isReference() ? cs.pdf.dereference() : cs.pdf) : null;
      if (cs.type === "Separation" && arr?.lookup(1).nameValue() === "None") return [1, 1, 1];
      const fn = arr ? loadFunction(arr.lookup(3)) : null;
      if (!alt || !fn) return [0, 0, 0];
      return toSRGB(alt, fn(c.slice(0, cs.n)), depth + 1);
    }
    default:
      return [0, 0, 0];
  }
}

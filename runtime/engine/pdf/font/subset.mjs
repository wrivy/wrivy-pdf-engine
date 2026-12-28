// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

// Font subsetting that keeps glyph ids (glyphs not used become empty), as
// required by PDF fonts addressed by glyph id (Identity encodings).
//   subsetTrueType(bytes, gids, { keepCmap })
//   subsetCFF(bytes, gids)
import { SfntFont } from "./sfnt.mjs";
import { readIndex, readDict } from "./cff.mjs";

// ---------------------------------------------------------------------------
// TrueType

const KEEP_TABLES = new Set([
  "head", "hhea", "maxp", "hmtx", "loca", "glyf", "cvt ", "fpgm", "prep",
  "OS/2", "name", "post", "cmap", "vhea", "vmtx", "gasp",
]);

/** Glyph closure: the given ids, .notdef and composite components. */
export function trueTypeClosure(sfnt, gids) {
  const out = new Set([0]);
  const stack = [0];
  for (const g of gids)
    if (g >= 0 && g < sfnt.numGlyphs && !out.has(g)) {
      out.add(g);
      stack.push(g);
    }
  while (stack.length) {
    const g = stack.pop();
    for (const c of sfnt.glyphComponents(g))
      if (c < sfnt.numGlyphs && !out.has(c)) {
        out.add(c);
        stack.push(c);
      }
  }
  return out;
}

export function subsetTrueType(bytes, gids, opts = {}) {
  const sfnt = new SfntFont(bytes);
  if (sfnt.isCFF || !sfnt.loca) return bytes;
  const keep = trueTypeClosure(sfnt, gids);
  const n = sfnt.numGlyphs;
  let size = 0;
  const ranges = new Array(n);
  for (let g = 0; g < n; g++) {
    if (!keep.has(g)) continue;
    const r = sfnt.glyphRange(g);
    if (!r) continue;
    ranges[g] = r;
    size += (r[1] - r[0] + 3) & ~3;
  }
  const glyf = new Uint8Array(size);
  const loca = new Uint8Array((n + 1) * 4);
  const lv = new DataView(loca.buffer);
  let o = 0;
  for (let g = 0; g < n; g++) {
    lv.setUint32(g * 4, o);
    const r = ranges[g];
    if (r) {
      glyf.set(bytes.subarray(r[0], r[1]), o);
      o += (r[1] - r[0] + 3) & ~3;
    }
  }
  lv.setUint32(n * 4, o);
  const tables = new Map();
  for (const [tag] of sfnt.tables) {
    if (!KEEP_TABLES.has(tag)) continue;
    if (tag === "cmap" && !opts.keepCmap) continue;
    tables.set(tag, sfnt.tableBytes(tag).slice());
  }
  tables.set("glyf", glyf);
  tables.set("loca", loca);
  // Retain hmtx/vmtx table length so glyph IDs stay intact while zeroing unused entries for Flate compression.
  for (const [mtx, hea] of [["hmtx", "hhea"], ["vmtx", "vhea"]]) {
    const m = tables.get(mtx),
      h = tables.get(hea);
    if (m && h && h.length >= 36) zeroMetrics(m, new DataView(h.buffer, h.byteOffset, h.length).getUint16(34), n, keep);
  }
  const head = tables.get("head");
  if (head && head.length >= 54) {
    const hv = new DataView(head.buffer, head.byteOffset, head.length);
    hv.setUint32(8, 0); // checkSumAdjustment, recomputed below
    hv.setInt16(50, 1); // long loca offsets
  }
  if (!opts.keepPostNames && tables.has("post")) {
    const post = tables.get("post").slice(0, 32);
    new DataView(post.buffer).setUint32(0, 0x00030000); // no glyph names
    tables.set("post", post);
  }
  return buildSfnt(tables);
}

/** Zero (advance, side bearing) of unused glyphs while preserving the last long metric entry. */
function zeroMetrics(m, longs, n, keep) {
  const dv = new DataView(m.buffer, m.byteOffset, m.length);
  longs = Math.min(longs, n);
  for (let g = 0; g < n; g++) {
    if (keep.has(g) || g === longs - 1) continue;
    const at = g < longs ? g * 4 : longs * 4 + (g - longs) * 2,
      size = g < longs ? 4 : 2;
    if (at + size > m.length) break;
    for (let k = 0; k < size; k++) dv.setUint8(at + k, 0);
  }
}

function checksum(b) {
  let sum = 0;
  for (let i = 0; i < b.length; i += 4) {
    const v = ((b[i] << 24) | ((b[i + 1] ?? 0) << 16) | ((b[i + 2] ?? 0) << 8) | (b[i + 3] ?? 0)) >>> 0;
    sum = (sum + v) >>> 0;
  }
  return sum;
}

export function buildSfnt(tables, version = 0x00010000) {
  const tags = [...tables.keys()].sort();
  const count = tags.length;
  let entrySelector = 0;
  while (1 << (entrySelector + 1) <= count) entrySelector++;
  const searchRange = (1 << entrySelector) * 16;
  let offset = 12 + count * 16;
  let total = offset;
  for (const t of tags) total += (tables.get(t).length + 3) & ~3;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, version);
  dv.setUint16(4, count);
  dv.setUint16(6, searchRange);
  dv.setUint16(8, entrySelector);
  dv.setUint16(10, count * 16 - searchRange);
  tags.forEach((t, i) => {
    const data = tables.get(t);
    const e = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[e + k] = t.charCodeAt(k);
    dv.setUint32(e + 4, checksum(data));
    dv.setUint32(e + 8, offset);
    dv.setUint32(e + 12, data.length);
    out.set(data, offset);
    offset += (data.length + 3) & ~3;
  });
  const head = tags.indexOf("head");
  if (head >= 0) {
    const ho = dv.getUint32(12 + head * 16 + 8);
    dv.setUint32(ho + 8, (0xb1b0afba - checksum(out)) >>> 0);
  }
  return out;
}

// ---------------------------------------------------------------------------
// CFF

function writeIndex(items) {
  if (!items.length) return new Uint8Array([0, 0]);
  let total = 1;
  for (const it of items) total += it.length;
  const offSize = total < 0x100 ? 1 : total < 0x10000 ? 2 : total < 0x1000000 ? 3 : 4;
  const out = new Uint8Array(3 + (items.length + 1) * offSize + total - 1);
  out[0] = items.length >> 8;
  out[1] = items.length & 255;
  out[2] = offSize;
  let o = 3,
    pos = 1;
  const put = (v) => {
    for (let k = offSize - 1; k >= 0; k--) out[o++] = (v >>> (8 * k)) & 255;
  };
  put(pos);
  for (const it of items) {
    pos += it.length;
    put(pos);
  }
  for (const it of items) {
    out.set(it, o);
    o += it.length;
  }
  return out;
}

function encodeOperand(v, fixed) {
  if (fixed) return [29, (v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  if (Number.isInteger(v)) {
    if (v >= -107 && v <= 107) return [v + 139];
    if (v >= 108 && v <= 1131) {
      const w = v - 108;
      return [(w >> 8) + 247, w & 255];
    }
    if (v >= -1131 && v <= -108) {
      const w = -v - 108;
      return [(w >> 8) + 251, w & 255];
    }
    if (v >= -32768 && v <= 32767) return [28, (v >> 8) & 255, v & 255];
    return [29, (v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  }
  const s = String(+v.toPrecision(10)).replace("e", "E");
  const nib = [];
  for (const ch of s) {
    if (ch >= "0" && ch <= "9") nib.push(+ch);
    else if (ch === ".") nib.push(10);
    else if (ch === "-") nib.push(14);
    else if (ch === "E") nib.push(11);
  }
  for (let i = 0; i + 1 < nib.length; i++) if (nib[i] === 11 && nib[i + 1] === 14) nib.splice(i, 2, 12);
  nib.push(15);
  if (nib.length % 2) nib.push(15);
  const out = [30];
  for (let i = 0; i < nib.length; i += 2) out.push((nib[i] << 4) | nib[i + 1]);
  return out;
}

const OFFSET_KEYS = new Set([15, 16, 17, 18, 1236, 1237]);

function writeDict(dict, offsets) {
  const out = [];
  for (const [key, ops] of dict) {
    if (OFFSET_KEYS.has(key)) {
      const v = offsets[key];
      if (v === undefined) continue;
      if (key === 18) out.push(...encodeOperand(v[0], true), ...encodeOperand(v[1], true));
      else out.push(...encodeOperand(v, true));
    } else for (const op of ops) out.push(...encodeOperand(op, false));
    if (key >= 1200) out.push(12, key - 1200);
    else out.push(key);
  }
  return Uint8Array.from(out);
}

function writePrivate(pd, subrsOff) {
  const out = [];
  for (const [key, ops] of pd) {
    if (key === 19) {
      if (subrsOff === null) continue;
      out.push(...encodeOperand(subrsOff, true), 19);
      continue;
    }
    for (const op of ops) out.push(...encodeOperand(op, false));
    if (key >= 1200) out.push(12, key - 1200);
    else out.push(key);
  }
  return Uint8Array.from(out);
}

/** Keep the font, but blank the charstrings of glyphs not in `gids`. */
export function subsetCFF(bytes, gids, opts = {}) {
  const b = bytes;
  const hdrSize = b[2];
  const names = readIndex(b, hdrSize);
  const tops = readIndex(b, names.end);
  const strings = readIndex(b, tops.end);
  const gsubrs = readIndex(b, strings.end);
  const top = readDict(tops.items[0]);
  const csOff = top.get(17)?.[0];
  if (csOff === undefined) return bytes;
  const cs = readIndex(b, csOff);
  const keep = new Set([0, ...gids]);
  const endchar = new Uint8Array([14]);
  const charStrings = cs.items.map((c, g) => (keep.has(g) ? c : endchar));
  const isCID = top.has(1230);
  const charsetOff = top.get(15)?.[0] ?? 0;
  const encOff = top.get(16)?.[0] ?? 0;
  const charsetLen = (off) => {
    if (off <= 2 && !isCID) return 0;
    const format = b[off];
    const n = cs.count;
    if (format === 0) return 1 + (n - 1) * 2;
    let p = off + 1,
      g = 1;
    while (g < n) {
      const left = format === 1 ? b[p + 2] : (b[p + 2] << 8) | b[p + 3];
      p += format === 1 ? 3 : 4;
      g += left + 1;
    }
    return p - off;
  };
  const encodingLen = (off) => {
    if (off <= 1) return 0;
    const format = b[off] & 0x7f,
      sups = b[off] & 0x80;
    let p = off + 1;
    if (format === 0) p += 1 + b[p];
    else if (format === 1) p += 1 + b[p] * 2;
    if (sups) p += 1 + b[p] * 3;
    return p - off;
  };
  const cl = charsetLen(charsetOff);
  let charset = cl ? b.slice(charsetOff, charsetOff + cl) : null;
  // When opts.identityCharset is set on a CID-keyed CFF, emit an identity CID->GID charset.
  if (opts.identityCharset && isCID) {
    const ranges = [];
    for (let g = 1; g < cs.count; g += 65536) ranges.push([g, Math.min(65535, cs.count - 1 - g)]);
    charset = new Uint8Array(1 + ranges.length * 4);
    charset[0] = 2;
    ranges.forEach(([g, left], i) => {
      charset[1 + i * 4] = g >> 8;
      charset[2 + i * 4] = g & 255;
      charset[3 + i * 4] = left >> 8;
      charset[4 + i * 4] = left & 255;
    });
    if ((top.get(1234)?.[0] ?? 8720) < cs.count) top.set(1234, [cs.count]);
  }
  const el = isCID ? 0 : encodingLen(encOff);
  const encoding = el ? b.slice(encOff, encOff + el) : null;
  const readPrivate = (dict) => {
    const p = dict.get(18);
    if (!p || p.length < 2) return null;
    const [size, off] = p;
    const pdict = readDict(b.subarray(off, off + size));
    const rel = pdict.get(19)?.[0];
    const subrs = rel !== undefined ? readIndex(b, off + rel) : null;
    return { pdict, subrs: subrs ? writeIndex(subrs.items) : null };
  };
  const buildPrivate = (priv) => {
    if (!priv) return null;
    if (!priv.subrs) return { dict: writePrivate(priv.pdict, null), subrs: null };
    const probe = writePrivate(priv.pdict, 0);
    return { dict: writePrivate(priv.pdict, probe.length), subrs: priv.subrs };
  };
  let fdArray = null,
    fdSelect = null;
  if (isCID) {
    const fda = readIndex(b, top.get(1236)[0]);
    fdArray = fda.items.map((d) => {
      const dict = readDict(d);
      return { dict, priv: buildPrivate(readPrivate(dict)) };
    });
    const fs = top.get(1237)?.[0];
    if (fs !== undefined) {
      const len = b[fs] === 0 ? 1 + cs.count : 3 + ((b[fs + 1] << 8) | b[fs + 2]) * 3 + 2;
      fdSelect = b.slice(fs, fs + len);
    }
  }
  const topPriv = isCID ? null : buildPrivate(readPrivate(top));
  const header = b.slice(0, hdrSize);
  const nameIdx = writeIndex(names.items);
  const stringIdx = writeIndex(strings.items);
  const gsubrIdx = writeIndex(gsubrs.items);
  const csIdx = writeIndex(charStrings);
  // The Top DICT size does not depend on offset values (fixed-width operands).
  const topProbe = writeDict(top, { 15: 0, 16: 0, 17: 0, 18: [0, 0], 1236: 0, 1237: 0 });
  let pos = header.length + nameIdx.length + writeIndex([topProbe]).length + stringIdx.length + gsubrIdx.length;
  const offsets = {};
  const parts = [];
  const place = (data) => {
    const at = pos;
    parts.push(data);
    pos += data.length;
    return at;
  };
  if (charset) offsets[15] = place(charset);
  else if (top.has(15)) offsets[15] = charsetOff;
  if (encoding) offsets[16] = place(encoding);
  else if (top.has(16)) offsets[16] = encOff;
  offsets[17] = place(csIdx);
  if (topPriv) {
    const at = place(topPriv.dict);
    if (topPriv.subrs) place(topPriv.subrs);
    offsets[18] = [topPriv.dict.length, at];
  }
  if (isCID) {
    if (fdSelect) offsets[1237] = place(fdSelect);
    const fdDicts = fdArray.map((fd) => {
      if (!fd.priv) return writeDict(fd.dict, {});
      const at = place(fd.priv.dict);
      if (fd.priv.subrs) place(fd.priv.subrs);
      return writeDict(fd.dict, { 18: [fd.priv.dict.length, at] });
    });
    offsets[1236] = place(writeIndex(fdDicts));
  }
  const topIdx = writeIndex([writeDict(top, offsets)]);
  const out = new Uint8Array(pos);
  let o = 0;
  for (const p of [header, nameIdx, topIdx, stringIdx, gsubrIdx, ...parts]) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

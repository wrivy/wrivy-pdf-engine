// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

// TrueType / OpenType (sfnt) font reader. Tables are read lazily from the
// original bytes: metrics, character maps, glyph boxes and names are looked up
// on demand so that large CJK fonts cost little until used.
import { parseCFF } from "./cff.mjs";

const tag = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

export function sfntKind(b) {
  if (!b || b.length < 12) return null;
  const t = tag(b, 0);
  if (t === "ttcf") return "ttc";
  if (t === "OTTO") return "otf";
  if (t === "true" || t === "typ1") return "ttf";
  if (b[0] === 0 && b[1] === 1 && b[2] === 0 && b[3] === 0) return "ttf";
  return null;
}

class Reader {
  constructor(bytes) {
    this.b = bytes;
    this.v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  u8(o) {
    return this.b[o];
  }
  i8(o) {
    return this.v.getInt8(o);
  }
  u16(o) {
    return this.v.getUint16(o);
  }
  i16(o) {
    return this.v.getInt16(o);
  }
  u32(o) {
    return this.v.getUint32(o);
  }
  i32(o) {
    return this.v.getInt32(o);
  }
  fixed(o) {
    return this.v.getInt32(o) / 65536;
  }
}

export class SfntFont {
  constructor(bytes, index = 0) {
    this.bytes = bytes;
    this.r = new Reader(bytes);
    let dir = 0;
    if (tag(bytes, 0) === "ttcf") {
      const n = this.r.u32(8);
      if (index < 0 || index >= n) index = 0;
      dir = this.r.u32(12 + index * 4);
    }
    this.dir = dir;
    this.tables = new Map();
    const count = this.r.u16(dir + 4);
    for (let i = 0; i < count; i++) {
      const o = dir + 12 + i * 16;
      if (o + 16 > bytes.length) break;
      const t = tag(bytes, o),
        offset = this.r.u32(o + 8),
        length = this.r.u32(o + 12);
      if (offset > bytes.length) continue;
      this.tables.set(t, {
        offset,
        length: Math.min(length, bytes.length - offset),
        checksum: this.r.u32(o + 4),
      });
    }
    this.isCFF = this.tables.has("CFF ") || this.tables.has("CFF2");
    this._readHead();
    this._readHhea();
    this._readMaxp();
    this._cmaps = null;
    this._post = undefined;
    this._names = null;
    this._os2 = undefined;
    this._loca = null;
    this._cff = undefined;
    this._vmtx = undefined;
  }
  table(t) {
    return this.tables.get(t);
  }
  tableBytes(t) {
    const e = this.tables.get(t);
    return e ? this.bytes.subarray(e.offset, e.offset + e.length) : null;
  }
  _readHead() {
    const t = this.table("head");
    if (!t || t.length < 54) {
      this.unitsPerEm = 1000;
      this.bbox = [0, 0, 0, 0];
      this.macStyle = 0;
      this.indexToLocFormat = 0;
      return;
    }
    const r = this.r,
      o = t.offset;
    let upem = r.u16(o + 18);
    if (upem < 16 || upem > 16384) upem = 1000;
    this.unitsPerEm = upem;
    this.bbox = [r.i16(o + 36), r.i16(o + 38), r.i16(o + 40), r.i16(o + 42)];
    this.macStyle = r.u16(o + 44);
    this.indexToLocFormat = r.i16(o + 50);
  }
  _readHhea() {
    const t = this.table("hhea");
    if (!t || t.length < 36) {
      this.hheaAscender = this.hheaDescender = this.lineGap = 0;
      this.numberOfHMetrics = 0;
      return;
    }
    const r = this.r,
      o = t.offset;
    this.hheaAscender = r.i16(o + 4);
    this.hheaDescender = r.i16(o + 6);
    this.lineGap = r.i16(o + 8);
    this.numberOfHMetrics = r.u16(o + 34);
    const h = this.table("hmtx");
    if (!h) this.numberOfHMetrics = 0;
    else this.numberOfHMetrics = Math.min(this.numberOfHMetrics, h.length >> 2);
  }
  _readMaxp() {
    const t = this.table("maxp");
    this.numGlyphs = t && t.length >= 6 ? this.r.u16(t.offset + 4) : 0;
    if (!this.numGlyphs && this.isCFF) this.numGlyphs = this.cff?.numGlyphs || 0;
  }
  /** Ascender / descender in font units the way FreeType reports them: from
   * hhea, falling back to the OS/2 typographic and then Windows metrics. */
  get ascender() {
    if (this.hheaAscender || this.hheaDescender) return this.hheaAscender;
    const os2 = this.os2;
    if (os2 && (os2.typoAscender || os2.typoDescender)) return os2.typoAscender;
    if (os2) return os2.winAscent;
    return 0;
  }
  get descender() {
    if (this.hheaAscender || this.hheaDescender) return this.hheaDescender;
    const os2 = this.os2;
    if (os2 && (os2.typoAscender || os2.typoDescender)) return os2.typoDescender;
    if (os2) return -os2.winDescent;
    return 0;
  }
  /** Horizontal advance of a glyph in font units. */
  advance(gid) {
    const n = this.numberOfHMetrics;
    if (n === 0) {
      if (this.isCFF) return this.cff?.advance(gid) ?? 0;
      return 0;
    }
    const o = this.table("hmtx").offset;
    return this.r.u16(o + (gid < n ? gid : n - 1) * 4);
  }
  leftSideBearing(gid) {
    const n = this.numberOfHMetrics,
      t = this.table("hmtx");
    if (!t || !n) return 0;
    if (gid < n) return this.r.i16(t.offset + gid * 4 + 2);
    const o = t.offset + n * 4 + (gid - n) * 2;
    return o + 2 <= t.offset + t.length ? this.r.i16(o) : 0;
  }
  /** Vertical advance in font units, or null when the font has no vmtx. */
  vAdvance(gid) {
    if (this._vmtx === undefined) {
      const vhea = this.table("vhea"),
        vmtx = this.table("vmtx");
      this._vmtx =
        vhea && vmtx && vhea.length >= 36
          ? { o: vmtx.offset, n: Math.min(this.r.u16(vhea.offset + 34), vmtx.length >> 2) }
          : null;
    }
    const v = this._vmtx;
    if (!v || !v.n) return null;
    return this.r.u16(v.o + (gid < v.n ? gid : v.n - 1) * 4);
  }
  get os2() {
    if (this._os2 !== undefined) return this._os2;
    const t = this.table("OS/2");
    if (!t || t.length < 68) return (this._os2 = null);
    const r = this.r,
      o = t.offset;
    const os2 = {
      version: r.u16(o),
      weightClass: r.u16(o + 4),
      widthClass: r.u16(o + 6),
      fsType: r.u16(o + 8),
      familyClass: r.i16(o + 30),
      panose: this.bytes.subarray(o + 32, o + 42),
      fsSelection: r.u16(o + 62),
      firstChar: r.u16(o + 64),
      lastChar: r.u16(o + 66),
      typoAscender: t.length >= 78 ? r.i16(o + 68) : 0,
      typoDescender: t.length >= 78 ? r.i16(o + 70) : 0,
      typoLineGap: t.length >= 78 ? r.i16(o + 72) : 0,
      winAscent: t.length >= 78 ? r.u16(o + 74) : 0,
      winDescent: t.length >= 78 ? r.u16(o + 76) : 0,
      capHeight: t.length >= 90 && r.u16(o) >= 2 ? r.i16(o + 88) : 0,
      xHeight: t.length >= 88 && r.u16(o) >= 2 ? r.i16(o + 86) : 0,
    };
    return (this._os2 = os2);
  }
  get post() {
    if (this._post !== undefined) return this._post;
    const t = this.table("post");
    if (!t || t.length < 32) return (this._post = null);
    const r = this.r,
      o = t.offset;
    return (this._post = {
      format: r.fixed(o),
      italicAngle: r.fixed(o + 4),
      underlinePosition: r.i16(o + 8),
      underlineThickness: r.i16(o + 10),
      isFixedPitch: r.u32(o + 12),
    });
  }
  /** Glyph names from the post table (format 1 or 2), gid -> name. */
  get glyphNames() {
    if (this._glyphNames !== undefined) return this._glyphNames;
    this._glyphNames = null;
    const t = this.table("post");
    if (!t || t.length < 32) return null;
    const r = this.r,
      o = t.offset,
      format = r.u32(o);
    if (format === 0x00010000) {
      this._glyphNames = macGlyphNames.slice(0, Math.min(258, this.numGlyphs || 258));
    } else if (format === 0x00020000 && t.length >= 34) {
      const n = r.u16(o + 32),
        indices = [];
      let p = o + 34;
      for (let i = 0; i < n && p + 2 <= o + t.length; i++, p += 2) indices.push(r.u16(p));
      const custom = [];
      const end = o + t.length;
      while (p < end) {
        const len = this.bytes[p++];
        if (p + len > end) break;
        let s = "";
        for (let i = 0; i < len; i++) s += String.fromCharCode(this.bytes[p + i]);
        custom.push(s);
        p += len;
      }
      this._glyphNames = indices.map((i) => (i < 258 ? macGlyphNames[i] : custom[i - 258] || ""));
    }
    return this._glyphNames;
  }
  /** name -> gid from the post table. */
  get glyphNameIndex() {
    if (this._nameIndex !== undefined) return this._nameIndex;
    const names = this.glyphNames;
    if (!names) return (this._nameIndex = null);
    const m = new Map();
    names.forEach((n, i) => {
      if (n && !m.has(n)) m.set(n, i);
    });
    return (this._nameIndex = m);
  }
  get names() {
    if (this._names) return this._names;
    const out = {};
    const t = this.table("name");
    if (t && t.length >= 6) {
      const r = this.r,
        o = t.offset,
        count = r.u16(o + 2),
        strings = o + r.u16(o + 4);
      const best = {};
      for (let i = 0; i < count; i++) {
        const e = o + 6 + i * 12;
        if (e + 12 > o + t.length) break;
        const platform = r.u16(e),
          encoding = r.u16(e + 2),
          language = r.u16(e + 4),
          id = r.u16(e + 6),
          len = r.u16(e + 8),
          off = strings + r.u16(e + 10);
        if (off + len > this.bytes.length) continue;
        let s = null,
          score = 0;
        if (platform === 3 && (encoding === 1 || encoding === 0 || encoding === 10)) {
          s = "";
          for (let k = 0; k + 1 < len; k += 2) s += String.fromCharCode(r.u16(off + k));
          score = language === 0x409 ? 3 : 2;
        } else if (platform === 0) {
          s = "";
          for (let k = 0; k + 1 < len; k += 2) s += String.fromCharCode(r.u16(off + k));
          score = 2;
        } else if (platform === 1 && encoding === 0) {
          s = "";
          for (let k = 0; k < len; k++) s += String.fromCharCode(this.bytes[off + k]);
          score = language === 0 ? 1.5 : 1;
        }
        if (s !== null && (!best[id] || best[id].score < score)) best[id] = { s, score };
      }
      for (const [id, v] of Object.entries(best)) out[id] = v.s;
    }
    return (this._names = {
      family: out[16] || out[1] || "",
      subfamily: out[17] || out[2] || "",
      full: out[4] || "",
      postscript: out[6] || "",
    });
  }
  /** Character maps: [{platform, encoding, format, lookup(code), forEach(fn)}]. */
  get cmaps() {
    if (this._cmaps) return this._cmaps;
    const list = [];
    const t = this.table("cmap");
    if (t && t.length >= 4) {
      const r = this.r,
        o = t.offset,
        n = r.u16(o + 2);
      const seen = new Map();
      for (let i = 0; i < n; i++) {
        const e = o + 4 + i * 8;
        if (e + 8 > o + t.length) break;
        const platform = r.u16(e),
          encoding = r.u16(e + 2),
          off = o + r.u32(e + 4);
        if (off + 4 > this.bytes.length) continue;
        let sub = seen.get(off);
        if (sub === undefined) {
          sub = parseCmapSubtable(r, off, this.bytes.length);
          seen.set(off, sub);
        }
        if (sub) list.push({ platform, encoding, ...sub });
      }
    }
    return (this._cmaps = list);
  }
  findCmap(platform, encoding) {
    return this.cmaps.find(
      (c) => c.platform === platform && (encoding === undefined || c.encoding === encoding),
    );
  }
  /** Best Unicode character map (full repertoire first). */
  get unicodeCmap() {
    if (this._ucmap !== undefined) return this._ucmap;
    const c = this.cmaps;
    const pick =
      c.find((m) => m.platform === 3 && m.encoding === 10) ||
      c.find((m) => m.platform === 0 && (m.encoding === 4 || m.encoding === 6)) ||
      c.find((m) => m.platform === 3 && m.encoding === 1) ||
      c.find((m) => m.platform === 0 && m.format !== 14) ||
      null;
    return (this._ucmap = pick);
  }
  /** Unicode code point -> gid (0 when missing). */
  unicodeToGid(u) {
    const m = this.unicodeCmap;
    return m ? m.lookup(u) : 0;
  }
  get loca() {
    if (this._loca) return this._loca;
    const t = this.table("loca"),
      g = this.table("glyf");
    if (!t || !g) return null;
    const n = this.numGlyphs,
      short = this.indexToLocFormat === 0,
      offsets = new Uint32Array(n + 1),
      r = this.r;
    for (let i = 0; i <= n; i++) {
      const o = t.offset + (short ? i * 2 : i * 4);
      if (o + (short ? 2 : 4) > t.offset + t.length) {
        offsets[i] = offsets[i - 1] || 0;
        continue;
      }
      offsets[i] = short ? r.u16(o) * 2 : r.u32(o);
    }
    return (this._loca = { offsets, glyf: g.offset, glyfLength: g.length });
  }
  /** Byte range of a glyph in the glyf table (empty glyphs: start === end). */
  glyphRange(gid) {
    const l = this.loca;
    if (!l || gid < 0 || gid >= this.numGlyphs) return null;
    let a = l.offsets[gid],
      b = l.offsets[gid + 1];
    if (b < a || a > l.glyfLength) return null;
    b = Math.min(b, l.glyfLength);
    return [l.glyf + a, l.glyf + b];
  }
  /** Glyph control box in font units, or null for an empty glyph. */
  glyphBBox(gid) {
    if (this.isCFF) return this.cff?.glyphBBox(gid) ?? null;
    const range = this.glyphRange(gid);
    if (!range || range[1] - range[0] < 10) return null;
    const r = this.r,
      o = range[0];
    return [r.i16(o + 2), r.i16(o + 4), r.i16(o + 6), r.i16(o + 8)];
  }
  /** Glyph ids a composite glyph refers to (direct components). */
  glyphComponents(gid) {
    const range = this.glyphRange(gid);
    if (!range || range[1] - range[0] < 10) return [];
    const r = this.r;
    if (r.i16(range[0]) >= 0) return [];
    const out = [];
    let p = range[0] + 10;
    for (let guard = 0; guard < 512 && p + 4 <= range[1]; guard++) {
      const flags = r.u16(p),
        glyph = r.u16(p + 2);
      out.push(glyph);
      p += 4;
      p += flags & 1 ? 4 : 2;
      if (flags & 8) p += 2;
      else if (flags & 0x40) p += 4;
      else if (flags & 0x80) p += 8;
      if (!(flags & 0x20)) break;
    }
    return out;
  }
  get cff() {
    if (this._cff !== undefined) return this._cff;
    const b = this.tableBytes("CFF ");
    try {
      this._cff = b ? parseCFF(b) : null;
    } catch {
      this._cff = null;
    }
    return this._cff;
  }
  get isBold() {
    const os2 = this.os2;
    if (os2) return !!(os2.fsSelection & 32);
    return !!(this.macStyle & 1);
  }
  get isItalic() {
    const os2 = this.os2;
    if (os2) return !!(os2.fsSelection & 1) || !!(os2.fsSelection & 512);
    return !!(this.macStyle & 2);
  }
  get isFixedPitch() {
    return !!this.post?.isFixedPitch;
  }
  /**
   * Whether the face should be treated as serif.
   *
   * Per the OpenType specification (OS/2 table, `sFamilyClass`), the field is
   * two bytes: the high byte is the font class ID and the low byte the
   * subclass ID, following the IBM Font Class parameters. Class ID 8 is
   * "Sans Serif"; it is the only class that marks the face as sans-serif here.
   * Every other class ID (including 0, "No Classification") and a font without
   * an OS/2 table keeps the default of serif.
   */
  get isSerif() {
    const os2 = this.os2;
    if (!os2) return true;
    const classId = (os2.familyClass >> 8) & 0xff;
    return classId !== 8;
  }
}

function parseCmapSubtable(r, o, limit) {
  const format = r.u16(o);
  switch (format) {
    case 0: {
      if (o + 262 > limit) return null;
      const glyphs = r.b.subarray(o + 6, o + 262);
      return {
        format,
        lookup: (c) => (c >= 0 && c < 256 ? glyphs[c] : 0),
        forEach(fn) {
          for (let c = 0; c < 256; c++) if (glyphs[c]) fn(c, glyphs[c]);
        },
      };
    }
    case 2: {
      // High-byte mapping through table (legacy CJK 8/16-bit encodings).
      const keys = [];
      for (let i = 0; i < 256; i++) keys.push(r.u16(o + 6 + i * 2) / 8);
      const subs = o + 6 + 512;
      const sub = (k) => {
        const s = subs + k * 8;
        return {
          first: r.u16(s),
          count: r.u16(s + 2),
          delta: r.i16(s + 4),
          rangeOffset: s + 6 + r.u16(s + 6),
        };
      };
      const lookup = (c) => {
        let hi, lo, k;
        if (c < 256) {
          k = keys[c];
          if (k !== 0) return 0;
          lo = c;
        } else {
          hi = c >> 8;
          lo = c & 255;
          k = keys[hi];
          if (k === 0) return 0;
        }
        const s = sub(k);
        if (lo < s.first || lo >= s.first + s.count) return 0;
        const p = s.rangeOffset + (lo - s.first) * 2;
        if (p + 2 > limit) return 0;
        const g = r.u16(p);
        return g ? (g + s.delta) & 0xffff : 0;
      };
      return {
        format,
        lookup,
        forEach(fn) {
          for (let c = 0; c < 256; c++) if (keys[c] === 0 && lookup(c)) fn(c, lookup(c));
          for (let hi = 0; hi < 256; hi++) {
            if (keys[hi] === 0) continue;
            const s = sub(keys[hi]);
            for (let lo = s.first; lo < s.first + s.count; lo++) {
              const c = (hi << 8) | lo,
                g = lookup(c);
              if (g) fn(c, g);
            }
          }
        },
      };
    }
    case 4: {
      const segX2 = r.u16(o + 6),
        n = segX2 >> 1;
      const ends = o + 14,
        starts = ends + segX2 + 2,
        deltas = starts + segX2,
        ranges = deltas + segX2;
      if (ranges + segX2 > limit) return null;
      const end = new Uint16Array(n),
        start = new Uint16Array(n),
        delta = new Int16Array(n),
        range = new Uint16Array(n);
      for (let i = 0; i < n; i++) {
        end[i] = r.u16(ends + i * 2);
        start[i] = r.u16(starts + i * 2);
        delta[i] = r.i16(deltas + i * 2);
        range[i] = r.u16(ranges + i * 2);
      }
      const glyphAt = (i, c) => {
        if (range[i] === 0) return (c + delta[i]) & 0xffff;
        const p = ranges + i * 2 + range[i] + (c - start[i]) * 2;
        if (p + 2 > limit) return 0;
        const g = r.u16(p);
        return g ? (g + delta[i]) & 0xffff : 0;
      };
      return {
        format,
        lookup(c) {
          if (c < 0 || c > 0xffff) return 0;
          let lo = 0,
            hi = n - 1;
          while (lo <= hi) {
            const m = (lo + hi) >> 1;
            if (end[m] < c) lo = m + 1;
            else hi = m - 1;
          }
          if (lo >= n || start[lo] > c) return 0;
          return glyphAt(lo, c);
        },
        forEach(fn) {
          for (let i = 0; i < n; i++) {
            if (start[i] === 0xffff) continue;
            for (let c = start[i]; c <= end[i]; c++) {
              const g = glyphAt(i, c);
              if (g) fn(c, g);
              if (c === 0xffff) break;
            }
          }
        },
      };
    }
    case 6: {
      const first = r.u16(o + 6),
        count = r.u16(o + 8);
      const lookup = (c) => {
        const i = c - first;
        if (i < 0 || i >= count || o + 10 + i * 2 + 2 > limit) return 0;
        return r.u16(o + 10 + i * 2);
      };
      return {
        format,
        lookup,
        forEach(fn) {
          for (let i = 0; i < count; i++) {
            const g = lookup(first + i);
            if (g) fn(first + i, g);
          }
        },
      };
    }
    case 10: {
      const first = r.u32(o + 12),
        count = r.u32(o + 16);
      const lookup = (c) => {
        const i = c - first;
        if (i < 0 || i >= count || o + 20 + i * 2 + 2 > limit) return 0;
        return r.u16(o + 20 + i * 2);
      };
      return {
        format,
        lookup,
        forEach(fn) {
          for (let i = 0; i < count; i++) {
            const g = lookup(first + i);
            if (g) fn(first + i, g);
          }
        },
      };
    }
    case 12:
    case 13: {
      const n = r.u32(o + 12);
      if (o + 16 + n * 12 > limit) return null;
      const s = new Uint32Array(n),
        e = new Uint32Array(n),
        g = new Uint32Array(n);
      for (let i = 0; i < n; i++) {
        const p = o + 16 + i * 12;
        s[i] = r.u32(p);
        e[i] = r.u32(p + 4);
        g[i] = r.u32(p + 8);
      }
      const at = (i, c) => (format === 12 ? g[i] + (c - s[i]) : g[i]);
      return {
        format,
        lookup(c) {
          let lo = 0,
            hi = n - 1;
          while (lo <= hi) {
            const m = (lo + hi) >> 1;
            if (e[m] < c) lo = m + 1;
            else hi = m - 1;
          }
          if (lo >= n || s[lo] > c) return 0;
          return at(lo, c);
        },
        forEach(fn) {
          for (let i = 0; i < n; i++)
            for (let c = s[i]; c <= e[i] && c <= 0x10ffff; c++) fn(c, at(i, c));
        },
      };
    }
    default:
      return null;
  }
}

/** The 258 standard Macintosh glyph names (post table format 1/2). */
export const macGlyphNames = (
  ".notdef .null nonmarkingreturn space exclam quotedbl numbersign dollar percent " +
  "ampersand quotesingle parenleft parenright asterisk plus comma hyphen period " +
  "slash zero one two three four five six seven eight nine colon semicolon less " +
  "equal greater question at A B C D E F G H I J K L M N O P Q R S T U V W X Y Z " +
  "bracketleft backslash bracketright asciicircum underscore grave a b c d e f g h " +
  "i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde " +
  "Adieresis Aring Ccedilla Eacute Ntilde Odieresis Udieresis aacute agrave " +
  "acircumflex adieresis atilde aring ccedilla eacute egrave ecircumflex edieresis " +
  "iacute igrave icircumflex idieresis ntilde oacute ograve ocircumflex odieresis " +
  "otilde uacute ugrave ucircumflex udieresis dagger degree cent sterling section " +
  "bullet paragraph germandbls registered copyright trademark acute dieresis " +
  "notequal AE Oslash infinity plusminus lessequal greaterequal yen mu partialdiff " +
  "summation product pi integral ordfeminine ordmasculine Omega ae oslash " +
  "questiondown exclamdown logicalnot radical florin approxequal Delta guillemotleft " +
  "guillemotright ellipsis nonbreakingspace Agrave Atilde Otilde OE oe endash emdash " +
  "quotedblleft quotedblright quoteleft quoteright divide lozenge ydieresis " +
  "Ydieresis fraction currency guilsinglleft guilsinglright fi fl daggerdbl " +
  "periodcentered quotesinglbase quotedblbase perthousand Acircumflex Ecircumflex " +
  "Aacute Edieresis Egrave Iacute Icircumflex Idieresis Igrave Oacute Ocircumflex " +
  "apple Ograve Uacute Ucircumflex Ugrave dotlessi circumflex tilde macron breve " +
  "dotaccent ring cedilla hungarumlaut ogonek caron Lslash lslash Scaron scaron " +
  "Zcaron zcaron brokenbar Eth eth Yacute yacute Thorn thorn minus multiply " +
  "onesuperior twosuperior threesuperior onehalf onequarter threequarters franc " +
  "Gbreve gbreve Idotaccent Scedilla scedilla Cacute cacute Ccaron ccaron dcroat"
).split(" ");

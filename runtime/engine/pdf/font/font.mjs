// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { asBytes } from "../bytes.mjs";
import { loadResource } from "../resources.mjs";
import { SfntFont, sfntKind } from "./sfnt.mjs";
import { parseCFF } from "./cff.mjs";
import { parseType1 } from "./type1.mjs";
import { glyphList, dingbatsList } from "./glyphlist.mjs";
import { texNames } from "./texnames.mjs";

let nextTypefaceIdentityKey = 0;

const BASE14_ALIASES = new Map([
  ["Helvetica", "Helvetica"],
  ["HelveticaRegular", "Helvetica"],
  ["Arial", "Helvetica"],
  ["ArialMT", "Helvetica"],
  ["ArialRegular", "Helvetica"],
  ["SansSerif", "Helvetica"],
  ["Helvetica-Bold", "Helvetica-Bold"],
  ["HelveticaBold", "Helvetica-Bold"],
  ["Helvetica,Bold", "Helvetica-Bold"],
  ["Arial-BoldMT", "Helvetica-Bold"],
  ["Arial-Bold", "Helvetica-Bold"],
  ["Arial,Bold", "Helvetica-Bold"],
  ["ArialBold", "Helvetica-Bold"],
  ["Helvetica-Oblique", "Helvetica-Oblique"],
  ["Helvetica-Italic", "Helvetica-Oblique"],
  ["HelveticaOblique", "Helvetica-Oblique"],
  ["HelveticaItalic", "Helvetica-Oblique"],
  ["Helvetica,Italic", "Helvetica-Oblique"],
  ["Arial-ItalicMT", "Helvetica-Oblique"],
  ["Arial-Italic", "Helvetica-Oblique"],
  ["Arial,Italic", "Helvetica-Oblique"],
  ["Helvetica-BoldOblique", "Helvetica-BoldOblique"],
  ["Helvetica-BoldItalic", "Helvetica-BoldOblique"],
  ["HelveticaBoldOblique", "Helvetica-BoldOblique"],
  ["HelveticaBoldItalic", "Helvetica-BoldOblique"],
  ["Helvetica,BoldItalic", "Helvetica-BoldOblique"],
  ["Arial-BoldItalicMT", "Helvetica-BoldOblique"],
  ["Arial-BoldItalic", "Helvetica-BoldOblique"],
  ["Arial,BoldItalic", "Helvetica-BoldOblique"],
  ["Times-Roman", "Times-Roman"],
  ["Times", "Times-Roman"],
  ["TimesNewRoman", "Times-Roman"],
  ["TimesNewRomanPSMT", "Times-Roman"],
  ["TimesNewRomanPS", "Times-Roman"],
  ["Serif", "Times-Roman"],
  ["Times-Bold", "Times-Bold"],
  ["TimesBold", "Times-Bold"],
  ["TimesNewRomanPS-BoldMT", "Times-Bold"],
  ["TimesNewRoman-Bold", "Times-Bold"],
  ["TimesNewRoman,Bold", "Times-Bold"],
  ["Times-Italic", "Times-Italic"],
  ["TimesItalic", "Times-Italic"],
  ["TimesNewRomanPS-ItalicMT", "Times-Italic"],
  ["TimesNewRoman-Italic", "Times-Italic"],
  ["TimesNewRoman,Italic", "Times-Italic"],
  ["Times-BoldItalic", "Times-BoldItalic"],
  ["TimesBoldItalic", "Times-BoldItalic"],
  ["TimesNewRomanPS-BoldItalicMT", "Times-BoldItalic"],
  ["TimesNewRoman-BoldItalic", "Times-BoldItalic"],
  ["TimesNewRoman,BoldItalic", "Times-BoldItalic"],
  ["Courier", "Courier"],
  ["CourierNew", "Courier"],
  ["CourierNewPSMT", "Courier"],
  ["Monospace", "Courier"],
  ["Courier-Bold", "Courier-Bold"],
  ["CourierBold", "Courier-Bold"],
  ["CourierNewPS-BoldMT", "Courier-Bold"],
  ["CourierNew-Bold", "Courier-Bold"],
  ["CourierNew,Bold", "Courier-Bold"],
  ["Courier-Oblique", "Courier-Oblique"],
  ["Courier-Italic", "Courier-Oblique"],
  ["CourierOblique", "Courier-Oblique"],
  ["CourierNewPS-ItalicMT", "Courier-Oblique"],
  ["CourierNew-Italic", "Courier-Oblique"],
  ["CourierNew,Italic", "Courier-Oblique"],
  ["Courier-BoldOblique", "Courier-BoldOblique"],
  ["Courier-BoldItalic", "Courier-BoldOblique"],
  ["CourierBoldOblique", "Courier-BoldOblique"],
  ["CourierNewPS-BoldItalicMT", "Courier-BoldOblique"],
  ["CourierNew-BoldItalic", "Courier-BoldOblique"],
  ["CourierNew,BoldItalic", "Courier-BoldOblique"],
  ["Symbol", "Symbol"],
  ["SymbolMT", "Symbol"],
  ["ZapfDingbats", "ZapfDingbats"],
  ["ZapfDingbatsITC", "ZapfDingbats"],
  ["Dingbats", "ZapfDingbats"],
]);

const BASE14_RESOURCES = new Map([
  ["Helvetica", "fonts/LiberationSans-Regular.ttf"],
  ["Helvetica-Bold", "fonts/LiberationSans-Bold.ttf"],
  ["Helvetica-Oblique", "fonts/LiberationSans-Italic.ttf"],
  ["Helvetica-BoldOblique", "fonts/LiberationSans-BoldItalic.ttf"],
  ["Times-Roman", "fonts/LiberationSerif-Regular.ttf"],
  ["Times-Bold", "fonts/LiberationSerif-Bold.ttf"],
  ["Times-Italic", "fonts/LiberationSerif-Italic.ttf"],
  ["Times-BoldItalic", "fonts/LiberationSerif-BoldItalic.ttf"],
  ["Courier", "fonts/LiberationMono-Regular.ttf"],
  ["Courier-Bold", "fonts/LiberationMono-Bold.ttf"],
  ["Courier-Oblique", "fonts/LiberationMono-Italic.ttf"],
  ["Courier-BoldOblique", "fonts/LiberationMono-BoldItalic.ttf"],
  ["Symbol", "fonts/FoxitSymbol.pfb"],
  ["ZapfDingbats", "fonts/FoxitDingbats.pfb"],
]);

const CJK_SPECS = {
  GB1: { ordering: "GB1", serifName: "Songti", sansName: "Heiti" },
  CNS1: { ordering: "CNS1", serifName: "Mingti", sansName: "Heiti" },
  Japan1: { ordering: "Japan1", serifName: "Mincho", sansName: "Gothic" },
  Korea1: { ordering: "Korea1", serifName: "Batang", sansName: "Dotum" },
};

const base14Cache = new Map();

function lookupAglEntry(stem, isDingbats) {
  if (isDingbats) {
    const d = dingbatsList.get(stem);
    if (d !== undefined) return typeof d === "number" ? [d] : d;
  }
  const g = glyphList.get(stem);
  if (g !== undefined) return typeof g === "number" ? [g] : g;
  const t = texNames.get(stem);
  if (t !== undefined) return typeof t === "number" ? [t] : t;
  const d2 = dingbatsList.get(stem);
  if (d2 !== undefined) return typeof d2 === "number" ? [d2] : d2;
  return null;
}

/**
 * Resolve a PostScript / Adobe Glyph List name into an array of Unicode code points (empty if unmapped).
 * @param {string | null | undefined} name
 * @param {boolean} [isDingbats=false]
 * @returns {number[]}
 */
export function unicodesOfName(name, isDingbats = false) {
  if (!name || name === ".notdef") return [];
  const direct = lookupAglEntry(name, isDingbats);
  if (direct) return direct;

  const dot = name.indexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  if (stem !== name) {
    const byStem = lookupAglEntry(stem, isDingbats);
    if (byStem) return byStem;
  }

  if (stem.includes("_")) {
    const parts = stem.split("_");
    const seq = [];
    let ok = true;
    for (const part of parts) {
      const sub = unicodesOfName(part, isDingbats);
      if (!sub.length) {
        ok = false;
        break;
      }
      seq.push(...sub);
    }
    if (ok && seq.length) return seq;
  }

  if (stem.startsWith("uni") && stem.length >= 7 && (stem.length - 3) % 4 === 0) {
    const hexBody = stem.slice(3);
    if (/^[0-9A-Fa-f]+$/.test(hexBody)) {
      const cps = [];
      for (let i = 0; i < hexBody.length; i += 4) {
        const v = parseInt(hexBody.slice(i, i + 4), 16);
        if (v >= 0xd800 && v <= 0xdfff) return [];
        cps.push(v);
      }
      return cps;
    }
  }

  if (stem.startsWith("u") && stem.length >= 5 && stem.length <= 7) {
    const hex = stem.slice(1);
    if (/^[0-9A-Fa-f]{4,6}$/.test(hex)) {
      const v = parseInt(hex, 16);
      if (v > 0 && v <= 0x10ffff && (v < 0xd800 || v > 0xdfff)) return [v];
    }
  }

  return [];
}

/**
 * Resolve a PostScript / AGL glyph name to its primary Unicode scalar value (`0` if unmapped).
 * @param {string | null | undefined} name
 * @param {boolean} [isDingbats=false]
 * @returns {number}
 */
export function unicodeOfName(name, isDingbats = false) {
  const cps = unicodesOfName(name, isDingbats);
  return cps.length > 0 ? cps[0] : 0;
}

/**
 * Normalize a PDF font name (stripping any `ABCDEF+` subset prefix) to a Standard 14 canonical name, or `null`.
 * @param {string | null | undefined} name
 * @returns {string | null}
 */
export function base14Name(name) {
  if (!name) return null;
  const stripped = String(name).replace(/^[A-Z]{6}\+/, "").trim();
  if (BASE14_ALIASES.has(stripped)) return BASE14_ALIASES.get(stripped);
  const compact = stripped.replace(/\s+/g, "");
  return BASE14_ALIASES.get(compact) || null;
}

/**
 * Identify binary font format (`"SFNT" | "CFF" | "Type1" | null`).
 * @param {Uint8Array | null | undefined} input
 * @returns {"SFNT" | "CFF" | "Type1" | null}
 */
export function programKind(input) {
  if (!input || input.length < 4) return null;
  const b = asBytes(input);
  if (sfntKind(b)) return "SFNT";
  if (b[0] === 1 && b[1] === 0 && b[2] >= 4) return "CFF";
  if ((b[0] === 0x80 && b[1] === 0x01) || (b[0] === 0x25 && b[1] === 0x21)) return "Type1";
  // Check clear-text Type1 FontDirectory / FontType 1 header
  const head = String.fromCharCode(...b.subarray(0, Math.min(128, b.length)));
  if (head.includes("FontType 1") || head.includes("/FontName") || head.includes("eexec")) return "Type1";
  return null;
}

/**
 * Unified font program wrapping SFNT (TrueType / OpenType-CFF), bare CFF, Type 1, or CJK metric stand-ins.
 */
export class FontProgram {
  /**
   * @param {Uint8Array | null} bytes
   * @param {string} [fallbackName="Font"]
   * @param {any} [extra=null]
   */
  constructor(bytes, fallbackName = "Font", extra = null) {
    if (extra && extra.cjk) {
      this.kind = "CJK";
      this.bytes = null;
      this.sfnt = null;
      this.cff = null;
      this.type1 = null;
      this.name = extra.name;
      this.ordering = extra.ordering;
      this.upem = 1000;
      this.unitsPerEm = 1000;
      this.bbox = [0, -200, 1000, 900];
      this.ascender = 880;
      this.descender = -120;
      this.capHeight = 700;
      this.italicAngle = 0;
      this.stemV = 70;
      this.isBold = false;
      this.isItalic = false;
      this.isSerif = Boolean(extra.serif);
      this.isMono = false;
      this.isSymbolic = false;
      this.numGlyphs = 65535;
      this._unicodeMap = null;
      return;
    }

    const raw = bytes && bytes.length > 0 ? asBytes(bytes) : null;
    this.bytes = raw;
    this.sfnt = null;
    this.cff = null;
    this.type1 = null;
    this.ordering = null;
    this._unicodeMap = null;

    const detected = raw ? programKind(raw) : null;
    this.kind = detected || "SFNT";

    if (raw && detected === "SFNT") {
      const sfnt = new SfntFont(raw);
      this.sfnt = sfnt;
      this.cff = sfnt.isCFF ? sfnt.cff : null;
      this.name = sfnt.names?.postscript || sfnt.names?.full || sfnt.names?.family || fallbackName;
      this.upem = sfnt.unitsPerEm || 1000;
      this.unitsPerEm = this.upem;
      const scale = 1000 / this.upem;
      this.bbox = sfnt.bbox ? sfnt.bbox.map((v) => Math.round(v * scale)) : [-200, -200, 1000, 900];
      this.ascender = sfnt.ascender ? Math.round(sfnt.ascender * scale) : 880;
      this.descender = sfnt.descender ? Math.round(sfnt.descender * scale) : -200;
      this.capHeight = sfnt.os2?.capHeight ? Math.round(sfnt.os2.capHeight * scale) : Math.round(this.ascender * 0.78);
      this.italicAngle = sfnt.post?.italicAngle || 0;
      this.isBold = Boolean(sfnt.isBold || /Bold|Black|Heavy/i.test(this.name));
      this.isItalic = Boolean(sfnt.isItalic || /Italic|Oblique/i.test(this.name));
      this.isSerif = Boolean(sfnt.isSerif && !/Sans|Arial|Helvetica|Gothic|Heiti|Dotum/i.test(this.name));
      this.isMono = Boolean(sfnt.isFixedPitch || /Mono|Courier|Fixed/i.test(this.name));
      const has30 = Boolean(sfnt.findCmap(3, 0)) && !sfnt.findCmap(3, 1) && !sfnt.findCmap(3, 10);
      this.isSymbolic = Boolean(has30 || /Symbol|Dingbats/i.test(this.name));
      this.stemV = this.isBold ? 120 : 70;
      this.numGlyphs = sfnt.numGlyphs || this.cff?.numGlyphs || 0;
    } else if (raw && detected === "CFF") {
      const cff = parseCFF(raw);
      this.cff = cff;
      this.name = cff.name || fallbackName;
      this.upem = Math.round(1 / (cff.fontMatrix[0] || 0.001)) || 1000;
      this.unitsPerEm = this.upem;
      const scale = (cff.fontMatrix[0] || 0.001) * 1000;
      this.bbox = cff.fontBBox ? cff.fontBBox.map((v) => Math.round(v * scale)) : [-200, -200, 1000, 900];
      this.ascender = Math.max(750, this.bbox[3] || 880);
      this.descender = Math.min(-150, this.bbox[1] || -200);
      this.capHeight = Math.round(this.ascender * 0.78);
      this.italicAngle = cff.italicAngle || 0;
      this.isBold = /Bold|Black|Heavy/i.test(this.name);
      this.isItalic = Boolean(cff.italicAngle || /Italic|Oblique/i.test(this.name));
      this.isSerif = /Serif|Times|Roman/i.test(this.name);
      this.isMono = Boolean(cff.isFixedPitch || /Mono|Courier/i.test(this.name));
      this.isSymbolic = /Symbol|Dingbats/i.test(this.name);
      this.stemV = this.isBold ? 120 : 70;
      this.numGlyphs = cff.numGlyphs || 0;
    } else if (raw && detected === "Type1") {
      const t1 = parseType1(raw, extra?.lengths);
      this.type1 = t1;
      this.name = t1.fontName || t1.fullName || t1.familyName || fallbackName;
      this.upem = Math.round(1 / (t1.fontMatrix[0] || 0.001)) || 1000;
      this.unitsPerEm = this.upem;
      const scale = (t1.fontMatrix[0] || 0.001) * 1000;
      this.bbox = t1.fontBBox ? t1.fontBBox.map((v) => Math.round(v * scale)) : [-200, -200, 1000, 900];
      this.ascender = Math.max(750, this.bbox[3] || 880);
      this.descender = Math.min(-150, this.bbox[1] || -200);
      this.capHeight = Math.round(this.ascender * 0.78);
      this.italicAngle = t1.italicAngle || 0;
      this.isBold = Boolean(/Bold|Black|Heavy/i.test(t1.weight || "") || /Bold|Black/i.test(this.name));
      this.isItalic = Boolean(t1.italicAngle || /Italic|Oblique/i.test(this.name));
      this.isSerif = /Serif|Times|Roman/i.test(this.name);
      this.isMono = Boolean(t1.isFixedPitch || /Mono|Courier/i.test(this.name));
      this.isSymbolic = /Symbol|Dingbats/i.test(this.name);
      this.stemV = this.isBold ? 120 : 70;
      this.numGlyphs = t1.numGlyphs || 0;
    } else {
      this.bytes = null;
      this.name = fallbackName;
      this.upem = 1000;
      this.unitsPerEm = 1000;
      this.bbox = [0, -200, 1000, 900];
      this.ascender = 880;
      this.descender = -200;
      this.capHeight = 700;
      this.italicAngle = 0;
      this.isBold = /Bold/i.test(fallbackName);
      this.isItalic = /Italic|Oblique/i.test(fallbackName);
      this.isSerif = /Serif|Times/i.test(fallbackName);
      this.isMono = /Mono|Courier/i.test(fallbackName);
      this.isSymbolic = /Symbol|Dingbats/i.test(fallbackName);
      this.stemV = 70;
      this.numGlyphs = 256;
    }
  }

  get data() {
    return this.bytes;
  }

  get glyphCount() {
    return this.numGlyphs;
  }

  get notdefAdvance() {
    return this.advance(0, 0);
  }

  glyphName(gid) {
    if (gid <= 0) return ".notdef";
    if (this.sfnt) {
      const gn = this.sfnt.glyphNames;
      if (gn && gid < gn.length && gn[gid]) return gn[gid];
      if (this.cff) return this.cff.glyphName(gid);
      return "";
    }
    if (this.cff) return this.cff.glyphName(gid);
    if (this.type1) return this.type1.glyphName(gid);
    return "";
  }

  glyphForName(name) {
    if (!name || name === ".notdef") return 0;
    if (this.sfnt) {
      const idxMap = this.sfnt.glyphNameIndex;
      if (idxMap && idxMap.has(name)) return idxMap.get(name);
      if (this.cff) {
        const g = this.cff.gidOfName(name);
        if (g > 0) return g;
      }
      const cp = unicodeOfName(name, this.isSymbolic);
      if (cp > 0) return this.sfnt.unicodeToGid(cp);
      return 0;
    }
    if (this.cff) {
      const g = this.cff.gidOfName(name);
      return g > 0 ? g : 0;
    }
    if (this.type1) {
      const g = this.type1.gidOfName(name);
      return g > 0 ? g : 0;
    }
    return 0;
  }

  _ensureUnicodeMap() {
    if (this._unicodeMap) return this._unicodeMap;
    const m = new Map();
    const isDing = /Dingbats/i.test(this.name);
    const n = this.numGlyphs;
    for (let g = 1; g < n; g++) {
      const gn = this.glyphName(g);
      if (!gn) continue;
      const cp = unicodeOfName(gn, isDing);
      if (cp > 0 && !m.has(cp)) m.set(cp, g);
    }
    this._unicodeMap = m;
    return m;
  }

  glyphForCodePoint(cpInput) {
    const cp = typeof cpInput === "string" ? (cpInput.codePointAt(0) ?? 0) : cpInput;
    if (!Number.isInteger(cp) || cp <= 0) return 0;
    if (this.kind === "CJK") return cp <= 0xffff ? cp : 0;
    if (this.sfnt) {
      const g = this.sfnt.unicodeToGid(cp);
      if (g > 0) return g;
      const sym = this.sfnt.findCmap(3, 0);
      if (sym && cp < 256) return sym.lookup(cp) || sym.lookup(0xf000 + cp) || 0;
      return 0;
    }
    if (this.cff || this.type1) {
      return this._ensureUnicodeMap().get(cp) || 0;
    }
    return 0;
  }

  advance(gid, wmode = 0) {
    if (this.kind === "CJK") {
      if (wmode === 1) return 1.0;
      return gid >= 0x20 && gid <= 0x7e ? 0.5 : 1.0;
    }
    if (this.sfnt) {
      if (wmode === 1) {
        const va = this.sfnt.vAdvance(gid);
        return va !== null ? va / this.upem : 1.0;
      }
      return this.sfnt.advance(gid) / this.upem;
    }
    if (this.cff) {
      if (wmode === 1) return 1.0;
      return this.cff.advance(gid);
    }
    if (this.type1) {
      if (wmode === 1) return 1.0;
      return this.type1.advance(gid);
    }
    return wmode === 1 ? 1.0 : 0.6;
  }

  glyphAdvance(gid, wmode = 0) {
    return this.advance(gid, wmode);
  }

  vAdvance(gid) {
    return this.advance(gid, 1);
  }

  /**
   * Glyph control box `[x0, y0, x1, y1]` in em units, or `null` when the glyph has no outline.
   */
  glyphBox(gid) {
    if (this.kind === "CJK") {
      const w = gid >= 0x20 && gid <= 0x7e ? 0.5 : 1.0;
      return [0, -0.12, w, 0.88];
    }
    if (this.sfnt) {
      const b = this.sfnt.glyphBBox(gid);
      if (!b) return null;
      if (this.sfnt.isCFF && this.cff) {
        const m = this.cff.fontMatrix[0] || 0.001;
        return [b[0] * m, b[1] * m, b[2] * m, b[3] * m];
      }
      const inv = 1 / this.upem;
      return [b[0] * inv, b[1] * inv, b[2] * inv, b[3] * inv];
    }
    if (this.cff) {
      const b = this.cff.glyphBBox(gid);
      if (!b) return null;
      const m = this.cff.fontMatrix[0] || 0.001;
      return [b[0] * m, b[1] * m, b[2] * m, b[3] * m];
    }
    if (this.type1) {
      const b = this.type1.glyphBBox(gid);
      if (!b) return null;
      const m = this.type1.fontMatrix[0] || 0.001;
      return [b[0] * m, b[1] * m, b[2] * m, b[3] * m];
    }
    return null;
  }

  glyphBBox(gid) {
    return this.glyphBox(gid);
  }
}

export function fontName(src) {
  if (src instanceof Typeface) return src.getName();
  if (src instanceof FontProgram) return src.name;
  return new FontProgram(asBytes(src)).name;
}

export function programFlags(src) {
  const p = src instanceof Typeface ? src._program : src;
  let flags = 0;
  if (p.isMono) flags |= 1 << 0;
  if (p.isSerif) flags |= 1 << 1;
  if (p.isSymbolic) flags |= 1 << 2;
  else flags |= 1 << 5;
  if (p.isItalic) flags |= 1 << 6;
  if (p.isBold) flags |= 1 << 18;
  return flags;
}

/**
 * Load a built-in Standard 14 substitute descriptor `{ name, symbolic, flags, metrics, program }`.
 * @param {string} name
 */
export function loadBase14(name) {
  const canonical = base14Name(name);
  if (!canonical) return null;
  if (base14Cache.has(canonical)) return base14Cache.get(canonical);

  const resPath = BASE14_RESOURCES.get(canonical);
  const bytes = resPath ? loadResource(resPath) : null;
  const prog = new FontProgram(bytes, canonical);
  prog.name = canonical;
  const bold = /Bold/.test(canonical);
  const italic = /Oblique|Italic/.test(canonical);
  const serif = /^Times/.test(canonical);
  const mono = /^Courier/.test(canonical);
  const symbolic = canonical === "Symbol" || canonical === "ZapfDingbats";
  prog.isBold = bold;
  prog.isItalic = italic;
  prog.isSerif = serif;
  prog.isMono = mono;
  prog.isSymbolic = symbolic;

  const spaceGid = prog.glyphForCodePoint(0x20) || prog.glyphForName("space");
  const rawSpaceAdv = spaceGid > 0 ? prog.advance(spaceGid, 0) : 0;
  const missingAdvance =
    rawSpaceAdv > 0
      ? Math.round(rawSpaceAdv * 1000) / 1000
      : mono
        ? 0.6
        : serif || canonical === "Symbol"
          ? 0.25
          : 0.278;

  const entry = {
    name: canonical,
    symbolic,
    flags: { mono, serif, italic, bold },
    metrics: {
      ascender: prog.ascender / 1000,
      descender: prog.descender / 1000,
      missingAdvance,
    },
    program: prog,
  };
  base14Cache.set(canonical, entry);
  return entry;
}

export function normalizeCjkOrdering(input) {
  const s = String(input || "GB1").toLowerCase();
  if (s.includes("cns") || s.includes("hant") || s.includes("tw") || s.includes("hk") || s.includes("ming")) return "CNS1";
  if (s.includes("japan") || s === "ja" || s.startsWith("ja-") || s.includes("jis") || s.includes("mincho") || s.includes("gothic")) return "Japan1";
  if (s.includes("korea") || s === "ko" || s.startsWith("ko-") || s.includes("ks") || s.includes("batang") || s.includes("dotum")) return "Korea1";
  return "GB1";
}


let fallbackBytes = null;
let fallbackFace = null;

/** Register the active CJK fallback font bytes for non-embedded CID ink metrics. */
export function setFallbackFace(bytes) {
  if (bytes === fallbackBytes) return;
  fallbackBytes = bytes;
  fallbackFace = null;
}

export function fallbackGlyphMetric(cp, advance = false) {
  const data = fallbackBytes ?? loadResource("../NotoSansSC.ttf");
  if (!data || cp == null) return undefined;
  fallbackFace ??= new FontProgram(data, "NotoSansSC");
  const gid = fallbackFace.glyphForCodePoint(cp);
  return gid > 0 ? (advance ? fallbackFace.advance(gid) : fallbackFace.glyphBox(gid)) : undefined;
}

export function cjkProgram(langOrOrdering = "GB1", serif = true) {
  const key = normalizeCjkOrdering(langOrOrdering);
  const spec = CJK_SPECS[key];
  const name = serif ? spec.serifName : spec.sansName;
  return new FontProgram(null, name, {
    cjk: true,
    ordering: spec.ordering,
    name,
    serif,
  });
}

/**
 * High-level font face supporting Standard 14 substitutes, CJK stand-ins, and custom SFNT/CFF/Type1 binaries.
 */
export class Typeface {
  constructor(name = "Helvetica", bytes = null) {
    this.identityKey = ++nextTypefaceIdentityKey;
    this.t3 = null;
    this.generatedName = false;
    this.objectNumber = 0;
    this.pdf = null;

    if (name instanceof FontProgram) {
      this._program = name;
      this._name = typeof bytes === "string" && bytes ? bytes : name.name;
      this._base14 = null;
      this._hasCustomData = Boolean(name.bytes);
      this.embedded = Boolean(name.bytes);
      this.substitute = null;
      this._subtype = "Type0";
      return;
    }

    if (bytes !== null && bytes !== undefined) {
      const raw = asBytes(bytes);
      const prog = new FontProgram(raw, name || "CustomFont");
      if (!prog.bytes || (prog.kind === "SFNT" && !prog.sfnt)) {
        throw new Error(`${name || "Font"}: invalid font data`);
      }
      this._program = prog;
      this._name = name || prog.name;
      this._base14 = null;
      this._hasCustomData = true;
      this.embedded = true;
      this.substitute = null;
      this._subtype = "Type0";
    } else {
      const b14 = base14Name(name);
      if (b14) {
        const entry = loadBase14(b14);
        this._program = entry.program;
        this._name = b14;
        this._base14 = b14;
        this._hasCustomData = false;
        this.embedded = false;
        this.substitute = b14;
        this._subtype = "Type1";
      } else if (/^(CNS1|GB1|Japan1|Korea1|Songti|Mingti|Heiti|Mincho|Gothic|Batang|Dotum)$/i.test(String(name))) {
        const isSans = /Heiti|Gothic|Dotum/i.test(String(name));
        this._program = cjkProgram(String(name), !isSans);
        this._name = this._program.name;
        this._base14 = null;
        this._hasCustomData = false;
        this.embedded = false;
        this.substitute = null;
        this._subtype = "Type0";
      } else {
        const entry = loadBase14("Helvetica");
        this._program = entry.program;
        this._name = name || "Helvetica";
        this._base14 = "Helvetica";
        this._hasCustomData = false;
        this.embedded = false;
        this.substitute = "Helvetica";
        this._subtype = "Type1";
      }
    }
  }

  get program() {
    return this._program;
  }

  get name() {
    return this._name;
  }

  getName() {
    return this._name;
  }

  description() {
    return {
      displayName: this._name,
      subtype: this._subtype || "Type0",
      objectNumber: this.objectNumber || 0,
    };
  }

  isBold() {
    return Boolean(this._program?.isBold);
  }

  isItalic() {
    return Boolean(this._program?.isItalic);
  }

  isSerif() {
    return Boolean(this._program?.isSerif);
  }

  isMono() {
    return Boolean(this._program?.isMono);
  }

  glyphForCodePoint(cp) {
    return this._program ? this._program.glyphForCodePoint(cp) : 0;
  }

  glyphAdvance(gid, wmode = 0) {
    return this._program ? this._program.advance(gid, wmode) : 0.6;
  }

  glyphBox(gid) {
    return this._program ? this._program.glyphBox(gid) : null;
  }

  glyphBounds(gid, wmode = 0) {
    const box = this.glyphBox(gid);
    if (box) return box;
    const adv = Math.max(0.25, Math.abs(this.glyphAdvance(gid, wmode)));
    return wmode ? [-0.5, -adv, 0.5, 0] : [0, this.descender, adv, this.ascender];
  }

  get ascender() {
    return (this._program?.ascender ?? 880) / 1000;
  }

  get descender() {
    return (this._program?.descender ?? -200) / 1000;
  }

  get bbox() {
    const b = this._program?.bbox;
    return b ? [b[0] / 1000, b[1] / 1000, b[2] / 1000, b[3] / 1000] : [-0.2, -0.2, 1.0, 0.9];
  }

  get glyphCount() {
    return this._program?.numGlyphs ?? 0;
  }
}

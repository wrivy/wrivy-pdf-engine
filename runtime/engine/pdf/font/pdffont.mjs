// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { transformDelta, transformRect } from "../geometry.mjs";
import { Lexer, T } from "../syntax.mjs";
import {
  StandardEncoding,
  MacRomanEncoding,
  WinAnsiEncoding,
  SymbolEncoding,
  ZapfDingbatsEncoding,
  getEncoding,
} from "./encodings.mjs";
import { parseCMap, getPredefinedCMap, collectionToUnicode } from "./cmap.mjs";
import {
  FontProgram,
  Typeface,
  base14Name,
  cjkProgram,
  fallbackGlyphMetric,
  loadBase14,
  unicodeOfName,
  unicodesOfName,
} from "./font.mjs";

const docFontCache = new WeakMap();

/**
 * Clear cached resolved PDF fonts for `doc` (or no-op if null).
 */
export function clearPdfFontCache(doc = null) {
  if (doc && typeof doc === "object") {
    docFontCache.delete(doc);
  }
}

function applyEncodingDifferences(base, diffs) {
  const table = base ? base.slice() : new Array(256).fill("");
  if (!diffs || !diffs.holdsList()) return table;
  let code = 0;
  for (let i = 0; i < diffs.length; i++) {
    const item = diffs.lookup(i);
    if (item.holdsNumber()) {
      code = item.numberValue() | 0;
    } else if (item.holdsName()) {
      if (code >= 0 && code < 256) table[code] = item.nameValue();
      code++;
    }
  }
  return table;
}

function loadEmbeddedProgram(descriptor, baseFont) {
  if (!descriptor || !descriptor.holdsDictionary()) return null;
  const f1 = descriptor.lookup("FontFile");
  if (f1.hasStream()) {
    const lengths = [
      f1.lookup("Length1").numberValue() || 0,
      f1.lookup("Length2").numberValue() || 0,
      f1.lookup("Length3").numberValue() || 0,
    ];
    try {
      return new FontProgram(f1.decodedBytes().asUint8Array(), baseFont, { lengths });
    } catch {
      return null;
    }
  }
  const f2 = descriptor.lookup("FontFile2");
  if (f2.hasStream()) {
    try {
      return new FontProgram(f2.decodedBytes().asUint8Array(), baseFont);
    } catch {
      return null;
    }
  }
  const f3 = descriptor.lookup("FontFile3");
  if (f3.hasStream()) {
    try {
      return new FontProgram(f3.decodedBytes().asUint8Array(), baseFont);
    } catch {
      return null;
    }
  }
  return null;
}

function parseCidWidths(wArr) {
  const widths = new Map();
  if (!wArr || !wArr.holdsList()) return widths;
  let i = 0;
  const len = wArr.length;
  while (i + 1 < len) {
    const first = wArr.lookup(i).numberValue() | 0;
    const second = wArr.lookup(i + 1);
    if (second.holdsList()) {
      for (let k = 0; k < second.length; k++) {
        widths.set(first + k, second.lookup(k).numberValue());
      }
      i += 2;
    } else if (i + 2 < len) {
      const last = second.numberValue() | 0;
      const w = wArr.lookup(i + 2).numberValue();
      for (let cid = first; cid <= last; cid++) {
        widths.set(cid, w);
      }
      i += 3;
    } else {
      break;
    }
  }
  return widths;
}

function parseCidVerticalMetrics(w2Arr) {
  const out = new Map();
  if (!w2Arr || !w2Arr.holdsList()) return out;
  let i = 0;
  const len = w2Arr.length;
  while (i + 1 < len) {
    const first = w2Arr.lookup(i).numberValue() | 0;
    const second = w2Arr.lookup(i + 1);
    if (second.holdsList()) {
      for (let k = 0; k + 2 < second.length; k += 3) {
        const cid = first + k / 3;
        out.set(cid, {
          wy: second.lookup(k).numberValue(),
          vx: second.lookup(k + 1).numberValue(),
          vy: second.lookup(k + 2).numberValue(),
        });
      }
      i += 2;
    } else if (i + 4 < len) {
      const last = second.numberValue() | 0;
      const wy = w2Arr.lookup(i + 2).numberValue();
      const vx = w2Arr.lookup(i + 3).numberValue();
      const vy = w2Arr.lookup(i + 4).numberValue();
      for (let cid = first; cid <= last; cid++) {
        out.set(cid, { wy, vx, vy });
      }
      i += 5;
    } else {
      break;
    }
  }
  return out;
}

/**
 * Resolved PDF font extending `Typeface` so callers (`GlyphRun`, `PageTextMap`, `core.mjs`, `pdfa.mjs`, `render.mjs`)
 * interact with a single consistent font object.
 */
export class ResolvedPdfFont extends Typeface {
  constructor(config) {
    super(config.program, config.name);
    this.subtype = config.subtype;
    this._subtype = config.subtype;
    this.wmode = config.wmode || 0;
    this.isSimple = Boolean(config.isSimple);
    this.isType3 = Boolean(config.isType3);
    this.embedded = Boolean(config.embedded);
    this.substitute = config.substitute ?? null;
    this.generatedName = Boolean(config.generatedName);
    this.objectNumber = config.objectNumber || 0;
    this.t3 = config.t3 || null;
    this._inkForGid = config.inkForGid ?? null;
    this.fontMatrix = config.fontMatrix || [0.001, 0, 0, 0.001, 0, 0];
    this.fontBBox = config.fontBBox || [0, -0.2, 1, 0.9];
    this.resources = config.fontResources || null;
    this.pdf = config.pdf || null;
    this._decodeBytesFn = config.decodeBytesFn;
    this._advanceOfGidFn = config.advanceOfGidFn || null;
    this._charCodeForUnicode = config.charCodeForUnicode || null;
    this._gidForText = config.gidForText ?? null;
    this._descriptorBold = config.descriptorBold;
    this._descriptorItalic = config.descriptorItalic;
    this._descriptorSerif = config.descriptorSerif;
    this._descriptorMono = config.descriptorMono;
    this._descriptorAscender = config.descriptorAscender;
    this._descriptorDescender = config.descriptorDescender;
  }

  get typeface() {
    return this;
  }

  isBold() {
    return this._descriptorBold !== undefined ? this._descriptorBold : super.isBold();
  }

  isItalic() {
    return this._descriptorItalic !== undefined ? this._descriptorItalic : super.isItalic();
  }

  isSerif() {
    return this._descriptorSerif !== undefined ? this._descriptorSerif : super.isSerif();
  }

  isMono() {
    return this._descriptorMono !== undefined ? this._descriptorMono : super.isMono();
  }

  get ascender() {
    return this._descriptorAscender !== undefined ? this._descriptorAscender : super.ascender;
  }

  get descender() {
    return this._descriptorDescender !== undefined ? this._descriptorDescender : super.descender;
  }

  glyphAdvance(gid, wmode = this.wmode) {
    if (this._advanceOfGidFn) {
      const v = this._advanceOfGidFn(gid, wmode);
      if (v !== undefined) return v;
    }
    return super.glyphAdvance(gid, wmode);
  }

  glyphForCodePoint(cpInput) {
    if (this.isType3 && this._charCodeForUnicode) {
      const cp = typeof cpInput === "string" ? (cpInput.codePointAt(0) ?? 0) : cpInput;
      return this._charCodeForUnicode.get(cp) ?? 0;
    }
    const gid = super.glyphForCodePoint(cpInput);
    if (gid || !this._gidForText) return gid;
    const cp = typeof cpInput === "string" ? cpInput.codePointAt(0) : cpInput;
    return this._gidForText(cp) ?? 0;
  }

  glyphBox(gid) {
    if (!this.isType3) {
      const substitute = this._inkForGid?.(gid);
      return substitute === undefined ? super.glyphBox(gid) : substitute;
    }
    const cache = (this.t3.boxes ??= new Map());
    if (cache.has(gid)) return cache.get(gid);
    let box = null;
    const info = parseType3CharProcMetrics(this.getCharProc(null, gid));
    if (info) {
      if (info.op === "d1" && info.bbox) {
        const [llx, lly, urx, ury] = info.bbox;
        box = transformRect(
          [Math.min(llx, urx), Math.min(lly, ury), Math.max(llx, urx), Math.max(lly, ury)],
          this.fontMatrix,
        );
      } else if (info.op === "d0") {
        box = this.fontBBox;
      }
    }
    cache.set(gid, box);
    return box;
  }

  inkAdvance(gid) {
    return this._inkForGid?.(gid, true) ?? this.glyphAdvance(gid);
  }

  getCharProc(_doc, code) {
    return this.t3?.charProcs?.get(code & 0xff) ?? null;
  }

  decodeTextBytes(rawStr) {
    const bytes =
      rawStr instanceof Uint8Array
        ? rawStr
        : typeof rawStr === "string"
          ? Uint8Array.from(rawStr, (c) => c.charCodeAt(0) & 0xff)
          : new Uint8Array(0);
    return this._decodeBytesFn(bytes, this);
  }
}

export function parseType3CharProcMetrics(proc) {
  if (!proc) return null;
  try {
    const lexer = new Lexer(proc.decodedBytes().asUint8Array());
    const nums = [];
    for (let step = 0; step < 64; step++) {
      const tok = lexer.next();
      if (tok.type === T.EOF) break;
      if (tok.type === T.INT || tok.type === T.REAL) {
        nums.push(tok.value);
        continue;
      }
      if (tok.type === T.OP) {
        if (tok.value === "d1" && nums.length >= 6) {
          const [wx, wy, llx, lly, urx, ury] = nums.slice(-6);
          return {
            op: "d1",
            wx: Number.isFinite(wx) ? wx : 0,
            wy: Number.isFinite(wy) ? wy : 0,
            bbox: [llx, lly, urx, ury].every(Number.isFinite) ? [llx, lly, urx, ury] : null,
          };
        }
        if (tok.value === "d0" && nums.length >= 2) {
          const [wx, wy] = nums.slice(-2);
          return {
            op: "d0",
            wx: Number.isFinite(wx) ? wx : 0,
            wy: Number.isFinite(wy) ? wy : 0,
            bbox: null,
          };
        }
      }
      nums.length = 0;
    }
  } catch {
    // Ignore unreadable CharProc streams.
  }
  return null;
}

export function createFallbackPdfFont(name = "Helvetica") {
  const b14 = base14Name(name) || "Helvetica";
  const entry = loadBase14(b14) || loadBase14("Helvetica");
  const program = entry.program;

  const codeToGid = new Int32Array(256);
  const codeToUcs = new Array(256);
  const widths = new Float64Array(256);
  for (let c = 0; c < 256; c++) {
    const gName = WinAnsiEncoding[c];
    const cps = gName ? unicodesOfName(gName, false) : c >= 0x20 && c <= 0x7e ? [c] : [];
    codeToUcs[c] = cps;
    const gid = gName ? program.glyphForName(gName) || (cps[0] ? program.glyphForCodePoint(cps[0]) : 0) : 0;
    codeToGid[c] = gid;
    widths[c] = gid ? Math.round(program.advance(gid, 0) * 1000) / 1000 : entry.metrics.missingAdvance;
  }

  return new ResolvedPdfFont({
    subtype: "Type1",
    name: b14,
    descriptorAscender: entry.metrics.ascender,
    descriptorDescender: entry.metrics.descender,
    wmode: 0,
    isSimple: true,
    isType3: false,
    embedded: false,
    substitute: b14,
    program,
    pdf: {
      simple: true,
      dict: null,
      descendant: null,
      wmode: 0,
      codeToGid,
      widths,
      cidToGid: null,
    },
    decodeBytesFn(bytes) {
      const out = [];
      for (let i = 0; i < bytes.length; i++) {
        const code = bytes[i];
        const cps = codeToUcs[code];
        out.push({
          code,
          len: 1,
          cid: code,
          gid: codeToGid[code],
          ucs: cps.length > 0 ? cps[0] : 0xfffd,
          ucsExtra: cps.length > 1 ? cps.slice(1) : null,
          adv: widths[code],
        });
      }
      return out;
    },
  });
}

export function resolvePdfFont(doc, fontDictOrRef, resources = null) {
  if (!fontDictOrRef || typeof fontDictOrRef.dereference !== "function") {
    return createFallbackPdfFont();
  }
  const dict = fontDictOrRef.dereference();
  if (!dict.holdsDictionary()) {
    return createFallbackPdfFont();
  }

  if (doc && typeof doc === "object") {
    let perDoc = docFontCache.get(doc);
    if (!perDoc) {
      perDoc = new Map();
      docFontCache.set(doc, perDoc);
    }
    const cached = perDoc.get(dict);
    if (cached) return cached;
    const built = buildPdfFont(doc, fontDictOrRef, dict, resources);
    perDoc.set(dict, built);
    return built;
  }

  return buildPdfFont(doc, fontDictOrRef, dict, resources);
}

function readDescriptorStyle(descriptor, baseFont, prog, substitute = null) {
  let bold = prog?.isBold ?? /Bold|Black|Heavy/i.test(baseFont);
  let italic = prog?.isItalic ?? /Italic|Oblique/i.test(baseFont);
  let serif =
    prog?.isSerif ??
    (/Times|Serif|Roman|Mincho|Songti|Mingti|Batang/i.test(baseFont) &&
      !/Sans|Arial|Helvetica|Gothic|Heiti|Dotum/i.test(baseFont));
  let mono = prog?.isMono ?? /Courier|Mono|Fixed/i.test(baseFont);
  const face = substitute && loadBase14(substitute)?.metrics;
  let ascender = face?.ascender ?? (prog ? prog.ascender / 1000 : 0.88);
  let descender = face?.descender ?? (prog ? prog.descender / 1000 : -0.2);

  if (descriptor && descriptor.holdsDictionary()) {
    const flags = descriptor.lookup("Flags").holdsNumber() ? descriptor.lookup("Flags").numberValue() | 0 : 0;
    if (flags & 1) mono = true;
    if (flags & 2) serif = true;
    if (flags & 64) italic = true;
    if (flags & 262144) bold = true;
    const itAng = descriptor.lookup("ItalicAngle");
    if (itAng.holdsNumber() && itAng.numberValue() !== 0) italic = true;
    const fw = descriptor.lookup("FontWeight");
    if (fw.holdsNumber() && fw.numberValue() >= 600) bold = true;
    const stemV = descriptor.lookup("StemV");
    if (stemV.holdsNumber() && stemV.numberValue() >= 120 && /Bold/i.test(baseFont)) bold = true;
    const asc = descriptor.lookup("Ascent");
    const dsc = descriptor.lookup("Descent");
    if (asc.holdsNumber()) ascender = asc.numberValue() / 1000;
    if (dsc.holdsNumber()) descender = -Math.abs(dsc.numberValue()) / 1000;
    if (!(ascender > 0)) {
      ascender = 0.8;
      descender = -0.2;
    }
  }

  if (/Bold|Black|Heavy/i.test(baseFont)) bold = true;
  if (/Italic|Oblique/i.test(baseFont)) italic = true;

  return { bold, italic, serif, mono, ascender, descender };
}

function buildPdfFont(_doc, fontRef, dict, resources) {
  const subtype = dict.lookup("Subtype").nameValue() || "Type1";
  const rawBase = dict.lookup("BaseFont").nameValue();
  const rawName = dict.lookup("Name").nameValue();
  const generatedName = subtype === "Type3" && !rawBase && !rawName;
  const objNum = fontRef.isReference() ? fontRef.objectNumber() : dict._num || 0;
  const baseFont = rawBase || rawName || (subtype === "Type3" ? `Type3_${objNum || 0}` : "Helvetica");

  const toUniEntry = dict.lookup("ToUnicode");
  const toUnicodeCMap = toUniEntry.hasStream()
    ? parseCMap(toUniEntry.decodedBytes().asUint8Array(), "unicode")
    : null;

  if (subtype === "Type3") {
    return buildType3Font(fontRef, dict, baseFont, generatedName, objNum, toUnicodeCMap, resources);
  }
  if (subtype === "Type0" || dict.lookup("Encoding").hasStream()) {
    return buildType0Font(fontRef, dict, baseFont, objNum, toUnicodeCMap);
  }
  return buildSimpleFont(subtype, fontRef, dict, baseFont, objNum, toUnicodeCMap);
}

function buildType3Font(fontRef, dict, baseFont, generatedName, objNum, toUnicodeCMap, pageResources) {
  const fmArr = dict.lookup("FontMatrix");
  let fontMatrix = [0.001, 0, 0, 0.001, 0, 0];
  if (fmArr.holdsList() && fmArr.length >= 6) {
    fontMatrix = [
      fmArr.lookup(0).numberValue(),
      fmArr.lookup(1).numberValue(),
      fmArr.lookup(2).numberValue(),
      fmArr.lookup(3).numberValue(),
      fmArr.lookup(4).numberValue(),
      fmArr.lookup(5).numberValue(),
    ];
  }

  const bboxArr = dict.lookup("FontBBox");
  let rawBBox = [0, 0, 1000, 1000];
  if (bboxArr.holdsList() && bboxArr.length >= 4) {
    rawBBox = [
      bboxArr.lookup(0).numberValue(),
      bboxArr.lookup(1).numberValue(),
      bboxArr.lookup(2).numberValue(),
      bboxArr.lookup(3).numberValue(),
    ];
  }
  const emBBox = transformRect(rawBBox, fontMatrix);

  const encEntry = dict.lookup("Encoding");
  let glyphNames = StandardEncoding.slice();
  if (encEntry.holdsName()) {
    glyphNames = (getEncoding(encEntry.nameValue()) || StandardEncoding).slice();
  } else if (encEntry.holdsDictionary()) {
    const baseName = encEntry.lookup("BaseEncoding").nameValue();
    const base = getEncoding(baseName) || StandardEncoding;
    glyphNames = applyEncodingDifferences(base, encEntry.lookup("Differences"));
  }

  const charProcsDict = dict.lookup("CharProcs");
  const charProcs = new Map();
  if (charProcsDict.holdsDictionary()) {
    for (let c = 0; c < 256; c++) {
      const gn = glyphNames[c];
      if (!gn) continue;
      const proc = charProcsDict.lookup(gn);
      if (proc.hasStream()) charProcs.set(c, proc);
    }
  }

  const firstChar = dict.lookup("FirstChar").holdsNumber() ? dict.lookup("FirstChar").numberValue() | 0 : 0;
  const lastChar = dict.lookup("LastChar").holdsNumber() ? dict.lookup("LastChar").numberValue() | 0 : 255;
  const widthsArr = dict.lookup("Widths");
  const codeAdvances = new Float64Array(256);
  const codeUcs = new Array(256);
  const charCodeForUnicode = new Map();

  for (let c = 0; c < 256; c++) {
    let wGlyphSpace = 0;
    if (widthsArr.holdsList() && c >= firstChar && c <= lastChar) {
      const wEntry = widthsArr.lookup(c - firstChar);
      if (wEntry.holdsNumber()) wGlyphSpace = wEntry.numberValue();
    } else if (!widthsArr.holdsList() && charProcs.has(c)) {
      const info = parseType3CharProcMetrics(charProcs.get(c));
      if (info) wGlyphSpace = info.wx;
    }
    const [dx, dy] = transformDelta(wGlyphSpace, 0, fontMatrix);
    codeAdvances[c] = dx !== 0 ? dx : Math.hypot(dx, dy);

    let cps = toUnicodeCMap ? toUnicodeCMap.lookupUnicode(c) : undefined;
    if (!cps && glyphNames[c]) {
      const agl = unicodesOfName(glyphNames[c], false);
      if (agl.length) cps = agl;
      else if (c >= 0x20 && c <= 0x7e) {
        const win = WinAnsiEncoding[c] ? unicodesOfName(WinAnsiEncoding[c], false) : [];
        if (win.length) cps = win;
      }
    }
    codeUcs[c] = cps || [];
    if (cps && cps.length === 1 && !charCodeForUnicode.has(cps[0])) {
      charCodeForUnicode.set(cps[0], c);
    }
  }

  const ownRes = dict.lookup("Resources");
  const fontResources = ownRes.holdsDictionary() ? ownRes : pageResources;
  const fallbackProgram = loadBase14("Helvetica").program;

  return new ResolvedPdfFont({
    subtype: "Type3",
    name: baseFont,
    wmode: 0,
    isSimple: true,
    isType3: true,
    embedded: true,
    substitute: null,
    generatedName,
    objectNumber: objNum,
    program: fallbackProgram,
    fontMatrix,
    fontBBox: emBBox,
    fontResources,
    t3: {
      matrix: fontMatrix,
      bbox: emBBox,
      charProcs,
      resources: fontResources,
    },
    pdf: {
      simple: true,
      dict: fontRef,
      descendant: null,
      wmode: 0,
      codeToGid: null,
      widths: codeAdvances,
      cidToGid: null,
    },
    charCodeForUnicode,
    advanceOfGidFn: (gid) => codeAdvances[gid & 0xff] ?? 0,
    decodeBytesFn(bytes) {
      const out = [];
      for (let i = 0; i < bytes.length; i++) {
        const code = bytes[i];
        const cps = codeUcs[code];
        out.push({
          code,
          len: 1,
          cid: code,
          gid: code,
          ucs: cps.length > 0 ? cps[0] : 0xfffd,
          ucsExtra: cps.length > 1 ? cps.slice(1) : null,
          adv: codeAdvances[code],
        });
      }
      return out;
    },
  });
}

function buildSimpleFont(subtype, fontRef, dict, baseFont, objNum, toUnicodeCMap) {
  const descriptor = dict.lookup("FontDescriptor");
  const flags =
    descriptor.holdsDictionary() && descriptor.lookup("Flags").holdsNumber()
      ? descriptor.lookup("Flags").numberValue() | 0
      : 0;
  const b14 = base14Name(baseFont);
  const isDingbats = b14 === "ZapfDingbats" || /Dingbats/i.test(baseFont);
  const isSymbolFont = b14 === "Symbol";
  const isSymbolic = Boolean(flags & 4) || isSymbolFont || isDingbats;

  let program = loadEmbeddedProgram(descriptor, baseFont);
  const isEmbedded = program !== null;
  let substitute = null;
  if (!program) {
    if (b14) {
      substitute = b14;
      program = loadBase14(b14).program;
    } else {
      const style = readDescriptorStyle(descriptor, baseFont, null);
      const fam = style.mono ? "Courier" : style.serif ? "Times" : "Helvetica";
      const subName =
        fam === "Times"
          ? style.bold
            ? style.italic
              ? "Times-BoldItalic"
              : "Times-Bold"
            : style.italic
              ? "Times-Italic"
              : "Times-Roman"
          : style.bold
            ? style.italic
              ? `${fam}-BoldOblique`
              : `${fam}-Bold`
            : style.italic
              ? `${fam}-Oblique`
              : fam;
      substitute = subName;
      program = loadBase14(subName).program;
    }
  }

  const encEntry = dict.lookup("Encoding");
  const hasExplicitEncoding = !encEntry.isAbsent();
  let builtin = StandardEncoding;
  if (isDingbats) builtin = ZapfDingbatsEncoding;
  else if (isSymbolFont) builtin = SymbolEncoding;
  else if (program.type1?.builtinEncoding) builtin = program.type1.builtinEncoding;
  else if (isEmbedded && program.cff && !program.cff.isCID) {
    builtin = Array.from({ length: 256 }, (_, c) => {
      const gid = program.cff.encoding?.get(c);
      return gid ? program.cff.glyphName(gid) || "" : "";
    });
  } else if (isEmbedded && program.sfnt && !program.cff) builtin = Array(256).fill("");

  let baseTable = builtin.slice();
  if (encEntry.holdsName()) {
    baseTable = (getEncoding(encEntry.nameValue()) || baseTable).slice();
  } else if (encEntry.holdsDictionary()) {
    const baseName = encEntry.lookup("BaseEncoding").nameValue();
    const named = baseName ? getEncoding(baseName) : null;
    baseTable = applyEncodingDifferences(named || builtin, encEntry.lookup("Differences"));
  }

  const symCmap30 = program.sfnt ? program.sfnt.findCmap(3, 0) : null;
  const macCmap10 = program.sfnt ? program.sfnt.findCmap(1, 0) : null;

  const codeToGid = new Int32Array(256);
  const codeToUcs = new Array(256);

  for (let c = 0; c < 256; c++) {
    const gName = baseTable[c];
    const aglCps = gName ? unicodesOfName(gName, isDingbats) : [];
    const uniCp = aglCps.length > 0 ? aglCps[0] : 0;

    let gid = 0,
      origin = "";
    const symbolicGlyph = () =>
      (symCmap30 &&
        (symCmap30.lookup(c) ||
          symCmap30.lookup(0xf000 + c) ||
          symCmap30.lookup(0xf100 + c) ||
          symCmap30.lookup(0xf200 + c))) ||
      0;
    if (program.sfnt && !program.cff) {
      const unicode = program.sfnt.unicodeCmap;
      if (unicode && (!symCmap30 || hasExplicitEncoding || !isSymbolic)) {
        if (gName) gid = (aglCps.length === 1 && unicode.lookup(uniCp)) || program.glyphForName(gName);
        else if ((gid = unicode.lookup(c))) origin = "unicode";
        if (!gid && (gid = symbolicGlyph())) origin = "symbol";
      } else if (macCmap10) {
        const k = gName ? MacRomanEncoding.indexOf(gName) : c;
        gid = k < 0 ? program.glyphForName(gName) : macCmap10.lookup(k) || 0;
        if (!gName && gid) origin = "mac";
      } else {
        if (gName) gid = program.glyphForName(gName);
        if (!gid && (gid = symbolicGlyph())) origin = "symbol";
      }
    } else {
      if (gName)
        gid = program.glyphForName(gName) || (aglCps.length === 1 && program.glyphForCodePoint(uniCp)) || 0;
      if (!gid)
        gid =
          program.cff?.encoding?.get(c) ||
          (program.type1?.builtinEncoding?.[c] && program.glyphForName(program.type1.builtinEncoding[c])) ||
          0;
      if (!gid && isSymbolFont) gid = program.glyphForName(SymbolEncoding[c]);
      if (!gid && isDingbats) gid = program.glyphForName(ZapfDingbatsEncoding[c]);
    }
    const glyphName =
      gName || (origin === "mac" ? MacRomanEncoding[c] : !origin && gid ? program.glyphName(gid) : "");
    const inferred = glyphName
      ? unicodesOfName(glyphName, isDingbats)[0]
      : origin && origin !== "mac" && c >= 32
        ? c
        : undefined;
    let cps = toUnicodeCMap?.lookupUnicode(c);
    if (cps?.length === 1 && (cps[0] === 9 || cps[0] === 10 || cps[0] === 13)) cps = [32];
    else if (cps?.length === 1 && (cps[0] < 32 || (cps[0] >= 127 && cps[0] < 160))) cps = null;
    if (!cps?.length) {
      cps =
        Number.isInteger(inferred) && inferred > 0 && inferred <= 0x10ffff && !(inferred >= 0xd800 && inferred <= 0xdfff)
          ? [inferred]
          : [0xfffd];
    }
    codeToUcs[c] = cps;
    codeToGid[c] = gid;
  }

  const firstChar = dict.lookup("FirstChar").holdsNumber() ? dict.lookup("FirstChar").numberValue() | 0 : -1;
  const lastChar = dict.lookup("LastChar").holdsNumber() ? dict.lookup("LastChar").numberValue() | 0 : -1;
  const widthsArr = dict.lookup("Widths");
  const missingWidth =
    descriptor.holdsDictionary() && descriptor.lookup("MissingWidth").holdsNumber()
      ? descriptor.lookup("MissingWidth").numberValue() / 1000
      : null;

  const standardMetrics = substitute ? loadBase14(substitute)?.metrics : null;
  const codeAdvances = new Float64Array(256);
  const gidAdvances = new Map();
  for (let c = 0; c < 256; c++) {
    let adv;
    if (widthsArr.holdsList() && firstChar >= 0 && c >= firstChar && c <= lastChar) {
      const wVal = widthsArr.lookup(c - firstChar);
      adv = wVal.holdsNumber()
        ? wVal.numberValue() / 1000
        : (missingWidth ?? program.advance(codeToGid[c], 0));
    } else if (missingWidth !== null && widthsArr.holdsList()) {
      adv = missingWidth;
    } else {
      adv = program.advance(codeToGid[c], 0);
      if (standardMetrics)
        adv = codeToGid[c] === 0 ? standardMetrics.missingAdvance : Math.round(adv * 1000) / 1000;
    }
    codeAdvances[c] = adv;
    if (codeToGid[c] > 0 && !gidAdvances.has(codeToGid[c])) {
      gidAdvances.set(codeToGid[c], adv);
    }
  }

  const descStyle = readDescriptorStyle(descriptor, baseFont, program, substitute);

  return new ResolvedPdfFont({
    subtype,
    name: baseFont,
    wmode: 0,
    isSimple: true,
    isType3: false,
    embedded: isEmbedded,
    substitute,
    objectNumber: objNum,
    program,
    descriptorBold: descStyle.bold,
    descriptorItalic: descStyle.italic,
    descriptorSerif: descStyle.serif,
    descriptorMono: descStyle.mono,
    descriptorAscender: descStyle.ascender,
    descriptorDescender: descStyle.descender,
    pdf: {
      simple: true,
      dict: fontRef,
      descendant: null,
      wmode: 0,
      codeToGid,
      widths: codeAdvances,
      cidToGid: null,
    },
    advanceOfGidFn: (gid, wm) => (wm === 0 ? gidAdvances.get(gid) : undefined),
    decodeBytesFn(bytes) {
      const out = [];
      for (let i = 0; i < bytes.length; i++) {
        const code = bytes[i];
        const cps = codeToUcs[code];
        out.push({
          code,
          len: 1,
          cid: code,
          gid: codeToGid[code],
          ucs: cps.length > 0 ? cps[0] : 0xfffd,
          ucsExtra: cps.length > 1 ? cps.slice(1) : null,
          adv: codeAdvances[code],
        });
      }
      return out;
    },
  });
}

function buildType0Font(fontRef, dict, baseFont, objNum, toUnicodeCMap) {
  const encEntry = dict.lookup("Encoding");
  let encodingCMap = null;
  let encName = "Identity-H";
  if (encEntry.holdsName()) {
    encName = encEntry.nameValue();
    encodingCMap = getPredefinedCMap(encName);
  } else if (encEntry.hasStream()) {
    encodingCMap = parseCMap(encEntry.decodedBytes().asUint8Array(), "cid");
    encName = encodingCMap.name || encEntry.lookup("CMapName").nameValue() || "CustomCMap";
  }

  const wmode = encodingCMap ? (encodingCMap.wmode ? 1 : 0) : encName.endsWith("-V") ? 1 : 0;
  const isUtf16Encoding = /UTF16|UCS2/i.test(encName);

  const descList = dict.lookup("DescendantFonts");
  const descendantRef = descList.holdsList() && descList.length > 0 ? descList.lookup(0) : null;
  const cidDict = descendantRef ? descendantRef.dereference() : dict;
  const cidSubtype = cidDict.lookup("Subtype").nameValue() || "CIDFontType2";
  const sysInfo = cidDict.lookup("CIDSystemInfo");
  const registry = sysInfo.holdsDictionary() ? sysInfo.lookup("Registry").stringValue() || "Adobe" : "Adobe";
  const ordering = sysInfo.holdsDictionary()
    ? sysInfo.lookup("Ordering").stringValue() || "Identity"
    : "Identity";
  const descEntry = cidDict.lookup("FontDescriptor");
  const descriptor = descEntry.holdsDictionary() ? descEntry : cidDict;

  let program = loadEmbeddedProgram(descriptor, baseFont);
  const isEmbedded = program !== null;
  let substitute = null;
  if (!program) {
    if (ordering && ordering !== "Identity") {
      program = cjkProgram(ordering, !/Heiti|Gothic|Dotum|Sans/i.test(baseFont));
      substitute = program.name;
    } else {
      const b14 = base14Name(baseFont);
      if (b14) {
        substitute = b14;
        program = loadBase14(b14).program;
      } else {
        program = cjkProgram("GB1", true);
        substitute = program.name;
      }
    }
  }

  const collectionUcs = ordering && ordering !== "Identity" ? collectionToUnicode(registry, ordering) : null;

  // CID -> GID mapping per ISO 32000-1 §9.7.4.2
  const cidToGidEntry = cidDict.lookup("CIDToGIDMap");
  let cidToGid;
  if (cidToGidEntry.hasStream()) {
    const mapBytes = cidToGidEntry.decodedBytes().asUint8Array();
    cidToGid = (cid) =>
      cid >= 0 && cid * 2 + 1 < mapBytes.length ? (mapBytes[cid * 2] << 8) | mapBytes[cid * 2 + 1] : 0;
  } else if (cidSubtype === "CIDFontType0" && program.cff?.isCID && !descriptor.lookup("FontFile2").hasStream()) {
    cidToGid = (cid) => program.cff.gidOfCid(cid);
  } else if (!isEmbedded && collectionUcs && (program.sfnt || program.cff || program.type1)) {
    cidToGid = (cid) => {
      const cp = collectionUcs.lookupUnicode(cid)?.[0];
      return cp != null ? program.glyphForCodePoint(cp) : 0;
    };
  } else {
    cidToGid = (cid) => cid;
  }

  // Horizontal & vertical CID widths
  const dw = cidDict.lookup("DW").holdsNumber() ? cidDict.lookup("DW").numberValue() : 1000;
  const wMap = parseCidWidths(cidDict.lookup("W"));
  const dw2Arr = cidDict.lookup("DW2");
  const defaultWy = dw2Arr.holdsList() && dw2Arr.length >= 2 ? dw2Arr.lookup(1).numberValue() : -1000;
  const w2Map = parseCidVerticalMetrics(cidDict.lookup("W2"));

  // Build reverse GID -> Unicode fallback from embedded SFNT cmap when ToUnicode is missing
  let sfntGidToUcs = null;
  const getSfntUcs = (gid) => {
    if (!program.sfnt) return null;
    if (sfntGidToUcs === null) {
      sfntGidToUcs = new Map();
      const ucmap = program.sfnt.unicodeCmap;
      if (ucmap) {
        ucmap.forEach((cp, g) => {
          if (!sfntGidToUcs.has(g)) sfntGidToUcs.set(g, cp);
        });
      }
    }
    const cp = sfntGidToUcs.get(gid);
    return cp ? [cp] : null;
  };

  // Explicit CIDToGID maps refer to glyphs of the supplied font, not character codes.
  const usesCollection = program.kind === "CJK" && collectionUcs && !cidToGidEntry.hasStream();
  // Fallback glyph lookup via the document's /ToUnicode CMap when the font's own
  // cmap is absent or omits `cp` (e.g. subsetted CID TrueType/CFF fonts).
  // `super.glyphForCodePoint()` always runs first, so a real cmap entry wins.
  let reverse = null;
  const gidForText = isEmbedded && toUnicodeCMap ? (cp) => {
    if (!reverse) {
      reverse = new Map();
      toUnicodeCMap.forEach((code, seq) => {
        if (!Array.isArray(seq) || seq.length !== 1 || reverse.has(seq[0])) return;
        const cid = encodingCMap?.lookupCid(code) ?? code;
        const gid = cidToGid(cid);
        if (gid > 0 && gid < program.numGlyphs) reverse.set(seq[0], gid);
      }, 65536);
    }
    return reverse.get(cp);
  } : null;
  const gidHorizAdv = new Map();
  for (const [cid, wVal] of wMap.entries()) {
    const g = cidToGid(cid);
    if (g >= 0 && !gidHorizAdv.has(g)) gidHorizAdv.set(g, wVal / 1000);
  }

  const descStyle = readDescriptorStyle(descriptor, baseFont, program, substitute);

  return new ResolvedPdfFont({
    gidForText,
    inkForGid: usesCollection ? (gid, advance) => fallbackGlyphMetric(collectionUcs.lookupUnicode(gid)?.[0], advance) : null,
    subtype: "Type0",
    name: baseFont,
    wmode,
    isSimple: false,
    isType3: false,
    embedded: isEmbedded,
    substitute,
    objectNumber: objNum,
    program,
    descriptorBold: descStyle.bold,
    descriptorItalic: descStyle.italic,
    descriptorSerif: descStyle.serif,
    descriptorMono: descStyle.mono,
    descriptorAscender: descStyle.ascender,
    descriptorDescender: descStyle.descender,
    pdf: {
      simple: false,
      dict: fontRef,
      descendant: descendantRef,
      wmode,
      codeToGid: null,
      widths: null,
      cidToGid,
    },
    advanceOfGidFn: (gid, wm) => {
      if (wm === 0 && gidHorizAdv.has(gid)) return gidHorizAdv.get(gid);
      return undefined;
    },
    decodeBytesFn(bytes) {
      const out = [];
      let p = 0;
      while (p < bytes.length) {
        let code, step;
        if (encodingCMap) {
          [code, step] = encodingCMap.decode(bytes, p);
        } else if (p + 1 < bytes.length) {
          code = (bytes[p] << 8) | bytes[p + 1];
          step = 2;
        } else {
          code = bytes[p];
          step = 1;
        }
        if (step <= 0) step = 1;

        let cid = encodingCMap ? encodingCMap.lookupCid(code) : code;
        if (cid === undefined) cid = code;
        const gid = cidToGid(cid);

        let cps = toUnicodeCMap ? toUnicodeCMap.lookupUnicode(code) : undefined;
        if (!cps && collectionUcs) {
          cps = collectionUcs.lookupUnicode(cid);
        }
        if (!cps && isUtf16Encoding && code > 0 && code <= 0xffff && (code < 0xd800 || code > 0xdfff)) {
          cps = [code];
        }
        if (!cps && isEmbedded) {
          cps = getSfntUcs(gid);
        }

        let adv;
        if (wmode === 1) {
          const vm = w2Map.get(cid);
          const wy = vm ? vm.wy : defaultWy;
          adv = Math.abs(wy) / 1000;
        } else {
          const hw = wMap.get(cid);
          adv =
            hw !== undefined ? hw / 1000 : wMap.size > 0 || !isEmbedded ? dw / 1000 : program.advance(gid, 0);
        }

        out.push({
          code,
          len: step,
          cid,
          gid,
          ucs: cps && cps.length > 0 ? cps[0] : 0xfffd,
          ucsExtra: cps && cps.length > 1 ? cps.slice(1) : null,
          adv,
          ...(wmode
            ? (w2Map.get(cid) ?? {
                wy: defaultWy,
                vx: (wMap.get(cid) ?? dw) / 2,
                vy: dw2Arr.holdsList() ? dw2Arr.lookup(0).numberValue() : 880,
              })
            : {}),
        });
        p += step;
      }
      return out;
    },
  });
}

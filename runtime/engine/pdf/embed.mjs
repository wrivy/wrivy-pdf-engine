// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { PdfFile } from "./file.mjs";
import { PdfValue } from "./values.mjs";
import { Affine, normalizeRect } from "./geometry.mjs";
import { ByteWriter, formatReal } from "./util.mjs";
import { CanvasSink } from "./canvas-sink.mjs";
import { BitmapSource } from "./bitmap.mjs";
import { Interpreter } from "./interpret.mjs";
import { annotationAppearance, computeAppearanceMatrix } from "./page.mjs";
import { WinAnsiEncoding, getEncoding } from "./font/encodings.mjs";
import { parseCMap } from "./font/cmap.mjs";
import {
  FontProgram,
  Typeface,
  cjkProgram,
  normalizeCjkOrdering,
  programFlags,
  unicodeOfName,
} from "./font/font.mjs";
import { clearPdfFontCache } from "./font/pdffont.mjs";
import { subsetCFF, subsetTrueType } from "./font/subset.mjs";
import {
  buildCidWidthArray,
  buildToUnicodeCMapBytes,
  imageToXObject,
  makeSubsetTag,
  unpackType1FontFile,
  writeType0Font,
} from "./content-writer.mjs";

const CJK_UTF16_CMAPS = {
  CNS1: ["UniCNS-UTF16-H", "UniCNS-UTF16-V"],
  GB1: ["UniGB-UTF16-H", "UniGB-UTF16-V"],
  Japan1: ["UniJIS-UTF16-H", "UniJIS-UTF16-V"],
  Korea1: ["UniKS-UTF16-H", "UniKS-UTF16-V"],
};

export function cidMapper(programOrTypeface) {
  const prog = programOrTypeface instanceof Typeface ? programOrTypeface._program : programOrTypeface;
  if (prog.kind === "CJK") {
    return (cp) => (cp >= 0 && cp <= 0xffff ? cp : 0);
  }
  return (cp) => prog.glyphForCodePoint(cp);
}

/**
 * Resolve the CID corresponding to glyph index `gid`.
 * Supports both `cidOfGlyph(font, gid)` (2 args) and `cidOfGlyph(doc, fontDict, gid)` (3 args).
 */
export function cidOfGlyph(arg0, arg1, arg2) {
  if (arg2 === undefined) {
    const font = arg0;
    const gid = arg1;
    const cff = font?.program?.cff || font?._program?.cff;
    if (cff?.isCID && typeof cff.cidOfGid === "function") {
      return cff.cidOfGid(gid);
    }
    return gid;
  }

  const fontDict = arg1;
  const gid = arg2;
  if (!fontDict || !fontDict.holdsDictionary()) return gid;
  let cidDict = fontDict.dereference();
  if (cidDict.lookup("Subtype").nameValue() === "Type0") {
    const desc = cidDict.lookup("DescendantFonts");
    if (desc.holdsList() && desc.length > 0) {
      cidDict = desc.lookup(0).dereference();
    }
  }
  const mapEntry = cidDict.lookup("CIDToGIDMap");
  if (mapEntry.hasStream()) {
    const bytes = mapEntry.decodedBytes().asUint8Array();
    for (let cid = 0; cid * 2 + 1 < bytes.length; cid++) {
      const mappedGid = (bytes[cid * 2] << 8) | bytes[cid * 2 + 1];
      if (mappedGid === gid) return cid;
    }
  }
  return gid;
}

/**
 * Execute appearance streams:
 * - 3-arg `runAllAppearances(doc, page, interp)` runs all `/AP` streams on `page` using `interp`.
 * - 2-arg `runAllAppearances(doc, sinkFactory)` runs all `/AP /N` streams across every page of `doc`.
 */
export function runAllAppearances(doc, pageOrFactory = null, interp = null) {
  const runAnnotAp = (annot, runFn) => {
    const ap = annot.lookup("AP");
    if (!ap.holdsDictionary()) return;
    for (const key of ["N", "R", "D"]) {
      const entry = ap.lookup(key);
      if (entry.isAbsent()) continue;
      if (entry.hasStream()) {
        runFn(annot, entry);
      } else if (entry.holdsDictionary()) {
        entry.eachEntry((sub) => {
          if (sub.hasStream()) runFn(annot, sub);
        });
      }
      if (key === "N" && !interp) break;
    }
  };

  if (interp && pageOrFactory && typeof pageOrFactory.getObject === "function") {
    const annots = pageOrFactory.getObject().lookup("Annots");
    if (!annots.holdsList()) return;
    for (let i = 0; i < annots.length; i++) {
      const annot = annots.lookup(i);
      if (!annot.holdsDictionary()) continue;
      runAnnotAp(annot, (_a, stm) => {
        interp.run(stm.decodedBytes().asUint8Array(), stm.lookup("Resources"), Affine.unit);
      });
    }
    return;
  }

  const sinkFactory = typeof pageOrFactory === "function" ? pageOrFactory : null;
  const count = doc.pageCount();
  for (let p = 0; p < count; p++) {
    const page = doc.page(p);
    const annots = page.getObject().lookup("Annots");
    if (!annots.holdsList()) continue;
    for (let i = 0; i < annots.length; i++) {
      const annot = annots.lookup(i);
      if (!annot.holdsDictionary()) continue;
      runAnnotAp(annot, (a, stm) => {
        const sink = sinkFactory ? sinkFactory(a, stm) : null;
        new Interpreter(doc, sink).run(stm.decodedBytes().asUint8Array(), stm.lookup("Resources"), Affine.unit);
      });
    }
  }
}

PdfFile.prototype.embedSingleByteFont = function embedSingleByteFont(typeface, encoding = "WinAnsi") {
  const tf = typeface instanceof Typeface ? typeface : new Typeface(String(typeface || "Helvetica"));
  const prog = tf._program;
  const rawName = (tf.getName() || prog.name || "Helvetica").replace(/\s+/g, "");

  const encTable = getEncoding(encoding) || WinAnsiEncoding;
  const firstChar = 32;
  const lastChar = 255;
  const widths = [];
  for (let code = firstChar; code <= lastChar; code++) {
    const gName = encTable[code];
    const gid = gName
      ? prog.glyphForName(gName) || prog.glyphForCodePoint(unicodeOfName(gName, prog.isSymbolic))
      : prog.glyphForCodePoint(code);
    widths.push(Math.round(tf.glyphAdvance(gid, 0) * 1000));
  }

  if (tf._base14 && !tf._hasCustomData) {
    const baseDict = this.newDictionary({
      Type: this.newName("Font"),
      Subtype: this.newName("Type1"),
      BaseFont: this.newName(tf._base14),
      FirstChar: this.newInteger(firstChar),
      LastChar: this.newInteger(lastChar),
      Widths: this.newArray(widths),
    });
    if (tf._base14 !== "Symbol" && tf._base14 !== "ZapfDingbats") {
      baseDict.assign("Encoding", this.newName("WinAnsiEncoding"));
    }
    return this.addObject(baseDict);
  }

  const descriptorDict = this.newDictionary({
    Type: this.newName("FontDescriptor"),
    FontName: this.newName(rawName),
    Flags: this.newInteger(programFlags(prog)),
    FontBBox: this.newArray(prog.bbox),
    ItalicAngle: this.newReal(prog.italicAngle || 0),
    Ascent: this.newInteger(prog.ascender),
    Descent: this.newInteger(prog.descender),
    CapHeight: this.newInteger(prog.capHeight),
    StemV: this.newInteger(prog.stemV || 70),
  });

  let subtype = "TrueType";
  if (prog.kind === "CFF" || (prog.kind === "SFNT" && prog.sfnt?.isCFF)) {
    subtype = "Type1";
    const cffBytes = prog.kind === "SFNT" ? prog.sfnt.tableBytes("CFF ") || prog.bytes : prog.bytes;
    const ff3 = this.addStream(cffBytes, { Subtype: this.newName("Type1C") });
    descriptorDict.assign("FontFile3", ff3);
  } else if (prog.kind === "Type1" && prog.bytes) {
    subtype = "Type1";
    const unpacked = unpackType1FontFile(prog.bytes);
    const ff1 = this.addStream(unpacked.streamBytes, {
      Length1: this.newInteger(unpacked.length1),
      Length2: this.newInteger(unpacked.length2),
      Length3: this.newInteger(unpacked.length3),
    });
    descriptorDict.assign("FontFile", ff1);
  } else if (prog.bytes) {
    subtype = "TrueType";
    const ff2 = this.addStream(prog.bytes, { Length1: this.newInteger(prog.bytes.length) });
    descriptorDict.assign("FontFile2", ff2);
  }

  const descriptorRef = this.addObject(descriptorDict);

  const fontDict = this.newDictionary({
    Type: this.newName("Font"),
    Subtype: this.newName(subtype),
    BaseFont: this.newName(rawName),
    Encoding: this.newName("WinAnsiEncoding"),
    FirstChar: this.newInteger(firstChar),
    LastChar: this.newInteger(lastChar),
    Widths: this.newArray(widths),
    FontDescriptor: descriptorRef,
  });

  const fontRef = this.addObject(fontDict);
  this._sessionEmbeddedFonts.add(fontRef.objectNumber());
  return fontRef;
};

PdfFile.prototype.embedFont = function embedFont(typeface, wmode = 0) {
  const tf = typeface instanceof Typeface ? typeface : new Typeface(String(typeface || "Helvetica"));
  if (tf._program.kind === "CJK") {
    return this.embedCidFont(tf._program.ordering || "GB1", wmode, tf._program.isSerif);
  }
  return writeType0Font(this, tf, null, wmode);
};

PdfFile.prototype.embedCidFont = function embedCidFont(langOrOrdering = "GB1", wmode = 0, serif = true) {
  const ordering = normalizeCjkOrdering(langOrOrdering);
  const prog = cjkProgram(ordering, serif);
  const cmapName = CJK_UTF16_CMAPS[ordering][wmode === 1 ? 1 : 0];
  const flags = (serif ? 2 : 0) | 4;

  const descriptorRef = this.addObject(
    this.newDictionary({
      Type: this.newName("FontDescriptor"),
      FontName: this.newName(prog.name),
      Flags: this.newInteger(flags),
      FontBBox: this.newArray([0, -200, 1000, 900]),
      ItalicAngle: this.newInteger(0),
      Ascent: this.newInteger(880),
      Descent: this.newInteger(-120),
      CapHeight: this.newInteger(700),
      StemV: this.newInteger(70),
    }),
  );

  const cidFontDict = this.newDictionary({
    Type: this.newName("Font"),
    Subtype: this.newName("CIDFontType0"),
    BaseFont: this.newName(prog.name),
    CIDSystemInfo: this.newDictionary({
      Registry: this.newString("Adobe"),
      Ordering: this.newString(ordering),
      Supplement: this.newInteger(0),
    }),
    FontDescriptor: descriptorRef,
    DW: this.newInteger(1000),
  });

  if (wmode === 1) {
    cidFontDict.assign("DW2", this.newArray([880, -1000]));
  }

  const cidFontRef = this.addObject(cidFontDict);

  return this.addObject(
    this.newDictionary({
      Type: this.newName("Font"),
      Subtype: this.newName("Type0"),
      BaseFont: this.newName(`${prog.name}-${cmapName}`),
      Encoding: this.newName(cmapName),
      DescendantFonts: this.newArray([cidFontRef]),
    }),
  );
};

PdfFile.prototype.embedImage = function embedImage(bitmapSource) {
  return imageToXObject(this, bitmapSource);
};

PdfFile.prototype.readImage = function readImage(xobjRef, resources = null) {
  return new BitmapSource(this, xobjRef, resources);
};

// A Type 2 descendant with an identity map addresses glyphs by index. Preserve
// those indices when exposing the CFF as a CID font. A consecutive range fits
// in the original charset allocation; glyph programs and their offsets stay put.
function cffForIdentityMap(cff, bytes) {
  const count = cff.numGlyphs;
  if (count < 2) return bytes;
  const off = cff.charsetOffset, format = bytes[off];
  if (!Number.isInteger(off) || off <= 2 || ![0, 1, 2].includes(format)) return null;
  let end = off + 1, covered = 1;
  if (format === 0) { end += (count-1)*2; covered = count; }
  else while (covered < count && end + (format === 1 ? 3 : 4) <= bytes.length) {
    covered += (format === 1 ? bytes[end+2] : bytes[end+2]*256+bytes[end+3]) + 1;
    end += format === 1 ? 3 : 4;
  }
  if (covered !== count || end > bytes.length) return null;
  const n = count - 2;
  if (n > 65535) return null;
  const table = count === 2 ? [0,0,1] : n <= 255 ? [1,0,1,n] : [2,0,1,n >> 8,n & 255];
  if (table.length > end - off) return null;
  const result = bytes.slice();
  result.set(table, off);
  return result;
}

// Some producers wrap a CID-keyed CFF in OpenType but label it as TrueType.
function normalizeCidFont(doc, font, known) {
  if (font.lookup("Subtype").nameValue() !== "CIDFontType2") return;
  const map = font.lookup("CIDToGIDMap");
  if (!(map.isAbsent() || map.nameValue() === "Identity")) return;
  const fd = font.lookup("FontDescriptor");
  const file = fd.lookup("FontFile2");
  if (!file.hasStream() || !fd.lookup("FontFile3").isAbsent()) return;
  const key = file.dereference();
  if (!known.has(key)) {
    let replacement = null;
    try {
      const bytes = file.decodedBytes().asUint8Array();
      if (bytes[0] === 79 && bytes[1] === 84 && bytes[2] === 84 && bytes[3] === 79) {
        const container = new FontProgram(bytes);
        const cff = container.cff, payload = container.sfnt?.tableBytes("CFF ");
        if (cff?.isCID && payload && cff.numGlyphs > 0) {
          const wrapped = cffForIdentityMap(cff, payload);
          if (wrapped) replacement = doc.addStream(wrapped, {Subtype: doc.newName("CIDFontType0C")});
        }
      }
    } catch { /* Leave unrecognized or unreadable programs unchanged. */ }
    known.set(key, replacement);
  }
  const replacement = known.get(key);
  if (!replacement) return;
  const descriptor = doc.newDictionary();
  fd.eachEntry((v, k) => { if (k !== "FontFile2") descriptor.assign(k, v); });
  descriptor.assign("FontFile3", replacement);
  font.assign("FontDescriptor", doc.addObject(descriptor));
  font.assign("Subtype", doc.newName("CIDFontType0"));
  font.removeEntry("CIDToGIDMap");
  clearPdfFontCache(doc);
}

PdfFile.prototype.subsetEmbeddedFonts = function subsetEmbeddedFonts() {
  const acroFontStreams = new Set();
  const drFonts = this.getCatalog().lookup("AcroForm", "DR", "Font");
  if (drFonts.holdsDictionary()) {
    drFonts.eachEntry((f) => {
      const d = f.dereference();
      if (!d.holdsDictionary()) return;
      const cid = d.lookup("Subtype").nameValue() === "Type0" ? d.lookup("DescendantFonts", 0) : d;
      const fd = cid.lookup("FontDescriptor");
      for (const k of ["FontFile", "FontFile2", "FontFile3"]) {
        const ff = fd.lookup(k);
        if (ff.hasStream()) acroFontStreams.add(ff.dereference());
      }
    });
  }

  const streamGroups = new Map();
  const reused = this._reusedFonts;
  const knownPrograms = new Map();

  for (let num = 1; num <= this._maxObjNum; num++) {
    if (this._deleted.has(num)) continue;
    const obj = this._resolveObjNum(num);
    if (!obj.holdsDictionary() || obj.lookup("Type").nameValue() !== "Font") continue;
    const sub = obj.lookup("Subtype").nameValue();
    if (sub === "CIDFontType0" || sub === "CIDFontType2" || sub === "Type3") continue;

    const cidDict = sub === "Type0" ? obj.lookup("DescendantFonts", 0).dereference() : obj;
    if (!cidDict.holdsDictionary()) continue;
    if (sub === "Type0") normalizeCidFont(this, cidDict, knownPrograms);
    if (reused?.has(num)) continue;
    const fd = cidDict.lookup("FontDescriptor").dereference();
    if (!fd.holdsDictionary()) continue;

    const fdName = fd.lookup("FontName").nameValue() || obj.lookup("BaseFont").nameValue();
    if (/^[A-Z]{6}\+/.test(fdName)) continue;

    let ffKey = null;
    let ffRef = PdfValue.Null;
    if (fd.lookup("FontFile2").hasStream()) {
      ffKey = "FontFile2";
      ffRef = fd.lookup("FontFile2");
    } else if (fd.lookup("FontFile3").hasStream()) {
      ffKey = "FontFile3";
      ffRef = fd.lookup("FontFile3");
    }
    if (!ffKey) continue;

    const ffDict = ffRef.dereference();
    if (acroFontStreams.has(ffDict)) continue;

    let grp = streamGroups.get(ffDict);
    if (!grp) {
      grp = { key: ffKey, ffRef, ffDict, descriptors: new Set(), fonts: [] };
      streamGroups.set(ffDict, grp);
    }
    grp.descriptors.add(fd);
    grp.fonts.push({ num, dict: obj, cidDict, sub });
  }

  if (streamGroups.size === 0) return;

  const usedByStream = new Map();
  const usedUcsByFont = new Map();

  const recordGlyphRun = (glyphs) => {
    if (!glyphs || !Array.isArray(glyphs.spans)) return;
    for (const span of glyphs.spans) {
      const font = span.font;
      if (!font || !font.pdf?.dict) continue;
      const topDict = font.pdf.dict.dereference();
      const cidDict = font.pdf.descendant ? font.pdf.descendant.dereference() : topDict;
      const fd = cidDict.lookup("FontDescriptor").dereference();
      const ff = fd.lookup("FontFile2").hasStream()
        ? fd.lookup("FontFile2").dereference()
        : fd.lookup("FontFile3").hasStream()
          ? fd.lookup("FontFile3").dereference()
          : null;
      if (!ff || !streamGroups.has(ff)) continue;

      let gSet = usedByStream.get(ff);
      if (!gSet) {
        gSet = new Set([0]);
        usedByStream.set(ff, gSet);
      }
      let uMap = usedUcsByFont.get(topDict);
      if (!uMap) {
        uMap = new Map();
        usedUcsByFont.set(topDict, uMap);
      }

      for (let i = 0; i < span.items.length; i++) {
        const it = span.items[i];
        if (!it || it.gid < 0) continue;
        gSet.add(it.gid);
        let uStr = it.ucs > 0 && it.ucs !== 0xfffd ? String.fromCodePoint(it.ucs) : "";
        while (i + 1 < span.items.length && span.items[i + 1] && span.items[i + 1].gid < 0) {
          i++;
          const ex = span.items[i].ucs;
          if (ex > 0 && ex !== 0xfffd) uStr += String.fromCodePoint(ex);
        }
        if (!uMap.has(it.gid) || (!uMap.get(it.gid) && uStr)) {
          uMap.set(it.gid, uStr);
        }
      }
    }
  };

  const sink = new CanvasSink({
    paintGlyphs: ({ glyphs }) => recordGlyphRun(glyphs),
    outlineGlyphs: ({ glyphs }) => recordGlyphRun(glyphs),
    hiddenGlyphs: ({ glyphs }) => recordGlyphRun(glyphs),
  });
  sink.stageGlyphClip = ({ glyphs }) => recordGlyphRun(glyphs);

  const visitedPatterns = new Set();
  const scanPatterns = (res, depth = 0) => {
    if (!res || !res.holdsDictionary() || depth > 16) return;
    res.lookup("Pattern").eachEntry((pat) => {
      const pd = pat.dereference();
      if (pd.holdsDictionary() && pd.hasStream() && !visitedPatterns.has(pd)) {
        visitedPatterns.add(pd);
        const pRes = pd.lookup("Resources");
        try {
          new Interpreter(this, sink, { showAll: true }).run(pd.decodedBytes().asUint8Array(), pRes, Affine.unit);
        } catch {}
        scanPatterns(pRes, depth + 1);
      }
    });
  };

  const nPages = this.pageCount();
  for (let p = 0; p < nPages; p++) {
    const page = this.page(p);
    try {
      const interp = new Interpreter(this, sink, { showAll: true });
      interp.runPageContents(page, Affine.unit);
      runAllAppearances(this, page, interp);
    } catch {}
    scanPatterns(page.getObject().inherited("Resources"), 0);
  }

  for (const grp of streamGroups.values()) {
    const usedGids = usedByStream.get(grp.ffDict);
    if (!usedGids || usedGids.size === 0) continue;

    const origBytes = grp.ffDict.decodedBytes().asUint8Array();
    if (!origBytes || origBytes.length === 0) continue;

    const hasSimpleTrueType = grp.fonts.some((f) => f.sub !== "Type0");
    let subBytes;
    let prog = null;
    try {
      prog = new FontProgram(origBytes, "SubsetFont");
      if (grp.key === "FontFile2") {
        subBytes = subsetTrueType(origBytes, usedGids, { keepCmap: hasSimpleTrueType });
      } else {
        const rawCff = prog.kind === "SFNT" && prog.sfnt?.isCFF ? prog.sfnt.tableBytes("CFF ") || origBytes : origBytes;
        subBytes = subsetCFF(rawCff, usedGids);
      }
    } catch {
      continue;
    }

    grp.ffDict.replaceDecoded(subBytes);
    if (grp.key === "FontFile2") {
      grp.ffDict.assign("Length1", this.newInteger(subBytes.length));
    }

    const prefix = makeSubsetTag(usedGids);
    for (const fd of grp.descriptors) {
      const clean = (fd.lookup("FontName").nameValue() || "EmbeddedFont").replace(/^[A-Z]{6}\+/, "");
      fd.assign("FontName", this.newName(`${prefix}${clean}`));
    }

    const cidOf = prog?.cff?.isCID ? (g) => prog.cff.cidOfGid(g) : (g) => g;

    for (const { dict, cidDict, sub } of grp.fonts) {
      const cleanBase = (dict.lookup("BaseFont").nameValue() || "EmbeddedFont").replace(/^[A-Z]{6}\+/, "");
      const tagged = `${prefix}${cleanBase}`;
      dict.assign("BaseFont", this.newName(tagged));
      if (sub === "Type0" && cidDict !== dict) {
        cidDict.assign("BaseFont", this.newName(tagged));
        const encEntry = dict.lookup("Encoding");
        const encName = encEntry.holdsName() ? encEntry.nameValue() : "";
        const cidMapEntry = cidDict.lookup("CIDToGIDMap");
        const isIdentityCid = cidMapEntry.isAbsent() || cidMapEntry.nameValue() === "Identity";

        if (isIdentityCid && prog) {
          const widthsMap = new Map();
          for (const gid of usedGids) {
            widthsMap.set(cidOf(gid), Math.round(prog.advance(gid, 0) * 1000));
          }
          cidDict.assign("W", buildCidWidthArray(this, widthsMap, 1000));
        }

        if (encName === "Identity-H" || encName === "Identity-V") {
          const narrowed = new Map();
          const existingToUni = dict.lookup("ToUnicode");
          const parsedExisting = existingToUni.hasStream()
            ? parseCMap(existingToUni.decodedBytes().asUint8Array(), "unicode")
            : null;
          const uMap = usedUcsByFont.get(dict);
          for (const gid of usedGids) {
            const cid = cidOf(gid);
            let str = uMap?.get(gid) || "";
            if (!str && parsedExisting) {
              const cps = parsedExisting.lookupUnicode(cid);
              if (cps && cps.length > 0) str = String.fromCodePoint(...cps);
            }
            if (str) narrowed.set(cid, str);
          }
          const newCmap = buildToUnicodeCMapBytes(narrowed, 2);
          if (existingToUni.hasStream()) {
            existingToUni.replaceDecoded(newCmap);
          } else {
            dict.assign("ToUnicode", this.addStream(newCmap));
          }
        }
      }
    }
  }

  clearPdfFontCache(this);
};

PdfFile.prototype.flattenAppearances = function flattenAppearances(arg0 = true, arg1 = true) {
  let annotations = true;
  let widgets = true;
  if (arg0 && typeof arg0 === "object") {
    annotations = arg0.annotations ?? true;
    widgets = arg0.widgets ?? true;
  } else {
    annotations = Boolean(arg0);
    widgets = arg1 === undefined ? true : Boolean(arg1);
  }
  if (!annotations && !widgets) return;

  const nPages = this.pageCount();
  let flatCounter = 0;

  for (let p = 0; p < nPages; p++) {
    const page = this.page(p);
    const pageRef = page.getObject();
    const annots = pageRef.lookup("Annots");
    if (!annots.holdsList() || annots.length === 0) continue;

    const stamps = [];
    const remainingAnnots = [];

    for (let i = 0; i < annots.length; i++) {
      const annotRef = annots.lookup(i);
      const annot = annotRef.dereference();
      if (!annot.holdsDictionary()) continue;
      const subtype = annot.lookup("Subtype").nameValue();
      const isWidget = subtype === "Widget";
      const isPopup = subtype === "Popup";
      const isLink = subtype === "Link";

      if (isLink) {
        remainingAnnots.push(annotRef);
        continue;
      }
      if (isPopup) {
        if (!annotations) remainingAnnots.push(annotRef);
        continue;
      }

      const shouldFlatten = isWidget ? widgets : annotations;
      if (!shouldFlatten) {
        remainingAnnots.push(annotRef);
        continue;
      }

      const flags = annot.lookup("F").holdsInteger() ? annot.lookup("F").numberValue() : 0;
      const visible = (flags & 2) === 0 && (flags & 32) === 0;
      const rArr = annot.lookup("Rect");
      if (visible && rArr.holdsList() && rArr.length >= 4) {
        const rect = normalizeRect([
          rArr.lookup(0).numberValue(),
          rArr.lookup(1).numberValue(),
          rArr.lookup(2).numberValue(),
          rArr.lookup(3).numberValue(),
        ]);
        const apStream = annotationAppearance(annot);
        if (apStream.hasStream() && rect[2] > rect[0] && rect[3] > rect[1]) {
          const { matrix } = computeAppearanceMatrix(apStream, rect);
          let formRef = apStream;
          if (!formRef.isReference()) {
            formRef = this.addObject(apStream);
          }
          formRef.assign("Type", this.newName("XObject"));
          formRef.assign("Subtype", this.newName("Form"));
          if (formRef.lookup("BBox").isAbsent()) {
            formRef.assign("BBox", this.newArray([0, 0, rect[2] - rect[0], rect[3] - rect[1]]));
          }
          stamps.push({ formRef, matrix });
        }
      }
    }

    if (stamps.length > 0) {
      const inheritedRes = pageRef.inherited("Resources");
      const pageRes = this.newDictionary(inheritedRes.holdsDictionary() ? inheritedRes : {});
      const origXObjs = pageRes.lookup("XObject");
      const xobjs = this.newDictionary(origXObjs.holdsDictionary() ? origXObjs : {});
      pageRes.assign("XObject", xobjs);
      pageRef.assign("Resources", pageRes);

      const origContent = page.contents().asUint8Array();
      const w = new ByteWriter(origContent.length + stamps.length * 64);
      if (origContent.length > 0) {
        w.writeAscii("q\n");
        w.writeBytes(origContent);
        w.writeAscii("\nQ\n");
      }

      for (const { formRef, matrix } of stamps) {
        let name;
        do {
          flatCounter++;
          name = `FlatAp${flatCounter}`;
        } while (!xobjs.lookup(name).isAbsent());
        xobjs.assign(name, formRef);
        const [a, b, c, d, e, f] = matrix;
        w.writeAscii(
          `q\n${formatReal(a)} ${formatReal(b)} ${formatReal(c)} ${formatReal(d)} ${formatReal(e)} ${formatReal(f)} cm\n/${name} Do\nQ\n`,
        );
      }

      pageRef.assign("Contents", this.addStream(w.toUint8Array()));
    }

    if (remainingAnnots.length === 0) {
      pageRef.removeEntry("Annots");
    } else {
      pageRef.assign("Annots", this.newArray(remainingAnnots));
    }
  }

  if (widgets) {
    const catalog = this.getCatalog();
    if (catalog.holdsDictionary()) {
      catalog.removeEntry("AcroForm");
    }
  }
};

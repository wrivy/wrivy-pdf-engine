// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { asBytes, ByteStore } from "./bytes.mjs";
import { PdfValue } from "./values.mjs";
import { Affine, Bounds, transformPoint, transformRect } from "./geometry.mjs";
import { CanvasSink } from "./canvas-sink.mjs";
import { ByteWriter, concatBytes, formatReal, latin1 } from "./util.mjs";
import { md5 } from "./crypt.mjs";
import { programFlags, loadBase14 } from "./font/font.mjs";
import { subsetCFF, subsetTrueType } from "./font/subset.mjs";

const HEX = "0123456789ABCDEF";
const IMAGE_FLIP = Object.freeze([1, 0, 0, -1, 0, 1]);

export function makeSubsetTag(gids) {
  const sorted = Array.from(gids).sort((a, b) => a - b);
  const hash = md5(new TextEncoder().encode(sorted.join(",")));
  let tag = "";
  for (let i = 0; i < 6; i++) {
    tag += String.fromCharCode(65 + (hash[i] % 26));
  }
  return `${tag}+`;
}

function encodeUtf16BeHex(str) {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const cu = str.charCodeAt(i);
    out +=
      HEX[(cu >>> 12) & 0x0f] +
      HEX[(cu >>> 8) & 0x0f] +
      HEX[(cu >>> 4) & 0x0f] +
      HEX[cu & 0x0f];
  }
  return out || "0000";
}

export function buildToUnicodeCMapBytes(codeToUnicode, codeBytes = 2) {
  const entries = Array.from(codeToUnicode.entries())
    .filter(([, u]) => typeof u === "string" && u.length > 0)
    .sort((a, b) => a[0] - b[0]);

  const padLen = codeBytes * 2;
  const hiBound = "FF".repeat(codeBytes);
  const loBound = "00".repeat(codeBytes);

  const w = new ByteWriter(512 + entries.length * 24);
  w.writeAscii("/CIDInit /ProcSet findresource begin\n");
  w.writeAscii("12 dict begin\n");
  w.writeAscii("begincmap\n");
  w.writeAscii("/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n");
  w.writeAscii("/CMapName /Adobe-Identity-UCS def\n");
  w.writeAscii("/CMapType 2 def\n");
  w.writeAscii(`1 begincodespacerange\n<${loBound}> <${hiBound}>\nendcodespacerange\n`);

  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    w.writeAscii(`${chunk.length} beginbfchar\n`);
    for (const [code, uniStr] of chunk) {
      const srcHex = code.toString(16).toUpperCase().padStart(padLen, "0");
      const dstHex = encodeUtf16BeHex(uniStr);
      w.writeAscii(`<${srcHex}> <${dstHex}>\n`);
    }
    w.writeAscii("endbfchar\n");
  }

  w.writeAscii("endcmap\n");
  w.writeAscii("CMapName currentdict /CMap defineresource pop\n");
  w.writeAscii("end\nend\n");
  return w.toUint8Array();
}

export function buildCidWidthArray(doc, cidWidths, defaultWidth = 1000) {
  const sorted = Array.from(cidWidths.entries())
    .map(([cid, w]) => [cid, Math.round(w)])
    .filter(([, w]) => w !== defaultWidth)
    .sort((a, b) => a[0] - b[0]);

  const wItems = [];
  let i = 0;
  while (i < sorted.length) {
    const startCid = sorted[i][0];
    const run = [sorted[i][1]];
    let curCid = startCid;
    i++;
    while (i < sorted.length && sorted[i][0] === curCid + 1) {
      run.push(sorted[i][1]);
      curCid = sorted[i][0];
      i++;
    }
    wItems.push(doc.newInteger(startCid), doc.newArray(run));
  }
  return doc.newArray(wItems);
}

export function unpackType1FontFile(bytes) {
  if (bytes.length >= 6 && bytes[0] === 0x80 && bytes[1] === 0x01) {
    const seg1 = [];
    const seg2 = [];
    const seg3 = [];
    let p = 0;
    while (p + 6 <= bytes.length && bytes[p] === 0x80) {
      const t = bytes[p + 1];
      if (t === 3) break;
      const len = (bytes[p + 2] | (bytes[p + 3] << 8) | (bytes[p + 4] << 16) | (bytes[p + 5] << 24)) >>> 0;
      const slice = bytes.subarray(p + 6, Math.min(bytes.length, p + 6 + len));
      if (t === 1 && seg2.length === 0) seg1.push(slice);
      else if (t === 2) seg2.push(slice);
      else seg3.push(slice);
      p += 6 + len;
    }
    const c1 = concatBytes(seg1);
    const c2 = concatBytes(seg2);
    const c3 = concatBytes(seg3);
    return {
      streamBytes: concatBytes([c1, c2, c3]),
      length1: c1.length,
      length2: c2.length,
      length3: c3.length,
    };
  }
  const text = latin1(bytes);
  const eexecIdx = text.indexOf("eexec");
  if (eexecIdx >= 0) {
    let split = eexecIdx + 5;
    while (
      split < bytes.length &&
      (bytes[split] === 0x20 || bytes[split] === 0x0a || bytes[split] === 0x0d || bytes[split] === 0x09)
    ) {
      split++;
    }
    return {
      streamBytes: bytes,
      length1: split,
      length2: Math.max(0, bytes.length - split),
      length3: 0,
    };
  }
  return {
    streamBytes: bytes,
    length1: bytes.length,
    length2: 0,
    length3: 0,
  };
}

function inspectJpegHeader(jpeg) {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  let p = 2;
  while (p + 4 <= jpeg.length) {
    if (jpeg[p] !== 0xff) {
      p++;
      continue;
    }
    while (p < jpeg.length && jpeg[p] === 0xff) p++;
    if (p >= jpeg.length) break;
    const marker = jpeg[p++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (p + 2 > jpeg.length) break;
    const segLen = (jpeg[p] << 8) | jpeg[p + 1];
    if (segLen < 2 || p + segLen > jpeg.length) break;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (p + 7 <= jpeg.length) {
        const height = (jpeg[p + 3] << 8) | jpeg[p + 4];
        const width = (jpeg[p + 5] << 8) | jpeg[p + 6];
        const components = jpeg[p + 7];
        return { width, height, components };
      }
    }
    p += segLen;
  }
  return null;
}

export function imageToXObject(doc, bitmapSource, cloner = null) {
  if (!bitmapSource) {
    throw new TypeError("imageToXObject requires a non-null bitmapSource");
  }

  if (bitmapSource instanceof PdfValue) {
    if (bitmapSource._doc === doc) return bitmapSource;
    return cloner ? cloner.importValue(bitmapSource) : doc.importValue(bitmapSource);
  }

  // BitmapSource instance from bitmap.mjs
  if (typeof bitmapSource.getWidth === "function" && "kind" in bitmapSource) {
    if (bitmapSource.kind === "pdf" && bitmapSource.obj instanceof PdfValue) {
      let imported =
        bitmapSource.obj._doc === doc
          ? bitmapSource.obj
          : cloner
            ? cloner.importValue(bitmapSource.obj)
            : doc.importValue(bitmapSource.obj);
      if (bitmapSource._maskOverride !== undefined) {
        const dictClone = doc.newDictionary(imported.dereference());
        if (bitmapSource._maskOverride === null) {
          dictClone.removeEntry("SMask");
          dictClone.removeEntry("Mask");
        } else {
          dictClone.assign("SMask", imageToXObject(doc, bitmapSource._maskOverride, cloner));
        }
        const origStm = imported.dereference();
        if (origStm._streamEncoded !== null) {
          imported = doc.addRawStream(origStm._streamEncoded, dictClone);
        } else {
          imported = doc.addStream(origStm.decodedBytes().asUint8Array(), dictClone);
        }
      }
      return imported;
    }

    if (bitmapSource.kind === "file" && bitmapSource._fileInfo?.format === "jpeg" && bitmapSource._bytes) {
      const raw = bitmapSource._bytes;
      const comps = bitmapSource._fileInfo.colorspace?.n || 3;
      const cs = comps === 1 ? "DeviceGray" : comps === 4 ? "DeviceCMYK" : "DeviceRGB";
      const dict = doc.newDictionary({
        Type: doc.newName("XObject"),
        Subtype: doc.newName("Image"),
        Width: doc.newInteger(bitmapSource.getWidth()),
        Height: doc.newInteger(bitmapSource.getHeight()),
        ColorSpace: doc.newName(cs),
        BitsPerComponent: doc.newInteger(8),
        Filter: doc.newName("DCTDecode"),
      });
      if (comps === 4 && bitmapSource._fileInfo.invertCMYK) {
        dict.assign("Decode", doc.newArray([1, 0, 1, 0, 1, 0, 1, 0]));
      }
      if (bitmapSource.mask) {
        dict.assign("SMask", imageToXObject(doc, bitmapSource.mask, cloner));
      }
      return doc.addRawStream(raw, dict);
    }

    const pix = bitmapSource.decodeRaster();
    const w = pix.getWidth();
    const h = pix.getHeight();
    if (bitmapSource.getImageMask()) {
      const rowBytes = Math.ceil(w / 8);
      const packed = new Uint8Array(rowBytes * h);
      const src = pix.pixelBytes();
      const stride = pix.getStride();
      const n = pix.getNumberOfComponents();
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const a = src[y * stride + x * n + (n - 1)];
          if (a < 128) {
            packed[y * rowBytes + (x >>> 3)] |= 0x80 >>> (x & 7);
          }
        }
      }
      return doc.addStream(packed, {
        Type: "XObject",
        Subtype: "Image",
        Width: w,
        Height: h,
        ImageMask: true,
        BitsPerComponent: 1,
      });
    }

    const cs = pix.getColorSpace();
    const cn = cs?.n || 3;
    const hasAlpha = pix.getAlpha();
    const n = pix.getNumberOfComponents();
    const stride = pix.getStride();
    const src = pix.pixelBytes();
    const colorBytes = new Uint8Array(w * h * cn);
    const alphaBytes = hasAlpha ? new Uint8Array(w * h) : null;
    let anyNonOpaque = false;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const si = y * stride + x * n;
        const di = (y * w + x) * cn;
        for (let c = 0; c < cn; c++) colorBytes[di + c] = src[si + c];
        if (hasAlpha) {
          const a = src[si + cn];
          alphaBytes[y * w + x] = a;
          if (a < 255) anyNonOpaque = true;
        }
      }
    }

    const outCS = cn === 1 ? "DeviceGray" : cn === 4 ? "DeviceCMYK" : "DeviceRGB";
    const imgDict = doc.newDictionary({
      Type: doc.newName("XObject"),
      Subtype: doc.newName("Image"),
      Width: doc.newInteger(w),
      Height: doc.newInteger(h),
      ColorSpace: doc.newName(outCS),
      BitsPerComponent: doc.newInteger(8),
    });
    if (anyNonOpaque && alphaBytes) {
      const smaskRef = doc.addStream(alphaBytes, {
        Type: "XObject",
        Subtype: "Image",
        Width: w,
        Height: h,
        ColorSpace: "DeviceGray",
        BitsPerComponent: 8,
      });
      imgDict.assign("SMask", smaskRef);
    } else if (bitmapSource._maskOverride) {
      imgDict.assign("SMask", imageToXObject(doc, bitmapSource._maskOverride, cloner));
    }
    return doc.addStream(colorBytes, imgDict);
  }

  if (typeof bitmapSource.pixelBytes === "function" && typeof bitmapSource.getStride === "function") {
    const pix = bitmapSource;
    const w = pix.getWidth();
    const h = pix.getHeight();
    const cn = pix.getColorSpace()?.n || 1;
    const hasAlpha = pix.getAlpha();
    const n = pix.getNumberOfComponents();
    const stride = pix.getStride();
    const src = pix.pixelBytes();
    const colorBytes = new Uint8Array(w * h * cn);
    const alphaBytes = hasAlpha ? new Uint8Array(w * h) : null;
    let anyNonOpaque = false;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const si = y * stride + x * n;
        const di = (y * w + x) * cn;
        for (let c = 0; c < cn; c++) colorBytes[di + c] = src[si + c];
        if (hasAlpha) {
          const a = src[si + cn];
          alphaBytes[y * w + x] = a;
          if (a < 255) anyNonOpaque = true;
        }
      }
    }
    const imgDict = doc.newDictionary({
      Type: doc.newName("XObject"),
      Subtype: doc.newName("Image"),
      Width: doc.newInteger(w),
      Height: doc.newInteger(h),
      ColorSpace: doc.newName(cn === 1 ? "DeviceGray" : cn === 4 ? "DeviceCMYK" : "DeviceRGB"),
      BitsPerComponent: doc.newInteger(8),
    });
    if (anyNonOpaque && alphaBytes) {
      imgDict.assign(
        "SMask",
        doc.addStream(alphaBytes, {
          Type: "XObject",
          Subtype: "Image",
          Width: w,
          Height: h,
          ColorSpace: "DeviceGray",
          BitsPerComponent: 8,
        }),
      );
    }
    return doc.addStream(colorBytes, imgDict);
  }

  if (bitmapSource.stream instanceof PdfValue) {
    if (bitmapSource.stream._doc === doc) return bitmapSource.stream;
    return cloner ? cloner.importValue(bitmapSource.stream) : doc.importValue(bitmapSource.stream);
  }

  if (bitmapSource instanceof Uint8Array || bitmapSource instanceof ByteStore || bitmapSource.jpeg) {
    const raw = asBytes(bitmapSource.jpeg || bitmapSource);
    const jpegInfo = inspectJpegHeader(raw);
    if (jpegInfo) {
      const cs =
        jpegInfo.components === 1
          ? "DeviceGray"
          : jpegInfo.components === 4
            ? "DeviceCMYK"
            : "DeviceRGB";
      return doc.addRawStream(raw, {
        Type: "XObject",
        Subtype: "Image",
        Width: jpegInfo.width,
        Height: jpegInfo.height,
        ColorSpace: cs,
        BitsPerComponent: 8,
        Filter: "DCTDecode",
      });
    }
  }

  const width = Math.trunc(bitmapSource.width || 0);
  const height = Math.trunc(bitmapSource.height || 0);
  if (width <= 0 || height <= 0) {
    throw new RangeError("Bitmap width and height must be positive integers");
  }
  const rawSamples = asBytes(bitmapSource.samples || bitmapSource.data || bitmapSource.pixels || new Uint8Array(0));
  const bpc = bitmapSource.bpc || bitmapSource.bitsPerComponent || (bitmapSource.imageMask ? 1 : 8);
  if (bitmapSource.imageMask) {
    return doc.addStream(rawSamples, {
      Type: "XObject",
      Subtype: "Image",
      Width: width,
      Height: height,
      ImageMask: true,
      BitsPerComponent: 1,
    });
  }
  const comps =
    bitmapSource.components ||
    bitmapSource.channels ||
    (rawSamples.length === width * height * 4 ? 4 : rawSamples.length === width * height ? 1 : 3);
  const outCS =
    comps === 1 ? "DeviceGray" : comps === 4 && bitmapSource.colorSpace === "DeviceCMYK" ? "DeviceCMYK" : "DeviceRGB";
  return doc.addStream(rawSamples, {
    Type: "XObject",
    Subtype: "Image",
    Width: width,
    Height: height,
    ColorSpace: outCS,
    BitsPerComponent: bpc,
  });
}

export function writeType0Font(doc, typeface, usedGlyphs = null, wmode = 0) {
  const prog = typeface._program || typeface.program;
  const rawName = (typeface.getName() || prog?.name || "EmbeddedFont").replace(/\s+/g, "");
  const isCidCff = Boolean(prog?.cff?.isCID);
  const cidOf = isCidCff ? (gid) => prog.cff.cidOfGid(gid) : (gid) => gid;

  let gidSet = null;
  const toUniMap = new Map();

  if (usedGlyphs instanceof Map) {
    gidSet = new Set([0]);
    for (const [gid, uni] of usedGlyphs.entries()) {
      gidSet.add(gid);
      const cid = cidOf(gid);
      if (typeof uni === "string" && uni.length > 0) {
        toUniMap.set(cid, uni);
      } else if (typeof uni === "number" && uni > 0 && uni !== 0xfffd) {
        toUniMap.set(cid, String.fromCodePoint(uni));
      }
    }
  } else if (usedGlyphs instanceof Set) {
    gidSet = new Set([0, ...usedGlyphs]);
  }

  if (prog?.sfnt?.unicodeCmap) {
    prog.sfnt.unicodeCmap.forEach((cp, gid) => {
      if (gid > 0 && cp > 0 && (!gidSet || gidSet.has(gid))) {
        const cid = cidOf(gid);
        const scalar = String.fromCodePoint(cp);
        const first = toUniMap.get(cid);
        // Prefer a unified character over its compatibility radical when both
        // map to the same outline. Text supplied by the caller always wins.
        if (!first || (!(usedGlyphs instanceof Map && usedGlyphs.has(gid)) && first !== scalar && (first.normalize("NFKC") === scalar || (/^[\u2e80-\u2fdf]$/u.test(first) && /^\p{Unified_Ideograph}$/u.test(scalar))))) {
          toUniMap.set(cid, scalar);
        }
      }
    });
  } else if (prog && (prog.cff || prog.type1)) {
    const umap = prog._ensureUnicodeMap();
    for (const [cp, gid] of umap.entries()) {
      if (gid > 0 && cp > 0 && (!gidSet || gidSet.has(gid))) {
        const cid = cidOf(gid);
        if (!toUniMap.has(cid)) {
          toUniMap.set(cid, String.fromCodePoint(cp));
        }
      }
    }
  }

  const subsetPrefix = gidSet ? makeSubsetTag(gidSet) : "";
  const fullFontName = `${subsetPrefix}${rawName.replace(/^[A-Z]{6}\+/, "")}`;

  // A standard face can use a substitute outline without adopting its system-font line height.
  const standard = loadBase14(rawName);
  const metrics = standard?.program === prog ? standard.metrics : null;
  const descriptorDict = doc.newDictionary({
    Type: doc.newName("FontDescriptor"),
    FontName: doc.newName(fullFontName),
    Flags: doc.newInteger(programFlags(prog)),
    FontBBox: doc.newArray(prog.bbox),
    ItalicAngle: doc.newReal(prog.italicAngle || 0),
    Ascent: doc.newInteger(metrics ? Math.round(metrics.ascender * 1000) : prog.ascender),
    Descent: doc.newInteger(metrics ? Math.round(metrics.descender * 1000) : prog.descender),
    CapHeight: doc.newInteger(prog.capHeight),
    StemV: doc.newInteger(prog.stemV || 70),
  });

  let cidSubtype = "CIDFontType2";
  if (prog.kind === "CFF" || (prog.kind === "SFNT" && prog.sfnt?.isCFF)) {
    cidSubtype = "CIDFontType0";
    const rawCff = prog.kind === "SFNT" ? prog.sfnt.tableBytes("CFF ") || prog.bytes : prog.bytes;
    const cffBytes = gidSet ? subsetCFF(rawCff, gidSet) : rawCff;
    const ff3 = doc.addStream(cffBytes, {
      Subtype: doc.newName(isCidCff ? "CIDFontType0C" : "Type1C"),
    });
    descriptorDict.assign("FontFile3", ff3);
  } else if (prog.kind === "Type1" && prog.bytes) {
    cidSubtype = "CIDFontType0";
    const unpacked = unpackType1FontFile(prog.bytes);
    const ff1 = doc.addStream(unpacked.streamBytes, {
      Length1: doc.newInteger(unpacked.length1),
      Length2: doc.newInteger(unpacked.length2),
      Length3: doc.newInteger(unpacked.length3),
    });
    descriptorDict.assign("FontFile", ff1);
  } else if (prog.bytes) {
    const ttfBytes = gidSet ? subsetTrueType(prog.bytes, gidSet) : prog.bytes;
    const ff2 = doc.addStream(ttfBytes, {
      Length1: doc.newInteger(ttfBytes.length),
    });
    descriptorDict.assign("FontFile2", ff2);
  }

  const descriptorRef = doc.addObject(descriptorDict);

  const cidWidths = new Map();
  const limit = prog.numGlyphs || 0;
  if (gidSet) {
    for (const gid of gidSet) {
      cidWidths.set(cidOf(gid), Math.round(typeface.glyphAdvance(gid, 0) * 1000));
    }
  } else {
    for (let gid = 0; gid < limit; gid++) {
      cidWidths.set(cidOf(gid), Math.round(typeface.glyphAdvance(gid, 0) * 1000));
    }
  }

  const cidFontDict = doc.newDictionary({
    Type: doc.newName("Font"),
    Subtype: doc.newName(cidSubtype),
    BaseFont: doc.newName(fullFontName),
    CIDSystemInfo: doc.newDictionary({
      Registry: doc.newString("Adobe"),
      Ordering: doc.newString("Identity"),
      Supplement: doc.newInteger(0),
    }),
    FontDescriptor: descriptorRef,
    DW: doc.newInteger(1000),
    W: buildCidWidthArray(doc, cidWidths, 1000),
  });

  if (cidSubtype === "CIDFontType2") {
    cidFontDict.assign("CIDToGIDMap", doc.newName("Identity"));
  }
  if (wmode === 1) {
    cidFontDict.assign("DW2", doc.newArray([880, -1000]));
  }

  const cidFontRef = doc.addObject(cidFontDict);
  const toUniRef = doc.addStream(buildToUnicodeCMapBytes(toUniMap, 2));

  const type0Dict = doc.newDictionary({
    Type: doc.newName("Font"),
    Subtype: doc.newName("Type0"),
    BaseFont: doc.newName(fullFontName),
    Encoding: doc.newName(wmode === 1 ? "Identity-V" : "Identity-H"),
    DescendantFonts: doc.newArray([cidFontRef]),
    ToUnicode: toUniRef,
  });

  const type0Ref = doc.addObject(type0Dict);
  if (!gidSet && doc._sessionEmbeddedFonts) {
    doc._sessionEmbeddedFonts.add(type0Ref.objectNumber());
  }
  return type0Ref;
}

export class ContentStreamWriter extends CanvasSink {
  constructor(doc, pageTransform = Affine.unit) {
    super({});
    this.doc = doc;
    this._handlesType3 = true;
    this._invBase = Affine.inverse(pageTransform ?? Affine.unit);
    this._counter = 0;
    this._type0Fonts = new Map();
    this._reusedFonts = new Map();
    this._importer = doc.importer();
    this._stack = [this._createFrame()];
    this.resources = null;
  }

  _createFrame(meta = null) {
    return {
      writer: new ByteWriter(512),
      fonts: this.doc.newDictionary(),
      xobjects: this.doc.newDictionary(),
      extGStates: this.doc.newDictionary(),
      shadings: this.doc.newDictionary(),
      patterns: this.doc.newDictionary(),
      gsCache: new Map(),
      clipStack: 0,
      meta,
    };
  }

  _cur() {
    return this._stack[this._stack.length - 1];
  }

  _nextId(prefix) {
    this._counter++;
    return `${prefix}${this._counter}`;
  }

  _applyExtGState(frame, fillAlpha = 1, strokeAlpha = 1, blendMode = "Normal") {
    const bm = blendMode || "Normal";
    if (Math.abs(fillAlpha - 1) < 1e-6 && Math.abs(strokeAlpha - 1) < 1e-6 && bm === "Normal") {
      return;
    }
    const key = `${formatReal(fillAlpha)}|${formatReal(strokeAlpha)}|${bm}`;
    let gsName = frame.gsCache.get(key);
    if (!gsName) {
      gsName = this._nextId("GS");
      const dict = this.doc.newDictionary({
        Type: this.doc.newName("ExtGState"),
        ca: this.doc.newReal(fillAlpha),
        CA: this.doc.newReal(strokeAlpha),
      });
      if (bm !== "Normal") {
        dict.assign("BM", this.doc.newName(bm));
      }
      frame.extGStates.assign(gsName, dict);
      frame.gsCache.set(key, gsName);
    }
    frame.writer.writeAscii(`/${gsName} gs\n`);
  }

  _writeColor(w, space, components, isStroke) {
    let c = Array.isArray(components) && components.length > 0 ? components : [0];
    if (space && typeof space.toRGB === "function" && space.type !== "Gray" && space.type !== "RGB" && space.type !== "CMYK") {
      c = space.toRGB(c);
    }
    if (space?.type === "Gray" || c.length === 1) {
      w.writeAscii(`${formatReal(c[0])} ${isStroke ? "G" : "g"}\n`);
    } else if (space?.type === "CMYK" || c.length === 4) {
      w.writeAscii(
        `${formatReal(c[0])} ${formatReal(c[1])} ${formatReal(c[2])} ${formatReal(c[3])} ${isStroke ? "K" : "k"}\n`,
      );
    } else {
      w.writeAscii(`${formatReal(c[0])} ${formatReal(c[1] ?? 0)} ${formatReal(c[2] ?? 0)} ${isStroke ? "RG" : "rg"}\n`);
    }
  }

  _writePathOps(w, path, ctm) {
    if (!path) return;
    const m = Affine.compose(ctm ?? Affine.unit, this._invBase);
    path.walk({
      moveTo(x, y) {
        const [px, py] = transformPoint(x, y, m);
        w.writeAscii(`${formatReal(px)} ${formatReal(py)} m\n`);
      },
      lineTo(x, y) {
        const [px, py] = transformPoint(x, y, m);
        w.writeAscii(`${formatReal(px)} ${formatReal(py)} l\n`);
      },
      curveTo(x1, y1, x2, y2, x3, y3) {
        const [p1x, p1y] = transformPoint(x1, y1, m);
        const [p2x, p2y] = transformPoint(x2, y2, m);
        const [p3x, p3y] = transformPoint(x3, y3, m);
        w.writeAscii(
          `${formatReal(p1x)} ${formatReal(p1y)} ${formatReal(p2x)} ${formatReal(p2y)} ${formatReal(p3x)} ${formatReal(p3y)} c\n`,
        );
      },
      closePath() {
        w.writeAscii("h\n");
      },
    });
  }

  _writePenOps(w, pen) {
    if (!pen) return;
    const lw = typeof pen.getLineWidth === "function" ? pen.getLineWidth() : pen.lineWidth;
    if (lw !== undefined) w.writeAscii(`${formatReal(lw)} w\n`);
    const lc = pen.lineCap;
    if (lc !== undefined) w.writeAscii(`${lc | 0} J\n`);
    const lj = pen.lineJoin;
    if (lj !== undefined) w.writeAscii(`${lj | 0} j\n`);
    const ml = typeof pen.getMiterLimit === "function" ? pen.getMiterLimit() : pen.miterLimit;
    if (ml !== undefined) w.writeAscii(`${formatReal(ml)} M\n`);
    const dashes = typeof pen.getDashPattern === "function" ? pen.getDashPattern() : pen.dashes;
    if (Array.isArray(dashes) && dashes.length > 0) {
      const phase = typeof pen.getDashPhase === "function" ? pen.getDashPhase() : pen.dashPhase || 0;
      w.writeAscii(`[${dashes.map(formatReal).join(" ")}] ${formatReal(phase)} d\n`);
    }
  }

  paintShape({ path, evenOdd = false, transform = Affine.unit, space, components, opacity = 1 } = {}) {
    if (!path || path.isEmpty()) return;
    const frame = this._cur();
    const w = frame.writer;
    w.writeAscii("q\n");
    this._applyExtGState(frame, opacity, 1, "Normal");
    this._writeColor(w, space, components, false);
    this._writePathOps(w, path, transform);
    w.writeAscii(evenOdd ? "f*\nQ\n" : "f\nQ\n");
  }

  outlineShape({ path, pen, transform = Affine.unit, space, components, opacity = 1 } = {}) {
    if (!path || path.isEmpty()) return;
    const frame = this._cur();
    const w = frame.writer;
    const m = Affine.compose(transform ?? Affine.unit, this._invBase);
    w.writeAscii("q\n");
    this._applyExtGState(frame, 1, opacity, "Normal");
    this._writeColor(w, space, components, true);
    w.writeAscii(
      `${formatReal(m[0])} ${formatReal(m[1])} ${formatReal(m[2])} ${formatReal(m[3])} ${formatReal(m[4])} ${formatReal(m[5])} cm\n`,
    );
    this._writePenOps(w, pen);
    this._writePathOps(w, path, Affine.unit);
    w.writeAscii("S\nQ\n");
  }

  limitToShape({ path, evenOdd = false, transform = Affine.unit } = {}) {
    const frame = this._cur();
    const w = frame.writer;
    w.writeAscii("q\n");
    frame.clipStack++;
    if (path && !path.isEmpty()) {
      this._writePathOps(w, path, transform);
      w.writeAscii(evenOdd ? "W* n\n" : "W n\n");
    }
  }

  limitToOutline({ path, pen, transform = Affine.unit } = {}) {
    this.limitToShape({ path, evenOdd: false, transform });
    void pen;
  }

  restoreClip() {
    const frame = this._cur();
    if (frame.clipStack > 0) {
      frame.writer.writeAscii("Q\n");
      frame.clipStack--;
    }
  }

  _emitGlyphRun(glyphs, mode, pen, transform = Affine.unit, space = null, components = null, opacity = 1) {
    if (!glyphs || !Array.isArray(glyphs.spans) || glyphs.isEmpty()) return;
    const frame = this._cur();
    const w = frame.writer;
    const totalTransform = Affine.compose(transform ?? Affine.unit, this._invBase);

    for (const span of glyphs.spans) {
      if (!span || !Array.isArray(span.items) || span.items.length === 0) continue;
      const font = span.font;
      if (!font) continue;
      const isType3 = Boolean(font.isType3 && font.pdf?.dict);

      let fontResName;
      let isCidCff = false;
      if (isType3) {
        const dictKey = font.pdf.dict;
        fontResName = this._reusedFonts.get(dictKey);
        if (!fontResName) {
          fontResName = this._nextId("F");
          this._reusedFonts.set(dictKey, fontResName);
        }
        const importedType3 = this._importer.importValue(dictKey);
        frame.fonts.assign(fontResName, importedType3);
      } else {
        const prog = font.program || font._program;
        isCidCff = Boolean(prog?.cff?.isCID);
        const keyObj = prog || font;
        let rec = this._type0Fonts.get(keyObj);
        if (!rec) {
          rec = {
            typeface: font,
            resName: this._nextId("F"),
            placeholder: this.doc.createObject(),
            wmode: span.wmode || 0,
            usedGlyphs: new Map(),
          };
          this._type0Fonts.set(keyObj, rec);
        }
        fontResName = rec.resName;
        frame.fonts.assign(fontResName, rec.placeholder);
        for (let idx = 0; idx < span.items.length; idx++) {
          const it = span.items[idx];
          if (!it || it.gid < 0) continue;
          let uniStr = it.ucs > 0 && it.ucs !== 0xfffd ? String.fromCodePoint(it.ucs) : "";
          while (idx + 1 < span.items.length && span.items[idx + 1] && span.items[idx + 1].gid < 0) {
            idx++;
            const ex = span.items[idx].ucs;
            if (ex > 0 && ex !== 0xfffd) uniStr += String.fromCodePoint(ex);
          }
          if (!rec.usedGlyphs.has(it.gid) || (!rec.usedGlyphs.get(it.gid) && uniStr)) {
            rec.usedGlyphs.set(it.gid, uniStr);
          }
        }
      }

      const isClip = mode >= 4 && mode <= 7;
      if (!isClip) {
        w.writeAscii("q\n");
      }
      if (mode === 0) {
        this._applyExtGState(frame, opacity, 1, "Normal");
        this._writeColor(w, space, components, false);
      } else if (mode === 1) {
        this._applyExtGState(frame, 1, opacity, "Normal");
        this._writeColor(w, space, components, true);
        this._writePenOps(w, pen);
      }

      w.writeAscii(`BT\n/${fontResName} 1 Tf\n${mode} Tr\n`);
      for (const it of span.items) {
        if (!it || it.gid < 0) continue;
        const gMat = [span.trm[0], span.trm[1], span.trm[2], span.trm[3], it.x, it.y];
        const gm = Affine.compose(gMat, totalTransform);
        w.writeAscii(
          `${formatReal(gm[0])} ${formatReal(gm[1])} ${formatReal(gm[2])} ${formatReal(gm[3])} ${formatReal(gm[4])} ${formatReal(gm[5])} Tm\n`,
        );
        if (isType3) {
          const code = (it.code ?? it.gid) & 0xff;
          const hex = code.toString(16).toUpperCase().padStart(2, "0");
          w.writeAscii(`<${hex}> Tj\n`);
        } else {
          const cid = isCidCff ? font.program.cff.cidOfGid(it.gid) : it.gid;
          const hex = (cid & 0xffff).toString(16).toUpperCase().padStart(4, "0");
          w.writeAscii(`<${hex}> Tj\n`);
        }
      }
      w.writeAscii(isClip ? "ET\n" : "ET\nQ\n");
    }
  }

  paintGlyphs({ glyphs, transform = Affine.unit, space, components, opacity = 1 } = {}) {
    this._emitGlyphRun(glyphs, 0, null, transform, space, components, opacity);
  }

  outlineGlyphs({ glyphs, pen, transform = Affine.unit, space, components, opacity = 1 } = {}) {
    this._emitGlyphRun(glyphs, 1, pen, transform, space, components, opacity);
  }

  hiddenGlyphs({ glyphs, transform = Affine.unit } = {}) {
    this._emitGlyphRun(glyphs, 3, null, transform, null, null, 1);
  }

  limitToGlyphs({ glyphs, transform = Affine.unit } = {}) {
    const frame = this._cur();
    frame.writer.writeAscii("q\n");
    frame.clipStack++;
    this._emitGlyphRun(glyphs, 7, null, transform, null, null, 1);
  }

  limitToGlyphOutline({ glyphs, pen, transform = Affine.unit } = {}) {
    const frame = this._cur();
    frame.writer.writeAscii("q\n");
    frame.clipStack++;
    this._emitGlyphRun(glyphs, 5, pen, transform, null, null, 1);
  }

  paintBitmap({ image, transform = Affine.unit, opacity = 1 } = {}) {
    if (!image) return;
    const frame = this._cur();
    const w = frame.writer;
    const xobjRef = imageToXObject(this.doc, image, this._importer);
    const imName = this._nextId("Im");
    frame.xobjects.assign(imName, xobjRef);

    const m = Affine.compose(Affine.compose(IMAGE_FLIP, transform ?? Affine.unit), this._invBase);
    w.writeAscii("q\n");
    this._applyExtGState(frame, opacity, 1, "Normal");
    w.writeAscii(
      `${formatReal(m[0])} ${formatReal(m[1])} ${formatReal(m[2])} ${formatReal(m[3])} ${formatReal(m[4])} ${formatReal(m[5])} cm\n/${imName} Do\nQ\n`,
    );
  }

  paintStencil({ image, transform = Affine.unit, space, components, opacity = 1 } = {}) {
    if (!image) return;
    const frame = this._cur();
    const w = frame.writer;
    const xobjRef = imageToXObject(this.doc, image, this._importer);
    const imName = this._nextId("Im");
    frame.xobjects.assign(imName, xobjRef);

    const m = Affine.compose(Affine.compose(IMAGE_FLIP, transform ?? Affine.unit), this._invBase);
    w.writeAscii("q\n");
    this._applyExtGState(frame, opacity, 1, "Normal");
    this._writeColor(w, space, components, false);
    w.writeAscii(
      `${formatReal(m[0])} ${formatReal(m[1])} ${formatReal(m[2])} ${formatReal(m[3])} ${formatReal(m[4])} ${formatReal(m[5])} cm\n/${imName} Do\nQ\n`,
    );
  }

  limitToStencil({ image, transform = Affine.unit } = {}) {
    if (!image) {
      const frame = this._cur();
      frame.writer.writeAscii("q\n");
      frame.clipStack++;
      return;
    }
    this.openMask({
      bounds: transformRect([0, 0, 1, 1], transform ?? Affine.unit),
      luminosity: false,
      space: null,
      components: null,
    });
    this.paintStencil({ image, transform, space: { type: "Gray" }, components: [0], opacity: 1 });
    this.sealMask();
  }

  paintGradient({ gradient, transform = Affine.unit, opacity = 1 } = {}) {
    const shObj = gradient?.obj ?? gradient;
    if (!shObj) return;
    const frame = this._cur();
    const w = frame.writer;
    const shRef = shObj instanceof PdfValue ? this._importer.importValue(shObj) : this.doc._toPDFObject(shObj);
    const shName = this._nextId("Sh");
    frame.shadings.assign(shName, shRef);
    const m = Affine.compose(transform ?? Affine.unit, this._invBase);
    w.writeAscii("q\n");
    this._applyExtGState(frame, opacity, 1, "Normal");
    w.writeAscii(
      `${formatReal(m[0])} ${formatReal(m[1])} ${formatReal(m[2])} ${formatReal(m[3])} ${formatReal(m[4])} ${formatReal(m[5])} cm\n/${shName} sh\nQ\n`,
    );
  }

  openComposite({ bounds, space, isolated = false, knockout = false, blend = "Normal", opacity = 1 } = {}) {
    const safeBBox =
      bounds && !Bounds.isInfinite(bounds) && Bounds.isOrdered(bounds)
        ? bounds
        : [-10000, -10000, 10000, 10000];
    this._stack.push(
      this._createFrame({
        kind: "group",
        bbox: safeBBox,
        colorSpace: space?.type === "Gray" ? "DeviceGray" : space?.type === "CMYK" ? "DeviceCMYK" : "DeviceRGB",
        isolated,
        knockout,
        blendMode: blend || "Normal",
        alpha: opacity ?? 1,
      }),
    );
  }

  sealComposite() {
    if (this._stack.length <= 1) return;
    const groupFrame = this._stack.pop();
    const parent = this._cur();
    const meta = groupFrame.meta;
    const res = this._buildFrameResources(groupFrame, false);
    const userBBox = transformRect(meta.bbox, this._invBase);

    const formDict = this.doc.newDictionary({
      Type: this.doc.newName("XObject"),
      Subtype: this.doc.newName("Form"),
      BBox: this.doc.newArray(userBBox),
      Resources: res,
      Group: this.doc.newDictionary({
        Type: this.doc.newName("Group"),
        S: this.doc.newName("Transparency"),
        CS: this.doc.newName(meta.colorSpace || "DeviceRGB"),
        I: this.doc.newBoolean(Boolean(meta.isolated)),
        K: this.doc.newBoolean(Boolean(meta.knockout)),
      }),
    });
    const formRef = this.doc.addStream(groupFrame.writer.asUint8Array(), formDict);
    const fmName = this._nextId("Fm");
    parent.xobjects.assign(fmName, formRef);

    parent.writer.writeAscii("q\n");
    this._applyExtGState(parent, meta.alpha ?? 1, meta.alpha ?? 1, meta.blendMode || "Normal");
    parent.writer.writeAscii(`/${fmName} Do\nQ\n`);
  }

  openMask({ bounds, luminosity = false, space = null, components = null } = {}) {
    const safeBBox =
      bounds && !Bounds.isInfinite(bounds) && Bounds.isOrdered(bounds)
        ? bounds
        : [-10000, -10000, 10000, 10000];
    this._stack.push(
      this._createFrame({
        kind: "mask",
        bbox: safeBBox,
        luminosity,
        colorSpace: space?.type === "Gray" ? "DeviceGray" : space?.type === "CMYK" ? "DeviceCMYK" : "DeviceRGB",
        backdrop: Array.isArray(components) ? components : null,
      }),
    );
  }

  sealMask() {
    if (this._stack.length <= 1) return;
    const maskFrame = this._stack.pop();
    const parent = this._cur();
    const meta = maskFrame.meta;
    const res = this._buildFrameResources(maskFrame, false);
    const userBBox = transformRect(meta.bbox, this._invBase);

    const formDict = this.doc.newDictionary({
      Type: this.doc.newName("XObject"),
      Subtype: this.doc.newName("Form"),
      BBox: this.doc.newArray(userBBox),
      Resources: res,
      Group: this.doc.newDictionary({
        Type: this.doc.newName("Group"),
        S: this.doc.newName("Transparency"),
        CS: this.doc.newName(meta.colorSpace || "DeviceRGB"),
      }),
    });
    const formRef = this.doc.addStream(maskFrame.writer.asUint8Array(), formDict);

    const smaskDict = this.doc.newDictionary({
      Type: this.doc.newName("Mask"),
      S: this.doc.newName(meta.luminosity ? "Luminosity" : "Alpha"),
      G: formRef,
    });
    if (Array.isArray(meta.backdrop) && meta.backdrop.length > 0) {
      smaskDict.assign("BC", this.doc.newArray(meta.backdrop));
    }
    const gsName = this._nextId("GS");
    parent.extGStates.assign(
      gsName,
      this.doc.newDictionary({
        Type: this.doc.newName("ExtGState"),
        SMask: smaskDict,
      }),
    );
    parent.writer.writeAscii("q\n");
    parent.clipStack++;
    parent.writer.writeAscii(`/${gsName} gs\n`);
  }

  openPattern({ bounds, cell, stepX, stepY, transform = Affine.unit, patternId = 0 } = {}) {
    void bounds;
    void cell;
    void stepX;
    void stepY;
    void transform;
    void patternId;
    return 0;
  }

  sealPattern() {}

  _buildFrameResources(frame, finalizeFonts) {
    while (frame.clipStack > 0) {
      frame.writer.writeAscii("Q\n");
      frame.clipStack--;
    }

    if (finalizeFonts) {
      for (const rec of this._type0Fonts.values()) {
        const fontRef = writeType0Font(this.doc, rec.typeface, rec.usedGlyphs, rec.wmode);
        rec.placeholder.replaceValue(fontRef.dereference());
        this.doc.deleteObject(fontRef);
      }
    }

    const res = this.doc.newDictionary();
    if (frame.fonts.length > 0) res.assign("Font", frame.fonts);
    if (frame.xobjects.length > 0) res.assign("XObject", frame.xobjects);
    if (frame.extGStates.length > 0) res.assign("ExtGState", frame.extGStates);
    if (frame.shadings.length > 0) res.assign("Shading", frame.shadings);
    if (frame.patterns.length > 0) res.assign("Pattern", frame.patterns);
    return res;
  }

  finish() {
    while (this._stack.length > 1) {
      const top = this._cur().meta;
      if (top?.kind === "group") this.sealComposite();
      else if (top?.kind === "mask") this.sealMask();
      else this._stack.pop();
    }
    const root = this._stack[0];
    this.resources = this._buildFrameResources(root, true);
    return latin1(root.writer.asUint8Array());
  }
}

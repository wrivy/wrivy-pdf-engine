// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { Lexer, T } from "./syntax.mjs";
import { VectorShape, PenStyle, GlyphRun, computePathBounds, expandBoundsForStroke } from "./vector.mjs";
import { ColorModel, NoColorSpace, loadColorSpace, initialColor } from "./colorspace.mjs";
import { resolvePdfFont, createFallbackPdfFont } from "./font/pdffont.mjs";
import { BitmapSource } from "./bitmap.mjs";
import { ShadingDict } from "./canvas-sink.mjs";
import { Affine, Bounds, transformRect } from "./geometry.mjs";
import { resolveRunBidiLevel } from "./unicode.mjs";
import { decodeTextString } from "./util.mjs";

const VALID_BLEND_MODES = new Set([
  "Normal",
  "Multiply",
  "Screen",
  "Overlay",
  "Darken",
  "Lighten",
  "ColorDodge",
  "ColorBurn",
  "HardLight",
  "SoftLight",
  "Difference",
  "Exclusion",
  "Hue",
  "Saturation",
  "Color",
  "Luminosity",
]);

const IMAGE_UNIT_MATRIX = Object.freeze([1, 0, 0, -1, 0, 1]);

const f32 = Math.fround;
const FLUSH_TEXT_OPS = new Set([
  "Q", "cm", "w", "J", "j", "M", "d", "gs", "W", "W*",
  "CS", "cs", "SC", "SCN", "sc", "scn", "G", "g", "RG", "rg", "K", "k",
  "BT", "ET", "Do", "sh", "BMC", "BDC", "EMC",
  "S", "s", "f", "F", "f*", "B", "B*", "b", "b*", "n", "BI",
]);

/**
 * IEEE-754 binary32 affine composition and translation matching C++ PDFium's
 * `CFX_Matrix` (`float`) arithmetic so split text objects retain subpixel parity.
 */
function composeMatrixF32(lhs, rhs) {
  const dot2 = (u0, v0, u1, v1) => f32(f32(u0 * v0) + f32(u1 * v1));
  return [
    dot2(lhs[0], rhs[0], lhs[1], rhs[2]),
    dot2(lhs[0], rhs[1], lhs[1], rhs[3]),
    dot2(lhs[2], rhs[0], lhs[3], rhs[2]),
    dot2(lhs[2], rhs[1], lhs[3], rhs[3]),
    f32(dot2(lhs[4], rhs[0], lhs[5], rhs[2]) + rhs[4]),
    f32(dot2(lhs[4], rhs[1], lhs[5], rhs[3]) + rhs[5]),
  ];
}

export function moveText(m, tx, ty) {
  return [
    m[0],
    m[1],
    m[2],
    m[3],
    f32(m[4] + f32(f32(tx * m[0]) + f32(ty * m[2]))),
    f32(m[5] + f32(f32(tx * m[1]) + f32(ty * m[3]))),
  ];
}
function isPdfVal(v) {
  return Boolean(v && typeof v === "object" && typeof v.dereference === "function" && "t" in v);
}

function deref(doc, val) {
  if (val == null || typeof val !== "object") return val;
  if (isPdfVal(val)) {
    const d = val.dereference();
    if (d.isAbsent()) return undefined;
    if (d.holdsBoolean()) return d.boolValue();
    if (d.holdsNumber()) return d.numberValue();
    return d;
  }
  if (doc) {
    if (typeof doc.deref === "function") return doc.deref(val);
    if (typeof doc.resolve === "function") return doc.resolve(val);
    if (typeof doc.lookup === "function") return doc.lookup(val);
    if (typeof doc.getObject === "function") return doc.getObject(val);
  }
  if (typeof val.resolve === "function") return val.resolve(doc);
  return val;
}

function getRawEntry(doc, obj, key) {
  if (isPdfVal(obj)) {
    const d = obj.dereference();
    if (!d.holdsDictionary()) return undefined;
    const v = d.lookup(key);
    return v.isAbsent() ? undefined : v;
  }
  return getKey(doc, obj, key);
}

function getKey(doc, obj, key) {
  if (isPdfVal(obj)) {
    const d = obj.dereference();
    if (!d.holdsDictionary()) return undefined;
    const v = d.lookup(key);
    return v.isAbsent() ? undefined : deref(doc, v);
  }
  const resolved = deref(doc, obj);
  if (!resolved || typeof resolved !== "object") return undefined;
  const dict = resolved.dict && typeof resolved.dict === "object" ? resolved.dict : resolved;
  let val;
  if (typeof dict.get === "function") {
    val = dict.get(key);
    if (val === undefined) val = dict.get("/" + key);
  } else if (dict.entries instanceof Map) {
    val = dict.entries.get(key);
    if (val === undefined) val = dict.entries.get("/" + key);
  } else {
    val = dict[key];
    if (val === undefined) val = dict["/" + key];
  }
  return deref(doc, val);
}

function iterDictValues(doc, obj) {
  if (isPdfVal(obj)) {
    const d = obj.dereference();
    if (!d.holdsDictionary()) return [];
    const out = [];
    d.eachEntry((v) => out.push(v));
    return out;
  }
  const resolved = deref(doc, obj);
  if (!resolved || typeof resolved !== "object") return [];
  const dict = resolved.dict && typeof resolved.dict === "object" ? resolved.dict : resolved;
  const out = [];
  if (dict instanceof Map || typeof dict.values === "function") {
    for (const v of dict.values()) out.push(deref(doc, v));
    return out;
  }
  if (dict.entries instanceof Map) {
    for (const v of dict.entries.values()) out.push(deref(doc, v));
    return out;
  }
  for (const k of Object.keys(dict)) {
    if (k === "dict" || k === "bytes" || k === "data") continue;
    out.push(deref(doc, dict[k]));
  }
  return out;
}

function nameOf(val) {
  if (val == null) return null;
  if (isPdfVal(val)) return val.holdsName() ? val.nameValue() : null;
  if (typeof val === "string") return val.startsWith("/") ? val.slice(1) : val;
  if (typeof val.name === "string") return val.name;
  return null;
}

function textOf(val) {
  if (val == null) return "";
  if (isPdfVal(val)) return val.stringValue();
  if (val instanceof Uint8Array) return decodeTextString(val);
  return decodeTextString(val);
}

function toArray(doc, val) {
  if (isPdfVal(val)) {
    const r = val.dereference();
    if (!r.holdsList()) return null;
    const out = new Array(r.length);
    for (let i = 0; i < r.length; i++) out[i] = r.lookup(i);
    return out;
  }
  const resolved = deref(doc, val);
  if (Array.isArray(resolved)) return resolved;
  if (resolved && Array.isArray(resolved.items)) return resolved.items;
  if (resolved && Array.isArray(resolved.array)) return resolved.array;
  return null;
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return n < 0 ? 0 : n > 1 ? 1 : f32(n);
}

function isWhitespaceByte(b) {
  return (
    b === 0x00 ||
    b === 0x09 ||
    b === 0x0a ||
    b === 0x0c ||
    b === 0x0d ||
    b === 0x20
  );
}

function isDelimOrWhite(b) {
  return (
    isWhitespaceByte(b) ||
    b === 0x28 ||
    b === 0x29 ||
    b === 0x3c ||
    b === 0x3e ||
    b === 0x5b ||
    b === 0x5d ||
    b === 0x7b ||
    b === 0x7d ||
    b === 0x2f ||
    b === 0x25
  );
}

export function matrixOf(obj, doc = null) {
  const arr = toArray(doc, obj);
  if (!arr || arr.length < 6) {
    return [1, 0, 0, 1, 0, 0];
  }
  const m = [
    Number(deref(doc, arr[0])),
    Number(deref(doc, arr[1])),
    Number(deref(doc, arr[2])),
    Number(deref(doc, arr[3])),
    Number(deref(doc, arr[4])),
    Number(deref(doc, arr[5])),
  ];
  for (let i = 0; i < 6; i++) {
    if (!Number.isFinite(m[i])) return [1, 0, 0, 1, 0, 0];
  }
  return m;
}

export function rectOf(obj, doc = null) {
  const arr = toArray(doc, obj);
  if (!arr || arr.length < 4) {
    return null;
  }
  const x0 = Number(deref(doc, arr[0]));
  const y0 = Number(deref(doc, arr[1]));
  const x1 = Number(deref(doc, arr[2]));
  const y1 = Number(deref(doc, arr[3]));
  if (
    !Number.isFinite(x0) ||
    !Number.isFinite(y0) ||
    !Number.isFinite(x1) ||
    !Number.isFinite(y1)
  ) {
    return null;
  }
  return [
    Math.min(x0, x1),
    Math.min(y0, y1),
    Math.max(x0, x1),
    Math.max(y0, y1),
  ];
}

function singleStreamBytes(streamObj, doc = null) {
  if (!streamObj) return new Uint8Array(0);
  if (typeof streamObj.asUint8Array === "function") return streamObj.asUint8Array();
  if (isPdfVal(streamObj)) {
    return streamObj.hasStream() ? streamObj.decodedBytes().asUint8Array() : new Uint8Array(0);
  }
  const s = deref(doc, streamObj);
  if (!s) return new Uint8Array(0);
  if (typeof s.asUint8Array === "function") return s.asUint8Array();
  if (isPdfVal(s)) {
    return s.hasStream() ? s.decodedBytes().asUint8Array() : new Uint8Array(0);
  }
  if (s instanceof Uint8Array) return s;
  if (ArrayBuffer.isView(s)) {
    return new Uint8Array(s.buffer, s.byteOffset, s.byteLength);
  }
  if (typeof s === "string") {
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  }
  if (typeof s.decode === "function") return singleStreamBytes(s.decode(), doc);
  if (typeof s.getBytes === "function") return singleStreamBytes(s.getBytes(), doc);
  if (s.bytes || s.data || s.content) {
    return singleStreamBytes(s.bytes ?? s.data ?? s.content, doc);
  }
  return new Uint8Array(0);
}

export function readContent(streamObj, doc = null) {
  if (!streamObj) return new Uint8Array(0);
  const resolved = deref(doc, streamObj);
  const arr = toArray(doc, resolved);
  if (!arr) {
    return singleStreamBytes(resolved, doc);
  }
  if (arr.length === 0) return new Uint8Array(0);
  if (arr.length === 1) return singleStreamBytes(arr[0], doc);

  const parts = arr.map((part) => singleStreamBytes(part, doc));
  let total = parts.length - 1; // 0x0A newline separator between streams
  for (let i = 0; i < parts.length; i++) total += parts[i].length;

  const merged = new Uint8Array(total);
  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) merged[pos++] = 0x0a;
    merged.set(parts[i], pos);
    pos += parts[i].length;
  }
  return merged;
}

function checkBlendModeValue(doc, bmVal) {
  const single = nameOf(bmVal);
  if (single) {
    return single !== "Normal" && single !== "Compatible" && VALID_BLEND_MODES.has(single);
  }
  const arr = toArray(doc, bmVal);
  if (arr) {
    for (let i = 0; i < arr.length; i++) {
      const m = nameOf(deref(doc, arr[i]));
      if (m && m !== "Normal" && m !== "Compatible" && VALID_BLEND_MODES.has(m)) {
        return true;
      }
    }
  }
  return false;
}

export function usesBlendModes(doc, resources, visited = new Set()) {
  const res = deref(doc, resources);
  if (!res || typeof res !== "object" || visited.has(res)) {
    return false;
  }
  visited.add(res);

  const extGStates = getKey(doc, res, "ExtGState");
  if (extGStates) {
    for (const gs of iterDictValues(doc, extGStates)) {
      if (!gs || typeof gs !== "object") continue;
      const bm = getKey(doc, gs, "BM");
      if (bm && checkBlendModeValue(doc, bm)) {
        return true;
      }
    }
  }

  const xobjects = getKey(doc, res, "XObject");
  if (xobjects) {
    for (const xobj of iterDictValues(doc, xobjects)) {
      if (!xobj || typeof xobj !== "object" || visited.has(xobj)) continue;
      if (nameOf(getKey(doc, xobj, "Subtype")) === "Form") {
        visited.add(xobj);
        const subRes = getKey(doc, xobj, "Resources");
        if (subRes && usesBlendModes(doc, subRes, visited)) {
          return true;
        }
      }
    }
  }

  const patterns = getKey(doc, res, "Pattern");
  if (patterns) {
    for (const pat of iterDictValues(doc, patterns)) {
      if (!pat || typeof pat !== "object" || visited.has(pat)) continue;
      visited.add(pat);
      const subRes = getKey(doc, pat, "Resources");
      if (subRes && usesBlendModes(doc, subRes, visited)) {
        return true;
      }
    }
  }

  return false;
}

function createGraphicsState(ctm = Affine.unit) {
  return {
    ctm: ctm.slice(),
    fillSpace: ColorModel.gray,
    fillColor: [0],
    fillPattern: null,
    fillAlpha: 1,
    strokeSpace: ColorModel.gray,
    strokeColor: [0],
    strokePattern: null,
    strokeAlpha: 1,
    pen: new PenStyle(),
    renderingIntent: "RelativeColorimetric",
    flatness: 1,
    blendMode: "Normal",
    alphaIsShape: false,
    textKnockout: true,
    font: null,
    fontName: "",
    fontSize: 12,
    charSpace: 0,
    wordSpace: 0,
    horizScale: 1,
    leading: 0,
    textRender: 0,
    textRise: 0,
    clipDepth: 0,
    softMask: null,
  };
}

function cloneGraphicsState(s) {
  return {
    ctm: s.ctm.slice(),
    fillSpace: s.fillSpace,
    fillColor: s.fillColor.slice(),
    fillPattern: s.fillPattern,
    fillAlpha: s.fillAlpha,
    strokeSpace: s.strokeSpace,
    strokeColor: s.strokeColor.slice(),
    strokePattern: s.strokePattern,
    strokeAlpha: s.strokeAlpha,
    pen: s.pen.clone(),
    renderingIntent: s.renderingIntent,
    flatness: s.flatness,
    blendMode: s.blendMode,
    alphaIsShape: s.alphaIsShape,
    textKnockout: s.textKnockout,
    font: s.font,
    fontName: s.fontName,
    fontSize: s.fontSize,
    charSpace: s.charSpace,
    wordSpace: s.wordSpace,
    horizScale: s.horizScale,
    leading: s.leading,
    textRender: s.textRender,
    textRise: s.textRise,
    clipDepth: 0,
    softMask: s.softMask,
  };
}

const NAME_TOKEN = Symbol("PDFName");
function wrapName(str) {
  return {
    [NAME_TOKEN]: true,
    name: str,
    toString() {
      return "/" + str;
    },
  };
}

export class Interpreter {
  constructor(doc, sink, opts = {}) {
    this.doc = doc ?? null;
    this.sink = sink;
    this.opts = opts ?? {};
    this.showAll = !!this.opts.showAll;
    this.observer = this.opts.observer ?? null;

    this.state = createGraphicsState(Affine.unit);
    this.baseCtm = Affine.unit.slice();
    this.gstack = [];
    this.path = new VectorShape();
    this.pathStartOffset = -1;
    this.pendingClip = null;
    this._inType3CharProc = false;
    this.inText = false;
    this.tm = Affine.unit.slice();
    this.tlm = Affine.unit.slice();
    this.textClips = [];
    this.mcStack = [];
    this.suppressed = false;
    this.ignoreColors = false;

    this.opIndex = -1;
    this.opStart = 0;
    this.opEnd = 0;
    this.currentBytes = null;
    this.formDepth = 0;

    this._runActive = false;
    this._runDepth = 0;
    this.pendingText = null;
    this.lastRunMode = 0;
  }

  beginRun(ctm = Affine.unit) {
    const base = ctm ? ctm.slice() : Affine.unit.slice();
    this.state = createGraphicsState(base);
    this.baseCtm = base.slice();
    this.gstack = [];
    this.path = new VectorShape();
    this.pathStartOffset = -1;
    this.pendingClip = null;
    this._inType3CharProc = false;
    this.inText = false;
    this.tm = Affine.unit.slice();
    this.tlm = Affine.unit.slice();
    this.textClips = [];
    this.mcStack = [];
    this.suppressed = false;
    this.ignoreColors = false;
    this._runActive = true;
  }

  endRun() {
    this._emitText();
    if (this.inText) {
      this._flushTextClips();
      this.inText = false;
    }
    while (this.mcStack.length > 0) {
      this._popMarkedContent();
    }
    while (this.state.clipDepth > 0) {
      this.sink?.restoreClip();
      this.state.clipDepth--;
    }
    while (this.gstack.length > 0) {
      this._popGState();
    }
    this._runActive = false;
  }

  _groupIsOn(group) {
    const oc = deref(this.doc, group);
    if (!oc || typeof oc !== "object") return true;
    if (oc.hidden === true || oc.visible === false || getKey(this.doc, oc, "Visible") === false) return false;
    const explicitState = nameOf(getKey(this.doc, oc, "State"));
    if (explicitState === "OFF") return false;
    if (explicitState === "ON") return true;

    const catalog = this.doc?.getCatalog?.() ?? this.doc?.catalog ?? this.doc?.root;
    const cfg = getKey(this.doc, getKey(this.doc, catalog, "OCProperties"), "D");
    if (cfg) {
      const baseOff = nameOf(getKey(this.doc, cfg, "BaseState")) === "OFF";
      // Match indirect object identity (objectNumber + generation) rather than display /Name.
      const objNum = group?.isReference?.() ? group.objectNumber() : (oc._num || 0);
      const genNum = group?.isReference?.()
        ? (typeof group.generationNumber === "function" ? group.generationNumber() : (group.gen || 0))
        : (oc._gen || 0);
      const overrides = toArray(this.doc, getKey(this.doc, cfg, baseOff ? "ON" : "OFF"));
      const listed = !!overrides?.some((entry) => {
        if (objNum > 0 && entry?.isReference?.()) {
          const entryGen = typeof entry.generationNumber === "function"
            ? entry.generationNumber()
            : (entry.gen || 0);
          return entry.objectNumber() === objNum && entryGen === genNum;
        }
        return deref(this.doc, entry) === oc;
      });
      return baseOff ? listed : !listed;
    }

    return true;
  }

  ocHidden(ocObj) {
    if (this.showAll || !ocObj) return false;
    const oc = deref(this.doc, ocObj);
    if (!oc || typeof oc !== "object") return false;
    if (typeof this.doc?.ocHidden === "function") return !!this.doc.ocHidden(oc);
    if (typeof this.doc?.isOCVisible === "function") return !this.doc.isOCVisible(oc);
    if (nameOf(getKey(this.doc, oc, "Type")) !== "OCMD") return !this._groupIsOn(ocObj);
    const ve = toArray(this.doc, getRawEntry(this.doc, oc, "VE"));
    if (ve) return !this._evalVisibilityExpr(ve);
    const value = getRawEntry(this.doc, oc, "OCGs");
    const groups = toArray(this.doc, value) ?? (value ? [value] : []);
    if (!groups.length) return false;
    const states = groups.map((group) => this._groupIsOn(group));
    switch (nameOf(getKey(this.doc, oc, "P"))) {
      case "AllOn": return !states.every(Boolean);
      case "AnyOff": return states.every(Boolean);
      case "AllOff": return states.some(Boolean);
      default: return !states.some(Boolean);
    }
  }

  _evalVisibilityExpr(ve, depth = 0) {
    if (depth > 16 || !ve.length) return true;
    const enabled = (arg) => {
      const nested = toArray(this.doc, arg);
      return nested ? this._evalVisibilityExpr(nested, depth + 1) : this._groupIsOn(arg);
    };
    switch (nameOf(deref(this.doc, ve[0]))) {
      case "Not": return ve.length < 2 || !enabled(ve[1]);
      case "And": return ve.slice(1).every(enabled);
      case "Or": return ve.slice(1).some(enabled);
      default: return true;
    }
  }

  runPageContents(page, ctm = Affine.unit) {
    this.run(page.contents(), page.getObject().inherited("Resources"), ctm);
  }

  run(bytes, resources = null, ctm = Affine.unit) {
    const autoLifecycle = this._runDepth === 0 && !this._runActive;
    if (autoLifecycle) {
      this.beginRun(ctm);
    }

    const saved = {
      opIndex: this.opIndex,
      opStart: this.opStart,
      opEnd: this.opEnd,
      currentBytes: this.currentBytes,
      path: this.path,
      pathStartOffset: this.pathStartOffset,
      pendingClip: this.pendingClip,
      inType3: this._inType3CharProc,
      inText: this.inText,
      tm: this.tm,
      tlm: this.tlm,
      textClips: this.textClips,
      mcStack: this.mcStack,
    };

    const outerRun = this.pendingText,
      outerMode = this.lastRunMode;
    this.pendingText = null;
    const streamBytes = readContent(bytes, this.doc);
    this._runDepth++;
    this.currentBytes = streamBytes;
    this.path = new VectorShape();
    this.pathStartOffset = -1;
    this.pendingClip = null;
    this._inType3CharProc = false;
    this.inText = false;
    this.tm = Affine.unit.slice();
    this.tlm = Affine.unit.slice();
    this.textClips = [];
    this.mcStack = [];

    this.observer?.beginStream?.(streamBytes, resources, this.state.ctm, this);

    try {
      const lexer = new Lexer(streamBytes);
      const operands = [];
      let cmdStart = -1;
      let nextOpIdx = 0;

      while (true) {
        const tok = lexer.next();
        if (tok.type === T.EOF) break;

        if (cmdStart < 0) cmdStart = tok.start;

        if (tok.type === T.OP) {
          const op = tok.value;
          if (op === "BI") {
            this._emitText();
            const inlineInfo = this._parseInlineImage(lexer, resources);
            this.opIndex = nextOpIdx++;
            this.opStart = cmdStart;
            this.opEnd = lexer.pos;
            const biOperands = [inlineInfo.dict, inlineInfo.data];
            const skip = this.observer?.beforeOp?.("BI", biOperands, this) === false;
            if (!skip && !this.suppressed) {
              const img = BitmapSource.fromInline(inlineInfo.dict, inlineInfo.data, resources);
              this._paintImageSource(img, null);
            }
            this.observer?.afterOp?.("BI", biOperands, this);
            operands.length = 0;
            cmdStart = -1;
            continue;
          }

          this.opIndex = nextOpIdx++;
          this.opStart = cmdStart;
          this.opEnd = tok.end;

          const skip = this.observer?.beforeOp?.(op, operands, this) === false;
          if (!skip) {
            this._execOp(op, operands, resources);
          }
          this.observer?.afterOp?.(op, operands, this);

          operands.length = 0;
          cmdStart = -1;
        } else {
          operands.push(this._readValue(lexer, tok));
        }
      }

      this._emitText();
      if (this.inText) {
        this._flushTextClips();
        this.inText = false;
      }
      while (this.mcStack.length > 0) {
        this._popMarkedContent();
      }
    } finally {
      this.observer?.endStream?.(streamBytes, resources, this);
      this._runDepth--;
      this.opIndex = saved.opIndex;
      this.opStart = saved.opStart;
      this.opEnd = saved.opEnd;
      this.currentBytes = saved.currentBytes;
      this.path = saved.path;
      this.pathStartOffset = saved.pathStartOffset;
      this.pendingClip = saved.pendingClip;
      this._inType3CharProc = saved.inType3;
      this.inText = saved.inText;
      this.tm = saved.tm;
      this.tlm = saved.tlm;
      this.textClips = saved.textClips;
      this.mcStack = saved.mcStack;
      this.pendingText = outerRun;
      if (this._runDepth > 0) this.lastRunMode = outerMode;

      if (autoLifecycle) {
        this.endRun();
      }
    }
  }

  runForm(xobj, parentResources = null, ctm = this.state.ctm, opts = {}) {
    const form = deref(this.doc, xobj);
    if (!form) return;

    const oc = getRawEntry(this.doc, form, "OC");
    if (!opts.ignoreOC && oc && this.ocHidden(oc)) {
      return;
    }

    const formName = opts.name ?? null;
    const formMatrix = matrixOf(getKey(this.doc, form, "Matrix"), this.doc);
    const bbox = rectOf(getKey(this.doc, form, "BBox"), this.doc);
    const formResources = getKey(this.doc, form, "Resources") ?? parentResources;
    const group = getKey(this.doc, form, "Group");
    const isTransGroup = group && nameOf(getKey(this.doc, group, "S")) === "Transparency";

    const nextCtm = Affine.compose(formMatrix, ctm);
    const formBounds = bbox ? transformRect(bbox, nextCtm) : Bounds.infinite;

    if (this.formDepth > 32) return;
    const grouped = isTransGroup || opts.isMask;
    const parent = this.state;
    const paint = () => {
      const isolated = !!opts.isMask || (isTransGroup && !!getKey(this.doc, group, "I"));
      const cs = isolated && group && getKey(this.doc, group, "CS");
      if (grouped)
        this.sink?.openComposite({
          bounds: formBounds,
          space: cs && !opts.isMask ? loadColorSpace(this.doc, cs, formResources) : NoColorSpace,
          isolated,
          knockout: !!(group && getKey(this.doc, group, "K")),
          blend: parent.blendMode,
          opacity: parent.fillAlpha,
        });
      const stack = this.gstack,
        base = this.baseCtm;
      this.state = cloneGraphicsState(parent);
      this.gstack = [];
      this.baseCtm = nextCtm;
      this.state.ctm = nextCtm;
      if (grouped)
        Object.assign(this.state, { fillAlpha: 1, strokeAlpha: 1, softMask: null, blendMode: "Normal" });
      this.formDepth++;
      try {
        if (bbox) {
          this.sink?.limitToShape({
            path: new VectorShape().rect(...bbox),
            evenOdd: false,
            transform: nextCtm.slice(),
          });
          this.state.clipDepth++;
        }
        this.observer?.enterForm?.(form, formName, nextCtm, this);
        try {
          this.run(readContent(form, this.doc), formResources, nextCtm);
        } finally {
          this.observer?.leaveForm?.(form, formName, this);
        }
      } finally {
        while (this.gstack.length) this._popGState();
        while (this.state.clipDepth > 0) {
          this.sink?.restoreClip();
          this.state.clipDepth--;
        }
        this.formDepth--;
        this.baseCtm = base;
        this.state = parent;
        this.gstack = stack;
        if (grouped) this.sink?.sealComposite();
      }
    };
    if (grouped && parent.softMask) this._maskScope(formBounds, paint);
    else paint();
  }

  _readValue(lexer, tok) {
    if (tok.type === T.NAME) {
      return wrapName(tok.value);
    }
    if (tok.type === T.ARRAY_START) {
      const arr = [];
      while (true) {
        const sub = lexer.next();
        if (sub.type === T.EOF || sub.type === T.ARRAY_END) break;
        arr.push(this._readValue(lexer, sub));
      }
      return arr;
    }
    if (tok.type === T.DICT_START) {
      const map = new Map();
      while (true) {
        const kTok = lexer.next();
        if (kTok.type === T.EOF || kTok.type === T.DICT_END) break;
        if (kTok.type !== T.NAME) continue;
        const vTok = lexer.next();
        if (vTok.type === T.EOF || vTok.type === T.DICT_END) break;
        map.set(kTok.value, this._readValue(lexer, vTok));
      }
      return map;
    }
    return tok.value;
  }

  _parseInlineImage(lexer, resources) {
    const dict = new Map();
    while (true) {
      const kTok = lexer.next();
      if (kTok.type === T.EOF) break;
      if (kTok.type === T.OP && kTok.value === "ID") break;
      if (kTok.type !== T.NAME) continue;
      const vTok = lexer.next();
      if (vTok.type === T.EOF) break;
      if (vTok.type === T.OP && vTok.value === "ID") break;
      const rawVal = this._readValue(lexer, vTok);
      dict.set(kTok.value, rawVal?.[NAME_TOKEN] ? rawVal.name : rawVal);
    }

    const buf = lexer.bytes;
    let dataStart = lexer.pos;
    // ISO 32000-1 §8.9.7: skip single whitespace byte after ID
    if (dataStart < buf.length && isWhitespaceByte(buf[dataStart])) {
      // Handle CRLF if raw length matches after LF
      dataStart++;
    }

    // Compute uncompressed expected byte size if no Filter is set
    const filterVal = dict.get("Filter") ?? dict.get("F");
    let expectedRawLen = -1;
    if (!filterVal) {
      const w = Number(dict.get("Width") ?? dict.get("W") ?? 0) | 0;
      const h = Number(dict.get("Height") ?? dict.get("H") ?? 0) | 0;
      const im = !!(dict.get("ImageMask") ?? dict.get("IM"));
      const bpc = im ? 1 : (Number(dict.get("BitsPerComponent") ?? dict.get("BPC") ?? 8) | 0);
      let n = 1;
      if (!im) {
        const csEntry = dict.get("ColorSpace") ?? dict.get("CS");
        const cs = csEntry ? loadColorSpace(this.doc, csEntry, resources) : ColorModel.gray;
        n = cs ? cs.getNumberOfComponents() : 1;
      }
      if (w > 0 && h > 0 && bpc > 0 && n > 0) {
        expectedRawLen = Math.ceil((w * n * bpc) / 8) * h;
      }
    }

    const matchEIAt = (pos) => {
      let p = pos;
      while (p < buf.length && isWhitespaceByte(buf[p])) p++;
      if (
        p + 1 < buf.length &&
        buf[p] === 0x45 && // 'E'
        buf[p + 1] === 0x49 && // 'I'
        (p + 2 >= buf.length || isDelimOrWhite(buf[p + 2]))
      ) {
        return p + 2;
      }
      return -1;
    };

    if (expectedRawLen >= 0) {
      const end1 = matchEIAt(dataStart + expectedRawLen);
      if (end1 >= 0) {
        const data = buf.subarray(dataStart, dataStart + expectedRawLen);
        lexer.pos = end1;
        return { dict, data };
      }
      // Check CRLF after ID
      if (
        dataStart > 0 &&
        buf[dataStart - 1] === 0x0d &&
        dataStart < buf.length &&
        buf[dataStart] === 0x0a
      ) {
        const end2 = matchEIAt(dataStart + 1 + expectedRawLen);
        if (end2 >= 0) {
          const data = buf.subarray(dataStart + 1, dataStart + 1 + expectedRawLen);
          lexer.pos = end2;
          return { dict, data };
        }
      }
    }

    // Filtered or variable-length inline stream: scan for <ws>EI<ws|delim|EOF>
    let pos = dataStart;
    while (pos + 2 < buf.length) {
      if (
        isWhitespaceByte(buf[pos]) &&
        buf[pos + 1] === 0x45 &&
        buf[pos + 2] === 0x49 &&
        (pos + 3 >= buf.length || isDelimOrWhite(buf[pos + 3]))
      ) {
        // Check that following bytes look like ASCII PDF content (not random binary)
        let ok = true;
        for (let k = pos + 3; k < Math.min(buf.length, pos + 11); k++) {
          const b = buf[k];
          if (b === 0x28 || b === 0x3c || b === 0x25) break;
          if (b > 0x7e || (b < 0x20 && !isWhitespaceByte(b))) {
            ok = false;
            break;
          }
        }
        if (ok) {
          const data = buf.subarray(dataStart, pos);
          lexer.pos = pos + 3;
          return { dict, data };
        }
      }
      pos++;
    }

    const data = buf.subarray(dataStart);
    lexer.pos = buf.length;
    return { dict, data };
  }

  _pushGState() {
    this.gstack.push(this.state);
    this.state = cloneGraphicsState(this.state);
  }

  _popGState() {
    if (this.gstack.length === 0) return;
    while (this.state.clipDepth > 0) {
      this.sink?.restoreClip();
      this.state.clipDepth--;
    }
    this.state = this.gstack.pop();
  }

  _execOp(op, args, resources) {
    if (FLUSH_TEXT_OPS.has(op)) this._emitText();
    // When suppressed by hidden Optional Content, maintain state & nesting only
    if (this.suppressed) {
      switch (op) {
        case "q":
          this._pushGState();
          return;
        case "Q":
          this._popGState();
          return;
        case "cm":
          if (args.length >= 6) {
            const m = [
              Number(args[0]),
              Number(args[1]),
              Number(args[2]),
              Number(args[3]),
              Number(args[4]),
              Number(args[5]),
            ];
            this.state.ctm = composeMatrixF32(m, this.state.ctm);
          }
          return;
        case "BT":
          this.inText = true;
          this.tm = Affine.unit.slice();
          this.tlm = Affine.unit.slice();
          this.textClips = [];
          return;
        case "ET":
          this.inText = false;
          this.textClips = [];
          return;
        case "BMC":
          this._pushMarkedContent(args[0], null, resources);
          return;
        case "BDC":
          this._pushMarkedContent(args[0], args[1], resources);
          return;
        case "EMC":
          this._popMarkedContent();
          return;
        case "S":
        case "s":
        case "f":
        case "F":
        case "f*":
        case "B":
        case "B*":
        case "b":
        case "b*":
        case "n":
          this.path = new VectorShape();
          this.pathStartOffset = -1;
          this.pendingClip = null;
          return;
        default:
          return;
      }
    }

    switch (op) {
      // --- Graphics State (§8.4) ---
      case "q":
        this._pushGState();
        break;

      case "Q":
        this._popGState();
        break;

      case "cm":
        if (args.length >= 6) {
          const m = [
            Number(args[0]),
            Number(args[1]),
            Number(args[2]),
            Number(args[3]),
            Number(args[4]),
            Number(args[5]),
          ];
          this.state.ctm = composeMatrixF32(m, this.state.ctm);
        }
        break;

      case "w":
        this.state.pen.lineWidth = Number(args[0] ?? 1);
        break;

      case "J":
        this.state.pen.lineCap = Number(args[0] ?? 0) | 0;
        break;

      case "j":
        this.state.pen.lineJoin = Number(args[0] ?? 0) | 0;
        break;

      case "M":
        this.state.pen.miterLimit = Number(args[0] ?? 10);
        break;

      case "d": {
        const dashArr = Array.isArray(args[0]) ? args[0].map(Number) : [];
        const dashPhase = Number(args[1] ?? 0);
        this.state.pen.dashes = dashArr;
        this.state.pen.dashPhase = dashPhase;
        break;
      }

      case "ri":
        this.state.renderingIntent = nameOf(args[0]) ?? "RelativeColorimetric";
        break;

      case "i":
        this.state.flatness = Number(args[0] ?? 1);
        break;

      case "gs":
        this._applyExtGState(nameOf(args[0]), resources);
        break;

      // --- Path Construction (§8.5.2) ---
      case "m":
        if (this.path.isEmpty() && this.pathStartOffset < 0) this.pathStartOffset = this.opStart;
        if (args.length >= 2) this.path.moveTo(args[0], args[1]);
        break;

      case "l":
        if (args.length >= 2) this.path.lineTo(args[0], args[1]);
        break;

      case "c":
        if (args.length >= 6) {
          this.path.curveTo(args[0], args[1], args[2], args[3], args[4], args[5]);
        }
        break;

      case "v":
        if (args.length >= 4) {
          this.path.curveToV(args[0], args[1], args[2], args[3]);
        }
        break;

      case "y":
        if (args.length >= 4) {
          this.path.curveToY(args[0], args[1], args[2], args[3]);
        }
        break;

      case "h":
        this.path.closePath();
        break;

      case "re":
        if (this.path.isEmpty() && this.pathStartOffset < 0) this.pathStartOffset = this.opStart;
        if (args.length >= 4) {
          const x = Number(args[0]);
          const y = Number(args[1]);
          const w = Number(args[2]);
          const h = Number(args[3]);
          this.path.rect(x, y, x + w, y + h);
        }
        break;

      // --- Clipping Path (§8.5.4) ---
      case "W":
        this.pendingClip = "nonzero";
        break;

      case "W*":
        this.pendingClip = "evenodd";
        break;

      // --- Path Painting (§8.5.3) ---
      case "S":
        this._paintPath(false, true, false, resources, op);
        break;

      case "s":
        this.path.closePath();
        this._paintPath(false, true, false, resources, op);
        break;

      case "f":
      case "F":
        this._paintPath(true, false, false, resources, op);
        break;

      case "f*":
        this._paintPath(true, false, true, resources, op);
        break;

      case "B":
        this._paintPath(true, true, false, resources, op);
        break;

      case "B*":
        this._paintPath(true, true, true, resources, op);
        break;

      case "b":
        this.path.closePath();
        this._paintPath(true, true, false, resources, op);
        break;

      case "b*":
        this.path.closePath();
        this._paintPath(true, true, true, resources, op);
        break;

      case "n":
        this._paintPath(false, false, false, resources, op);
        break;

      // --- Color Operators (§8.6.8) ---
      case "CS":
        if (!this.ignoreColors) {
          const cs = loadColorSpace(this.doc, nameOf(args[0]) ?? args[0], resources);
          if (cs) {
            this.state.strokeSpace = cs;
            this.state.strokeColor = initialColor(cs);
            this.state.strokePattern = null;
          }
        }
        break;

      case "cs":
        if (!this.ignoreColors) {
          const cs = loadColorSpace(this.doc, nameOf(args[0]) ?? args[0], resources);
          if (cs) {
            this.state.fillSpace = cs;
            this.state.fillColor = initialColor(cs);
            this.state.fillPattern = null;
          }
        }
        break;

      case "SC":
      case "SCN":
        if (!this.ignoreColors) {
          this._setColor(true, args, resources);
        }
        break;

      case "sc":
      case "scn":
        if (!this.ignoreColors) {
          this._setColor(false, args, resources);
        }
        break;

      case "G":
        if (!this.ignoreColors) {
          this.state.strokeSpace = ColorModel.gray;
          this.state.strokeColor = [clamp01(args[0] ?? 0)];
          this.state.strokePattern = null;
        }
        break;

      case "g":
        if (!this.ignoreColors) {
          this.state.fillSpace = ColorModel.gray;
          this.state.fillColor = [clamp01(args[0] ?? 0)];
          this.state.fillPattern = null;
        }
        break;

      case "RG":
        if (!this.ignoreColors && args.length >= 3) {
          this.state.strokeSpace = ColorModel.rgb;
          this.state.strokeColor = [clamp01(args[0]), clamp01(args[1]), clamp01(args[2])];
          this.state.strokePattern = null;
        }
        break;

      case "rg":
        if (!this.ignoreColors && args.length >= 3) {
          this.state.fillSpace = ColorModel.rgb;
          this.state.fillColor = [clamp01(args[0]), clamp01(args[1]), clamp01(args[2])];
          this.state.fillPattern = null;
        }
        break;

      case "K":
        if (!this.ignoreColors && args.length >= 4) {
          this.state.strokeSpace = ColorModel.cmyk;
          this.state.strokeColor = [clamp01(args[0]), clamp01(args[1]), clamp01(args[2]), clamp01(args[3])];
          this.state.strokePattern = null;
        }
        break;

      case "k":
        if (!this.ignoreColors && args.length >= 4) {
          this.state.fillSpace = ColorModel.cmyk;
          this.state.fillColor = [clamp01(args[0]), clamp01(args[1]), clamp01(args[2]), clamp01(args[3])];
          this.state.fillPattern = null;
        }
        break;

      // --- Text State & Positioning (§9.3, §9.4) ---
      case "BT":
        this.inText = true;
        this.tm = Affine.unit.slice();
        this.tlm = Affine.unit.slice();
        this.textClips = [];
        break;

      case "ET":
        this._flushTextClips();
        this.inText = false;
        break;

      case "Tc":
        this.state.charSpace = Number(args[0] ?? 0);
        break;

      case "Tw":
        this.state.wordSpace = Number(args[0] ?? 0);
        break;

      case "Tz":
        this.state.horizScale = f32(Number(args[0] ?? 100) / 100);
        break;

      case "TL":
        this.state.leading = Number(args[0] ?? 0);
        break;

      case "Tf": {
        const fname = nameOf(args[0]) ?? "";
        const fsize = Number(args[1] ?? 12);
        this.state.fontName = fname;
        this.state.fontSize = fsize;
        const fontDict = resources ? getKey(this.doc, resources, "Font") : null;
        const fontEntry = fontDict && fname ? getRawEntry(this.doc, fontDict, fname) : null;
        this.state.font =
          (fontEntry ? resolvePdfFont(this.doc, fontEntry, resources) : null) ?? this._missingFont();
        break;
      }

      case "Tr":
        this.state.textRender = Number(args[0] ?? 0) | 0;
        break;

      case "Ts":
        this.state.textRise = Number(args[0] ?? 0);
        break;

      case "Td":
        if (args.length >= 2) {
          this.tlm = moveText(this.tlm, Number(args[0]), Number(args[1]));
          this.tm = this.tlm.slice();
        }
        break;

      case "TD":
        if (args.length >= 2) {
          const tx = Number(args[0]);
          const ty = Number(args[1]);
          this.state.leading = -ty;
          this.tlm = moveText(this.tlm, tx, ty);
          this.tm = this.tlm.slice();
        }
        break;

      case "Tm":
        if (args.length >= 6) {
          this.tlm = [
            Number(args[0]),
            Number(args[1]),
            Number(args[2]),
            Number(args[3]),
            Number(args[4]),
            Number(args[5]),
          ];
          this.tm = this.tlm.slice();
        }
        break;

      case "T*":
        this.tlm = moveText(this.tlm, 0, -this.state.leading);
        this.tm = this.tlm.slice();
        break;

      case "Tj":
        if (args.length >= 1) {
          this._showTextRun([args[0]], resources, op);
        }
        break;

      case "TJ":
        if (Array.isArray(args[0])) {
          this._showTextRun(args[0], resources, op);
        }
        break;

      case "'":
        this.tlm = moveText(this.tlm, 0, -this.state.leading);
        this.tm = this.tlm.slice();
        if (args.length >= 1) {
          this._showTextRun([args[0]], resources, op);
        }
        break;

      case '"':
        if (args.length >= 3) {
          this.state.wordSpace = Number(args[0]);
          this.state.charSpace = Number(args[1]);
          this.tlm = moveText(this.tlm, 0, -this.state.leading);
          this.tm = this.tlm.slice();
          this._showTextRun([args[2]], resources, op);
        }
        break;

      // --- Type 3 Glyph Widths (§9.6.5) ---
      case "d0":
        // Colored Type 3 glyph: colors permitted
        break;

      case "d1":
        // Uncolored Type 3 glyph: color operators inside CharProc ignored
        this.ignoreColors = true;
        break;

      // --- XObjects & Shadings (§8.8, §8.7.4.2) ---
      case "Do":
        this._execDo(nameOf(args[0]), resources);
        break;

      case "sh":
        this._execShading(nameOf(args[0]), resources);
        break;

      // --- Marked Content & Compatibility (§14.6, §7.8.2) ---
      case "BMC":
        this._pushMarkedContent(args[0], null, resources);
        break;

      case "BDC":
        this._pushMarkedContent(args[0], args[1], resources);
        break;

      case "EMC":
        this._popMarkedContent();
        break;

      case "MP":
      case "DP":
      case "BX":
      case "EX":
        break;

      default:
        break;
    }
  }

  _setColor(isStroke, args, resources) {
    const cs = isStroke ? this.state.strokeSpace : this.state.fillSpace;
    if (cs.getType() === "Pattern") {
      const lastArg = args[args.length - 1];
      const patName = nameOf(lastArg);
      const patDict = resources ? getKey(this.doc, resources, "Pattern") : null;
      const patObj = patDict && patName ? getRawEntry(this.doc, patDict, patName) : null;
      const compCount = cs.getNumberOfComponents();
      const comps = compCount > 0 ? args.slice(0, compCount).map((x) => Number(x ?? 0)) : [];
      if (isStroke) {
        this.state.strokeColor = comps;
        this.state.strokePattern = patObj ?? null;
      } else {
        this.state.fillColor = comps;
        this.state.fillPattern = patObj ?? null;
      }
      return;
    }

    const n = cs.getNumberOfComponents();
    const comps = new Array(n);
    for (let i = 0; i < n; i++) {
      comps[i] = f32(Number(args[i] ?? 0));
    }
    if (isStroke) {
      this.state.strokeColor = comps;
      this.state.strokePattern = null;
    } else {
      this.state.fillColor = comps;
      this.state.fillPattern = null;
    }
  }

  _applyExtGState(gsName, resources) {
    if (!gsName || !resources) return;
    const extDict = getKey(this.doc, resources, "ExtGState");
    const gs = extDict ? getKey(this.doc, extDict, gsName) : null;
    if (!gs || typeof gs !== "object") return;

    const lw = getKey(this.doc, gs, "LW");
    if (lw !== undefined) this.state.pen.lineWidth = Number(lw);

    const lc = getKey(this.doc, gs, "LC");
    if (lc !== undefined) this.state.pen.lineCap = Number(lc) | 0;

    const lj = getKey(this.doc, gs, "LJ");
    if (lj !== undefined) this.state.pen.lineJoin = Number(lj) | 0;

    const ml = getKey(this.doc, gs, "ML");
    if (ml !== undefined) this.state.pen.miterLimit = Number(ml);

    const dash = toArray(this.doc, getKey(this.doc, gs, "D"));
    if (dash && dash.length >= 2) {
      const pattern = toArray(this.doc, dash[0]) ?? [];
      this.state.pen.dashes = pattern.map((x) => Number(deref(this.doc, x)));
      this.state.pen.dashPhase = Number(deref(this.doc, dash[1]));
    }

    const ri = getKey(this.doc, gs, "RI");
    if (ri !== undefined) {
      this.state.renderingIntent = nameOf(ri) ?? this.state.renderingIntent;
    }

    const fl = getKey(this.doc, gs, "FL");
    if (fl !== undefined) this.state.flatness = Number(fl);

    const fontPair = toArray(this.doc, getKey(this.doc, gs, "Font"));
    if (fontPair && fontPair.length >= 2) {
      this.state.font = resolvePdfFont(this.doc, fontPair[0], resources);
      this.state.fontSize = Number(deref(this.doc, fontPair[1]));
    }

    const caStroke = getKey(this.doc, gs, "CA");
    if (caStroke !== undefined) this.state.strokeAlpha = clamp01(caStroke);

    const caFill = getKey(this.doc, gs, "ca");
    if (caFill !== undefined) this.state.fillAlpha = clamp01(caFill);

    const bm = getKey(this.doc, gs, "BM");
    if (bm !== undefined) {
      const bmSingle = nameOf(bm);
      if (bmSingle) {
        if (bmSingle === "Compatible") this.state.blendMode = "Normal";
        else if (VALID_BLEND_MODES.has(bmSingle)) this.state.blendMode = bmSingle;
      } else {
        const bmArr = toArray(this.doc, bm);
        if (bmArr) {
          this.state.blendMode = "Normal";
          for (let i = 0; i < bmArr.length; i++) {
            const m = nameOf(deref(this.doc, bmArr[i]));
            if (m === "Compatible") {
              this.state.blendMode = "Normal";
              break;
            }
            if (m && VALID_BLEND_MODES.has(m)) {
              this.state.blendMode = m;
              break;
            }
          }
        }
      }
    }

    const ais = getKey(this.doc, gs, "AIS");
    if (ais !== undefined) this.state.alphaIsShape = !!ais;

    const tk = getKey(this.doc, gs, "TK");
    if (tk !== undefined) this.state.textKnockout = !!tk;

    const mask = getKey(this.doc, gs, "SMask");
    if (mask !== undefined) {
      const form = getKey(this.doc, mask, "G");
      this.state.softMask = form
        ? {
            form,
            resources,
            ctm: this.state.ctm.slice(),
            luminosity: nameOf(getKey(this.doc, mask, "S")) === "Luminosity",
            color: (toArray(this.doc, getKey(this.doc, mask, "BC")) ?? []).map((x) => f32(deref(this.doc, x))),
          }
        : null;
    }
  }

  _maskScope(bounds, paint) {
    const current = this.state,
      mask = current.softMask;
    if (!mask) return paint();
    const group = getKey(this.doc, mask.form, "Group"),
      rc = getKey(this.doc, mask.form, "Resources");
    const cs = group && getKey(this.doc, group, "CS");
    const space = cs ? loadColorSpace(this.doc, cs, rc) : mask.luminosity ? ColorModel.gray : NoColorSpace;
    const mb = transformRect(
      transformRect(
        rectOf(getKey(this.doc, mask.form, "BBox")),
        matrixOf(getKey(this.doc, mask.form, "Matrix")),
      ),
      mask.ctm,
    );
    const area = mask.luminosity
      ? bounds
      : [
          Math.max(bounds[0], mb[0]),
          Math.max(bounds[1], mb[1]),
          Math.min(bounds[2], mb[2]),
          Math.min(bounds[3], mb[3]),
        ];
    this.sink?.openMask({
      bounds: area,
      luminosity: mask.luminosity,
      space,
      components: mask.color.length ? mask.color.slice() : Array(space.n).fill(0),
    });
    const saved = this.state;
    this.state = { ...saved, softMask: null, fillAlpha: 1, strokeAlpha: 1, blendMode: "Normal" };
    try {
      this.runForm(mask.form, mask.resources, mask.ctm, { isMask: true, ignoreOC: true });
    } finally {
      this.state = saved;
      this.sink?.sealMask();
    }
    try {
      return paint();
    } finally {
      this.sink?.restoreClip();
    }
  }

  _withObject(bounds, paint) {
    return this._maskScope(bounds, () => {
      const bm = this.state.blendMode;
      if (bm !== "Normal")
        this.sink?.openComposite({
          bounds,
          space: NoColorSpace,
          isolated: false,
          knockout: false,
          blend: bm,
          opacity: 1,
        });
      try {
        return paint();
      } finally {
        if (bm !== "Normal") this.sink?.sealComposite();
      }
    });
  }

  _paintWithPattern(patObj, isStroke, pathClone, evenOdd, targetBounds, parentResources) {
    const pat = deref(this.doc, patObj);
    if (!pat) return;
    if (isStroke) {
      this.sink?.limitToOutline({
        path: pathClone,
        pen: this.state.pen.clone(),
        transform: this.state.ctm.slice(),
      });
    } else {
      this.sink?.limitToShape({
        path: pathClone,
        evenOdd,
        transform: this.state.ctm.slice(),
      });
    }

    try {
      this._patternContent(patObj, isStroke, targetBounds, parentResources);
    } finally {
      this.sink?.restoreClip();
    }
  }

  _patternContent(patObj, isStroke, targetBounds, parentResources) {
    const pat = deref(this.doc, patObj);
    if (!pat) return;
    const patType = Number(getKey(this.doc, pat, "PatternType") ?? 1);
    const patTransform = Affine.compose(matrixOf(getKey(this.doc, pat, "Matrix"), this.doc), this.baseCtm);
    const root = this.patternBudget == null;
    if (root) this.patternBudget = 4096;
    try {
      if (patType === 2) {
        // Shading Pattern
        const shadingObj = getKey(this.doc, pat, "Shading");
        if (shadingObj) {
          const extGs = getKey(this.doc, pat, "ExtGState");
          this._pushGState();
          if (extGs && typeof extGs === "object") {
            const ca = getKey(this.doc, extGs, "ca");
            if (ca !== undefined) this.state.fillAlpha = clamp01(ca);
          }
          const alpha = isStroke ? this.state.strokeAlpha : this.state.fillAlpha;
          this.sink?.paintGradient({
            gradient: new ShadingDict(this.doc, shadingObj),
            transform: patTransform,
            opacity: alpha,
          });
          this._popGState();
        }
        return;
      }

      // Tiling Pattern (PatternType 1)
      const paintType = Number(getKey(this.doc, pat, "PaintType") ?? 1) | 0;
      const bbox = rectOf(getKey(this.doc, pat, "BBox"), this.doc) ?? [0, 0, 1, 1];
      const stepX = Number(getKey(this.doc, pat, "XStep") ?? bbox[2] - bbox[0]) || 1;
      const stepY = Number(getKey(this.doc, pat, "YStep") ?? bbox[3] - bbox[1]) || 1;
      const patResources = getKey(this.doc, pat, "Resources") ?? parentResources;
      const area = transformRect(targetBounds, Affine.inverse(patTransform));
      const limits = (lo, hi, origin, step) =>
        [(lo - origin) / step, (hi - origin) / step].sort((a, b) => a - b);
      const [x0, x1] = limits(area[0], area[2], bbox[0], stepX);
      const [y0, y1] = limits(area[1], area[3], bbox[1], stepY);
      const cell = readContent(pat, this.doc);
      const draw = (m) => {
        if (this.formDepth > 32 || this.patternBudget <= 0) return;
        this.patternBudget--;
        const before = this.state,
          base = this.baseCtm,
          stack = this.gstack,
          lock = this.ignoreColors;
        this.state = cloneGraphicsState(before);
        this.state.ctm = m;
        this.baseCtm = m;
        this.gstack = [];
        this.state.softMask = null;
        if (paintType === 2) {
          const space = (isStroke ? before.strokeSpace : before.fillSpace).base ?? ColorModel.gray;
          const values = (isStroke ? before.strokeColor : before.fillColor).slice();
          Object.assign(this.state, {
            fillSpace: space,
            strokeSpace: space,
            fillColor: values,
            strokeColor: values.slice(),
            fillPattern: null,
            strokePattern: null,
          });
          this.ignoreColors = true;
        }
        this.formDepth++;
        try {
          this.run(cell, patResources, m);
        } finally {
          while (this.gstack.length) this._popGState();
          while (this.state.clipDepth > 0) {
            this.sink?.restoreClip();
            this.state.clipDepth--;
          }
          this.formDepth--;
          this.state = before;
          this.baseCtm = base;
          this.gstack = stack;
          this.ignoreColors = lock;
        }
      };
      if ((x1 - x0 > 1 || y1 - y0 > 1) && !usesBlendModes(this.doc, patResources)) {
        const patternId = patObj?.isReference?.() ? patObj.objectNumber() : 0;
        const cached = this.sink?.openPattern({
          bounds: area,
          cell: bbox,
          stepX,
          stepY,
          transform: patTransform,
          patternId,
        });
        try {
          if (!cached) draw(patTransform);
        } finally {
          this.sink?.sealPattern();
        }
      } else {
        const ix = Math.floor(x0 + 0.001),
          iy = Math.floor(y0 + 0.001);
        const ex = Math.max(ix + (x1 > x0), Math.ceil(x1 - 0.001)),
          ey = Math.max(iy + (y1 > y0), Math.ceil(y1 - 0.001));
        for (let y = iy; y < ey && this.patternBudget > 0; y++)
          for (let x = ix; x < ex && this.patternBudget > 0; x++)
            draw(Affine.compose([1, 0, 0, 1, x * stepX, y * stepY], patTransform));
      }
    } finally {
      if (root) this.patternBudget = null;
    }
  }

  _paintPath(doFill, doStroke, evenOdd, resources, opName = "") {
    const pathClone = this.path.clone();
    const ctm = this.state.ctm.slice();
    const hasPath = !pathClone.isEmpty();

    if (hasPath && (doFill || doStroke)) {
      const bounds = computePathBounds(
        pathClone,
        doStroke ? this.state.pen : null,
        ctm,
      );
      const kind = doFill && doStroke ? "fillStroke" : doFill ? "fill" : "stroke";
      this.observer?.pathPainted?.(kind, pathClone, ctm, bounds, this);
      this.observer?.onPath?.({
        op: opName,
        pathStartOffset: this.pathStartOffset >= 0 ? this.pathStartOffset : this.opStart,
        startOffset: this.opStart,
        endOffset: this.opEnd,
        hadClip: this.pendingClip !== null,
        userBBox: bounds,
      });

      this._withObject(bounds, () => {
        const needFillStrokeGroup =
          doFill &&
          doStroke &&
          this.state.strokeAlpha !== 0 &&
          (this.state.strokeAlpha !== 1 || this.state.blendMode !== "Normal");
        if (needFillStrokeGroup)
          this.sink?.openComposite({
            bounds,
            space: NoColorSpace,
            isolated: false,
            knockout: true,
            blend: "Normal",
            opacity: 1,
          });
        try {
          if (doFill) {
            if (this.state.fillSpace.getType() === "Pattern" && this.state.fillPattern) {
              this._paintWithPattern(this.state.fillPattern, false, pathClone, evenOdd, bounds, resources);
            } else {
              this.sink?.paintShape({
                path: pathClone,
                evenOdd,
                transform: ctm,
                space: this.state.fillSpace,
                components: this.state.fillColor.slice(),
                opacity: this.state.fillAlpha,
              });
            }
          }

          if (doStroke) {
            if (this.state.strokeSpace.getType() === "Pattern" && this.state.strokePattern) {
              this._paintWithPattern(this.state.strokePattern, true, pathClone, false, bounds, resources);
            } else {
              this.sink?.outlineShape({
                path: pathClone,
                pen: this.state.pen.clone(),
                transform: ctm,
                space: this.state.strokeSpace,
                components: this.state.strokeColor.slice(),
                opacity: this.state.strokeAlpha,
              });
            }
          }
        } finally {
          if (needFillStrokeGroup) {
            this.sink?.sealComposite();
          }
        }
      });
    } else if (hasPath) {
      const bounds = computePathBounds(pathClone, null, ctm);
      this.observer?.pathPainted?.(this.pendingClip ? "clip" : "none", pathClone, ctm, bounds, this);
    }

    if (this.pendingClip !== null) {
      this.sink?.limitToShape({
        path: pathClone,
        evenOdd: this.pendingClip === "evenodd",
        transform: ctm,
      });
      this.state.clipDepth++;
      this.pendingClip = null;
    }

    this.path = new VectorShape();
    this.pathStartOffset = -1;
  }

  _missingFont() {
    if (!this.missingFont) {
      this.missingFont = createFallbackPdfFont("Helvetica");
      this.missingFont._name = "";
    }
    return this.missingFont;
  }

  _decodeFontString(font, rawStr) {
    if (font && typeof font.decodeTextBytes === "function") {
      return font.decodeTextBytes(rawStr);
    }
    const bytes =
      rawStr instanceof Uint8Array
        ? rawStr
        : typeof rawStr === "string"
          ? Uint8Array.from(rawStr, (c) => c.charCodeAt(0) & 0xff)
          : new Uint8Array(0);
    const wmode = font?.wmode ?? 0;
    const out = [];
    for (let i = 0; i < bytes.length; i++) {
      const code = bytes[i];
      const ucs =
        font && typeof font.toUnicodeCodePoint === "function"
          ? font.toUnicodeCodePoint(code)
          : code;
      const gid =
        font && typeof font.glyphForCodePoint === "function"
          ? font.glyphForCodePoint(ucs)
          : code;
      const adv =
        font && typeof font.glyphAdvance === "function"
          ? font.glyphAdvance(gid, wmode)
          : 0.55;
      out.push({ code, len: 1, cid: code, gid, ucs, adv });
    }
    return out;
  }

  _showTextRun(elements, resources, opName = "Tj") {
    const font = this.state.font;
    if (!font || this.state.fontSize === -1) return;
    const f32 = Math.fround;
    const wmode = font.wmode ? 1 : 0;
    const fs = this.state.fontSize;
    const hs = this.state.horizScale;
    const rise = this.state.textRise;
    const tc = this.state.charSpace;
    const tw = this.state.wordSpace;
    const ctm = this.state.ctm.slice();

    const requested = this.state.textRender;
    const mode = font.isType3 ? ((requested & 3) === 3 ? 3 : 0) : requested;
    if (this.pendingText && (mode !== this.lastRunMode || (font.isType3 && requested >= 4))) this._emitText();
    if (!this.pendingText) {
      this.pendingText = { glyphs: new GlyphRun(), ctm, bounds: null, resources };
      this.lastRunMode = mode;
    }
    const glyphRun = this.pendingText.glyphs;
    const stateMat = [f32(fs * hs), 0, 0, fs, 0, rise];
    const wantTextEv = Boolean(this.observer?.onText);
    const evItems = wantTextEv ? [] : null;

    for (let e = 0; e < elements.length; e++) {
      const item = elements[e];
      if (typeof item === "number") {
        if (wantTextEv) evItems.push({ kind: "kern", amount: item });
        // ISO 32000-1 §9.4.3: TJ numeric adjustment in thousandths of text space
        const delta = f32(f32(-f32(item) * fs) * f32(0.001));
        this.tm = wmode ? moveText(this.tm, 0, delta) : moveText(this.tm, f32(delta * hs), 0);
        continue;
      }

      if (item == null) continue;
      const rawItemBytes =
        item instanceof Uint8Array
          ? item
          : typeof item === "string"
            ? Uint8Array.from(item, (c) => c.charCodeAt(0) & 0xff)
            : new Uint8Array(0);
      const decoded = this._decodeFontString(font, rawItemBytes);
      if (decoded.length === 0) continue;

      let byteCursor = 0;
      for (let k = 0; k < decoded.length; k++) {
        const g = decoded[k];
        const stepLen = g.len || 1;
        const gBytes = rawItemBytes.subarray(byteCursor, byteCursor + stepLen);
        byteCursor += stepLen;
        this.textDirection = resolveRunBidiLevel(g.ucs, this.textDirection ?? 0);
        const bidi = this.textDirection;
        const advance = f32((wmode ? (g.wy ?? -1000) : g.adv * 1000) * f32(0.001));
        const glyphMat = wmode
          ? [
              fs * hs,
              0,
              0,
              fs,
              -f32(f32((g.vx ?? 500) * Math.abs(fs)) * f32(0.001)),
              f32(rise - f32(f32((g.vy ?? 880) * fs) * f32(0.001))),
            ]
          : stateMat;
        const trmUser = composeMatrixF32(glyphMat, this.tm);

        const box = font.glyphBounds?.(g.gid, wmode) ?? [0, 0, 0, 0];
        const br = transformRect([box[0] - 0.01, box[1] - 0.01, box[2] + 0.01, box[3] + 0.01], trmUser);
        const area = [br[0] - 1, br[1] - 1, br[2] + 1, br[3] + 1],
          before = this.pendingText.bounds;
        this.pendingText.bounds = before
          ? [
              Math.min(area[0], before[0]),
              Math.min(area[1], before[1]),
              Math.max(area[2], before[2]),
              Math.max(area[3], before[3]),
            ]
          : area;

        if (font.isType3 && !this.sink?._handlesType3 && typeof font.getCharProc === "function") {
          const charProc = font.getCharProc(this.doc, g.code);
          if (charProc && requested !== 3 && requested !== 7) {
            const glyphCtm = Affine.compose(
              font.fontMatrix ?? [0.001, 0, 0, 0.001, 0, 0],
              Affine.compose(trmUser, ctm),
            );
            this._pushGState();
            const savedIgnore = this.ignoreColors;
            const savedInT3 = this._inType3CharProc;
            this._inType3CharProc = true;
            this.state.ctm = glyphCtm;
            try {
              this.run(charProc, font.resources ?? resources, glyphCtm);
            } finally {
              this._inType3CharProc = savedInT3;
              this.ignoreColors = savedIgnore;
              this._popGState();
            }
          }
        }

        if (!this._inType3CharProc) {
          glyphRun.showGlyph(font, trmUser, g.gid, g.ucs, wmode, bidi, {
            code: g.code,
            len: stepLen,
            cid: g.cid,
            adv: advance,
          });
          if (Array.isArray(g.ucsExtra)) {
            for (let x = 0; x < g.ucsExtra.length; x++) {
              glyphRun.showGlyph(font, trmUser, -1, g.ucsExtra[x], wmode, bidi, { adv: 0 });
            }
          }
        }

        if (wantTextEv) {
          const gbox =
            font && typeof font.glyphBounds === "function"
              ? font.glyphBounds(g.gid, wmode)
              : [0, -0.2, Math.max(0.25, g.adv || 0.5), 0.85];
          const userBBox = transformRect(gbox, Affine.compose(trmUser, ctm));
          let uniStr = g.ucs > 0 && g.ucs !== 0xfffd ? String.fromCodePoint(g.ucs) : "";
          if (Array.isArray(g.ucsExtra)) {
            for (const cp of g.ucsExtra) uniStr += String.fromCodePoint(cp);
          }
          evItems.push({
            kind: "glyph",
            rawBytes: gBytes,
            gid: g.gid,
            unicode: uniStr,
            advanceEm: g.adv,
            userBBox,
          });
        }

        const extraTw = stepLen === 1 && g.code === 0x20 ? tw : 0;
        if (wmode === 0) {
          const tx = f32(f32(f32(advance * fs) + tc) * hs);
          this.tm = moveText(this.tm, tx, 0);
          if (extraTw) this.tm = moveText(this.tm, f32(extraTw * hs), 0);
        } else {
          const ty = f32(f32(advance * fs) + tc);
          this.tm = moveText(this.tm, 0, ty);
          if (extraTw) this.tm = moveText(this.tm, 0, extraTw);
        }
      }
    }

    if (wantTextEv && evItems.length > 0) {
      this.observer.onText({
        op: opName,
        startOffset: this.opStart,
        endOffset: this.opEnd,
        fontDict: font.pdf?.dict ?? null,
        fontSize: fs,
        charSpace: tc,
        wordSpace: tw,
        items: evItems,
      });
    }
  }
  _emitText() {
    const run = this.pendingText;
    if (!run) return;
    this.pendingText = null;
    const { glyphs: glyphRun, ctm } = run;
    if (glyphRun.isEmpty()) return;
    this.observer?.glyphsShown?.(glyphRun, ctm, this);

    const tr = this.lastRunMode;
    const doFill = tr === 0 || tr === 2 || tr === 4 || tr === 6;
    const doStroke = tr === 1 || tr === 2 || tr === 5 || tr === 6;
    const doHidden = tr === 3;
    const doClip = tr >= 4 && tr <= 7;

    if (doHidden) {
      this.sink?.hiddenGlyphs({
        glyphs: glyphRun,
        transform: ctm,
      });
      return;
    }

    if (doFill || doStroke) {
      const rawBounds = transformRect(run.bounds ?? [0, 0, 0, 0], ctm);
      const bounds = doStroke ? expandBoundsForStroke(rawBounds, this.state.pen, ctm) : rawBounds;
      this._withObject(bounds, () => {
        const knockout =
          doFill &&
          doStroke &&
          this.state.strokeAlpha !== 0 &&
          (this.state.strokeAlpha !== 1 || this.state.blendMode !== "Normal");
        if (knockout)
          this.sink?.openComposite({
            bounds,
            space: NoColorSpace,
            isolated: false,
            knockout: true,
            blend: "Normal",
            opacity: 1,
          });
        try {
          for (const stroke of [false, true]) {
            if (stroke ? !doStroke : !doFill) continue;
            const pattern = stroke ? this.state.strokePattern : this.state.fillPattern;
            const space = stroke ? this.state.strokeSpace : this.state.fillSpace;
            const event = { glyphs: glyphRun, transform: ctm };
            if (stroke) event.pen = this.state.pen.clone();
            if (pattern) {
              this.sink?.[stroke ? "limitToGlyphOutline" : "limitToGlyphs"](event);
              try {
                this._patternContent(pattern, stroke, bounds, run.resources);
              } finally {
                this.sink?.restoreClip();
              }
            } else if (space.getType() !== "Pattern") {
              this.sink?.[stroke ? "outlineGlyphs" : "paintGlyphs"]({
                ...event,
                space,
                components: (stroke ? this.state.strokeColor : this.state.fillColor).slice(),
                opacity: stroke ? this.state.strokeAlpha : this.state.fillAlpha,
              });
            }
          }
        } finally {
          if (knockout) this.sink?.sealComposite();
        }
      });
    }

    if (doClip) {
      this.sink?.stageGlyphClip?.({
        glyphs: glyphRun,
        transform: ctm,
        mode: tr,
      });
      this.textClips.push({
        glyphs: glyphRun,
        pen: tr === 5 ? this.state.pen.clone() : null,
        transform: ctm,
      });
    }
  }

  _flushTextClips() {
    if (this.textClips.length === 0) return;
    const clips = this.textClips;
    this.textClips = [];
    if (this.lastRunMode < 4) return;
    const glyphs = new GlyphRun();
    for (const clip of clips) glyphs.spans.push(...clip.glyphs.spans);
    glyphs._accumulated = true;
    this.sink?.limitToGlyphs({ glyphs, transform: clips[0].transform });
    this.state.clipDepth++;
  }

  _execDo(xobjName, resources) {
    if (!xobjName || !resources) return;
    const xobjDict = getKey(this.doc, resources, "XObject");
    const xobj = xobjDict ? getRawEntry(this.doc, xobjDict, xobjName) : null;
    if (!xobj) return;

    const subtype = nameOf(getKey(this.doc, xobj, "Subtype"));
    if (subtype === "Form") {
      if (this.observer?.onXObject) {
        const fm = matrixOf(getKey(this.doc, xobj, "Matrix"), this.doc);
        const userMatrix = Affine.compose(fm, this.state.ctm);
        const bbox = rectOf(getKey(this.doc, xobj, "BBox"), this.doc);
        const userBBox = bbox ? transformRect(bbox, userMatrix) : Bounds.infinite;
        const cont = this.observer.onXObject({
          name: xobjName,
          subtype: "Form",
          xobjRef: xobj,
          userMatrix,
          userBBox,
          startOffset: this.opStart,
          endOffset: this.opEnd,
        });
        if (cont === false) return;
      }
      this.runForm(xobj, resources, this.state.ctm, { name: xobjName });
      return;
    }
    if (subtype === "Image") {
      const oc = getRawEntry(this.doc, xobj, "OC");
      if (oc && this.ocHidden(oc)) return;
      if (this.observer?.onXObject) {
        const userMatrix = Affine.compose(IMAGE_UNIT_MATRIX, this.state.ctm);
        const userBBox = transformRect([0, 0, 1, 1], userMatrix);
        const cont = this.observer.onXObject({
          name: xobjName,
          subtype: "Image",
          xobjRef: xobj,
          userMatrix,
          userBBox,
          startOffset: this.opStart,
          endOffset: this.opEnd,
        });
        if (cont === false) return;
      }
      const img = new BitmapSource(this.doc, xobj, resources);
      this._paintImageSource(img, xobjName);
    }
  }

  _paintImageSource(image, name = null) {
    const imgTransform = Affine.compose(IMAGE_UNIT_MATRIX, this.state.ctm);
    const bounds = transformRect([0, 0, 1, 1], imgTransform);
    this.observer?.imagePainted?.(image, name, imgTransform, bounds, this);

    this._withObject(bounds, () => {
      const opacity = this.state.fillAlpha;
      if (image.getImageMask()) {
        this.sink?.paintStencil({
          image,
          transform: imgTransform,
          space: this.state.fillSpace,
          components: this.state.fillColor.slice(),
          opacity,
        });
      } else {
        const mask = image.getMask();
        let pushedMask = false;
        if (mask) {
          if (mask.getImageMask()) {
            this.sink?.limitToStencil({ image: mask, transform: imgTransform });
          } else {
            this.sink?.openMask({
              bounds,
              luminosity: true,
              space: ColorModel.gray,
              components: [0],
            });
            this.sink?.paintBitmap({ image: mask, transform: imgTransform, opacity: 1 });
            this.sink?.sealMask();
          }
          pushedMask = true;
        }
        try {
          this.sink?.paintBitmap({ image, transform: imgTransform, opacity });
        } finally {
          if (pushedMask) this.sink?.restoreClip();
        }
      }
    });
  }

  _execShading(shName, resources) {
    if (!shName || !resources) return;
    const shDictMap = getKey(this.doc, resources, "Shading");
    const shObj = shDictMap ? getRawEntry(this.doc, shDictMap, shName) : null;
    if (!shObj) return;

    const gradient = new ShadingDict(this.doc, shObj);
    const ctm = this.state.ctm.slice();
    let bounds = gradient.getBounds(ctm);
    if (!bounds.every(Number.isFinite)) bounds = Bounds.infinite;
    this.observer?.shadingPainted?.(gradient, shName, ctm, bounds, this);
    this._withObject(bounds, () =>
      this.sink?.paintGradient({ gradient, transform: ctm, opacity: this.state.fillAlpha }),
    );
  }

  _pushMarkedContent(tagOperand, propOperand, resources) {
    const tag = nameOf(tagOperand) ?? "";
    let props = null;
    if (propOperand != null) {
      const propName = nameOf(propOperand);
      if (propName && resources) {
        const propDict = getKey(this.doc, resources, "Properties");
        props = propDict ? getRawEntry(this.doc, propDict, propName) : null;
      } else if (typeof propOperand === "object") {
        props = propOperand;
      }
    }

    const frame = {
      tag,
      isLayer: false,
      isMarkedText: false,
      prevSuppressed: this.suppressed,
    };

    if (props) {
      const propType = nameOf(getKey(this.doc, props, "Type"));
      if (tag === "OC" || propType === "OCG" || propType === "OCMD") {
        const rawName = getKey(this.doc, props, "Name");
        const layerName = rawName !== undefined ? textOf(rawName) : (nameOf(propOperand) ?? tag);
        this.sink?.openLayer({ name: layerName });
        frame.isLayer = true;
        if (this.ocHidden(props)) {
          this.suppressed = true;
        }
      }

      const actualText = getKey(this.doc, props, "ActualText");
      if (actualText !== undefined) {
        this.sink?.openMarkedText({
          tag: "ActualText",
          value: textOf(actualText),
        });
        frame.isMarkedText = true;
      }
    }

    this.mcStack.push(frame);
  }

  _popMarkedContent() {
    if (this.mcStack.length === 0) return;
    const frame = this.mcStack.pop();
    this.suppressed = frame.prevSuppressed;
    if (frame.isMarkedText) {
      this.sink?.sealMarkedText();
    }
    if (frame.isLayer) {
      this.sink?.sealLayer();
    }
  }
}

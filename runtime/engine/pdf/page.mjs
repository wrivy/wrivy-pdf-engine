// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { ByteStore } from "./bytes.mjs";
import { PdfValue } from "./values.mjs";
import { Affine, transformRect } from "./geometry.mjs";
import { VectorShape } from "./vector.mjs";
import { ColorModel, loadColorSpace } from "./colorspace.mjs";
import { Interpreter } from "./interpret.mjs";
import { extractPageText } from "./text-extract.mjs";

const DEFAULT_MEDIA_BOX = [0, 0, 612, 792];

function cleanZero(v) {
  return v === 0 ? 0 : v;
}

function cleanMatrix(a, b, c, d, e, f) {
  return [
    cleanZero(a),
    cleanZero(b),
    cleanZero(c),
    cleanZero(d),
    cleanZero(e),
    cleanZero(f),
  ];
}

function cleanRect(r) {
  return [cleanZero(r[0]), cleanZero(r[1]), cleanZero(r[2]), cleanZero(r[3])];
}

function normalizeBoxCoords(coords) {
  if (!coords || coords.length < 4) return null;
  const r0 = Number(coords[0]);
  const r1 = Number(coords[1]);
  const r2 = Number(coords[2]);
  const r3 = Number(coords[3]);
  if (
    !Number.isFinite(r0) ||
    !Number.isFinite(r1) ||
    !Number.isFinite(r2) ||
    !Number.isFinite(r3)
  ) {
    return null;
  }
  return [
    cleanZero(Math.min(r0, r2)),
    cleanZero(Math.min(r1, r3)),
    cleanZero(Math.max(r0, r2)),
    cleanZero(Math.max(r1, r3)),
  ];
}

/**
 * Parse a 4-number PDF rectangle array into normalized `[minX, minY, maxX, maxY]`
 * in IEEE-754 Float64, requiring strictly positive area (`x1 > x0 && y1 > y0`).
 *
 * @param {PdfValue | null | undefined} val
 * @returns {[number, number, number, number] | null}
 */
function parsePositiveBox(val) {
  if (!val || !val.holdsList() || val.length < 4) return null;
  const e0 = val.lookup(0);
  const e1 = val.lookup(1);
  const e2 = val.lookup(2);
  const e3 = val.lookup(3);
  if (
    !e0.holdsNumber() ||
    !e1.holdsNumber() ||
    !e2.holdsNumber() ||
    !e3.holdsNumber()
  ) {
    return null;
  }
  const box = normalizeBoxCoords([
    e0.numberValue(),
    e1.numberValue(),
    e2.numberValue(),
    e3.numberValue(),
  ]);
  if (!box || !(box[2] > box[0] && box[3] > box[1])) {
    return null;
  }
  return box;
}

/**
 * Read a positive-area page box (`MediaBox`, `CropBox`, `BleedBox`, `TrimBox`, `ArtBox`)
 * from `pageDict` or its `/Parent` chain per ISO 32000-1:2008 §7.7.3.3.
 *
 * @param {PdfValue} pageDict
 * @param {string} key
 * @returns {[number, number, number, number] | null}
 */
function readPageBox(pageDict, key) {
  if (!pageDict) return null;
  let cur = pageDict;
  const visited = new Set();
  while (cur && cur.holdsDictionary()) {
    const derefCur = typeof cur.dereference === "function" ? cur.dereference() : cur;
    if (visited.has(derefCur)) break;
    visited.add(derefCur);

    const direct = cur.lookup(key);
    if (!direct.isAbsent()) {
      const parsed = parsePositiveBox(direct);
      if (parsed) return parsed;
    }
    const parent = cur.lookup("Parent");
    if (!parent || parent.isAbsent()) break;
    cur = parent;
  }
  if (typeof pageDict.inherited === "function") {
    return parsePositiveBox(pageDict.inherited(key));
  }
  return null;
}

function intersectPositiveBox(a, b) {
  if (!a || !b) return null;
  const x0 = cleanZero(Math.max(a[0], b[0]));
  const y0 = cleanZero(Math.max(a[1], b[1]));
  const x1 = cleanZero(Math.min(a[2], b[2]));
  const y1 = cleanZero(Math.min(a[3], b[3]));
  if (!(x1 > x0 && y1 > y0)) return null;
  return [x0, y0, x1, y1];
}

/**
 * Normalize any signed `/Rotate` value to `0 | 90 | 180 | 270`.
 *
 * @param {number} deg
 * @returns {number}
 */
function normalizePageRotation(deg) {
  if (!Number.isFinite(deg)) return 0;
  const wrapped = ((deg % 360) + 360) % 360;
  const snapped = (Math.floor((wrapped + 45) / 90) * 90) % 360;
  return snapped === 0 ? 0 : snapped;
}

function samePdfObject(a, b) {
  if (!a || !b) return false;
  const numA = typeof a.objectNumber === "function" ? a.objectNumber() : 0;
  const numB = typeof b.objectNumber === "function" ? b.objectNumber() : 0;
  const genA =
    typeof a.generationNumber === "function" ? a.generationNumber() : a.gen || 0;
  const genB =
    typeof b.generationNumber === "function" ? b.generationNumber() : b.gen || 0;
  if (numA > 0 && numB > 0) {
    return numA === numB && genA === genB;
  }
  const da = typeof a.dereference === "function" ? a.dereference() : a;
  const db = typeof b.dereference === "function" ? b.dereference() : b;
  return Boolean(da && db && da === db && (!da.isAbsent || !da.isAbsent()));
}

function listContainsPdfObject(listVal, target) {
  if (!listVal || !listVal.holdsList()) return false;
  for (let i = 0; i < listVal.length; i++) {
    if (samePdfObject(listVal.lookup(i), target)) return true;
  }
  return false;
}

function isOcgVisible(ocg, defaultConfig) {
  if (!ocg || ocg.isAbsent() || !defaultConfig || !defaultConfig.holdsDictionary()) {
    return true;
  }
  const baseState = defaultConfig.lookup("BaseState").nameValue();
  if (baseState === "OFF") {
    if (listContainsPdfObject(defaultConfig.lookup("OFF"), ocg)) {
      return false;
    }
    return listContainsPdfObject(defaultConfig.lookup("ON"), ocg);
  }
  return !listContainsPdfObject(defaultConfig.lookup("OFF"), ocg);
}

function evaluateVisibilityExpression(ve, defaultConfig, depth) {
  if (depth > 32 || !ve || !ve.holdsList() || ve.length === 0) return true;
  const op = ve.lookup(0).nameValue();
  const evalOperand = (item) =>
    item.holdsList()
      ? evaluateVisibilityExpression(item, defaultConfig, depth + 1)
      : isOcgVisible(item, defaultConfig);

  if (op === "Not") {
    return ve.length >= 2 ? !evalOperand(ve.lookup(1)) : true;
  }
  if (op === "And") {
    for (let i = 1; i < ve.length; i++) {
      if (!evalOperand(ve.lookup(i))) return false;
    }
    return true;
  }
  if (op === "Or") {
    if (ve.length <= 1) return true;
    for (let i = 1; i < ve.length; i++) {
      if (evalOperand(ve.lookup(i))) return true;
    }
    return false;
  }
  return true;
}

function isOptionalContentVisible(oc, defaultConfig, depth = 0) {
  if (depth > 16 || !oc || oc.isAbsent() || !oc.holdsDictionary()) return true;
  const typeName = oc.lookup("Type").nameValue();
  if (
    typeName === "OCMD" ||
    !oc.lookup("VE").isAbsent() ||
    !oc.lookup("OCGs").isAbsent()
  ) {
    const ve = oc.lookup("VE");
    if (ve.holdsList() && ve.length > 0) {
      return evaluateVisibilityExpression(ve, defaultConfig, depth + 1);
    }
    const ocgsEntry = oc.lookup("OCGs");
    const groups = [];
    if (ocgsEntry.holdsList()) {
      for (let i = 0; i < ocgsEntry.length; i++) {
        const g = ocgsEntry.lookup(i);
        if (g.holdsDictionary()) groups.push(g);
      }
    } else if (ocgsEntry.holdsDictionary()) {
      groups.push(ocgsEntry);
    }
    if (groups.length === 0) return true;

    const policy = oc.lookup("P").nameValue() || "AnyOn";
    if (policy === "AllOn") {
      return groups.every((g) => isOcgVisible(g, defaultConfig));
    }
    if (policy === "AnyOff") {
      return groups.some((g) => !isOcgVisible(g, defaultConfig));
    }
    if (policy === "AllOff") {
      return groups.every((g) => !isOcgVisible(g, defaultConfig));
    }
    return groups.some((g) => isOcgVisible(g, defaultConfig));
  }
  return isOcgVisible(oc, defaultConfig);
}

/**
 * Resolve the normal appearance stream (`/AP /N`) of an annotation dictionary,
 * selecting the active `/AS` appearance state when `/N` is a sub-dictionary.
 *
 * @param {PdfValue} annotDict
 * @returns {PdfValue}
 */
export function annotationAppearance(annotDict) {
  if (!annotDict || !annotDict.holdsDictionary()) return PdfValue.Null;
  const ap = annotDict.lookup("AP");
  if (!ap.holdsDictionary()) return PdfValue.Null;
  const normal = ap.lookup("N");
  if (normal.hasStream()) return normal;
  if (normal.holdsDictionary()) {
    const state = annotDict.lookup("AS").nameValue();
    if (state) {
      const match = normal.lookup(state);
      if (match.hasStream()) return match;
      if (state === "Off") return PdfValue.Null;
    }
    let fallback = PdfValue.Null;
    normal.eachEntry((entry) => {
      if (fallback.isAbsent() && entry.hasStream()) {
        fallback = entry;
      }
    });
    return fallback;
  }
  return PdfValue.Null;
}

/**
 * Determine whether an annotation's `/OC` Optional Content Group or Membership
 * Dictionary is hidden under the document catalog's `/OCProperties /D` configuration.
 *
 * @param {any} doc
 * @param {PdfValue} annotDict
 * @returns {boolean}
 */
export function isAnnotationOcHidden(doc, annotDict) {
  if (!annotDict || !annotDict.holdsDictionary() || !doc) return false;
  const oc = annotDict.lookup("OC");
  if (!oc || oc.isAbsent()) return false;
  const catalog =
    typeof doc.getCatalog === "function"
      ? doc.getCatalog()
      : doc.getTrailer?.().lookup("Root");
  if (!catalog || !catalog.holdsDictionary()) return false;
  const ocProps = catalog.lookup("OCProperties");
  if (!ocProps || !ocProps.holdsDictionary()) return false;
  const defaultConfig = ocProps.lookup("D");
  if (!defaultConfig || !defaultConfig.holdsDictionary()) return false;
  return !isOptionalContentVisible(oc, defaultConfig, 0);
}

/**
 * Compute the ISO 32000-1 §12.5.5 appearance placement matrix mapping form space into PDF user `/Rect`.
 *
 * @param {PdfValue} apStream
 * @param {[number, number, number, number]} rect
 * @returns {{ matrix: number[], bbox: [number, number, number, number] }}
 */
export function computeAppearanceMatrix(apStream, rect) {
  const [rx0, ry0, rx1, ry1] = rect;
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;

  const bbox =
    parsePositiveBox(apStream.lookup("BBox")) ?? [0, 0, rw || 1, rh || 1];
  const matArr = apStream.lookup("Matrix");
  const formMatrix =
    matArr.holdsList() && matArr.length >= 6
      ? cleanMatrix(
          matArr.lookup(0).numberValue(),
          matArr.lookup(1).numberValue(),
          matArr.lookup(2).numberValue(),
          matArr.lookup(3).numberValue(),
          matArr.lookup(4).numberValue(),
          matArr.lookup(5).numberValue(),
        )
      : Affine.unit;

  const [tx0, ty0, tx1, ty1] = transformRect(bbox, formMatrix);
  const tw = tx1 - tx0;
  const th = ty1 - ty0;
  const sx = tw > 1e-9 ? rw / tw : 1;
  const sy = th > 1e-9 ? rh / th : 1;

  const rawMatrix = Affine.compose(
    Affine.compose(
      Affine.compose(formMatrix, Affine.shift(-tx0, -ty0)),
      Affine.stretch(sx, sy),
    ),
    Affine.shift(rx0, ry0),
  );
  const matrix = cleanMatrix(
    rawMatrix[0],
    rawMatrix[1],
    rawMatrix[2],
    rawMatrix[3],
    rawMatrix[4],
    rawMatrix[5],
  );

  return { matrix, bbox };
}

/**
 * Paint a single annotation's normal appearance stream into `sink` under `ctm`
 * (skipping Hidden(2), NoView(32), and hidden `/OC` groups).
 *
 * @param {any} doc
 * @param {any} sink
 * @param {PdfValue} annotDict
 * @param {readonly number[]} [ctm=Affine.unit]
 */
export function paintAnnotationAppearance(
  doc,
  sink,
  annotDict,
  ctm = Affine.unit,
) {
  if (!annotDict || !annotDict.holdsDictionary()) return;
  const flagsVal = annotDict.lookup("F");
  const flags = flagsVal.holdsNumber() ? flagsVal.numberValue() | 0 : 0;
  // ISO 32000-1 §12.5.3 Table 165: Bit 2 = Hidden (2), Bit 6 = NoView (32).
  if ((flags & 2) !== 0 || (flags & 32) !== 0) return;
  if (isAnnotationOcHidden(doc, annotDict)) return;

  const rect = parsePositiveBox(annotDict.lookup("Rect"));
  if (!rect) return;

  const apStream = annotationAppearance(annotDict);
  if (!apStream.hasStream()) return;

  const { matrix: placeMatrix, bbox } = computeAppearanceMatrix(apStream, rect);
  const fullCtm = Affine.compose(placeMatrix, ctm);

  const clipPath = new VectorShape().rect(bbox[0], bbox[1], bbox[2], bbox[3]);
  sink?.limitToShape({ path: clipPath, evenOdd: false, transform: fullCtm });
  try {
    const interpreter = new Interpreter(doc, sink);
    const resources = apStream.lookup("Resources");
    interpreter.run(apStream.decodedBytes().asUint8Array(), resources, fullCtm);
  } finally {
    sink?.restoreClip();
  }
}

/**
 * View over a single PDF `/Page` implementing ISO 32000-1:2008 §7.7.3.3 & §14.11.2.1
 * page boundary geometry, coordinate transforms, transparency inspection, and painting.
 */
export class PageView {
  constructor(doc, pageRef, pageIndex = 0) {
    this.doc = doc;
    this._doc = doc;
    this.ref = pageRef;
    this._pageRef = pageRef;
    this.index = pageIndex;
    this.pageIndex = pageIndex;
  }

  getObject() {
    return this._pageRef;
  }

  /** @returns {0 | 90 | 180 | 270 | number} */
  getRotation() {
    const rotVal =
      typeof this._pageRef.inherited === "function"
        ? this._pageRef.inherited("Rotate")
        : this._pageRef.lookup("Rotate");
    if (!rotVal || !rotVal.holdsNumber()) return 0;
    return normalizePageRotation(rotVal.numberValue());
  }

  /** @returns {number} */
  getUserUnit() {
    const uu = this._pageRef.lookup("UserUnit");
    if (uu && uu.holdsNumber()) {
      const val = uu.numberValue();
      if (Number.isFinite(val) && val > 0) return val;
    }
    return 1;
  }

  /**
   * Resolve a page boundary box (`MediaBox`, `CropBox`, `BleedBox`, `TrimBox`, `ArtBox`)
   * in PDF user space per ISO 32000-1:2008 §7.7.3.3 & §14.11.2.1.
   *
   * @param {string} [boxName="CropBox"]
   * @returns {[number, number, number, number]}
   */
  boxRect(boxName = "CropBox") {
    const media =
      readPageBox(this._pageRef, "MediaBox") ?? DEFAULT_MEDIA_BOX.slice();
    if (boxName === "MediaBox") {
      return media;
    }

    const cropRaw = readPageBox(this._pageRef, "CropBox");
    const crop = (cropRaw && intersectPositiveBox(cropRaw, media)) ?? media;
    if (!boxName || boxName === "CropBox") {
      return crop;
    }

    const subRaw = readPageBox(this._pageRef, boxName);
    if (!subRaw) {
      return crop;
    }
    return intersectPositiveBox(subRaw, media) ?? crop;
  }

  _usedBox(boxName = "CropBox") {
    return this.boxRect(boxName);
  }

  setBox(boxName, rect) {
    if (rect === null || rect === undefined) {
      this._pageRef.removeEntry(boxName);
      return;
    }
    const norm = normalizeBoxCoords(rect) ?? [0, 0, 0, 0];
    this._pageRef.assign(boxName, this.doc.newArray(norm));
  }

  /**
   * Compute the affine transform from PDF user space into top-left page space
   * (`[0, 0]` top-left, y-axis pointing down, scaled by `/UserUnit` and rotated by `/Rotate`).
   *
   * @param {string} [boxName="CropBox"]
   * @returns {[number, number, number, number, number, number]}
   */
  getTransform(boxName = "CropBox") {
    const [x0, y0, x1, y1] = this.boxRect(boxName);
    const rot = this.getRotation();
    const u = this.getUserUnit();

    switch (rot) {
      case 90:
        return cleanMatrix(0, u, u, 0, -y0 * u, -x0 * u);
      case 180:
        return cleanMatrix(-u, 0, 0, u, x1 * u, -y0 * u);
      case 270:
        return cleanMatrix(0, -u, -u, 0, y1 * u, x1 * u);
      case 0:
      default:
        return cleanMatrix(u, 0, 0, -u, -x0 * u, y1 * u);
    }
  }

  /**
   * Return `[0, 0, width, height]` in page coordinate space.
   *
   * @param {string} [boxName="CropBox"]
   * @returns {[number, number, number, number]}
   */
  getBounds(boxName = "CropBox") {
    const box = this.boxRect(boxName);
    return cleanRect(transformRect(box, this.getTransform(boxName)));
  }

  contents() {
    const entry = this._pageRef.lookup("Contents");
    if (entry.isAbsent()) return new ByteStore(0);
    if (entry.hasStream()) return entry.decodedBytes();
    if (entry.holdsList()) {
      const store = new ByteStore(512);
      let wrote = false;
      for (let i = 0; i < entry.length; i++) {
        const sub = entry.lookup(i);
        if (!sub.hasStream()) continue;
        if (wrote) store.appendByte(0x0a);
        store.appendBytes(sub.decodedBytes().asUint8Array());
        wrote = true;
      }
      return store;
    }
    return new ByteStore(0);
  }

  hasTransparency() {
    const pageGroup = this._pageRef.lookup("Group");
    if (
      pageGroup.holdsDictionary() &&
      pageGroup.lookup("S").nameValue() === "Transparency"
    ) {
      return true;
    }

    const visited = new Set();
    const checkResources = (res) => {
      const d = res.dereference();
      if (!d.holdsDictionary() || visited.has(d)) return false;
      visited.add(d);

      const extGS = d.lookup("ExtGState");
      if (extGS.holdsDictionary()) {
        let found = false;
        extGS.eachEntry((gs) => {
          if (found || !gs.holdsDictionary()) return;
          if (gs.lookup("ca").holdsNumber() && gs.lookup("ca").numberValue() < 1) {
            found = true;
          }
          if (gs.lookup("CA").holdsNumber() && gs.lookup("CA").numberValue() < 1) {
            found = true;
          }
          const bm = gs.lookup("BM").nameValue();
          if (bm && bm !== "Normal" && bm !== "Compatible") found = true;
          const smask = gs.lookup("SMask");
          if (!smask.isAbsent() && smask.nameValue() !== "None") found = true;
        });
        if (found) return true;
      }

      const xobjs = d.lookup("XObject");
      if (xobjs.holdsDictionary()) {
        let found = false;
        xobjs.eachEntry((xobj) => {
          if (found) return;
          const xd = xobj.dereference();
          if (!xd.holdsDictionary() || visited.has(xd)) return;
          visited.add(xd);
          const sub = xd.lookup("Subtype").nameValue();
          if (sub === "Image") {
            if (!xd.lookup("SMask").isAbsent() || !xd.lookup("Mask").isAbsent()) {
              found = true;
            }
          } else if (sub === "Form") {
            if (xd.lookup("Group").lookup("S").nameValue() === "Transparency") {
              found = true;
            } else if (checkResources(xd.lookup("Resources"))) {
              found = true;
            }
          }
        });
        if (found) return true;
      }
      return false;
    };

    if (checkResources(this._pageRef.inherited("Resources"))) {
      return true;
    }

    const annots = this._pageRef.lookup("Annots");
    if (annots.holdsList()) {
      for (let i = 0; i < annots.length; i++) {
        const annot = annots.lookup(i);
        if (!annot.holdsDictionary()) continue;
        if (annot.lookup("CA").holdsNumber() && annot.lookup("CA").numberValue() < 1) {
          return true;
        }
        const ap = annotationAppearance(annot);
        if (ap.hasStream()) {
          if (ap.lookup("Group").lookup("S").nameValue() === "Transparency") {
            return true;
          }
          if (checkResources(ap.lookup("Resources"))) return true;
        }
      }
    }

    return false;
  }

  paintContent(sink, matrix = Affine.unit) {
    const pageToDev = Affine.compose(this.getTransform("CropBox"), matrix);
    const crop = this.boxRect("CropBox");
    const clip = new VectorShape().rect(crop[0], crop[1], crop[2], crop[3]);
    sink?.limitToShape({ path: clip, evenOdd: false, transform: pageToDev });
    try {
      const interpreter = new Interpreter(this.doc, sink);
      if (typeof interpreter.runPageContents === "function") {
        interpreter.runPageContents(this, pageToDev);
      } else {
        interpreter.run(
          this.contents().asUint8Array(),
          this._pageRef.inherited("Resources"),
          pageToDev,
        );
      }
    } finally {
      sink?.restoreClip();
    }
  }

  paintAnnotations(sink, matrix = Affine.unit) {
    const annots = this._pageRef.lookup("Annots");
    if (!annots.holdsList()) return;
    const pageToDev = Affine.compose(this.getTransform("CropBox"), matrix);
    for (let i = 0; i < annots.length; i++) {
      const annot = annots.lookup(i);
      if (!annot.holdsDictionary()) continue;
      const subtype = annot.lookup("Subtype").nameValue();
      if (subtype === "Widget" || subtype === "Popup" || subtype === "Link") {
        continue;
      }
      paintAnnotationAppearance(this.doc, sink, annot, pageToDev);
    }
  }

  paintFormWidgets(sink, matrix = Affine.unit) {
    const annots = this._pageRef.lookup("Annots");
    if (!annots.holdsList()) return;
    const pageToDev = Affine.compose(this.getTransform("CropBox"), matrix);
    for (let i = 0; i < annots.length; i++) {
      const annot = annots.lookup(i);
      if (!annot.holdsDictionary()) continue;
      if (annot.lookup("Subtype").nameValue() !== "Widget") continue;
      paintAnnotationAppearance(this.doc, sink, annot, pageToDev);
    }
  }

  paintPage(sink, matrix = Affine.unit) {
    const group = this._pageRef.lookup("Group");
    const isTrans =
      group.holdsDictionary() &&
      group.lookup("S").nameValue() === "Transparency";
    const bounds = transformRect(this.getBounds("CropBox"), matrix);
    if (isTrans && sink) {
      const csEntry = group.lookup("CS");
      const space = !csEntry.isAbsent()
        ? loadColorSpace(
            this.doc,
            csEntry,
            this._pageRef.inherited("Resources"),
          ) ?? ColorModel.rgb
        : ColorModel.rgb;
      const isolated = group.lookup("I").holdsBoolean()
        ? group.lookup("I").boolValue()
        : false;
      const knockout = group.lookup("K").holdsBoolean()
        ? group.lookup("K").boolValue()
        : false;
      sink.openComposite({
        bounds,
        space,
        isolated,
        knockout,
        blend: "Normal",
        opacity: 1,
      });
    }
    try {
      this.paintContent(sink, matrix);
      this.paintAnnotations(sink, matrix);
      this.paintFormWidgets(sink, matrix);
    } finally {
      if (isTrans && sink) {
        sink.sealComposite();
      }
    }
  }

  extractText(options = {}) {
    return extractPageText(this, options);
  }
}

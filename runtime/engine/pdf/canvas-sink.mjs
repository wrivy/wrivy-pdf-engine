// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { Affine, Bounds, transformRect } from "./geometry.mjs";

export const PDF_BLEND_MODES = [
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
];

function isPdfVal(v) {
  return Boolean(v && typeof v === "object" && typeof v.dereference === "function" && "t" in v);
}

function derefObj(doc, val) {
  if (val == null || typeof val !== "object") return val;
  if (isPdfVal(val)) {
    const d = val.dereference();
    if (d.isAbsent()) return undefined;
    if (d.holdsNumber()) return d.numberValue();
    if (d.holdsBoolean()) return d.boolValue();
    return d;
  }
  if (typeof val.resolve === "function") return val.resolve(doc);
  return val;
}

function getEntry(doc, obj, key) {
  if (isPdfVal(obj)) {
    const d = obj.dereference();
    if (!d.holdsDictionary()) return undefined;
    const v = d.lookup(key);
    return v.isAbsent() ? undefined : derefObj(doc, v);
  }
  const resolved = derefObj(doc, obj);
  if (!resolved || typeof resolved !== "object") return undefined;
  const target = resolved.dict && typeof resolved.dict === "object" ? resolved.dict : resolved;
  let val;
  if (typeof target.get === "function") {
    val = target.get(key);
    if (val === undefined) val = target.get("/" + key);
  } else if (target.entries instanceof Map) {
    val = target.entries.get(key);
    if (val === undefined) val = target.entries.get("/" + key);
  } else {
    val = target[key];
    if (val === undefined) val = target["/" + key];
  }
  return derefObj(doc, val);
}

function toArray(doc, val) {
  if (isPdfVal(val)) {
    const r = val.dereference();
    if (!r.holdsList()) return null;
    const out = new Array(r.length);
    for (let i = 0; i < r.length; i++) out[i] = r.lookup(i);
    return out;
  }
  const resolved = derefObj(doc, val);
  if (Array.isArray(resolved)) return resolved;
  if (resolved && Array.isArray(resolved.items)) return resolved.items;
  if (resolved && Array.isArray(resolved.array)) return resolved.array;
  return null;
}

export class CanvasSink {
  static BLEND_MODES = PDF_BLEND_MODES;

  constructor(callbacks = {}) {
    this.cb = callbacks ?? {};
    this._closed = false;
  }

  paintShape(event) {
    this.cb.paintShape?.(event);
  }

  outlineShape(event) {
    this.cb.outlineShape?.(event);
  }

  limitToShape(event) {
    this.cb.limitToShape?.(event);
  }

  limitToOutline(event) {
    this.cb.limitToOutline?.(event);
  }

  paintGlyphs(event) {
    this.cb.paintGlyphs?.(event);
  }

  outlineGlyphs(event) {
    this.cb.outlineGlyphs?.(event);
  }

  limitToGlyphs(event) {
    this.cb.limitToGlyphs?.(event);
  }

  limitToGlyphOutline(event) {
    this.cb.limitToGlyphOutline?.(event);
  }

  hiddenGlyphs(event) {
    this.cb.hiddenGlyphs?.(event);
  }

  paintGradient(event) {
    this.cb.paintGradient?.(event);
  }

  paintBitmap(event) {
    this.cb.paintBitmap?.(event);
  }

  paintStencil(event) {
    this.cb.paintStencil?.(event);
  }

  limitToStencil(event) {
    this.cb.limitToStencil?.(event);
  }

  restoreClip() {
    this.cb.restoreClip?.();
  }

  openMask(event) {
    this.cb.openMask?.(event);
  }

  sealMask() {
    this.cb.sealMask?.();
  }

  openComposite(event) {
    this.cb.openComposite?.(event);
  }

  sealComposite() {
    this.cb.sealComposite?.();
  }

  openPattern(event) {
    if (typeof this.cb.openPattern === "function") {
      const res = this.cb.openPattern(event);
      return res ?? 0;
    }
    return 0;
  }

  sealPattern() {
    this.cb.sealPattern?.();
  }

  openLayer(event) {
    this.cb.openLayer?.(event);
  }

  sealLayer() {
    this.cb.sealLayer?.();
  }

  openMarkedText(event) {
    this.cb.openMarkedText?.(event);
  }

  sealMarkedText() {
    this.cb.sealMarkedText?.();
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    this.cb.finished?.();
  }
}

export class ShadingDict {
  constructor(doc, obj) {
    this.doc = doc ?? null;
    this.obj = isPdfVal(obj) ? obj : derefObj(doc, obj);
  }

  get type() {
    const st = getEntry(this.doc, this.obj, "ShadingType");
    return typeof st === "number" ? st | 0 : Number(st) | 0;
  }

  getBounds(ctm = Affine.unit) {
    const raw = toArray(this.doc, getEntry(this.doc, this.obj, "BBox"));
    if (!raw || raw.length < 4) {
      return Bounds.infinite;
    }
    const x0 = Number(derefObj(this.doc, raw[0]));
    const y0 = Number(derefObj(this.doc, raw[1]));
    const x1 = Number(derefObj(this.doc, raw[2]));
    const y1 = Number(derefObj(this.doc, raw[3]));
    if (
      !Number.isFinite(x0) ||
      !Number.isFinite(y0) ||
      !Number.isFinite(x1) ||
      !Number.isFinite(y1)
    ) {
      return Bounds.infinite;
    }
    const normRect = [
      Math.min(x0, x1),
      Math.min(y0, y1),
      Math.max(x0, x1),
      Math.max(y0, y1),
    ];
    return transformRect(normRect, ctm ?? Affine.unit);
  }
}

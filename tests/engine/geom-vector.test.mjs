// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { Affine, Bounds, transformPoint } from "../../runtime/engine/pdf/geometry.mjs";
import {
  maxMatrixScale,
  expandBoundsForStroke,
  computePathBounds,
  VectorShape,
  PenStyle,
  GlyphRun,
} from "../../runtime/engine/pdf/vector.mjs";
import {
  annotationAppearance,
  isAnnotationOcHidden,
  computeAppearanceMatrix,
  paintAnnotationAppearance,
  PageView,
} from "../../runtime/engine/pdf/page.mjs";
import { Interpreter } from "../../runtime/engine/pdf/interpret.mjs";
import { PdfValue } from "../../runtime/engine/pdf/values.mjs";
import { ByteStore } from "../../runtime/engine/pdf/bytes.mjs";

function assertNoNegativeZero(arr, label = "array") {
  for (let i = 0; i < arr.length; i++) {
    assert.equal(
      Object.is(arr[i], -0),
      false,
      `${label}[${i}] must not be -0`,
    );
  }
}

function assertRectClose(actual, expected, eps = 1e-6) {
  assert.equal(actual.length, 4);
  assertNoNegativeZero(actual, "rect");
  for (let i = 0; i < 4; i++) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= eps,
      `rect[${i}]: expected ${expected[i]} (±${eps}), got ${actual[i]}`,
    );
  }
}

/**
 * Minimal mock PdfFile helper for constructing PDF dictionaries,
 * arrays, streams, and indirect `(objNum, gen)` references in unit tests.
 */
class MockPdfDoc {
  constructor() {
    this._objects = new Map();
    this._catalog = this.newDictionary({ Type: this.newName("Catalog") });
  }

  _key(num, gen = 0) {
    return `${num}:${gen}`;
  }

  resolveIndirect(num, gen = 0) {
    return this._objects.get(this._key(num, gen)) ?? PdfValue.Null;
  }

  _resolveRef(ref) {
    return this.resolveIndirect(ref.v, ref.gen);
  }

  registerObject(num, gen, val) {
    this._objects.set(this._key(num, gen), val);
    return new PdfValue("ref", num, this, gen);
  }

  newNull() {
    return PdfValue.Null;
  }

  newBoolean(v) {
    return new PdfValue("bool", Boolean(v), this);
  }

  newInteger(n) {
    return new PdfValue("int", Math.trunc(n), this);
  }

  newReal(n) {
    return new PdfValue("real", Number(n), this);
  }

  newNumber(n) {
    return Number.isInteger(n) ? this.newInteger(n) : this.newReal(n);
  }

  newName(s) {
    return new PdfValue("name", String(s), this);
  }

  newArray(items = []) {
    const arr = items.map((it) =>
      it instanceof PdfValue ? it : typeof it === "number" ? this.newNumber(it) : this.newName(String(it)),
    );
    return new PdfValue("array", arr, this);
  }

  newDictionary(entries = {}) {
    const map = new Map();
    for (const [k, v] of Object.entries(entries)) {
      if (v === undefined) continue;
      map.set(
        k,
        v instanceof PdfValue
          ? v
          : typeof v === "number"
            ? this.newNumber(v)
            : typeof v === "boolean"
              ? this.newBoolean(v)
              : Array.isArray(v)
                ? this.newArray(v)
                : this.newName(String(v)),
      );
    }
    return new PdfValue("dict", map, this);
  }

  newStream(content, dictEntries = {}) {
    const dict = this.newDictionary(dictEntries);
    const bytes =
      typeof content === "string"
        ? new TextEncoder().encode(content)
        : content instanceof Uint8Array
          ? content
          : new Uint8Array(0);
    dict._hasStream = true;
    dict._rawStream = bytes;
    dict.decodedBytes = () => new ByteStore(bytes);
    return dict;
  }

  getCatalog() {
    return this._catalog;
  }
}

function runContentBounds(streamText, pageCtm = [1, 0, 0, -1, 0, 200], resources = null) {
  const painted = [];
  const interp = new Interpreter(null, {
    paintShape(ev) {
      painted.push({ kind: "fill", bounds: ev.path.getBounds(null, ev.transform) });
    },
    outlineShape(ev) {
      painted.push({ kind: "stroke", bounds: ev.path.getBounds(ev.pen, ev.transform) });
    },
    paintGlyphs(ev) {
      painted.push({ kind: "text", bounds: ev.glyphs.getBounds(null, ev.transform) });
    },
    outlineGlyphs(ev) {
      painted.push({ kind: "text", bounds: ev.glyphs.getBounds(ev.pen, ev.transform) });
    },
  });
  if (resources?._fonts) {
    interp._missingFont = () => {
      const f = resources._fonts[interp.state.fontName] ?? Object.values(resources._fonts)[0];
      return {
        font: f,
        encodeByte: (b) => ({ gid: f.glyphForCodePoint(b), ucs: b, advance: f.glyphAdvance(f.glyphForCodePoint(b)) }),
        decodeRun: (bytes) => Array.from(bytes, (b) => {
          const gid = f.glyphForCodePoint(b);
          return { cid: b, gid, ucs: b, advance: f.glyphAdvance(gid) };
        }),
      };
    };
  }
  const raw = typeof streamText === "string" ? new TextEncoder().encode(streamText) : streamText;
  interp.run(raw, resources?._fonts ? null : resources, pageCtm);
  return painted;
}

describe("1. vector.mjs - Exact Stroke Miter, Square-Cap, Tight Straight-Line & GlyphRun Bounds", () => {
  it("exports the vector geometry API and carries its licence header", () => {
    assert.equal(typeof maxMatrixScale, "function");
    assert.equal(typeof expandBoundsForStroke, "function");
    assert.equal(typeof computePathBounds, "function");
    assert.equal(typeof VectorShape, "function");
    assert.equal(typeof PenStyle, "function");
    assert.equal(typeof GlyphRun, "function");

    const vSrc = fs.readFileSync(new URL("../../runtime/engine/pdf/vector.mjs", import.meta.url), "utf8");
    assert.ok(vSrc.startsWith("// Copyright (C) 2026 Wrivy.\n// SPDX-License-Identifier: AGPL-3.0-only"));
  });

  it("handles empty paths and non-stroked control-point envelopes under CTM", () => {
    const empty = new VectorShape();
    assert.deepEqual(computePathBounds(null, null, Affine.unit), [0, 0, 0, 0]);
    assert.deepEqual(computePathBounds(empty, null, Affine.unit), [0, 0, 0, 0]);
    assert.deepEqual(computePathBounds(empty, new PenStyle({ lineWidth: 4 }), Affine.unit), [0, 0, 0, 0]);

    const ctm = [1, 0, 0, -1, 0, 200];
    const curve = new VectorShape().moveTo(10, 10).curveTo(100, 200, 200, 200, 30, 30);
    assert.deepEqual(computePathBounds(curve, null, ctm), [10, 0, 200, 190]);
    assertNoNegativeZero(computePathBounds(curve, null, ctm));
  });

  it("matches all 4 selection-layers.test.mjs stroke expectations identically (API + Interpreter)", () => {
    const pageCtm = [1, 0, 0, -1, 0, 200];

    // Case 1: "1 w 20 20 m 100 20 l S" -> [19.5, 179.5, 100.5, 180.5]
    const p1 = new VectorShape().moveTo(20, 20).lineTo(100, 20);
    const s1 = new PenStyle({ lineWidth: 1, lineCap: 0, lineJoin: 0, miterLimit: 10 });
    assert.deepEqual(computePathBounds(p1, s1, pageCtm), [19.5, 179.5, 100.5, 180.5]);
    assert.deepEqual(runContentBounds("1 w 20 20 m 100 20 l S", pageCtm)[0].bounds, [
      19.5, 179.5, 100.5, 180.5,
    ]);

    // Case 2: "2 w 2 0 0 3 0 0 cm 10 10 20 20 re S" -> [17, 107, 63, 173]
    const p2 = new VectorShape().rect(10, 10, 30, 30);
    const s2 = new PenStyle({ lineWidth: 2, lineCap: 0, lineJoin: 0, miterLimit: 10 });
    const ctm2 = Affine.compose([2, 0, 0, 3, 0, 0], pageCtm);
    assert.deepEqual(ctm2, [2, 0, 0, -3, 0, 200]);
    assert.deepEqual(computePathBounds(p2, s2, ctm2), [17, 107, 63, 173]);
    assert.deepEqual(
      runContentBounds("2 w 2 0 0 3 0 0 cm 10 10 20 20 re S", pageCtm)[0].bounds,
      [17, 107, 63, 173],
    );

    // Case 3: "1 w 10 10 m 100 200 200 200 30 30 c S" -> [9.5, -0.5, 200.5, 190.5]
    const p3 = new VectorShape().moveTo(10, 10).curveTo(100, 200, 200, 200, 30, 30);
    assert.deepEqual(computePathBounds(p3, s1, pageCtm), [9.5, -0.5, 200.5, 190.5]);
    assert.deepEqual(
      runContentBounds("1 w 10 10 m 100 200 200 200 30 30 c S", pageCtm)[0].bounds,
      [9.5, -0.5, 200.5, 190.5],
    );

    // Case 4: "1 w 10 10 m S" (degenerate single moveTo) -> [9.5, 189.5, 10.5, 190.5]
    const p4 = new VectorShape().moveTo(10, 10);
    assert.deepEqual(computePathBounds(p4, s1, pageCtm), [9.5, 189.5, 10.5, 190.5]);
    assert.deepEqual(
      runContentBounds("1 w 10 10 m S", pageCtm)[0].bounds,
      [9.5, 189.5, 10.5, 190.5],
    );
  });

  it("miter spike: encloses exact outer miter apex on acute joins and bevels when miterLimit is exceeded", () => {
    // 10 w 0 j 10 M 50 40 m 150 55 l 50 70 l S
    // d1 = (100, 15), len = hypot(100, 15), sin(alpha/2) = 15 / hypot(100, 15) = 0.14834045...
    // ratio = hypot(100, 15) / 15 = 6.7419986 <= 10 (NOT beveled!)
    // Exact apex x = 150 + 5 * hypot(100, 15) / 15 = 183.7099930789627
    const expectedApexX = 150 + (5 * Math.hypot(100, 15)) / 15;
    const spikePath = new VectorShape().moveTo(50, 40).lineTo(150, 55).lineTo(50, 70);
    const miterPen = new PenStyle({ lineWidth: 10, lineCap: 0, lineJoin: 0, miterLimit: 10 });

    const boundsUnit = computePathBounds(spikePath, miterPen, Affine.unit);
    assertRectClose(boundsUnit, [45, 35, expectedApexX, 75], 1e-9);
    assert.ok(boundsUnit[2] > 183.7, `expected x1 > 183.7, got ${boundsUnit[2]}`);

    // End-to-end via PDF content stream under top-down page CTM [1, 0, 0, -1, 0, 200]
    const streamBounds = runContentBounds(
      "10 w 0 j 10 M 50 40 m 150 55 l 50 70 l S",
      [1, 0, 0, -1, 0, 200],
    )[0].bounds;
    assertRectClose(streamBounds, [45, 125, expectedApexX, 165], 1e-9);

    // When miterLimit = 6 (< 6.742), ISO 32000-1 §8.4.3.4 converts join to bevel -> x1 stays 155
    const beveledPen = new PenStyle({ lineWidth: 10, lineCap: 0, lineJoin: 0, miterLimit: 6 });
    const beveledBounds = computePathBounds(spikePath, beveledPen, Affine.unit);
    assert.deepEqual(beveledBounds, [45, 35, 155, 75]);

    // Round join (j = 1) and bevel join (j = 2) also stay within half-width envelope [45, 35, 155, 75]
    const roundJoinPen = new PenStyle({ lineWidth: 10, lineCap: 0, lineJoin: 1, miterLimit: 10 });
    assert.deepEqual(computePathBounds(spikePath, roundJoinPen, Affine.unit), [45, 35, 155, 75]);

    // Closed diamond (45° segments meeting at 90° corners): miter apex extends by 5 * sqrt(2) = 7.071...
    const diamond = new VectorShape()
      .moveTo(100, 50)
      .lineTo(150, 100)
      .lineTo(100, 150)
      .lineTo(50, 100)
      .closePath();
    const dExt = 5 * Math.SQRT2;
    assertRectClose(
      computePathBounds(diamond, miterPen, Affine.unit),
      [50 - dExt, 50 - dExt, 150 + dExt, 150 + dExt],
      1e-9,
    );

    // Cubic Bézier cusp join & 180° fold-back stability
    const curveSpike = new VectorShape()
      .moveTo(50, 40)
      .curveTo(80, 44.5, 120, 50.5, 150, 55)
      .curveTo(120, 59.5, 80, 65.5, 50, 70);
    const curveSpikeBounds = computePathBounds(curveSpike, miterPen, Affine.unit);
    assertRectClose(curveSpikeBounds, [45, 35, expectedApexX, 75], 1e-6);

    const foldBack = new VectorShape().moveTo(0, 0).lineTo(100, 0).lineTo(0, 0);
    assert.deepEqual(computePathBounds(foldBack, miterPen, Affine.unit), [-5, -5, 105, 5]);
  });

  it("projecting square cap: extends open subpath endpoints by half-width along tangent + normal", () => {
    // 45° diagonal from (50, 50) to (100, 100) with 10 w 2 J (cap = 2 "square")
    const diag = new VectorShape().moveTo(50, 50).lineTo(100, 100);
    const sqPen = new PenStyle({ lineWidth: 10, lineCap: 2, lineJoin: 0, miterLimit: 10 });
    const buttPen = new PenStyle({ lineWidth: 10, lineCap: 0, lineJoin: 0, miterLimit: 10 });

    const ext = 5 * Math.SQRT2; // 7.0710678118654755
    const sqBounds = computePathBounds(diag, sqPen, Affine.unit);
    assertRectClose(sqBounds, [50 - ext, 50 - ext, 100 + ext, 100 + ext], 1e-9);
    assert.ok(sqBounds[2] > 107, `expected x1 > 107, got ${sqBounds[2]}`);

    // Butt cap (default 0 J) does NOT project past half-width pad -> [45, 45, 105, 105]
    assert.deepEqual(computePathBounds(diag, buttPen, Affine.unit), [45, 45, 105, 105]);

    // End-to-end via Interpreter with page flip [1, 0, 0, -1, 0, 200]
    const flipBounds = runContentBounds(
      "10 w 2 J 50 50 m 100 100 l S",
      [1, 0, 0, -1, 0, 200],
    )[0].bounds;
    assertRectClose(flipBounds, [50 - ext, 100 - ext, 100 + ext, 150 + ext], 1e-9);

    // Closed subpath ignores square caps (uses joins instead per ISO 32000-1 §8.4.3.3)
    const closedBox = new VectorShape().rect(20, 20, 80, 60);
    assert.deepEqual(computePathBounds(closedBox, sqPen, Affine.unit), [15, 15, 85, 65]);
  });

  it("GlyphRun.getBounds: preserves 0.01 em selection hit-target tolerance [99.8, 99.8, 100.2, 100.2] and painted glyph boxes", () => {
    const pageCtm = [1, 0, 0, -1, 0, 200];

    // Unpainted whitespace glyph at (100, 100) with 20 Tf under [1, 0, 0, -1, 0, 200]
    const spaceFont = {
      glyphForCodePoint: () => 3,
      glyphAdvance: () => 0.25,
      glyphBox: () => [0, 0, 0, 0],
    };
    const spaceRun = new GlyphRun();
    spaceRun.showGlyph(spaceFont, [20, 0, 0, 20, 100, 100], 3, 0x20, 0, 0, { adv: 0.25 });
    assertRectClose(spaceRun.getBounds(null, pageCtm), [99.8, 99.8, 100.2, 100.2], 1e-12);

    // Also via Interpreter executing "BT /F1 20 Tf 100 100 Td ( ) Tj ET"
    const resWithSpaceFont = { _fonts: { F1: spaceFont } };
    const textPainted = runContentBounds(
      "BT /F1 20 Tf 100 100 Td ( ) Tj ET",
      pageCtm,
      resWithSpaceFont,
    );
    assert.equal(textPainted.length, 1);
    assertRectClose(textPainted[0].bounds, [99.8, 99.8, 100.2, 100.2], 1e-12);

    // Painted glyph + trailing space applies 0.01 em hit-target pad uniformly (matching selection-layers.test.mjs)
    const mixedFont = {
      glyphForCodePoint: (u) => (u === 0x20 ? 3 : 36),
      glyphAdvance: (gid) => (gid === 3 ? 0.25 : 0.6),
      glyphBox: (gid) => (gid === 3 ? [0, 0, 0, 0] : [0.05, 0, 0.55, 0.7]),
    };
    const mixedRun = new GlyphRun();
    const afterM = mixedRun.showString(mixedFont, [20, 0, 0, 20, 100, 100], "A ");
    assert.deepEqual(afterM, [20, 0, 0, 20, 117, 100]);
    // "A" em box [0.04, -0.01, 0.56, 0.71] * 20 at (100,100) union space [111.8, 99.8, 112.2, 100.2] -> [100.8, 85.8, 112.2, 100.2]
    assertRectClose(mixedRun.getBounds(null, pageCtm), [100.8, 85.8, 112.2, 100.2], 1e-12);

    // Empty GlyphRun returns Bounds.empty
    assert.deepEqual(new GlyphRun().getBounds(null, pageCtm), Bounds.empty);
  });
});

describe("2. page.mjs - ISO 32000-1 Page Box, Float64 Precision, Rotation & OC Visibility", () => {
  it("carries its licence header", () => {
    const pSrc = fs.readFileSync(new URL("../../runtime/engine/pdf/page.mjs", import.meta.url), "utf8");
    assert.ok(pSrc.startsWith("// Copyright (C) 2026 Wrivy.\n// SPDX-License-Identifier: AGPL-3.0-only"));
  });

  it("degenerate [0 0 0 0] or zero-area MediaBox falls back cleanly to US Letter [0, 0, 612, 792]", () => {
    const doc = new MockPdfDoc();

    const pZero = new PageView(
      doc,
      doc.newDictionary({ Type: "Page", MediaBox: [0, 0, 0, 0] }),
      0,
    );
    assert.deepEqual(pZero.boxRect("MediaBox"), [0, 0, 612, 792]);
    assert.deepEqual(pZero.boxRect("CropBox"), [0, 0, 612, 792]);
    assert.deepEqual(pZero.getBounds(), [0, 0, 612, 792]);

    const pLine = new PageView(
      doc,
      doc.newDictionary({ Type: "Page", MediaBox: [10, 20, 10, 500] }),
      0,
    );
    assert.deepEqual(pLine.boxRect("MediaBox"), [0, 0, 612, 792]);

    const pMissing = new PageView(doc, doc.newDictionary({ Type: "Page" }), 0);
    assert.deepEqual(pMissing.boxRect("MediaBox"), [0, 0, 612, 792]);
  });

  it("ISO A4 [0, 0, 595.276, 841.89] preserves exact IEEE-754 Float64 width & height", () => {
    const doc = new MockPdfDoc();
    const a4Page = new PageView(
      doc,
      doc.newDictionary({ Type: "Page", MediaBox: [0, 0, 595.276, 841.89] }),
      0,
    );

    const media = a4Page.boxRect("MediaBox");
    const crop = a4Page.boxRect("CropBox");
    const bounds = a4Page.getBounds();

    assert.deepEqual(media, [0, 0, 595.276, 841.89]);
    assert.deepEqual(crop, [0, 0, 595.276, 841.89]);
    assert.deepEqual(bounds, [0, 0, 595.276, 841.89]);

    const size = { width: bounds[2] - bounds[0], height: bounds[3] - bounds[1] };
    assert.equal(size.width, 595.276);
    assert.equal(size.height, 841.89);
    assert.notEqual(size.width, Math.fround(595.276));
    assert.notEqual(size.height, Math.fround(841.89));
  });

  it("normalizes signed/out-of-range /Rotate (-90, 450, -180, 0) without any -0 matrix elements", () => {
    const doc = new MockPdfDoc();

    // -90 -> 270
    const pNeg90 = new PageView(
      doc,
      doc.newDictionary({ Type: "Page", MediaBox: [0, 0, 612, 792], Rotate: -90 }),
      0,
    );
    assert.equal(pNeg90.getRotation(), 270);
    const m270 = pNeg90.getTransform();
    assertNoNegativeZero(m270, "m270");
    assert.equal(Object.is(m270[0], 0), true);
    assert.equal(Object.is(m270[3], 0), true);
    assert.deepEqual(m270, [0, -1, -1, 0, 792, 612]);
    assert.deepEqual(pNeg90.getBounds(), [0, 0, 792, 612]);
    // Top-left of rotated -90 page in user space is (612, 792) -> maps to (0, 0)
    assert.deepEqual(transformPoint(612, 792, m270), [0, 0]);

    // 450 -> 90
    const p450 = new PageView(
      doc,
      doc.newDictionary({ Type: "Page", MediaBox: [0, 0, 612, 792], Rotate: 450 }),
      0,
    );
    assert.equal(p450.getRotation(), 90);
    const m90 = p450.getTransform();
    assertNoNegativeZero(m90, "m90");
    assert.equal(Object.is(m90[0], 0), true);
    assert.equal(Object.is(m90[3], 0), true);
    assert.deepEqual(m90, [0, 1, 1, 0, 0, 0]);
    assert.deepEqual(p450.getBounds(), [0, 0, 792, 612]);

    // -180 -> 180 (checks m[1] and m[2] and -y0 * u are +0, never -0!)
    const pNeg180 = new PageView(
      doc,
      doc.newDictionary({ Type: "Page", MediaBox: [0, 0, 612, 792], Rotate: -180 }),
      0,
    );
    assert.equal(pNeg180.getRotation(), 180);
    const m180 = pNeg180.getTransform();
    assertNoNegativeZero(m180, "m180");
    assert.equal(Object.is(m180[1], 0), true);
    assert.equal(Object.is(m180[2], 0), true);
    assert.equal(Object.is(m180[5], 0), true);
    assert.deepEqual(m180, [-1, 0, 0, 1, 612, 0]);
    assert.deepEqual(pNeg180.getBounds(), [0, 0, 612, 792]);

    // 0° rotation (checks -x0 * u is +0, never -0!)
    const p0 = new PageView(
      doc,
      doc.newDictionary({ Type: "Page", MediaBox: [0, 0, 612, 792], Rotate: 360 }),
      0,
    );
    assert.equal(p0.getRotation(), 0);
    const m0 = p0.getTransform();
    assertNoNegativeZero(m0, "m0");
    assert.equal(Object.is(m0[1], 0), true);
    assert.equal(Object.is(m0[2], 0), true);
    assert.equal(Object.is(m0[4], 0), true);
    assert.deepEqual(m0, [1, 0, 0, -1, 0, 792]);
  });

  it("handles CropBox / TrimBox / BleedBox / ArtBox inheritance, intersection, and disjoint fallbacks", () => {
    const doc = new MockPdfDoc();
    const pagesRoot = doc.newDictionary({
      Type: "Pages",
      MediaBox: [0, 0, 600, 800],
      Rotate: -90,
    });
    const rootRef = doc.registerObject(1, 0, pagesRoot);

    // Valid CropBox inside inherited MediaBox; TrimBox absent -> falls back to CropBox;
    // BleedBox partially outside MediaBox -> clipped to MediaBox;
    // ArtBox completely disjoint from MediaBox -> falls back to CropBox!
    const childDict = doc.newDictionary({
      Type: "Page",
      Parent: rootRef,
      CropBox: [50, 60, 550, 740],
      BleedBox: [-20, -20, 580, 820],
      ArtBox: [700, 900, 900, 1100],
    });
    const page = new PageView(doc, childDict, 0);

    assert.deepEqual(page.boxRect("MediaBox"), [0, 0, 600, 800]);
    assert.deepEqual(page.boxRect("CropBox"), [50, 60, 550, 740]);
    assert.deepEqual(page.boxRect("TrimBox"), [50, 60, 550, 740]);
    assert.deepEqual(page.boxRect("BleedBox"), [0, 0, 580, 800]);
    assert.deepEqual(page.boxRect("ArtBox"), [50, 60, 550, 740]);
    assert.equal(page.getRotation(), 270);

    // Disjoint CropBox AND disjoint TrimBox -> both fall back cleanly to MediaBox!
    const disjointPage = new PageView(
      doc,
      doc.newDictionary({
        Type: "Page",
        MediaBox: [0, 0, 612, 792],
        CropBox: [612, 0, 900, 792], // zero-width intersection at x = 612
        TrimBox: [800, 800, 1000, 1000],
      }),
      0,
    );
    assert.deepEqual(disjointPage.boxRect("CropBox"), [0, 0, 612, 792]);
    assert.deepEqual(disjointPage.boxRect("TrimBox"), [0, 0, 612, 792]);

    // Reversed coordinates [612, 792, 0, 0] normalize cleanly
    const reversedPage = new PageView(
      doc,
      doc.newDictionary({ Type: "Page", MediaBox: [612, 792, 0, 0] }),
      0,
    );
    assert.deepEqual(reversedPage.boxRect("MediaBox"), [0, 0, 612, 792]);
  });

  it("evaluates isAnnotationOcHidden with indirect (objNum, gen) identity, /BaseState /OFF + /ON, and /OCMD", () => {
    const doc = new MockPdfDoc();
    const ocgOffRef = doc.registerObject(
      10,
      0,
      doc.newDictionary({ Type: "OCG", Name: "Watermark" }),
    );
    const ocgOnRef = doc.registerObject(
      11,
      0,
      doc.newDictionary({ Type: "OCG", Name: "VisibleLayer" }),
    );
    const ocgDiffGenRef = doc.registerObject(
      10,
      1,
      doc.newDictionary({ Type: "OCG", Name: "WatermarkNewGen" }),
    );

    // 1. Default BaseState (/ON): /OFF [10 0 R] hides 10 0 R, keeps 11 0 R and 10 1 R visible
    doc.getCatalog().assign(
      "OCProperties",
      doc.newDictionary({
        OCGs: doc.newArray([ocgOffRef, ocgOnRef]),
        D: doc.newDictionary({
          OFF: doc.newArray([new PdfValue("ref", 10, doc, 0)]),
        }),
      }),
    );

    const annotHidden = doc.newDictionary({
      Subtype: "Stamp",
      Rect: [10, 10, 50, 50],
      OC: new PdfValue("ref", 10, doc, 0),
    });
    const annotVisible = doc.newDictionary({
      Subtype: "Stamp",
      Rect: [10, 10, 50, 50],
      OC: ocgOnRef,
    });
    const annotDiffGen = doc.newDictionary({
      Subtype: "Stamp",
      Rect: [10, 10, 50, 50],
      OC: ocgDiffGenRef,
    });

    assert.equal(isAnnotationOcHidden(doc, annotHidden), true);
    assert.equal(isAnnotationOcHidden(doc, annotVisible), false);
    assert.equal(isAnnotationOcHidden(doc, annotDiffGen), false);

    // 2. /BaseState /OFF + /ON [11 0 R]: only 11 0 R is visible; unlisted 12 0 R is hidden!
    const ocgUnlistedRef = doc.registerObject(
      12,
      0,
      doc.newDictionary({ Type: "OCG", Name: "Unlisted" }),
    );
    doc.getCatalog().assign(
      "OCProperties",
      doc.newDictionary({
        OCGs: doc.newArray([ocgOffRef, ocgOnRef, ocgUnlistedRef]),
        D: doc.newDictionary({
          BaseState: "OFF",
          ON: doc.newArray([new PdfValue("ref", 11, doc, 0)]),
        }),
      }),
    );

    const annotUnlisted = doc.newDictionary({
      Subtype: "Stamp",
      Rect: [10, 10, 50, 50],
      OC: ocgUnlistedRef,
    });
    assert.equal(isAnnotationOcHidden(doc, annotVisible), false);
    assert.equal(isAnnotationOcHidden(doc, annotUnlisted), true);

    // 3. /OCMD membership dictionary with /P /AllOn and /VE [/Not 11 0 R]
    const ocmdAllOn = doc.newDictionary({
      Type: "OCMD",
      OCGs: doc.newArray([ocgOnRef, ocgUnlistedRef]),
      P: "AllOn",
    });
    const annotOcmdAllOn = doc.newDictionary({
      Subtype: "Stamp",
      Rect: [10, 10, 50, 50],
      OC: ocmdAllOn,
    });
    assert.equal(isAnnotationOcHidden(doc, annotOcmdAllOn), true);

    const ocmdVeNot = doc.newDictionary({
      Type: "OCMD",
      VE: doc.newArray([doc.newName("Not"), ocgUnlistedRef]),
    });
    const annotOcmdVeNot = doc.newDictionary({
      Subtype: "Stamp",
      Rect: [10, 10, 50, 50],
      OC: ocmdVeNot,
    });
    assert.equal(isAnnotationOcHidden(doc, annotOcmdVeNot), false);

    // 4. End-to-end PageView.paintPage paints visible content & visible annotations while skipping OC-hidden ones
    const apVisible = doc.newStream("1 w 0 0 m 10 10 l S", {
      Type: "XObject",
      Subtype: "Form",
      BBox: [0, 0, 10, 10],
    });
    const apHidden = doc.newStream("1 w 0 0 m 10 10 l S", {
      Type: "XObject",
      Subtype: "Form",
      BBox: [0, 0, 10, 10],
    });
    annotVisible.assign("AP", doc.newDictionary({ N: apVisible }));
    annotUnlisted.assign("AP", doc.newDictionary({ N: apHidden }));

    const pageStream = doc.newStream("1 w 20 20 m 100 20 l S");
    const pageDict = doc.newDictionary({
      Type: "Page",
      MediaBox: [0, 0, 200, 200],
      Contents: pageStream,
      Annots: doc.newArray([annotVisible, annotUnlisted]),
    });
    const pv = new PageView(doc, pageDict, 0);

    const strokes = [];
    const sink = {
      limitToShape() {},
      restoreClip() {},
      openComposite() {},
      sealComposite() {},
      outlineShape(ev) {
        strokes.push(ev.path.getBounds(ev.pen, ev.transform));
      },
      paintShape() {},
      paintGlyphs() {},
    };
    pv.paintPage(sink, Affine.unit);
    // 1 stroke from page content + 1 stroke from annotVisible (annotUnlisted was skipped!)
    assert.equal(strokes.length, 2);
    assert.deepEqual(strokes[0], [19.5, 179.5, 100.5, 180.5]);
  });
});

describe("3. Extended API & Anisotropic / Hairline / Appearance Edge Cases", () => {
  it("supports anisotropic CTM miter spikes, 0 w hairlines, round-cap dots, and PenStyle/GlyphRun cloning", () => {
    // Anisotropic CTM [2, 0, 0, -3, 0, 200] on the miter spike case: user apex (183.71, 55) -> (367.42, 35)
    const spike = new VectorShape().moveTo(50, 40).lineTo(150, 55).lineTo(50, 70);
    const miterPen = new PenStyle({ lineWidth: 10, lineCap: "butt", lineJoin: "miter", miterLimit: 10 });
    const aniso = [2, 0, 0, -3, 0, 200];
    const anisoBounds = computePathBounds(spike, miterPen, aniso);
    const expectedApexX = 2 * (150 + (5 * Math.hypot(100, 15)) / 15);
    assert.ok(anisoBounds[2] >= expectedApexX - 1e-9);

    // 0 w hairline minimum 0.5-unit pad
    const line = new VectorShape().moveTo(20, 30).lineTo(80, 30);
    assert.deepEqual(
      computePathBounds(line, new PenStyle({ lineWidth: 0 }), Affine.unit),
      [19.5, 29.5, 80.5, 30.5],
    );

    // Zero-length lineTo after MOVE with round cap paints a dot of diameter lw
    const dot = new VectorShape().moveTo(10, 20).lineTo(10, 20);
    const roundPen = new PenStyle({
      lineWidth: 6,
      lineCap: "round",
      lineJoin: "round",
      dashes: [4, 2],
      dashPhase: 1,
    });
    assert.equal(dot.cmds.length, 2);
    assert.deepEqual(dot.getBounds(roundPen, Affine.unit), [7, 17, 13, 23]);
    assert.deepEqual(
      expandBoundsForStroke([0, 0, 10, 10], roundPen, Affine.stretch(2, 2)),
      [-6, -6, 16, 16],
    );
    assert.equal(expandBoundsForStroke(Bounds.infinite, roundPen, Affine.unit), Bounds.infinite);

    const clonedPen = roundPen.clone();
    assert.equal(clonedPen.capName(), "round");
    assert.equal(clonedPen.joinName(), "round");
    assert.deepEqual(clonedPen.getDashPattern(), [4, 2]);
    assert.equal(clonedPen.getDashPhase(), 1);
    assert.equal( new PenStyle().getDashPattern(), null);

    // Vertical wmode=1 GlyphRun advancement & walk
    const vFont = {
      glyphForCodePoint: (u) => u,
      glyphAdvance: () => 1.0,
      glyphBounds: () => [-0.5, -0.88, 0.5, 0.12],
    };
    const vRun = new GlyphRun();
    const afterV = vRun.showString(vFont, [16, 0, 0, 16, 50, 200], "AB", 1);
    assert.deepEqual(afterV, [16, 0, 0, 16, 50, 168]);
    const visited = [];
    vRun.clone().walk({
      showGlyph(_f, trm, gid) {
        visited.push([gid, trm[4], trm[5]]);
      },
    });
    assert.deepEqual(visited, [
      [65, 50, 200],
      [66, 50, 184],
    ]);
  });

  it("handles UserUnit scaling, setBox, multi-stream contents(), hasTransparency(), and computeAppearanceMatrix", () => {
    const doc = new MockPdfDoc();
    const s1 = doc.newStream("1 w 0 0 m");
    const s2 = doc.newStream("10 10 l S");
    const pageDict = doc.newDictionary({
      Type: "Page",
      MediaBox: [0, 0, 100, 200],
      UserUnit: 2,
      Contents: doc.newArray([s1, s2]),
      Group: doc.newDictionary({ S: "Transparency", CS: "DeviceRGB", I: true }),
    });
    const pv = new PageView(doc, pageDict, 0);
    assert.equal(pv.getUserUnit(), 2);
    assert.deepEqual(pv.getTransform(), [2, 0, 0, -2, 0, 400]);
    assert.deepEqual(pv.getBounds(), [0, 0, 200, 400]);
    assert.equal(new TextDecoder().decode(pv.contents().asUint8Array()), "1 w 0 0 m\n10 10 l S");
    assert.equal(pv.hasTransparency(), true);

    pv.setBox("CropBox", [80, 160, 20, 40]);
    assert.deepEqual(pv.boxRect("CropBox"), [20, 40, 80, 160]);
    pv.setBox("CropBox", null);
    assert.deepEqual(pv.boxRect("CropBox"), [0, 0, 100, 200]);

    // Rotated appearance stream Matrix without -0
    const ap = doc.newStream("0 0 10 20 re f", {
      BBox: [0, 0, 10, 20],
      Matrix: [0, 1, -1, 0, 0, 0],
    });
    const { matrix } = computeAppearanceMatrix(ap, [100, 200, 140, 220]);
    assertNoNegativeZero(matrix, "appearanceMatrix");
    assert.deepEqual(annotationAppearance(doc.newDictionary({ AP: doc.newDictionary({ N: ap }) })), ap);

    // Hidden flag (bit 2 = 2) skips painting
    let paintedCount = 0;
    paintAnnotationAppearance(
      doc,
      { limitToShape() {}, restoreClip() {}, paintShape() { paintedCount++; } },
      doc.newDictionary({ F: 2, Rect: [0, 0, 10, 10], AP: doc.newDictionary({ N: ap }) }),
    );
    assert.equal(paintedCount, 0);
  });
});


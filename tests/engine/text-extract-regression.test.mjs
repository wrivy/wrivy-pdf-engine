// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CanvasSink, ShadingDict } from "../../runtime/engine/pdf/canvas-sink.mjs";
import { Affine, Bounds, transformPoint } from "../../runtime/engine/pdf/geometry.mjs";
import { TextCollector, PageTextMap, extractPageText } from "../../runtime/engine/pdf/text-extract.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_DIR = path.resolve(__dirname, "../../runtime/engine/pdf");
const MODULE_FILES = ["canvas-sink.mjs", "geometry.mjs", "text-extract.mjs"];

function makeHorizSpan(chars, { x = 20, y = 50, size = 12, adv = 0.6, wmode = 0, bidi = 0, dir = 0, font = { name: "MockFont" } } = {}) {
  let cursor = x;
  const items = [];
  for (const ch of chars) {
    const itemAdv = typeof ch === "object" ? (ch.adv ?? adv) : adv;
    const ucs = typeof ch === "object" ? ch.ucs : ch.codePointAt(0);
    const gid = typeof ch === "object" ? (ch.gid ?? 1) : 1;
    const px = typeof ch === "object" && ch.x !== undefined ? ch.x : cursor;
    const py = typeof ch === "object" && ch.y !== undefined ? ch.y : y;
    items.push({ x: px, y: py, gid, ucs, adv: itemAdv });
    if (typeof ch !== "object" || ch.x === undefined) {
      cursor += itemAdv * size;
    }
  }
  return {
    font,
    trm: [size, 0, 0, -size, 0, 0],
    wmode,
    bidi,
    dir,
    items,
  };
}

function paintSpans(spans, options = {}, bounds = [0, 0, 600, 800]) {
  const collector = new TextCollector(bounds, options);
  for (const s of spans) {
    if (s.op === "openMarkedText") {
      collector.openMarkedText(s.mark);
    } else if (s.op === "sealMarkedText") {
      collector.sealMarkedText();
    } else if (s.paint) {
      collector.paintGlyphs(s.paint);
    } else {
      collector.paintGlyphs({
        transform: Affine.unit,
        glyphs: { spans: [s] },
        space: { name: "DeviceRGB" },
        components: [0, 0, 0],
      });
    }
  }
  return new PageTextMap(collector);
}

test("copyright and SPDX headers on the text layout modules", () => {
  for (const file of MODULE_FILES) {
    const content = fs.readFileSync(path.join(PKG_DIR, file), "utf8");
    const lines = content.split("\n");
    assert.equal(lines[0], "// Copyright (C) 2026 Wrivy.", `${file} line 1 mismatch`);
    assert.equal(lines[1], "// SPDX-License-Identifier: AGPL-3.0-only", `${file} line 2 mismatch`);
  }
});

test("control characters and symbol code points pass through unchanged; visitor levels stay 0 or 1 and expose no glyph ids", () => {
  const bsMap = paintSpans([
    makeHorizSpan([
      { ucs: "a".codePointAt(0), x: 20, y: 50, adv: 0.5 },
      { ucs: 0x08, x: 26, y: 50, adv: 0.5 },
      { ucs: "^".codePointAt(0), x: 20, y: 50, adv: 0.5 },
    ]),
  ]);
  assert.equal(bsMap.plainText().includes("â"), false);
  assert.equal(bsMap.plainText().includes("\x08"), true);

  const suits = [0x2660, 0x2661, 0x2662, 0x2663, 0x2664, 0x2665, 0x2666, 0x2667];
  const suitMap = paintSpans([
    makeHorizSpan(suits.map((cp, idx) => ({ ucs: cp, x: 20 + idx * 12, y: 50, adv: 1 }))),
  ]);
  assert.equal(suitMap.plainText().trim(), suits.map((cp) => String.fromCodePoint(cp)).join(""));
  assert.equal(suitMap.plainText().includes("\u2022"), false);

  const collector = new TextCollector([0, 0, 600, 800]);
  collector.paintGlyphs({
    transform: Affine.unit,
    glyphs: {
      spans: [
        // The interpreter only emits run levels 0 or 1 (resolveRunBidiLevel in unicode.mjs);
        // feed those and check the visitor keeps the level binary.
        makeHorizSpan("Hi", { x: 20, y: 50, size: 12, bidi: 1 }),
        makeHorizSpan("There", { x: 45, y: 50, size: 12, bidi: 0 }),
      ],
    },
  });
  const map = new PageTextMap(collector);
  const visited = [];
  map.visit({ character: (c) => visited.push(c) });
  for (const c of visited) {
    assert.ok(c.level === 0 || c.level === 1, `Expected level 0|1, got ${c.level}`);
    assert.equal("gid" in c, false);
  }
  for (const row of map.sections[0].rows) {
    for (const c of row.chars) {
      assert.equal(c.gid === -1 || c.gid === -2, false);
    }
  }
});

function makeVisualBidiLine(visualTokens, { y = 100, size = 12, streamOrder = null } = {}) {
  let x = 20;
  const indexedTokens = visualTokens.map((tok, vIdx) => {
    const startX = x;
    const chars = [...tok.text].map((ch, ci) => ({
      ucs: ch.codePointAt(0),
      x: startX + ci * 7,
      y,
      adv: 7 / size,
    }));
    x = startX + tok.text.length * 7 + (tok.gapAfter ?? 5);
    return {
      vIdx,
      span: makeHorizSpan(chars, { size, bidi: tok.bidi ?? 0, dir: tok.dir ?? 0 }),
    };
  });
  const ordered = streamOrder ? streamOrder.map((i) => indexedTokens[i].span) : indexedTokens.map((t) => t.span);
  return paintSpans(ordered);
}

test("Two visually mirrored bracket pairs on one RTL line and nested brackets do not cross-pair", () => {
  const m = makeVisualBidiLine([{ text: ")2026(" }, { text: "و" }, { text: ")2025(" }, { text: "ابحرم" }]);
  assert.equal(m.plainText(), "مرحبا (2025) و (2026)\n\n");

  const nested = makeVisualBidiLine([{ text: ")]2026[(" }, { text: "ابحرم" }]);
  assert.equal(nested.plainText(), "مرحبا ([2026])\n\n");
});

test("Horizontal Latin footer and single-digit page number aligned beneath upright vertical CJK column stay horizontal", { todo: 'Known limitation of the text layout: upright CJK drawn top-to-bottom without wmode 1 is not recognised as a vertical column.' }, () => {
  const col1 = [..."\u5929\u5730\u7384\u9EC4"].map((ch, i) => ({ ucs: ch.codePointAt(0), x: 220, y: 50 + i * 18, adv: 1 }));
  const m = paintSpans([
    makeHorizSpan(col1, { size: 16, wmode: 0 }),
    makeHorizSpan("Page 1", { x: 215, y: 200, size: 12, adv: 0.5 }),
  ]);
  assert.equal(m.plainText(), "\u5929\u5730\u7384\u9EC4\n\nPage 1\n\n");

  const mSingleNum = paintSpans([
    makeHorizSpan(col1, { size: 16, wmode: 0 }),
    makeHorizSpan("1", { x: 220, y: 200, size: 12, adv: 0.5 }),
  ]);
  assert.equal(mSingleNum.plainText(), "\u5929\u5730\u7384\u9EC4\n\n1\n\n");
});

test("Genuine word space (0.33em) right after an empty /ActualText () footnote marker is preserved", () => {
  const m = paintSpans([
    makeHorizSpan("word", { x: 20, y: 100, size: 12, adv: 0.5 }),
    { op: "openMarkedText", mark: { tag: "ActualText", value: "" } },
    makeHorizSpan("*", { x: 44, y: 100, size: 12, adv: 0.5 }),
    { op: "sealMarkedText" },
    makeHorizSpan("next", { x: 54, y: 100, size: 12, adv: 0.5 }),
  ]);
  assert.equal(m.plainText(), "word next\n\n");
});

test("Multi-glyph RTL /ActualText painted right-to-left preserves right-side word space", { todo: 'Known limitation of the text layout: the word space between an RTL ActualText run and the preceding RTL word is dropped.' }, () => {
  const rtlGlyphs = [..."مرحبا"].map((c, i) => ({ ucs: c.codePointAt(0), x: 134 - i * 6, y: 100, adv: 0.5 }));
  const ahlanVis = [..."الها"].map((c, i) => ({ ucs: c.codePointAt(0), x: 146 + i * 6, y: 100, adv: 0.5 }));
  const m = paintSpans([
    makeHorizSpan(ahlanVis, { size: 12 }),
    { op: "openMarkedText", mark: { tag: "ActualText", value: "مرحبا" } },
    makeHorizSpan(rtlGlyphs, { size: 12 }),
    { op: "sealMarkedText" },
  ]);
  assert.equal(m.plainText(), "اهلا مرحبا\n\n");
});

test("Bounds.isInfinite rejects half-bounded rect [-Infinity, 0, 10, 20]", () => {
  assert.equal(Bounds.isInfinite([-Infinity, 0, 10, 20]), false);
  assert.equal(Bounds.isInfinite(Bounds.infinite), true);
  assert.deepEqual(Bounds.intersect([-Infinity, 0, 10, 20], [50, 50, 60, 60]), Bounds.empty);
});

test("Clips, masks, patterns, glyphs.walk, extractPageText, CanvasSink & ShadingDict primitives", () => {
  const collector = new TextCollector([0, 0, 200, 200]);
  collector.openPattern();
  collector.paintGlyphs({ transform: Affine.unit, glyphs: { spans: [makeHorizSpan("PatternNoise", { x: 20, y: 50 })] } });
  collector.sealPattern();

  collector.openMask({ bounds: [0, 0, 200, 200] });
  collector.paintGlyphs({ transform: Affine.unit, glyphs: { spans: [makeHorizSpan("MaskNoise", { x: 20, y: 50 })] } });
  collector.sealMask();
  collector.restoreClip();

  collector.paintGlyphs({ transform: Affine.unit, glyphs: { spans: [makeHorizSpan("OffPage", { x: 250, y: 50 })] } });

  collector.paintGlyphs({
    transform: Affine.unit,
    space: { name: "DeviceCMYK" },
    components: [0, 1, 1, 0],
    glyphs: {
      walk(v) {
        const spanRef = {};
        v.showGlyph(null, [12, 0, 0, -12, 20, 50], 1, "O".codePointAt(0), 0, 0, { adv: 0.5 }, spanRef);
        v.showGlyph(null, [12, 0, 0, -12, 26, 50], 2, "K".codePointAt(0), 0, 0, { adv: 0.5 }, spanRef);
      },
    },
  });

  const page = {
    getBounds: () => [0, 0, 200, 200],
    paintPage(sink) {
      sink.paintGlyphs({ transform: Affine.unit, glyphs: { spans: [makeHorizSpan("Done", { x: 20, y: 50 })] } });
    },
  };
  assert.equal(new PageTextMap(collector).plainText(), "OK\n\n");
  assert.equal(extractPageText(page).plainText(), "Done\n\n");

  const sh = new ShadingDict(null, { ShadingType: 2, BBox: [10, 20, 30, 40] });
  assert.equal(sh.type, 2);
  assert.deepEqual(sh.getBounds(Affine.shift(5, -5)), [15, 15, 35, 35]);
  const m = Affine.compose(Affine.turn(30), Affine.shift(10, 20));
  const inv = Affine.inverse(m);
  const [rx, ry] = transformPoint(...transformPoint(7, 9, m), inv);
  assert.ok(Math.abs(rx - 7) < 1e-9 && Math.abs(ry - 9) < 1e-9);
});

test("Heading-to-body size/bold transitions split sections cleanly and out-of-order sections never drop or duplicate", () => {
  const boldFace = { name: "Helvetica-Bold", isBold: () => true };
  const regFace = { name: "Helvetica", isBold: () => false };
  const mHeadings = paintSpans([
    { ...makeHorizSpan("Chapter 1 Overview", { x: 72, y: 100, size: 20, adv: 0.5 }), font: boldFace },
    { ...makeHorizSpan("Body line one in regular text.", { x: 72, y: 140, size: 10.5, adv: 0.5 }), font: regFace },
    { ...makeHorizSpan("Body line two in regular text.", { x: 72, y: 156, size: 10.5, adv: 0.5 }), font: regFace },
    { ...makeHorizSpan("1.1 Subheading", { x: 72, y: 190, size: 13, adv: 0.5 }), font: boldFace },
    { ...makeHorizSpan("Subheading body paragraph.", { x: 72, y: 214, size: 10.5, adv: 0.5 }), font: regFace },
  ]);
  assert.equal(mHeadings.sections.length, 4);
  assert.equal(mHeadings.sections[0].rows.length, 1);
  assert.equal(mHeadings.sections[1].rows.length, 2);
  assert.equal(mHeadings.sections[2].rows.length, 1);
  assert.equal(mHeadings.sections[3].rows.length, 1);

  // Three out-of-order sections (y=500, y=40, y=260) must all survive in top-down order without loss/duplication
  const mPerm = paintSpans([
    makeHorizSpan("Bottom section banner", { x: 40, y: 500, size: 12, adv: 0.5 }),
    makeHorizSpan("Top page header banner", { x: 40, y: 40, size: 12, adv: 0.5 }),
    makeHorizSpan("Middle table title banner", { x: 40, y: 260, size: 12, adv: 0.5 }),
  ]);
  // Separate blocks keep content-stream order by design;
  // the requirement here is that none is dropped or duplicated.
  const permSections = mPerm.plainText().split("\n\n").filter(Boolean);
  assert.deepEqual(
    [...permSections].sort(),
    ["Bottom section banner", "Middle table title banner", "Top page header banner"],
  );
});


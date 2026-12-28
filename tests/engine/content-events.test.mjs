// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import {
  PdfFile,
  Typeface,
  Interpreter,
  CanvasSink,
} from "../../runtime/engine/pdf/index.mjs";
import { loadBase14 } from "../../runtime/engine/pdf/font/font.mjs";

function record(ink, events) {
  const d = new PdfFile();
  try {
    const face = d.embedSingleByteFont(new Typeface("Helvetica"));
    d.insertPage(
      -1,
      d.addPage([0, 0, 300, 300], 0, { Font: { F: face } }, ink),
    );
    const page = d.page(0);
    new Interpreter(d, new CanvasSink(events)).run(
      page.contents(),
      page.getObject().inherited("Resources"),
    );
  } finally {
    d.close();
  }
}
test("a change of text placement or size does not split a draw operation", () => {
  const runs = [];
  record("BT /F 12 Tf (A) Tj 20 4 Td (B) Tj /F 9 Tf (C) Tj ET", {
    paintGlyphs: ({ glyphs }) =>
      runs.push(
        glyphs.spans.map((s) =>
          s.items.map((i) => String.fromCodePoint(i.ucs)).join(""),
        ),
      ),
  });
  assert.deepEqual(runs, [["AB", "C"]]);
});
test("painted text cancels a prior provisional text clip; an ending clip is installed once", () => {
  const labels = [];
  record("BT /F 10 Tf 7 Tr (A) Tj 0 Tr (B) Tj ET BT 7 Tr (C) Tj ET", {
    limitToGlyphs: ({ glyphs }) =>
      labels.push(
        glyphs.spans
          .flatMap((s) => s.items)
          .map((i) => String.fromCodePoint(i.ucs))
          .join(""),
      ),
    restoreClip: () => labels.push("restore"),
  });
  assert.deepEqual(labels, ["C", "restore"]);
});
test("standard fonts retain PDF metrics rather than the system substitute's line height", () => {
  assert.deepEqual(loadBase14("Helvetica").metrics, {
    ascender: 0.905,
    descender: -0.212,
    missingAdvance: 0.278,
  });
  assert.equal(loadBase14("Times-Roman").metrics.missingAdvance, 0.25);
});

test("text mapping does not choose the painted glyph or supply its advance", () => {
  const d = new PdfFile();
  try {
    const unicode = d.addStream(
      "1 begincodespacerange <00> <ff> endcodespacerange 1 beginbfchar <07> <006d> endbfchar",
    );
    const font = d.addObject({
      Type: "Font",
      Subtype: "Type1",
      BaseFont: "Helvetica",
      ToUnicode: unicode,
    });
    d.insertPage(
      -1,
      d.addPage(
        [0, 0, 200, 200],
        0,
        { Font: { F: font } },
        "BT /F 12 Tf <07> Tj ET",
      ),
    );
    const page = d.page(0),
      seen = [];
    new Interpreter(
      d,
      new CanvasSink({
        paintGlyphs: ({ glyphs }) =>
          seen.push(...glyphs.spans.flatMap((span) => span.items)),
      }),
    ).run(page.contents(), page.getObject().inherited("Resources"));
    assert.deepEqual(
      seen.map((g) => [g.ucs, g.gid, Math.round(g.adv * 1000)]),
      [[0x6d, 0, 278]],
    );
  } finally {
    d.close();
  }
});

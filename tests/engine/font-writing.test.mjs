// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {PdfFile, Typeface, Interpreter, CanvasSink} from "../../runtime/engine/pdf/index.mjs";

test("embedding a standard outline retains its PDF line spacing", () => {
  const d = new PdfFile();
  try {
    const font = d.embedFont(new Typeface("Helvetica"));
    const fd = font.lookup("DescendantFonts",0,"FontDescriptor");
    assert.equal(fd.lookup("Ascent").numberValue(),905);
    assert.equal(fd.lookup("Descent").numberValue(),-212);
  } finally {d.close();}
});

test("inferred Unicode prefers common ideographs over radical aliases of the same glyph", () => {
  const d = new PdfFile();
  try {
    const face = new Typeface("NotoSansSC",fs.readFileSync(new URL("../../runtime/NotoSansSC.ttf",import.meta.url)));
    const font=d.embedFont(face), phrase="\u7B2C\u4E00\u7AE0\u6587\u5B57\u6BD4\u8F83\u957F";
    const codes=[...phrase].map(ch=>face.glyphForCodePoint(ch).toString(16).padStart(4,"0")).join("");
    d.insertPage(-1,d.addPage([0,0,500,500],0,{Font:{F:font}},`BT /F 18 Tf 10 100 Td <${codes}> Tj ET`));
    const page=d.page(0), seen=[];
    new Interpreter(d,new CanvasSink({paintGlyphs:({glyphs})=>seen.push(...glyphs.spans.flatMap(span=>span.items.map(g=>String.fromCodePoint(g.ucs))))})).run(page.contents(),page.getObject().inherited("Resources"));
    assert.equal(seen.join(""),phrase);
  } finally {d.close();}
});

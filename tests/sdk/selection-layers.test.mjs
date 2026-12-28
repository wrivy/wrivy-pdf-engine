// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { engine } from "./helpers.mjs";
import { writePdf } from "../fixtures/rich.mjs";

function page(content, config = "/OFF [6 0 R]") {
  return writePdf([
    "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [6 0 R 7 0 R] /D << " + config + " >> >> >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> /Properties << /A 6 0 R /B 7 0 R /AB 8 0 R >> >> >>",
    { dict: "<< >>", data: new TextEncoder().encode(content) },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /OCG /Name (Shared) >>",
    "<< /Type /OCG /Name (Shared) /Usage << /View << /ViewState /OFF >> >> >>",
    "<< /Type /OCMD /VE [/And 7 0 R [/Not 6 0 R]] >>",
  ]);
}

test("layer visibility uses group identity for extraction, search and selection", async () => {
  const sdk = await engine();
  const content = [ ["A", 150, "Hidden"], ["B", 120, "Visible"], ["AB", 80, "Membership"] ]
    .map(([id,y,s]) => `/OC /${id} BDC BT /F 14 Tf 10 ${y} Td (${s}) Tj ET EMC`).join("\n");
  for (const config of ["/OFF [6 0 R]", "/BaseState /OFF /ON [7 0 R]"]) {
    const doc = sdk.open(page(content, config));
    try {
      assert.deepEqual(doc.analyzePage(0).paragraphs.map((p) => p.text), ["Visible", "Membership"]);
      assert.doesNotMatch(doc.extractText(), /Hidden/);
      assert.equal(doc.findText("Visible").total, 1);
      const objects = doc.listObjects(0, {preview: false}).objects;
      assert.ok(objects.some(o => o.kind === "text"));
      assert.ok(doc.renderObjectSprites(0, {ids: [0], scale:1, layers:true}).sprites[0].raster);
    } finally { doc.close(); }
  }
});

test("selection encloses path controls and pen width without inflating lines to their miter limit", async () => {
  const sdk = await engine();
  for (const [content, rect] of [
    ["1 w 20 20 m 100 20 l S", [19.5,179.5,100.5,180.5]],
    ["2 w 2 0 0 3 0 0 cm 10 10 20 20 re S", [17,107,63,173]],
    ["1 w 10 10 m 100 200 200 200 30 30 c S", [9.5,-0.5,200.5,190.5]],
    ["1 w 10 10 m S", [9.5,189.5,10.5,190.5]],
  ]) {
    const doc = sdk.open(page(content));
    try { assert.deepEqual(doc.listObjects(0, {preview:false}).objects[0].rect, rect); }
    finally { doc.close(); }
  }
});

test("an unpainted space does not turn a text selection into a full line-height box", async () => {
  const sdk = await engine(), doc = sdk.open(page("BT /F 20 Tf 100 100 Td ( ) Tj ET"));
  try {
    assert.deepEqual(doc.listObjects(0, {preview:false}).objects[0].rect, [99.8,99.8,100.2,100.2]);
  } finally { doc.close(); }
});

test("Type 3 selection uses the metrics of the individual drawing rather than the whole font", async () => {
  const box = await engine(), makeStream = (s) => ({dict:"<< >>", data:new TextEncoder().encode(s)});
  const d = box.open(writePdf([
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>",
    makeStream("BT /F 20 Tf 100 100 Td (a) Tj ET"),
    "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 900 900] /FontMatrix [.001 0 0 .001 0 0] /FirstChar 97 /LastChar 97 /Widths [500] /Encoding << /Differences [97 /a] >> /CharProcs << /a 6 0 R >> >>",
    makeStream("500 0 0 0 400 400 d1 0 0 400 400 re f"),
  ]));
  try {
    const expected = [99.8,91.8,108.2,100.2];
    d.listObjects(0, {preview:false}).objects[0].rect.forEach((v,i)=>assert.ok(Math.abs(v-expected[i])<0.00001));
  } finally { d.close(); }
});

test("nonembedded collection fonts measure a space at its origin, not as a full ideograph", async () => {
  const sdk = await engine(), doc = sdk.open(writePdf([
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>",
    {dict:"<< >>",data:new TextEncoder().encode("BT /F 20 Tf 100 100 Td <0001> Tj ET")},
    "<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiMin-W3 /Encoding /Identity-H /DescendantFonts [6 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiMin-W3 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> >>",
  ]));
  try { assert.deepEqual(doc.listObjects(0,{preview:false}).objects[0].rect,[99.8,99.8,100.2,100.2]); }
  finally { doc.close(); }
});

test("visible sprites carry ink and the background keeps objects outside the selection", async () => {
  const sdk = await engine(), d = sdk.open(page("1 0 0 rg 10 10 80 80 re f 0 0 1 rg 50 50 80 80 re f"));
  try {
    const out = d.renderObjectSprites(0, {ids:[0,1], scale:1});
    for (const [i, expected] of [[0,[255,0,0,255]], [1,[0,0,255,255]]]) {
      const r = out.sprites[i].raster;
      const at = (Math.floor(r.height/2)*r.width + Math.floor(r.width/2))*4;
      assert.deepEqual([...r.pixels.subarray(at,at+4)], expected);
    }
    const before = d.renderPageRaster(0, {scale:1}).pixels;
    assert.deepEqual([...before.subarray((150*200+30)*4,(150*200+30)*4+4)], [255,0,0,255]);
  } finally { d.close(); }
});

test("hidden objects stay hidden in single-page renders before and after the edit inventory", async () => {
  const sdk = await engine(), d = sdk.open(page("1 0 0 rg 0 0 150 150 re f /OC /A BDC 0 0 1 rg 50 50 50 50 re f EMC"));
  try {
    for(let i=0;i<2;i++) {
      if(i) d.listObjects(0);
      const pix=d.renderPageRaster(0,{scale:1}).pixels, at=(120*200+75)*4;
      assert.deepEqual([...pix.subarray(at,at+4)],[255,0,0,255]);
    }
  } finally { d.close(); }
});

test("moving one object preserves the ink of unrelated fractional text rows", async () => {
  const sdk = await engine();
  const content = "BT /F 16 Tf 12 185 Td (Move) Tj ET\n" +
    "BT /F 14 Tf 54 160 Td (Eight) Tj " +
    Array.from({length: 6}, () => "100.0731 -10.14 Td (X) Tj -100.0731 -10.14 Td (Eight) Tj").join(" ") + " ET";
  const doc = sdk.open(page(content));
  let saved;
  try {
    const orig = doc.renderPageRaster(0, {scale:1});
    const target = doc.listObjects(0,{preview:false}).objects[0].index;
    doc.editObject(0,target,{type:"transform",matrix:[1,0,0,1,3,0]},{deterministic:true});
    saved = sdk.open(doc.save());
    const next = saved.renderPageRaster(0,{scale:1}), cut = 32 * orig.width * 4;
    assert.notDeepEqual(next.pixels.subarray(0,cut),orig.pixels.subarray(0,cut));
    assert.deepEqual(next.pixels.subarray(cut),orig.pixels.subarray(cut));
  } finally { saved?.close(); doc.close(); }
});

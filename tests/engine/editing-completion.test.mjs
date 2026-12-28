// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as pdf from "../../runtime/engine/pdf/index.mjs";
import * as E from "../../runtime/engine/core.mjs";
import { assertSameRaster } from "./raster-match.mjs";
import { safeURI } from "../../runtime/engine/links.mjs";
E.setFallback(fs.readFileSync("runtime/NotoSansSC.ttf"));

function fixture({ nested = false, rotated = false } = {}) {
  const d = new pdf.PdfFile(),
    f = d.embedSingleByteFont(new pdf.Typeface("Helvetica"));
  const pix = new pdf.PixelSurface(pdf.ColorModel.rgb, [0, 0, 4, 2], false);
  pix
    .pixelBytes()
    .set([
      255, 0, 0, 255, 0, 0, 0, 255, 0, 0, 255, 0, 0, 0, 255, 0, 0, 255, 255,
      255, 0, 255, 255, 0,
    ]);
  const img = new pdf.BitmapSource(pix),
    ref = d.embedImage(img);
  const resources = { Font: { F: f }, XObject: { I: ref } };
  let images = "q 100 0 0 60 40 100 cm /I Do Q\nq 80 0 0 40 180 140 cm /I Do Q";
  if (nested) {
    const form = d.addStream("q 100 0 0 60 0 0 cm /I Do Q", {
      Type: "XObject",
      Subtype: "Form",
      BBox: [-200, -200, 400, 400],
      Resources: { XObject: { I: ref } },
    });
    resources.XObject.G = form;
    images = "q 1 0 0 1 40 100 cm /G Do Q q 1 0.15 0.2 1 180 140 cm /G Do Q";
  }
  d.insertPage(
    -1,
    d.addPage(
      [0, 0, 320, 320],
      rotated ? 90 : 0,
      resources,
      "0.96 0.96 0.96 rg 0 0 320 320 re f\n" +
        "BT /F 14 Tf 0 0 0 rg 30 270 Td (Resize this paragraph and preserve every word.) Tj ET\n" +
        "BT /F 22 Tf 0.7 0 0 rg 45 128 Td (LAYER TEXT) Tj ET\n" +
        images +
        "\n0 0 0 rg 200 20 20 20 re f",
    ),
  );
  d.insertPage(
    -1,
    d.addPage(
      [0, 0, 400, 500],
      0,
      { Font: { F: f } },
      "BT /F 12 Tf 20 450 Td (Untouched second page) Tj ET",
    ),
  );
  if (rotated) d.pageRef(0).assign("CropBox", [10, 15, 310, 300]);
  return d;
}
const model = (d) => E.analyze(d, 0).model;
const approx = (a, b, tolerance = 0.002) => {
  assert.equal(a.length, b.length);
  a.forEach((v, i) =>
    assert.ok(Math.abs(v - b[i]) < tolerance, `${a} != ${b}`),
  );
};
const pixels = (d, index = 0) => Buffer.from(E.render(d, index, 1));
const chars = (d) => E.text(d).text.replace(/\s/g, "");
function roundTrip(d, result, password = "") {
  d.close();
  return E.open(result.bytes, password);
}

for (const rotated of [false, true])
  test(`link create/update/delete, Unicode label and GoTo round trip (rotated/cropped=${rotated})`, () => {
    let d = fixture({ rotated });
    const before = pixels(d);
    const r = [35, 40, 150, 65];
    d = roundTrip(
      d,
      E.editLink(d, 0, {
        type: "create",
        rect: r,
        label: "\u4E2D\u6587\u94FE\u63A5",
        target: { kind: "url", uri: "https://example.com/a?b=1#c" },
      }),
    );
    let link = model(d).links[0];
    assert.equal(link.label, "\u4E2D\u6587\u94FE\u63A5");
    assert.equal(link.uri, "https://example.com/a?b=1#c");
    approx(link.rect, r);
    assert.deepEqual(
      pixels(d),
      before,
      "invisible link changes no page artwork",
    );
    d = roundTrip(
      d,
      E.editLink(d, 0, {
        type: "update",
        id: link.id,
        rect: [45, 55, 180, 85],
        target: { kind: "page", page: 2 },
      }),
    );
    link = model(d).links[0];
    assert.equal(link.targetPage, 2);
    assert.equal(link.kind, "page");
    approx(link.rect, [45, 55, 180, 85]);
    const note = d.page(0).createAnnotation("Text");
    note.setRect([200, 220, 220, 240]);
    note.setContents("keep me");
    note.update();
    d = roundTrip(d, E.editLink(d, 0, { type: "delete", id: link.id }));
    assert.equal(model(d).links.length, 0);
    const pg = d.page(0);
    assert.ok(pg.getAnnotations().some((a) => a.getContents() === "keep me"));
    d.close();
  });
test("links reject executable/local/data schemes, controls, bad page/rect, and stale ids", () => {
  for (const value of [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,hi",
    "https://a\tb",
    "",
    "mailto:",
    "tel:",
  ])
    assert.throws(() => safeURI(value));
  for (const value of [
    "https://example.com",
    "http://example.com",
    "mailto:a@example.com",
    "tel:+123456789",
  ])
    assert.equal(safeURI(value), value);
  const d = fixture();
  for (const target of [
    { kind: "page", page: 0 },
    { kind: "page", page: 3 },
    { kind: "page", page: 1.5 },
    { kind: "url", uri: "javascript:alert(1)" },
  ])
    assert.throws(() =>
      E.editLink(d, 0, { type: "create", rect: [1, 1, 40, 20], target }),
    );
  assert.throws(() =>
    E.editLink(d, 0, {
      type: "create",
      rect: [1, 1, 0, 20],
      target: { kind: "page", page: 1 },
    }),
  );
  assert.throws(() => E.editLink(d, 0, { type: "delete", id: 4 }));
  assert.equal(model(d).links.length, 0);
  d.close();
});
test("internal link destinations follow their page objects through page reordering", () => {
  let d = fixture();
  E.editLink(d, 0, {
    type: "create",
    rect: [20, 20, 70, 40],
    target: { kind: "page", page: 2 },
  });
  d = roundTrip(d, E.pageOperation(d, { type: "reorder", pages: [1, 0] }));
  assert.equal(E.analyze(d, 1).model.links[0].targetPage, 1);
  d.close();
});
for (const nested of [false, true])
  for (const rotated of [false, true])
    test(`source image transform preserves reused instances/fonts/artwork (nested=${nested}, pageRotate=${rotated})`, () => {
      let d = fixture({ nested, rotated });
      const original = model(d),
        before = pixels(d),
        otherPage = pixels(d, 1),
        text = chars(d);
      d._working = true;
      let r = E.editImage(d, 0, 0, { type: "rotate", degrees: 90 });
      assert.equal(r.sourceRewrite, true);
      d = roundTrip(d, r);
      approx(model(d).images[1].matrix, original.images[1].matrix);
      assert.equal(chars(d), text);
      d = roundTrip(d, E.editImage(d, 0, 0, { type: "rotate", degrees: -90 }));
      approx(model(d).images[0].matrix, original.images[0].matrix);
      assert.deepEqual(pixels(d), before);
      for (const type of ["flipH", "flipV"]) {
        const matrix = model(d).images[0].matrix;
        d = roundTrip(d, E.editImage(d, 0, 0, { type }));
        const changed = model(d).images[0].matrix;
        assert.ok(
          (matrix[0] * matrix[3] - matrix[1] * matrix[2]) *
            (changed[0] * changed[3] - changed[1] * changed[2]) <
            0,
        );
        d = roundTrip(d, E.editImage(d, 0, 0, { type }));
        approx(model(d).images[0].matrix, matrix);
        assert.deepEqual(pixels(d), before);
      }
      assert.deepEqual(pixels(d, 1), otherPage);
      assert.equal(chars(d), text);
      d.close();
    });
test("four image quarter-turns restore centre, dimensions and original pixels", () => {
  let d = fixture();
  const before = pixels(d),
    original = model(d).images[0].matrix;
  for (let i = 0; i < 4; i++)
    d = roundTrip(d, E.editImage(d, 0, 0, { type: "rotate", degrees: 90 }));
  approx(model(d).images[0].matrix, original);
  assert.deepEqual(pixels(d), before);
  d.close();
});
test("inline image is transformed in its original binary stream without touching text", () => {
  let d = new pdf.PdfFile();
  const raster = Uint8Array.from([255, 0, 0, 0, 255, 0]);
  const buf = new pdf.ByteStore();
  buf.write("q 100 0 0 50 10 50 cm BI /W 2 /H 1 /BPC 8 /CS /RGB ID\n");
  buf.appendBytes(new pdf.ByteStore(raster));
  buf.write("\nEI Q");
  d.insertPage(-1, d.addPage([0, 0, 200, 200], 0, {}, buf));
  const before = pixels(d);
  let r = E.editImage(d, 0, 0, { type: "flipH" });
  assert.equal(r.sourceRewrite, true);
  d = roundTrip(d, r);
  assert.notDeepEqual(pixels(d), before);
  d = roundTrip(d, E.editImage(d, 0, 0, { type: "flipH" }));
  assert.deepEqual(pixels(d), before);
  d.close();
});
test("invalid image transforms fail without changing page pixels", () => {
  const d = fixture(),
    before = pixels(d);
  for (const op of [
    { type: "rotate", degrees: NaN },
    { type: "transform", rect: [0, 0, 0, 10] },
    { type: "wrong" },
  ])
    assert.throws(() => E.editImage(d, 0, 0, op));
  assert.deepEqual(pixels(d), before);
  d.close();
});
for (const direction of ["forward", "backward", "front", "back"])
  test(`image z-order ${direction} changes native paint order and preserves content`, () => {
    let d = fixture({ nested: true });
    const text = chars(d),
      second = pixels(d, 1),
      original = model(d).images[0].matrix;
    d = roundTrip(d, E.orderImage(d, 0, 0, { direction }));
    assert.equal(chars(d), text);
    assert.deepEqual(pixels(d, 1), second);
    assert.equal(model(d).images.length, 2);
    assert.ok(
      model(d).images.some((im) =>
        im.matrix.every((v, i) => Math.abs(v - original[i]) < 0.002),
      ),
    );
    d.close();
  });
test("image down/up reorder restores exact appearance and leaves original font encodings unchanged", () => {
  let d = fixture(),
    before = pixels(d);
  let r = E.orderImage(d, 0, 0, { direction: "backward" });
  d = roundTrip(d, r);
  assert.notDeepEqual(pixels(d), before);
  d = roundTrip(d, E.orderImage(d, 0, r.imageId, { direction: "forward" }));
  assert.deepEqual(pixels(d), before);
  d.close();
});
test("text z-order persists through save/reopen, subsequent text editing and image transforms", () => {
  let d = fixture();
  const original = pixels(d),
    allText = chars(d);
  let p = model(d).paragraphs.find((p) => p.text.includes("LAYER"));
  d._working = true;
  d = roundTrip(
    d,
    E.edit(d, {
      ...p,
      page: 0,
      ids: [p.id],
      nativeLayout: true,
      order: "front",
    }),
  );
  assert.notDeepEqual(pixels(d), original);
  assert.equal(chars(d), allText);
  p = model(d).paragraphs.find((p) => p.text.includes("LAYER"));
  d = roundTrip(
    d,
    E.edit(d, {
      ...p,
      page: 0,
      ids: [p.id],
      nativeLayout: true,
      order: "backward",
    }),
  );
  const underneath = pixels(d);
  p = model(d).paragraphs.find((p) => p.text.includes("LAYER"));
  d._working = true;
  d = roundTrip(
    d,
    E.edit(d, { ...p, page: 0, ids: [p.id], nativeLayout: true }),
  );
  assertSameRaster(
    pixels(d),
    underneath,
    "ordinary edit must not bring a lowered text object back to the front",
  );
  d = roundTrip(d, E.editImage(d, 0, 0, { type: "flipH" }));
  d = roundTrip(d, E.editImage(d, 0, 0, { type: "flipH" }));
  assertSameRaster(pixels(d), underneath);
  d.close();
});
test("text width reflows without resizing fonts; explicit height and overflow text survive reopen", () => {
  let d = fixture();
  const p = model(d).paragraphs[0],
    allText = chars(d);
  const r = E.edit(d, {
    ...p,
    page: 0,
    ids: [p.id],
    width: 90,
    frameHeight: 12,
    nativeLayout: true,
  });
  assert.ok(r.layout.lineCount > p.lineCount);
  d = roundTrip(d, r);
  const edited = model(d).paragraphs.find((p) => p.text.includes("Resize"));
  approx([edited.width, edited.frameHeight], [90, 12]);
  assert.equal(edited.runs[0].style.size, p.runs[0].style.size);
  assert.equal(edited.text.replace(/\s/g, ""), p.text.replace(/\s/g, ""));
  assert.ok(chars(d).includes("LAYERTEXT"));
  d.close();
});
test("working text revisions subset only new fonts and export compaction preserves exact artwork", () => {
  let d = fixture();
  const p = model(d).paragraphs[0];
  d._working = true;
  const r = E.edit(d, {
    ...p,
    page: 0,
    ids: [p.id],
    nativeLayout: true,
    runs: [{ text: "\u4E2D\u6587\u66F4\u65B0 ABC", style: p.runs[0].style }],
  });
  assert.ok(
    r.bytes.length < 700000,
    "new CJK glyphs must not embed the whole multi-megabyte fallback font",
  );
  d = roundTrip(d, r);
  const before = pixels(d),
    text = chars(d);
  const compact = E.finalize(d);
  d = roundTrip(d, compact);
  assert.deepEqual(pixels(d), before);
  assert.equal(chars(d), text);
  assert.ok(text.includes("\u4E2D\u6587\u66F4\u65B0ABC"));
  d.close();
});
test("encrypted link/image/text working revisions retain the original password", () => {
  let d = fixture();
  d = roundTrip(d, E.protect(d, { password: "test-secret" }), "test-secret");
  d._working = true;
  d = roundTrip(
    d,
    E.editLink(d, 0, {
      type: "create",
      rect: [10, 10, 80, 30],
      target: { kind: "page", page: 2 },
    }),
    "test-secret",
  );
  d._working = true;
  d = roundTrip(d, E.editImage(d, 0, 0, { type: "flipV" }), "test-secret");
  d._working = true;
  const p = model(d).paragraphs[0];
  const r = E.edit(d, {
    ...p,
    page: 0,
    ids: [p.id],
    width: 150,
    frameHeight: 90,
    nativeLayout: true,
  });
  assert.throws(() => E.open(r.bytes));
  d = roundTrip(d, r, "test-secret");
  assert.equal(model(d).links[0].targetPage, 2);
  assert.equal(model(d).paragraphs[0].frameHeight, 90);
  d.close();
});

test("overlapping internal links resolve by their own destination, including named destinations", () => {
  let d = fixture();
  E.editLink(d, 0, {
    type: "create",
    rect: [10, 10, 80, 30],
    target: { kind: "page", page: 1 },
  });
  E.editLink(d, 0, {
    type: "create",
    rect: [10, 10, 80, 30],
    target: { kind: "page", page: 2 },
  });
  d.getTrailer()
    .lookup("Root")
    .assign("Names", {
      Dests: { Names: [d.newString("second"), [d.pageRef(1), "Fit"]] },
    });
  d.pageRef(0).lookup("Annots", 1, "A").assign("D", d.newString("second"));
  d = roundTrip(d, { bytes: E.save(d) });
  assert.deepEqual(
    model(d).links.map((l) => l.targetPage),
    [1, 2],
  );
  d.close();
});
test("target-only link editing retains QuadPoints; moving the rectangle intentionally replaces the hit area", () => {
  const d = fixture();
  E.editLink(d, 0, {
    type: "create",
    rect: [10, 10, 80, 30],
    target: { kind: "page", page: 1 },
  });
  const quads = [10, 310, 80, 310, 10, 290, 80, 290];
  d.pageRef(0).lookup("Annots", 0).assign("QuadPoints", quads);
  E.editLink(d, 0, {
    type: "update",
    id: 0,
    rect: [10, 10, 80, 30],
    target: { kind: "page", page: 2 },
  });
  assert.deepEqual(d.pageRef(0).lookup("Annots", 0, "QuadPoints").toNative(), quads);
  E.editLink(d, 0, { type: "update", id: 0, rect: [20, 20, 80, 40] });
  assert.ok(d.pageRef(0).lookup("Annots", 0, "QuadPoints").isAbsent());
  d.close();
});
test("layered text replacement does not retain obsolete original text in unused XObject streams", () => {
  let d = fixture();
  let p = model(d).paragraphs.find((p) => p.text.includes("LAYER"));
  d = roundTrip(
    d,
    E.edit(d, {
      ...p,
      page: 0,
      ids: [p.id],
      nativeLayout: true,
      order: "front",
    }),
  );
  p = model(d).paragraphs.find((p) => p.text.includes("LAYER"));
  d = roundTrip(
    d,
    E.edit(d, {
      ...p,
      page: 0,
      ids: [p.id],
      nativeLayout: true,
      runs: [{ text: "Replacement", style: p.runs[0].style }],
    }),
  );
  assert.ok(!E.text(d).text.includes("LAYER TEXT"));
  for (let n = 1; n < d.countObjects(); n++) {
    const obj = d.newIndirect(n);
    if (obj.hasStream()) {
      const b = obj.decodedBytes();
      assert.ok(!b.stringValue().includes("(LAYER TEXT)"));
    }
  }
  d.close();
});
test("a merged group's changed width reflows its child text boxes without scaling the font", () => {
  let d = fixture();
  const ps = model(d).paragraphs;
  const combined = E.combine(
    d,
    0,
    ps.map((p) => p.id),
  ).paragraph;
  d = roundTrip(
    d,
    E.edit(d, {
      ...combined,
      page: 0,
      ids: ps.map((p) => p.id),
      width: combined.width * 0.55,
      frameHeight: 220,
      nativeLayout: true,
    }),
  );
  const merged = model(d).paragraphs[0];
  assert.equal(merged.segments.length, 2);
  assert.ok(merged.segments[0].width < ps[0].width);
  for (const p of ps)
    assert.ok(
      merged.text.replace(/\s/g, "").includes(p.text.replace(/\s/g, "")),
    );
  assert.ok(
    merged.runs.every((r) => r.style.size === 14 || r.style.size === 22),
  );
  d.close();
});

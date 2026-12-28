// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import * as pdf from "../../runtime/engine/pdf/index.mjs";
import * as E from "../../runtime/engine/core.mjs";
const point = (m, p) => [
  m[0] * p[0] + m[2] * p[1] + m[4],
  m[1] * p[0] + m[3] * p[1] + m[5],
];
function fixture(rotated = false) {
  const d = new pdf.PdfFile();
  const group = d.addStream(
    "0.8 0.2 0.1 rg 10 15 m 60 20 65 65 90 50 c 50 80 l h f",
    {
      Type: "XObject",
      Subtype: "Form",
      BBox: [-20, -20, 180, 160],
      Matrix: [0.9, 0.18, -0.1, 0.8, 15, 25],
      Group: { S: "Transparency", I: true, K: false },
      Resources: {},
    },
  );
  const outer = d.addStream("q 1 .1 .15 1 20 30 cm /Inner Do Q", {
    Type: "XObject",
    Subtype: "Form",
    BBox: [-100, -100, 400, 400],
    Resources: { XObject: { Inner: group } },
  });
  d.insertPage(
    -1,
    d.addPage(
      [0, 0, 500, 600],
      rotated ? 90 : 0,
      { XObject: { Outer: outer } },
      "q .8 -.12 .2 1 60 90 cm /Outer Do Q",
    ),
  );
  if (rotated) d.pageRef(0).assign("CropBox", [15, 20, 480, 570]);
  d._working = true;
  return d;
}
for (const rotated of [false, true])
  test(`nested group mapping aligns child nodes with the real page (rotated/cropped=${rotated})`, () => {
    const d = fixture(rotated),
      before = Buffer.from(E.render(d, 0, 1)),
      root = E.objects(d, 0, [], { preview: false }),
      group = root.objects.find((o) => o.group),
      child = E.objects(d, 0, [group.id], { preview: false });
    assert.equal(root.png, undefined);
    assert.equal(child.png, undefined);
    assert.equal(child.pageWidth, root.pageWidth);
    assert.equal(child.pageHeight, root.pageHeight);
    const a = group.paths[0],
      b = child.objects.find((o) => o.paths.length).paths[0],
      coordinate = b.commands.find((c) => c[0] === "m").slice(1);
    const parentPoint = point(a.matrix, coordinate),
      mapped = point(child.scopeToPage, point(b.matrix, coordinate));
    parentPoint.forEach((v, i) =>
      assert.ok(Math.abs(v - mapped[i]) < 0.01, `${parentPoint} vs ${mapped}`),
    );
    assert.ok(
      Buffer.from(E.render(d, 0, 1)).equals(before),
      "inspection must not alter the page",
    );
    d.close();
  });
test("object draft preview is native and saving the same path change matches its pixels", () => {
  const original = fixture(),
    bytes = E.save(original),
    inspection = E.objects(original, 0, [], { preview: false }),
    parent = inspection.objects.find((o) => o.group),
    child = E.objects(original, 0, [parent.id], { preview: false }),
    target = child.objects.find((o) => o.paths.length);
  const op = {
      type: "style",
      fill: "#0055aa",
      stroke: "#111111",
      strokeWidth: 2,
    },
    preview = E.open(bytes),
    commit = E.open(bytes);
  commit._working = true;
  const raster = E.previewObject(preview, 0, [parent.id], target.id, [op], 1),
    output = E.editObject(commit, 0, [parent.id], target.id, op);
  const saved = E.open(output.bytes);
  assert.ok(Buffer.from(raster.png).equals(Buffer.from(E.render(saved, 0, 1))));
});
test("linked frames on one page share a native composite preview", async () => {
  const fs = await import("node:fs");
  const { ensureComplexFonts } =
    await import("../../runtime/engine/complex-layout.mjs");
  E.setFallback(fs.readFileSync("runtime/NotoSansSC.ttf"));
  const text = "Main canvas \u591A\u680F\u6587\u5B57\n".repeat(12);
  await ensureComplexFonts(text);
  let d = new pdf.PdfFile();
  d.insertPage(-1, d.addPage([0, 0, 400, 400], 0, {}, ""));
  d._working = true;
  const source = E.save(d);
  d.close();
  const payload = {
    text,
    style: {
      font: "NotoSans",
      size: 14,
      color: "#243456",
      bold: false,
      italic: false,
    },
    frames: [
      { page: 0, rect: [20, 20, 190, 200] },
      { page: 0, rect: [210, 20, 380, 200] },
    ],
    autoPages: false,
  };
  d = E.open(source);
  const context = E.prepareFlowDraft(d, payload),
    p = E.previewFlowDraft(d, context, payload);
  assert.ok(p.frames.length >= 2);
  // Both columns must contribute ink to the same preview, not an isolated panel.
  const image = new pdf.BitmapSource(p.png),
    pix = image.decodeRaster(),
    pixels = pix.pixelBytes(),
    width = pix.getWidth(),
    components = pix.getNumberOfComponents();
  let left = 0,
    right = 0;
  for (let y = 0; y < pix.getHeight(); y++)
    for (let x = 0; x < width; x++) {
      const alpha = pixels[(y * width + x) * components + components - 1];
      if (alpha) {
        if (x < width / 2) left++;
        else right++;
      }
    }
  assert.ok(left > 0 && right > 0);
  d.close();
});

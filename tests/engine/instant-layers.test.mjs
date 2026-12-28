// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as pdf from "../../runtime/engine/pdf/index.mjs";
import * as E from "../../runtime/engine/core.mjs";
E.setFallback(fs.readFileSync("runtime/NotoSansSC.ttf"));

// page: grey backdrop, then a form (Out) holding a green rect and, at 50%
// fill alpha, a transparency group (In) with a red and a blue rect.
function nested() {
  const d = new pdf.PdfFile();
  const inner = d.addStream(
    "1 0 0 rg 40 40 80 80 re f 0 0 1 rg 80 60 80 80 re f",
    { Type: "XObject", Subtype: "Form", BBox: [0, 0, 300, 200], Group: { S: "Transparency" } },
  );
  const outer = d.addStream("0 1 0 rg 10 10 200 150 re f q /GS1 gs /In Do Q", {
    Type: "XObject",
    Subtype: "Form",
    BBox: [0, 0, 300, 200],
    Group: { S: "Transparency" },
    Resources: {
      XObject: { In: inner },
      ExtGState: { GS1: { Type: "ExtGState", ca: 0.5, CA: 0.5, BM: "Multiply" } },
    },
  });
  d.insertPage(
    -1,
    d.addPage([0, 0, 300, 200], 0, { XObject: { Out: outer } }, "0.9 g 0 0 300 200 re f /Out Do"),
  );
  return d;
}

test("nested group scopes: per-level layers, scopeToPage and group compositing", () => {
  const d = nested();
  const top = E.objects(d, 0, []);
  assert.equal(top.objects.length, 2);
  assert.equal(top.objects[1].kind, "group");
  const l1 = E.objects(d, 0, [1]);
  assert.equal(l1.objects.length, 2);
  assert.equal(l1.objects[1].kind, "group");
  const l2 = E.objects(d, 0, [1, 1]);
  assert.equal(l2.objects.length, 2);
  // level 0: the Out group lifted off the page, composited plainly
  const a = E.objectSprites(d, 0, [], [1], { scale: 1, layers: true });
  assert.ok(a.below && a.group);
  assert.equal(a.group.opacity, 1);
  assert.deepEqual([...a.scopeToPage], [1, 0, 0, 1, 0, 0]);
  // level 1: the In group inside Out, at 50 % / Multiply
  const b = E.objectSprites(d, 0, [1], [1], { scale: 1, layers: true, layersAlpha: true });
  assert.ok(b.below, "green rect under the inner group");
  assert.ok(Math.abs(b.group.opacity - 0.5) < 1e-6, "ca of the gs before the Do");
  assert.equal(b.group.blend, "Multiply");
  assert.equal(b.group.softMask, false);
  assert.equal(b.scopeToPage.length, 6);
  // level 2: the blue rect inside In, the red one under it (transparent bg)
  const c = E.objectSprites(d, 0, [1, 1], [1], { scale: 1, layers: true, layersAlpha: true });
  assert.ok(c.below && c.sprites[0].raster);
  assert.equal(c.below.pixels[3], 0, "inner below keeps a transparent backdrop");
  assert.equal(c.scopeToPage.length, 6);
});

test("path records carry stroke style and alpha; inkOnly flags plain path objects", () => {
  const d = new pdf.PdfFile();
  d.insertPage(
    -1,
    d.addPage(
      [0, 0, 300, 200],
      0,
      {},
      "1 J 1 j [4 2] 1 d 0 0 0 RG 3 w 10 180 m 200 180 l S q 20 20 60 60 re W n 1 0 0 rg 0 0 150 150 re f Q",
    ),
  );
  const m = E.objects(d, 0, []);
  const line = m.objects.find((o) => o.paths[0]?.stroke);
  const p = line.paths[0];
  assert.equal(p.lineCap, "round");
  assert.equal(p.lineJoin, "round");
  assert.deepEqual(p.dash, [4, 2]);
  assert.equal(p.dashPhase, 1);
  assert.equal(p.strokeAlpha, 1);
  assert.equal(line.inkOnly, true);
  const clipped = m.objects.find((o) => o.paths[0]?.fill === "#ff0000");
  assert.equal(clipped.inkOnly, false, "clip makes it not plain");
  assert.equal(clipped.clipping, true);
  // the clipped path split out: clip path returned, nothing before/after
  const s = E.objectSprites(d, 0, [], [clipped.id], { scale: 1, layers: true, splitPath: 0 });
  assert.ok(s.split, "split available for a path under a plain clip");
  assert.ok(
    s.split.clips.some((c) => c.commands.length >= 4 && c.commands.some((k) => k[1] === 20)),
    "the W n rect is among the clips",
  );
  assert.equal(s.split.below, undefined);
  assert.equal(s.split.above, undefined);
});

test("splitPath renders the object's ink before and after the edited path", () => {
  const d = nested();
  // the In group (scope [1]) has two paths: red then blue
  const s = E.objectSprites(d, 0, [1], [1], { scale: 1, layers: true, layersAlpha: true, splitPath: 1 });
  // the group is a transparency group → path 1 is inside a group → no split
  assert.equal(s.split, undefined);
  const t = E.objectSprites(d, 0, [1, 1], [1], { scale: 1, layers: true, layersAlpha: true, splitPath: 0 });
  assert.ok(t.split, "inside the scope page the path is plain");
});

test("splitPath: ink before and after the path come back as separate layers", () => {
  const d = new pdf.PdfFile();
  const form = d.addStream(
    "1 0 0 rg 10 10 100 100 re f 0 1 0 rg 40 40 100 100 re f 0 0 1 rg 70 70 100 100 re f",
    { Type: "XObject", Subtype: "Form", BBox: [0, 0, 300, 200], Group: { S: "Transparency" } },
  );
  d.insertPage(-1, d.addPage([0, 0, 300, 200], 0, { XObject: { G: form } }, "/G Do"));
  const m = E.objects(d, 0, []);
  assert.equal(m.objects.length, 1);
  assert.equal(m.objects[0].paths.length, 3);
  // the group is a transparency group: its paths sit inside it → no split
  assert.equal(E.objectSprites(d, 0, [], [0], { scale: 1, layers: true, splitPath: 1 }).split, undefined);
  // a non-transparent clip container is split fine
  const d2 = new pdf.PdfFile();
  d2.insertPage(
    -1,
    d2.addPage(
      [0, 0, 300, 200],
      0,
      {},
      "q 0 0 250 190 re W n 1 0 0 rg 10 10 100 100 re f 0 1 0 rg 40 40 100 100 re f 0 0 1 rg 70 70 100 100 re f Q",
    ),
  );
  const m2 = E.objects(d2, 0, []);
  const g = m2.objects.find((o) => o.paths.length === 3);
  assert.ok(g, "one clip container holding three paths");
  const s = E.objectSprites(d2, 0, [], [g.id], { scale: 1, layers: true, splitPath: 1 });
  assert.ok(s.split && s.split.below && s.split.above);
  const at = (r, x, y) => {
    const px = Math.round((x - r.rect[0]) * (r.width / (r.rect[2] - r.rect[0]))),
      py = Math.round((y - r.rect[1]) * (r.height / (r.rect[3] - r.rect[1]))),
      i = (py * r.width + px) * 4;
    return [...r.pixels.slice(i, i + 4)];
  };
  // page y down: the red square spans x 10..110, y 90..190
  assert.deepEqual(at(s.split.below, 20, 180), [255, 0, 0, 255], "red is under the green path");
  assert.equal(at(s.split.below, 160, 60)[3], 0, "blue is not");
  assert.deepEqual(at(s.split.above, 160, 40), [0, 0, 255, 255], "blue is over it");
});

test("page-level transparency group suppresses unsafe path splitting", () => {
  const d = new pdf.PdfFile();
  try {
    const pageRef = d.addPage(
      [0, 0, 200, 200],
      0,
      {},
      "1 0 0 rg 10 10 80 80 re f 0 1 0 rg 40 40 80 80 re f 0 0 1 rg 70 70 80 80 re f",
    );
    pageRef.assign("Group", d.newDictionary({ Type: d.newName("Group"), S: d.newName("Transparency") }));
    d.insertPage(-1, pageRef);
    assert.equal(E.objectSprites(d, 0, [], [0], { scale: 1, layers: true, splitPath: 1 }).split, undefined);
  } finally {
    d.close();
  }
});

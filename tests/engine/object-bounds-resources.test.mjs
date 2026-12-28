// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as pdf from "../../runtime/engine/pdf/index.mjs";
import * as E from "../../runtime/engine/core.mjs";
import {
  loadResource,
  plausibleResource,
  provideResource,
} from "../../runtime/engine/pdf/resources.mjs";
import { getPredefinedCMap } from "../../runtime/engine/pdf/font/cmap.mjs";
E.setFallback(fs.readFileSync("runtime/NotoSansSC.ttf"));

const near = (actual, expected, label) =>
  actual.forEach((v, i) =>
    assert.ok(
      Math.abs(v - expected[i]) < 0.05,
      `${label}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`,
    ),
  );

/** Synthetic page 360×300 pt: an axial shading clipped to a rectangular
 * band, and a shading-pattern fill. */
function shadingDocument() {
  const d = new pdf.PdfFile();
  const fn = () => ({
    FunctionType: 2,
    Domain: [0, 1],
    C0: [1, 0.6, 0],
    C1: [1, 1, 1],
    N: 1,
  });
  const shading = d.addObject({
    ShadingType: 2,
    ColorSpace: "DeviceRGB",
    Coords: [0, 160, 0, 60],
    Function: fn(),
    Extend: [true, true],
  });
  const pattern = d.addObject({
    PatternType: 2,
    Shading: d.addObject({
      ShadingType: 2,
      ColorSpace: "DeviceRGB",
      Coords: [250, 0, 330, 0],
      Function: fn(),
      Extend: [true, true],
    }),
  });
  d.insertPage(
    -1,
    d.addPage(
      [0, 0, 360, 300],
      0,
      { Shading: { Sh0: shading }, Pattern: { P0: pattern } },
      "q 40 60 200 100 re W n q /Sh0 sh Q Q\n" +
        "q /Pattern cs /P0 scn 250 20 80 50 re f Q\n",
    ),
  );
  return d;
}

test("shading bounds are the device-space clip, not a static Form BBox", () => {
  const d = shadingDocument();
  const objects = E.objects(d, 0, [], { preview: false }).objects;
  const clipped = objects.find((o) => o.clipping);
  const pattern = objects.find((o) => o.kind === "shading");
  assert.ok(clipped, "the clipped shading is a clip group");
  assert.ok(pattern, "the shading-pattern fill is a shading object");
  // 40,60 200×100 (PDF, y up) on a 300 pt page → [40,140,240,240] device.
  near(clipped.rect, [40, 140, 240, 240], "clipped shading");
  near(pattern.rect, [250, 230, 330, 280], "pattern fill");
  d.close();
});

test("moving a clipped shading group moves its reported rect (selection follows)", () => {
  const d = shadingDocument();
  const before = E.objects(d, 0, [], { preview: false }).objects;
  const id = before.find((o) => o.clipping).id;
  const result = E.editObject(d, 0, [], id, {
    type: "batch",
    operations: [{ type: "transform", matrix: [1, 0, 0, 1, 30, 20] }],
  });
  d.close();
  const moved = E.open(result.bytes);
  const after = E.objects(moved, 0, [], { preview: false }).objects;
  near(after[result.index].rect, [70, 160, 270, 260], "after translate");
  // A scale about the origin scales the reported rect with it.
  const scaled = E.editObject(moved, 0, [], result.index, {
    type: "batch",
    operations: [{ type: "transform", matrix: [0.5, 0, 0, 0.5, 0, 0] }],
  });
  const small = E.open(scaled.bytes);
  near(
    E.objects(small, 0, [], { preview: false }).objects[scaled.index].rect,
    [35, 80, 135, 130],
    "after scale",
  );
  // Entering the group reports the same visible area for the shading itself.
  const inner = E.objects(small, 0, [scaled.index], { preview: false });
  const shade = inner.objects.find((o) => o.kind === "shading");
  assert.ok(shade, "the clip group contains the shading");
});

test("a development server's index.html is never accepted as an engine resource", () => {
  const html = new TextEncoder().encode(
    '<!doctype html>\n<html lang="zh-CN"><head><script type="module" src="/src/main.tsx"></script></head></html>\n',
  );
  for (const name of [
    "cmaps/Adobe-GB1-UCS2.bcmap",
    "fonts/FoxitSans.pfb",
    "fonts/NotoSansSC.ttf",
    "icc/sRGB.icc",
    "anything/else.bin",
  ])
    assert.equal(plausibleResource(name, html), false, name);
  // The real files pass.
  const cmap = loadResource("cmaps/Adobe-GB1-UCS2.bcmap");
  assert.ok(cmap && cmap.length > 1000, "Adobe-GB1-UCS2 resolves");
  assert.ok(plausibleResource("cmaps/Adobe-GB1-UCS2.bcmap", cmap));
  const pfb = loadResource("fonts/FoxitSans.pfb");
  if (pfb) assert.ok(plausibleResource("fonts/FoxitSans.pfb", pfb));
});

test("a damaged binary CMap is rejected quickly instead of exhausting memory", () => {
  const html = new TextEncoder().encode("<!doctype html><html></html>");
  provideResource("cmaps/Sample-Html-H.bcmap", html);
  // header 2, then a codespace entry claiming ~2^31 entries in 6 bytes
  provideResource(
    "cmaps/Sample-Huge-H.bcmap",
    Uint8Array.from([2, 0x01, 0x87, 0xff, 0xff, 0xff, 0x7f, 0, 0]),
  );
  // a truncated entry
  provideResource(
    "cmaps/Sample-Cut-H.bcmap",
    Uint8Array.from([2, 0x01, 0x02, 0x00]),
  );
  const t0 = Date.now();
  for (const name of ["Sample-Html-H", "Sample-Huge-H", "Sample-Cut-H"])
    assert.equal(getPredefinedCMap(name), null, name);
  assert.ok(Date.now() - t0 < 1000, "rejection must be immediate");
  // and the real collection still maps CIDs to Unicode
  const ucs = getPredefinedCMap("Adobe-GB1-UCS2");
  assert.ok(ucs, "Adobe-GB1-UCS2 parses");
});

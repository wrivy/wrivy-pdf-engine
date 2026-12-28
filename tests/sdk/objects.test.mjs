// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { engine, richPdf, syntheticPdf, tinyPng, isPng, throwsCode } from "./helpers.mjs";

test("listObjects (with a deterministic id seed)", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  const m = doc.listObjects(0);
  assert.ok(isPng(m.png));
  assert.deepEqual(m.objects.map((o) => o.kind).slice(0, 4), ["text", "text", "text", "image"]);
  assert.equal(m.objects[0].index, 0);
  const a = doc.listObjects(0, { preview: false, deterministic: true });
  const b = e.open(richPdf()).listObjects(0, { preview: false, deterministic: true });
  assert.equal(a.png, undefined);
  assert.deepEqual(a.objects.map((o) => o.uid), b.objects.map((o) => o.uid));
});

test("renderObjectSprites", async () => {
  const doc = (await engine()).open(richPdf());
  const s = doc.renderObjectSprites(0, { scale: 0.5, ids: [0, 3] });
  assert.equal(s.sprites.length, 2);
  assert.ok(s.sprites[0].raster.pixels.length > 0);
  assert.ok(s.count >= 4);
  throwsCode(() => doc.renderObjectSprites(0, {}), "INVALID_ARGUMENT");
});

test("editObject: single operation, batch, create, and deterministic replays", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  const r = doc.editObject(0, 0, { type: "opacity", opacity: 0.5 });
  assert.equal(r.changed, true);
  assert.deepEqual(r.changedPages, [0]);
  const batch = doc.editObject(0, 3, { type: "batch", operations: [{ type: "transform", matrix: [1, 0, 0, 1, 10, 5] }], readback: true });
  assert.equal(batch.object.kind, "image");
  const created = doc.editObject(1, -1, { type: "create", path: "10 10 m 100 10 l 100 60 l h", fill: "#ff0000" });
  assert.equal(created.changed, true);
  assert.equal(doc.listObjects(1, { preview: false }).objects[created.index].kind, "vector");
  throwsCode(() => doc.editObject(0, 0, { type: "opacity", opacity: 3 }), "INVALID_ARGUMENT");
  throwsCode(() => doc.editObject(0, 0, { type: "nope" }), "INVALID_ARGUMENT");
  // the same deterministic write on the same bytes gives identical files
  const x = e.open(richPdf()),
    y = e.open(richPdf());
  x.editObject(0, 1, { type: "order", direction: "front" }, { deterministic: true });
  y.editObject(0, 1, { type: "order", direction: "front" }, { deterministic: true });
  assert.deepEqual(x.bytes, y.bytes);
});

test("listImages, addImage, editImage (replace, rotate, order, delete), extractImage", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  const [img] = doc.listImages(0);
  assert.deepEqual([img.width, img.height], [4, 2]);
  assert.deepEqual(img.rect.map(Math.round), [72, 192, 152, 232]);
  const png = doc.extractImage(0, 0);
  assert.ok(isPng(png));
  const added = doc.addImage(1, tinyPng(), [100, 100, 180, 180]);
  assert.equal(added.imageId, 0);
  assert.deepEqual(doc.listImages(1).map((i) => [i.width, i.height]), [[8, 8]]);
  // JPEG: "original" returns the stored JPEG bytes
  const { encodeJPEG } = await import("../../runtime/engine/jpeg-encode.mjs");
  const samples = new Uint8Array(16 * 16 * 3).map((_, i) => (i * 7) & 255);
  const jpeg = encodeJPEG(samples, 16, 16, 3, { quality: 80 });
  const j = doc.addImage(1, jpeg, [200, 100, 260, 160]);
  const original = doc.extractImage(1, j.imageId, { format: "original" });
  assert.deepEqual([original[0], original[1]], [0xff, 0xd8]);
  assert.ok(isPng(doc.extractImage(1, j.imageId)));
  throwsCode(() => doc.extractImage(1, 9), "NOT_FOUND");
  throwsCode(() => doc.extractImage(1, 0, { format: "gif" }), "INVALID_ARGUMENT");
  assert.equal(doc.editImage(1, 0, { type: "rotate", degrees: 90 }).changed, true);
  assert.equal(doc.editImage(1, 0, { type: "replace", bytes: tinyPng(4, 4) }).changed, true);
  doc.addImage(1, tinyPng(), [300, 300, 340, 340]);
  assert.equal(doc.listImages(1).length, 3);
  // the real editing order: change the stacking first, then delete one image
  const ordered = doc.editImage(1, 2, { type: "order", direction: "back" });
  assert.equal(ordered.changed, true);
  assert.equal(ordered.imageId, 0);
  assert.equal(doc.editImage(1, 1, { type: "delete" }).changed, true);
  assert.equal(doc.listImages(1).length, 2);
  throwsCode(() => doc.editImage(1, 7, { type: "flipH" }), "NOT_FOUND");
  throwsCode(() => doc.addImage(1, new Uint8Array([1, 2, 3]), [0, 0, 10, 10]), "INVALID_ARGUMENT");
});

test("listLinks and editLinks (one write, 0-based targets)", async () => {
  const doc = (await engine()).open(richPdf());
  const all = doc.listLinks();
  assert.equal(all[0].links.length, 2);
  assert.equal(all[0].links[1].targetPage, 1);
  assert.deepEqual(Object.keys(doc.listLinks({ pages: [1] })), ["1"]);
  const r = doc.editLinks([
    { page: 1, type: "create", rect: [72, 72, 200, 90], target: { page: 2 }, label: "To the rotated page" },
    { page: 0, type: "update", id: 0, target: { url: "https://example.org/x" } },
    { page: 0, type: "delete", id: 1 },
  ]);
  assert.deepEqual(r.changedPages, [0, 1]);
  const after = doc.listLinks();
  assert.equal(after[0].links.length, 1);
  assert.equal(after[0].links[0].uri, "https://example.org/x");
  assert.equal(after[1].links[0].targetPage, 2);
  assert.equal(after[1].links[0].label, "To the rotated page");
  assert.equal(doc.undo(), true);
  assert.equal(doc.listLinks()[0].links.length, 2, "the batch was one undo step");
  throwsCode(() => doc.editLinks([{ page: 0, type: "create", rect: [0, 0, 50, 50], target: { url: "javascript:alert(1)" } }]), "INVALID_ARGUMENT");
  throwsCode(() => doc.editLinks([{ page: 0, type: "create", rect: [0, 0, 50, 50], target: { page: 8 } }]), "PAGE_OUT_OF_RANGE");
  throwsCode(() => doc.editLinks([]), "INVALID_ARGUMENT");
  void syntheticPdf;
});

// Regression: an image edited once (rotate / replace / flip), then moved in the
// stacking order, then deleted or edited again threw an internal TypeError
// (reported as INVALID_ARGUMENT). Splitting the page into object units copied
// the image-edit marker onto a form whose Matrix had moved to its wrapper.
test("editImage after a stacking change: delete and edit every image", async () => {
  const e = await engine();
  const rects = [
    [100, 100, 180, 180],
    [300, 300, 340, 340],
  ];
  for (const first of [null, { type: "rotate", degrees: 90 }, { type: "replace", bytes: tinyPng(4, 4) }, { type: "flipH" }])
    for (const direction of ["front", "back", "forward", "backward"])
      for (const target of [0, 1])
        for (const next of [{ type: "delete" }, { type: "rotate", degrees: 90 }]) {
          const doc = e.open(richPdf());
          for (const r of rects) doc.addImage(1, tinyPng(), r);
          if (first) doc.editImage(1, 0, first);
          doc.editImage(1, target, { type: "order", direction });
          for (const id of [0, 1]) {
            const copy = e.open(doc.bytes);
            const r = copy.editImage(1, id, next);
            assert.equal(r.changed, true, `${first?.type ?? "none"} / ${direction} ${target} / ${next.type} ${id}`);
            assert.equal(copy.listImages(1).length, next.type === "delete" ? 1 : 2);
          }
        }
});

test("editImage after a stacking change: four quarter turns restore the placement", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  doc.addImage(1, tinyPng(), [100, 100, 180, 180]);
  doc.addImage(1, tinyPng(), [300, 300, 340, 340]);
  doc.editImage(1, 0, { type: "rotate", degrees: 90 });
  doc.editImage(1, 0, { type: "order", direction: "front" });
  const before = doc.listImages(1).map((i) => i.rect.map(Math.round));
  const id = doc.listImages(1).findIndex((i) => Math.round(i.rect[0]) === 100);
  for (let i = 0; i < 4; i++) doc.editImage(1, id, { type: "rotate", degrees: 90 });
  assert.deepEqual(doc.listImages(1).map((i) => i.rect.map(Math.round)), before);
});

test("editImage on a saved file whose images were restacked", async () => {
  const { readFileSync } = await import("node:fs");
  const bytes = readFileSync(new URL("./fixtures/image-edit-units-stacked.pdf", import.meta.url));
  const e = await engine();
  const doc = e.open(bytes);
  assert.equal(doc.listImages(1).length, 2);
  for (const id of [0, 1]) {
    const del = e.open(bytes);
    assert.equal(del.editImage(1, id, { type: "delete" }).changed, true);
    assert.equal(del.listImages(1).length, 1);
    const rot = e.open(bytes);
    assert.equal(rot.editImage(1, id, { type: "rotate", degrees: 90 }).changed, true);
  }
});

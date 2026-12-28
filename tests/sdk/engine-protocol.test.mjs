// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Engine protocol options for hosts that call the engine through its own protocol (docs/API.md).
import test from "node:test";
import assert from "node:assert/strict";
import { engine, richPdf, paragraph, style } from "./helpers.mjs";

test("engineResult: writes return the engine's own result, reads its own shapes", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  const p = paragraph(doc, 0, "first body");
  const r = doc.editParagraph({ ...p, page: 0, runs: [{ text: "Raw result.", style: style(p) }] }, { engineResult: true, substitutions: false });
  assert.equal(r.changed, true);
  assert.ok(r.engineResult && typeof r.engineResult.layout === "object");
  assert.equal(r.engineResult.bytes, undefined, "the bytes stay on the document");
  const links = doc.listLinks({ engineResult: true });
  assert.ok(links.pages && typeof links.pages === "object", "engine shape keeps the { pages } wrapper");
  const model = doc.analyzePage(0, { engineResult: true });
  const pub = doc.analyzePage(0);
  const raw = model.links.find((l) => Number.isInteger(l.targetPage));
  const out = pub.links.find((l) => Number.isInteger(l.targetPage));
  assert.equal(raw.targetPage, out.targetPage + 1, "engine targets are 1-based");
  const stamps = doc.listStamps({ engineResult: true });
  assert.ok(Array.isArray(stamps.watermark));
  const outline = doc.getOutline({ engineResult: true });
  assert.ok(Array.isArray(outline.items));
  const w = doc.setOutline([{ title: "Raw", open: true, dest: { page: 2 }, items: [] }], { engineResult: true });
  assert.equal(w.changed, true);
  assert.equal(doc.getOutline()[0].dest.page, 1, "an engine tree takes 1-based targets");
  const objects = doc.listObjects(0, { preview: false, engineResult: true });
  assert.equal(objects.objects[0].id, 0);
});

test("redact removeLinks: false keeps link annotations", async () => {
  const e = await engine();
  const bytes = richPdf();
  const links = e.open(bytes).listLinks()[0].links;
  const rect = links[0].rect;
  const plain = e.open(bytes);
  plain.redact([{ page: 0, rects: [rect] }], { removeLinks: false });
  assert.equal(plain.listLinks()[0].links.length, links.length);
  const full = e.open(bytes);
  const r = full.redact([{ page: 0, rects: [rect] }]);
  assert.equal(r.linksRemoved, 1);
  assert.throws(() => e.open(bytes).redact([{ page: 0, rects: [rect] }], { removeLinks: false, fill: "white" }), /removeLinks/);
});

test("createFromOcr title option", async () => {
  const e = await engine();
  const pages = [{ width: 300, height: 200, paragraphs: [{ text: "OCR", x: 10, y: 10, width: 100, size: 12 }] }];
  assert.equal(e.createFromOcr(pages).getMetadata().title, "OCR text");
  assert.equal(e.createFromOcr(pages, { title: "Scan" }).getMetadata().title, "Scan");
  assert.notEqual(e.createFromOcr(pages, { title: null }).getMetadata().title, "OCR text");
});

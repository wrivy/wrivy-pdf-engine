// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { engine, richPdf, signedPdf, syntheticPdf, throwsCode, CJK } from "./helpers.mjs";

test("getOutline: 0-based destinations", async () => {
  const doc = (await engine()).open(richPdf());
  const o = doc.getOutline();
  assert.deepEqual(o.map((i) => [i.title, i.dest.page, i.action]), [["Introduction", 0, "goto"], ["Details", 1, "goto"]]);
  assert.match(o[0].id, /^o\d+$/);
  assert.equal(o[0].t0, "Introduction");
});

test("setOutline replaces the tree and keeps ids round-trippable", async () => {
  const doc = (await engine()).open(richPdf());
  const current = doc.getOutline();
  const r = doc.setOutline([
    { ...current[1], title: "Details (renamed)" },
    { title: "Rotated page", dest: { page: 2 }, bold: true, color: "#ff0000", items: [{ title: "Website", url: "https://example.com/" }] },
  ]);
  assert.equal(r.changed, true);
  assert.deepEqual(r.changedPages, []);
  const o = doc.getOutline();
  assert.deepEqual(o.map((i) => [i.title, i.dest?.page ?? null]), [["Details (renamed)", 1], ["Rotated page", 2]]);
  assert.equal(o[1].bold, true);
  assert.equal(o[1].color, "#ff0000");
  assert.equal(o[1].items[0].action, "uri");
  assert.deepEqual(r.outline.map((i) => i.title), ["Details (renamed)", "Rotated page"]);
  throwsCode(() => doc.setOutline([{ title: "x", dest: { page: 9 } }]), "PAGE_OUT_OF_RANGE");
  throwsCode(() => doc.setOutline("x"), "INVALID_ARGUMENT");
  doc.setOutline([]);
  assert.deepEqual(doc.getOutline(), []);
});

test("suggestOutline proposes headings by font size", async () => {
  const doc = (await engine()).open(richPdf());
  const s = doc.suggestOutline({ maxLevels: 2 });
  assert.equal(s.items[0].title, "Quarterly Report");
  assert.equal(s.items[0].dest.page, 0);
  assert.equal(s.bodySize, 12);
  assert.equal(s.scannedPages, 3);
  throwsCode(() => doc.suggestOutline({ maxLevels: 9 }), "INVALID_ARGUMENT");
});

test("getLayers and editLayers", async () => {
  const doc = (await engine()).open(richPdf());
  const m = doc.getLayers();
  assert.deepEqual(m.layers.map((l) => [l.name, l.visible]), [["Notes", true]]);
  const id = m.layers[0].id;
  const hide = doc.editLayers({ type: "visibility", id, visible: false });
  assert.equal(hide.changed, true);
  assert.equal(doc.getLayers().layers[0].visible, false);
  const created = doc.editLayers({ type: "create", name: "Review" });
  assert.ok(created.layerId !== undefined);
  assert.deepEqual(doc.getLayers().layers.map((l) => l.name).sort(), ["Notes", "Review"]);
  doc.editLayers({ type: "rename", id: created.layerId, name: "Reviewed" });
  assert.ok(doc.getLayers().layers.some((l) => l.name === "Reviewed"));
  throwsCode(() => doc.editLayers({ type: "delete", id: 99999 }), "NOT_FOUND");
  throwsCode(() => doc.editLayers({ type: "explode" }), "INVALID_ARGUMENT");
});

test("redact removes text, links and document-level strings; refuses signed files", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  const hit = doc.findText("Visit example");
  const r = doc.redact([{ page: 0, rects: hit.matches[0].rects, lineArt: "covered" }], { fill: "white", cleanText: [{ find: "Introduction" }] });
  assert.equal(r.changed, true);
  assert.deepEqual(r.changedPages, [0]);
  assert.equal(r.linksRemoved, 1);
  assert.equal(r.cleaned.outline, 1);
  assert.equal(doc.findText("Visit example").total, 0);
  assert.equal(doc.getOutline()[0].title, "[redacted]");
  throwsCode(() => doc.redact([{ page: 5, rects: [[0, 0, 1, 1]] }]), "PAGE_OUT_OF_RANGE");
  throwsCode(() => doc.redact([{ page: 0, rects: [[0, 0, 1, 1]] }], { fill: "pink" }), "INVALID_ARGUMENT");
  throwsCode(() => e.open(signedPdf()).redact([{ page: 0, rects: [[0, 0, 100, 100]] }]), "SIGNED_DOCUMENT");
});

test("addTextLayer makes a page searchable without changing its look", async () => {
  const e = await engine();
  const doc = e.createDocument({ pageCount: 1, pageSize: { width: 400, height: 300 } });
  const before = doc.renderPage(0, { scale: 0.5 });
  const r = doc.addTextLayer([{ page: 0, lines: [{ text: "Scanned invoice 2024", rect: [40, 40, 300, 60], words: [{ text: "Scanned", rect: [40, 40, 120, 60] }, { text: "invoice", rect: [130, 40, 210, 60] }, { text: "2024", rect: [220, 40, 300, 60] }] }, { text: "", rect: [0, 0, 1, 1] }] }]);
  assert.equal(r.changed, true);
  assert.equal(r.added, 1);
  assert.equal(r.skipped, 1);
  assert.equal(doc.findText("invoice").total, 1);
  assert.deepEqual(doc.renderPage(0, { scale: 0.5 }), before, "the text layer is invisible");
  const again = doc.addTextLayer([{ page: 0, lines: [{ text: "Scanned invoice 2024", rect: [40, 40, 300, 60] }] }]);
  assert.equal(again.changed, false, "lines over existing text are skipped");
});

test("optimize ({ preset: \"lossless\" } replaces compress) and estimateOptimization", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  for (let i = 0; i < 3; i++) doc.rotatePages([0], 90);
  const est = doc.estimateOptimization({ preset: "lossless" });
  assert.equal(est.signed, false);
  assert.equal(typeof est.before, "number");
  const r = doc.optimize({ preset: "lossless" });
  assert.equal(typeof r.report.noGain, "boolean");
  if (r.changed) assert.ok(doc.bytes.length <= est.before);
  assert.equal(doc.pageCount, 3);
  throwsCode(() => e.open(signedPdf()).optimize(), "SIGNED_DOCUMENT");
  throwsCode(() => doc.optimize({ preset: "tiny" }), "INVALID_ARGUMENT");
});

test("saveAsPdfA and validatePdfA", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  const v0 = doc.validatePdfA();
  assert.equal(v0.conformant, false);
  assert.equal(v0.claimed, null);
  assert.ok(v0.errors.some((m) => /not embedded/.test(m)));
  const { bytes, report } = doc.saveAsPdfA({ now: "2024-05-01T00:00:00Z" });
  assert.equal(report.conformance, "PDF/A-2b");
  assert.equal(report.conformantByConstruction, true);
  assert.deepEqual(report.errors, []);
  const v1 = e.open(bytes).validatePdfA();
  assert.equal(v1.claimed, "PDF/A-2b");
  assert.deepEqual(v1.errors, []);
  assert.equal(v1.conformant, true);
  assert.doesNotMatch(JSON.stringify(report), CJK);
  throwsCode(() => doc.saveAsPdfA({ part: "1b" }), "INVALID_ARGUMENT");
});

test("listFonts", async () => {
  const doc = (await engine()).open(richPdf());
  assert.deepEqual(doc.listFonts().map((f) => [f.name, f.embedded, f.pages]), [["Helvetica", false, [0, 1, 2]], ["Helvetica-Bold", false, [0, 1, 2]]]);
  const s = (await engine()).open(syntheticPdf());
  const p = s.analyzePage(0).paragraphs[0];
  s.editParagraph({ ...p, page: 0, ids: [p.id], runs: [{ text: "\u4E2D\u6587", style: p.runs[0].style }] });
  const cjk = s.listFonts({ pages: [0] }).find((f) => /NotoSansSC/.test(f.name));
  assert.equal(cjk.embedded, true);
  assert.equal(cjk.type, "Type0/CIDFontType2");
});

test("getStructureTree and editStructure", async () => {
  const doc = (await engine()).open(richPdf());
  assert.deepEqual(doc.getStructureTree(), { tagged: false, language: "", children: [] });
  throwsCode(() => doc.editStructure({ id: 1, alt: "x" }), "UNSUPPORTED");
  doc.editObject(0, 0, { type: "tag", role: "H1" });
  doc.editObject(0, 1, { type: "tag", role: "P" });
  const t = doc.getStructureTree();
  assert.equal(t.tagged, true);
  assert.deepEqual(t.children.map((c) => c.role), ["H1", "P"]);
  const r = doc.editStructure({ id: t.children[1].id, alt: "Body text", move: "up" });
  assert.equal(r.changed, true);
  const t2 = doc.getStructureTree();
  assert.deepEqual(t2.children.map((c) => c.role), ["P", "H1"]);
  assert.equal(t2.children[0].alt, "Body text");
  throwsCode(() => doc.editStructure({ id: t.children[0].id, move: "left" }), "INVALID_ARGUMENT");
});

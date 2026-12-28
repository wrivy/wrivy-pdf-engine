// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { StaleContentError } from "../../src/index.mjs";
import { engine, richPdf, syntheticPdf, isPng, throwsCode, paragraph, style, HELVETICA, CJK } from "./helpers.mjs";

test("renderPage and renderPageRaster", async () => {
  const doc = (await engine()).open(richPdf());
  const png = doc.renderPage(0, { scale: 0.5 });
  assert.ok(isPng(png));
  const r = doc.renderPageRaster(0, { scale: 0.25 });
  assert.equal(r.width, 153);
  assert.equal(r.height, 198);
  assert.equal(r.pixels.length, r.width * r.height * 4);
  assert.equal(r.pixels[3], 255);
  const a = doc.renderPageRaster(1, { scale: 0.25, alpha: true });
  assert.equal(a.pixels[3], 0, "the empty corner of the page is transparent");
  throwsCode(() => doc.renderPage(0, { scale: 0 }), "INVALID_ARGUMENT");
});

test("renderRegion and renderPageWithoutStamps", async () => {
  const doc = (await engine()).open(richPdf());
  const r = doc.renderRegion(0, { scale: 2, clip: [72, 40, 172, 90] });
  assert.equal(r.width, 200);
  assert.equal(r.height, 100);
  const big = doc.renderRegion(0, { scale: 24, clip: [0, 0, 612, 792] });
  assert.ok(big.width * big.height <= 16_777_216 * 1.01, "over the pixel budget the scale is lowered");
  assert.equal(doc.renderRegion(0, { scale: 1, clip: [700, 900, 800, 1000] }), null, "nothing of the page is inside the clip");
  throwsCode(() => doc.renderRegion(0, { scale: 1 }), "INVALID_ARGUMENT");
  doc.addStamp({ text: "SECRET", kind: "watermark" });
  const plain = doc.renderPageWithoutStamps(0, ["watermark"], { scale: 0.5 });
  assert.ok(isPng(plain));
  assert.notDeepEqual(plain, doc.renderPage(0, { scale: 0.5 }));
  assert.deepEqual(doc.listStamps().watermark, [0, 1, 2], "nothing was removed from the document");
});

test("analyzePage: paragraphs, images, 0-based links", async () => {
  const doc = (await engine()).open(richPdf());
  const m = doc.analyzePage(0);
  assert.equal(m.width, 612);
  assert.deepEqual(m.paragraphs.slice(0, 3).map((p) => p.text), ["Quarterly Report", "The first body paragraph mentions alpha and beta.", "A second paragraph closes the introduction."]);
  assert.equal(m.images.length, 1);
  const go = m.links.find((l) => l.kind === "page");
  assert.equal(go.targetPage, 1);
  assert.equal(go.label, "Page 2");
  assert.doesNotMatch(JSON.stringify(m.links), CJK);
  const light = doc.analyzePage(0, { fonts: false });
  assert.equal(light.paragraphs.length, m.paragraphs.length);
});

test("extractText with a page selection", async () => {
  const doc = (await engine()).open(richPdf());
  const all = doc.extractText();
  assert.match(all, /--- 1 ---[\s\S]*--- 3 ---/);
  const one = doc.extractText({ pages: [1] });
  assert.match(one, /^--- 2 ---/);
  assert.doesNotMatch(one, /Quarterly/);
});

test("findText and findTextOutsidePages", async () => {
  const doc = (await engine()).open(richPdf());
  const r = doc.findText("alpha");
  assert.equal(r.total, 3);
  assert.deepEqual(r.matches.map((m) => m.page), [0, 1, 1]);
  assert.equal(r.matches[0].rects.length, 1);
  assert.equal(doc.findText("ALPHA", { matchCase: true }).total, 0);
  assert.equal(doc.findText("alp", { wholeWord: true }).total, 0);
  assert.equal(doc.findText("al.ha", { regex: true, pages: [1] }).total, 2);
  assert.deepEqual(Object.keys(r.pageSizes), ["0", "1", "2"]);
  throwsCode(() => doc.findText(""), "INVALID_ARGUMENT");
  const out = doc.findTextOutsidePages([{ find: "Introduction" }, { find: "Wrivy" }]);
  assert.equal(out.outline, 1);
  assert.deepEqual(out.info, ["Author"]);
  assert.equal(out.formFields, 0);
});

test("previewParagraph renders without changing the document", async () => {
  const doc = (await engine()).open(richPdf());
  const before = doc.bytes;
  const p = paragraph(doc, 0, "first body");
  const pv = doc.previewParagraph({ ...p, runs: [{ text: "Preview only", style: style(p) }] }, { scale: 1 });
  assert.ok(isPng(pv.png));
  assert.ok(pv.glyphs.length >= 12);
  assert.equal(pv.unchanged, false);
  assert.equal(doc.bytes, before);
});

test("editParagraph, with expectText (STALE_CONTENT) and substitutions", async () => {
  const doc = (await engine()).open(richPdf());
  const p = paragraph(doc, 0, "first body");
  const r = doc.editParagraph({ ...p, runs: [{ text: "Rewritten: \u4E2D\u6587 and Latin.", style: style(p) }] });
  assert.equal(r.changed, true);
  assert.deepEqual(r.changedPages, [0]);
  assert.equal(r.layout.lineCount, 1);
  assert.ok(r.substitutions.some((s) => s.characters.includes("\u4E2D")));
  assert.match(doc.extractText({ pages: [0] }), /Rewritten: \u4E2D\u6587 and Latin\./);
  const q = paragraph(doc, 0, "closes the introduction");
  const err = throwsCode(() => doc.editParagraph({ ...q, runs: [{ text: "x", style: style(q) }] }, { expectText: "something else" }), "STALE_CONTENT");
  assert.ok(err instanceof StaleContentError);
  const ok = doc.editParagraph({ ...q, runs: [{ text: "Checked write.", style: style(q) }] }, { expectText: q.text });
  assert.equal(ok.changed, true);
  throwsCode(() => doc.editParagraph({ ...q, page: 7 }), "PAGE_OUT_OF_RANGE");
  throwsCode(() => doc.editParagraph({ ...q, runs: "text" }), "INVALID_ARGUMENT");
});

test("editParagraph lays out Arabic synchronously in Node (substitute mode)", async () => {
  const doc = (await engine()).open(syntheticPdf());
  const p = paragraph(doc, 0, "synthetic");
  const r = doc.editParagraph({ ...p, runs: [{ text: "مرحبا بالعالم", style: style(p) }] });
  assert.ok(r.layout.fonts.includes("NotoNaskhArabic"));
});

test("insertTextBox", async () => {
  const doc = (await engine()).open(syntheticPdf());
  const r = doc.insertTextBox({ page: 1, runs: [{ text: "A new text box", style: HELVETICA }], x: 72, y: 300, width: 200, angle: 0, lineHeight: 14, baseline: 11, align: "left" });
  assert.equal(r.changed, true);
  assert.deepEqual(r.changedPages, [1]);
  assert.match(doc.extractText({ pages: [1] }), /A new text box/);
  throwsCode(() => doc.insertTextBox({ page: 1, ids: [0], runs: [], x: 0, y: 0, width: 10, angle: 0, lineHeight: 10, baseline: 8, align: "left" }), "INVALID_ARGUMENT");
});

test("editTextSpan keeps the rest of the paragraph", async () => {
  const doc = (await engine()).open(richPdf());
  const p = paragraph(doc, 0, "closes the introduction");
  const dry = doc.editTextSpan(p, { start: 2, length: 6, replacement: "SECOND", dryRun: true });
  assert.equal(dry.changed, false);
  assert.equal(dry.predicted.text, "A SECOND paragraph closes the introduction.");
  const r = doc.editTextSpan(p, { start: 2, length: 6, replacement: "SECOND", expectText: p.text });
  assert.equal(r.changed, true);
  assert.match(doc.extractText({ pages: [0] }), /A SECOND paragraph closes/);
  throwsCode(() => doc.editTextSpan(p, { start: 0, length: 1, replacement: "x", expectText: "stale" }), "STALE_CONTENT");
  throwsCode(() => doc.editTextSpan(p, { start: "a" }), "INVALID_ARGUMENT");
});

test("editTableCells rewrites the lines of one cell", async () => {
  const doc = (await engine()).open(richPdf());
  const p = paragraph(doc, 1, "alpha appears");
  const baseline = p.y + p.baseline;
  const r = doc.editTableCells(p, { cells: [{ rows: [baseline], text: "cell text", box: [p.rect[0], p.rect[1], p.rect[2] + 50, p.rect[3]] }] });
  assert.equal(r.changed, true);
  assert.match(doc.extractText({ pages: [1] }), /cell text/);
});

test("replaceAll and replaceText", async () => {
  const doc = (await engine()).open(richPdf());
  const r = doc.replaceAll("alpha", "omega");
  assert.equal(r.count, 3);
  assert.deepEqual(r.changedPages, [0, 1]);
  assert.equal(doc.findText("omega").total, 3);
  assert.equal(doc.replaceAll("nothing-here", "x").changed, false);
  const only = doc.replaceAll("omega", "OMEGA", { matchCase: true, only: { page: 1, index: 1 } });
  assert.equal(only.count, 1);
  const dry = doc.replaceText("omega", "psi", { dryRun: true });
  assert.equal(dry.changed, false);
  assert.equal(dry.wouldReplace, 3, "matching ignores case by default");
  const mismatch = doc.replaceText("omega", "psi", { expected: 5 });
  assert.equal(mismatch.mismatch, true);
  assert.equal(mismatch.changed, false);
  const t = doc.replaceText("omega", "psi", { pages: [1], wholeWord: true, matchCase: true });
  assert.equal(t.count, 1);
  assert.deepEqual(t.changedPages, [1]);
  assert.equal(t.locations[0].page, 1);
  throwsCode(() => doc.replaceText("a", "b", { pages: [0, 2] }), "INVALID_ARGUMENT");
});

test("setTextFlow, listTextFlows, removeTextFlow", async () => {
  const doc = (await engine()).open(syntheticPdf());
  const runs = [{ text: "Linked frames carry this text across. ".repeat(6), style: HELVETICA }];
  const r = doc.setTextFlow({ frames: [{ page: 0, rect: [72, 300, 300, 360] }, { page: 1, rect: [72, 300, 300, 500] }], runs });
  assert.equal(r.changed, true);
  assert.equal(typeof r.id, "string");
  assert.deepEqual(r.changedPages, [0, 1]);
  const flows = doc.listTextFlows();
  assert.equal(flows.length, 1);
  assert.equal(flows[0].id, r.id);
  const u = doc.setTextFlow({ id: r.id, frames: [{ page: 0, rect: [72, 300, 400, 500] }], runs: [{ text: "Updated flow", style: HELVETICA }] });
  assert.equal(u.id, r.id);
  assert.match(doc.extractText({ pages: [0] }), /Updated fl ?ow/);
  const rm = doc.removeTextFlow(r.id);
  assert.equal(rm.changed, true);
  assert.equal(doc.listTextFlows().length, 0);
  throwsCode(() => doc.removeTextFlow("missing"), "NOT_FOUND");
});

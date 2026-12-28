// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { engine, richPdf, syntheticPdf, tinyPng, isPng, throwsCode } from "./helpers.mjs";

const textOf = (doc, page) => doc.extractText({ pages: [page] });

test("getPageSize and listPageSizes (rotation applied)", async () => {
  const doc = (await engine()).open(richPdf());
  assert.deepEqual(doc.getPageSize(0), { width: 612, height: 792 });
  assert.deepEqual(doc.getPageSize(2), { width: 792, height: 612 });
  assert.deepEqual(Object.keys(doc.listPageSizes()), ["0", "1", "2"]);
  assert.deepEqual(doc.listPageSizes([2]), { 2: { width: 792, height: 612 } });
  throwsCode(() => doc.getPageSize(3), "PAGE_OUT_OF_RANGE");
  throwsCode(() => doc.getPageSize(-1), "PAGE_OUT_OF_RANGE");
  throwsCode(() => doc.getPageSize(1.5), "INVALID_ARGUMENT");
});

test("deletePages keeps at least one page", async () => {
  const doc = (await engine()).open(richPdf());
  const r = doc.deletePages([1]);
  assert.equal(r.changed, true);
  assert.equal(r.pageCount, 2);
  assert.match(textOf(doc, 1), /Rotated page/);
  throwsCode(() => doc.deletePages([0, 1]), "INVALID_ARGUMENT");
  throwsCode(() => doc.deletePages([5]), "PAGE_OUT_OF_RANGE");
});

test("rotatePages", async () => {
  const doc = (await engine()).open(richPdf());
  const r = doc.rotatePages([0, 1], 90);
  assert.deepEqual(r.changedPages, [0, 1]);
  assert.deepEqual(doc.getPageSize(0), { width: 792, height: 612 });
  doc.rotatePages([0], -90);
  assert.deepEqual(doc.getPageSize(0), { width: 612, height: 792 });
  throwsCode(() => doc.rotatePages([0], 45), "INVALID_ARGUMENT");
});

test("reorderPages", async () => {
  const doc = (await engine()).open(richPdf());
  const r = doc.reorderPages([2, 0, 1]);
  assert.equal(r.pageCount, 3);
  assert.match(textOf(doc, 0), /Rotated page/);
  assert.match(textOf(doc, 1), /Quarterly Report/);
  throwsCode(() => doc.reorderPages([0, 0, 1]), "INVALID_ARGUMENT");
});

test("insertBlankPage", async () => {
  const doc = (await engine()).open(syntheticPdf());
  const r = doc.insertBlankPage(1, { width: 200, height: 300 });
  assert.deepEqual(r.changedPages, [1]);
  assert.equal(r.pageCount, 3);
  assert.deepEqual(doc.getPageSize(1), { width: 200, height: 300 });
  doc.insertBlankPage(3);
  assert.ok(Math.abs(doc.getPageSize(3).height - 841.89) < 0.01);
  throwsCode(() => doc.insertBlankPage(9), "PAGE_OUT_OF_RANGE");
});

test("duplicatePages", async () => {
  const doc = (await engine()).open(richPdf());
  const r = doc.duplicatePages([0], { at: 3 });
  assert.equal(r.pageCount, 4);
  assert.deepEqual(r.changedPages, [3]);
  assert.match(textOf(doc, 3), /Quarterly Report/);
});

test("insertPagesFrom, with a page subset and an encrypted source", async () => {
  const e = await engine();
  const doc = e.open(syntheticPdf());
  const r = doc.insertPagesFrom(richPdf(), { at: 1, pages: [2, 0] });
  assert.equal(r.pageCount, 4);
  assert.deepEqual(r.changedPages, [1, 2]);
  assert.match(textOf(doc, 1), /Rotated page/);
  assert.match(textOf(doc, 2), /Quarterly Report/);
  const enc = e.open(richPdf()).saveEncrypted({ userPassword: "pw" });
  throwsCode(() => doc.insertPagesFrom(enc, { at: 0 }), "PASSWORD_REQUIRED");
  assert.equal(doc.insertPagesFrom(enc, { at: 0, password: "pw" }).pageCount, 7);
  throwsCode(() => doc.insertPagesFrom(richPdf(), { at: 0, pages: [9] }), "PAGE_OUT_OF_RANGE");
});

test("replacePages", async () => {
  const doc = (await engine()).open(richPdf());
  const r = doc.replacePages([1], syntheticPdf());
  assert.equal(r.pageCount, 4);
  assert.match(textOf(doc, 1), /synthetic PDF test paragraph/);
  assert.match(textOf(doc, 3), /Rotated page/);
});

test("cropPages", async () => {
  const doc = (await engine()).open(richPdf());
  const r = doc.cropPages([0], [0, 0, 300, 400]);
  assert.deepEqual(r.changedPages, [0]);
  const s = doc.getPageSize(0);
  assert.ok(Math.abs(s.width - 300) < 0.5 && Math.abs(s.height - 400) < 0.5, JSON.stringify(s));
  throwsCode(() => doc.cropPages([0], [10, 10, 5, 5]), "INVALID_ARGUMENT");
});

test("extractPages returns a new file and leaves the document unchanged", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  const before = doc.bytes;
  const out = e.open(doc.extractPages([2, 0]));
  assert.equal(out.pageCount, 2);
  assert.match(out.extractText({ pages: [0] }), /Rotated page/);
  assert.equal(doc.bytes, before);
  assert.equal(doc.pageCount, 3);
});

test("splitDocument", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  const parts = doc.splitDocument([[0], [1, 2]]);
  assert.deepEqual(parts.map((b) => e.open(b).pageCount), [1, 2]);
  throwsCode(() => doc.splitDocument([]), "INVALID_ARGUMENT");
});

test("addStamp (text and image), listStamps, removeStamps", async () => {
  const doc = (await engine()).open(richPdf());
  const r = doc.addStamp({ pages: [0, 1], text: "Page {page} of {pages}", kind: "header", position: "footer", size: 9 });
  assert.deepEqual(r.changedPages, [0, 1]);
  assert.match(doc.extractText({ pages: [1] }), /Page 2 of 3/);
  doc.addStamp({ text: "DRAFT", kind: "watermark", opacity: 0.3, angle: 45 });
  doc.addStamp({ pages: [2], image: tinyPng(), kind: "watermark", opacity: 0.5 });
  const s = doc.listStamps();
  assert.deepEqual(s.header, [0, 1]);
  assert.deepEqual(s.watermark, [0, 1, 2]);
  const removed = doc.removeStamps(["header"], { pages: [0] });
  assert.equal(removed.removed, 1);
  assert.deepEqual(doc.listStamps().header, [1]);
  throwsCode(() => doc.removeStamps(["header"], { pages: [2] }), "NOT_FOUND");
  throwsCode(() => doc.addStamp({ pages: [0] }), "INVALID_ARGUMENT");
  assert.ok(isPng(doc.renderPage(0, { scale: 0.3 })));
});

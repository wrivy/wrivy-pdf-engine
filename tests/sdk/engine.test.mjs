// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { PdfEngine, PdfDocument, PasswordError, FontsNotReadyError, VERSION } from "../../src/index.mjs";
import { engine, richPdf, syntheticPdf, isPng, throwsCode, rejectsCode } from "./helpers.mjs";

test("VERSION is 2.0.1", () => {
  assert.equal(VERSION, "2.0.1");
});

test("PdfEngine.create validates options and the constructor is private", async () => {
  await rejectsCode(PdfEngine.create({ fonts: "maybe" }), "INVALID_ARGUMENT");
  await rejectsCode(PdfEngine.create({ historyLimit: -1 }), "INVALID_ARGUMENT");
  await rejectsCode(PdfEngine.create({ fontFetch: "yes" }), "INVALID_ARGUMENT");
  throwsCode(() => new PdfEngine(), "INVALID_ARGUMENT");
  const e = await PdfEngine.create({ fontFetch: false, historyLimit: 3 });
  assert.ok(e instanceof PdfEngine);
});

test("open: copies input, reports encrypted and broken files with typed errors", async () => {
  const e = await engine();
  const bytes = richPdf();
  const doc = e.open(bytes.buffer.slice(0));
  assert.ok(doc instanceof PdfDocument);
  assert.equal(doc.pageCount, 3);
  bytes.fill(0);
  assert.equal(doc.pageCount, 3, "the document does not share the caller's buffer");
  const enc = e.open(richPdf()).saveEncrypted({ userPassword: "s3cret" });
  const required = throwsCode(() => e.open(enc), "PASSWORD_REQUIRED");
  assert.ok(required instanceof PasswordError);
  throwsCode(() => e.open(enc, { password: "wrong" }), "WRONG_PASSWORD");
  assert.equal(e.open(enc, { password: "s3cret" }).pageCount, 3);
  throwsCode(() => e.open(new TextEncoder().encode("not a pdf at all")), "INVALID_PDF");
  throwsCode(() => e.open("text"), "INVALID_ARGUMENT");
});

test("repair rebuilds a truncated file and reports NO_PAGES when nothing loads", async () => {
  const e = await engine();
  const b = richPdf();
  const r = e.repair(b.slice(0, b.length - 120));
  assert.equal(r.pageCount, 3);
  assert.equal(r.loadablePages, 3);
  assert.equal(r.document.pageCount, 3);
  assert.match(r.document.extractText(), /Quarterly Report/);
  const { writePdf } = await import("../fixtures/rich.mjs");
  const hollow = writePdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Count 1 /Kids [9 0 R] >>"]);
  throwsCode(() => e.repair(hollow), "NO_PAGES");
});

test("createDocument makes blank pages of the requested size", async () => {
  const e = await engine();
  const doc = e.createDocument({ pageCount: 3, pageSize: { width: 300, height: 400 } });
  assert.equal(doc.pageCount, 3);
  assert.deepEqual(doc.getPageSize(2), { width: 300, height: 400 });
  const a4 = e.createDocument();
  assert.equal(a4.pageCount, 1);
  assert.ok(Math.abs(a4.getPageSize(0).width - 595.28) < 0.01);
  throwsCode(() => e.createDocument({ pageCount: 0 }), "INVALID_ARGUMENT");
});

test("createFromOcr builds a searchable PDF with an English title", async () => {
  const e = await engine();
  const doc = e.createFromOcr([
    { width: 400, height: 300, paragraphs: [{ text: "Recognised line \u4E2D\u6587", x: 20, y: 30, width: 300, size: 14 }] },
    { width: 400, height: 300, paragraphs: [] },
  ]);
  assert.equal(doc.pageCount, 2);
  assert.match(doc.extractText(), /Recognised line \u4E2D\u6587/);
  assert.equal(doc.getMetadata().title, "OCR text");
  assert.equal(doc.findText("Recognised").total, 1);
  throwsCode(() => e.createFromOcr([{ width: 1, height: 1 }]), "INVALID_ARGUMENT");
});

test("clearCaches and getStats", async () => {
  const e = await engine();
  const doc = e.open(syntheticPdf());
  doc.analyzePage(0);
  e.clearCaches();
  assert.equal(doc.analyzePage(0).paragraphs.length > 0, true);
  const s = e.getStats();
  assert.equal(typeof s.heapBytes, "number");
  assert.equal(typeof s.revisions, "number");
  assert.equal(typeof s.drafts, "number");
});

test("dispose closes everything; later calls throw DISPOSED", async () => {
  const e = await PdfEngine.create({ fontFetch: false });
  const doc = e.open(syntheticPdf());
  const draft = doc.openParagraphDraft(0);
  e.dispose();
  throwsCode(() => e.open(syntheticPdf()), "DISPOSED");
  throwsCode(() => doc.pageCount, "DISPOSED");
  throwsCode(() => draft.preview({ page: 0, ids: [], runs: [] }), "DRAFT_CLOSED");
  e.dispose(); // idempotent
});

test("fonts: importFont, addFallbackFont, listFallbackFonts, missingGlyphs, prepareText", async () => {
  const e = await engine();
  assert.deepEqual(e.missingGlyphs("abc \u4E2D\u6587"), []);
  assert.deepEqual(e.missingGlyphs("😀"), ["😀"]);
  const fs = await import("node:fs");
  const noto = new Uint8Array(fs.readFileSync(new URL("../../runtime/fonts/NotoSans-Regular.ttf", import.meta.url)));
  e.importFont("MyNoto", noto);
  throwsCode(() => e.importFont("", noto), "INVALID_ARGUMENT");
  assert.equal(e.addFallbackFont("TestFallback", noto), true);
  assert.equal(e.addFallbackFont("Broken", new Uint8Array([1, 2, 3])), false);
  assert.ok(e.listFallbackFonts().includes("TestFallback"));
  await e.prepareText("مرحبا بالعالم");
  await e.prepareText({ page: 0, ids: [], runs: [{ text: "नमस्ते", style: { font: "Helvetica", size: 12, color: "#000000", bold: false, italic: false } }] });
  // an imported font is usable in an edit
  const doc = e.open(syntheticPdf());
  const p = doc.analyzePage(0).paragraphs[0];
  const r = doc.editParagraph({ ...p, page: 0, ids: [p.id], runs: [{ text: "Imported font text", style: { ...p.runs[0].style, fontId: undefined, font: "MyNoto" } }] });
  assert.deepEqual(r.layout.fonts, ["MyNoto"]);
});

test("fonts: strict mode throws FONTS_NOT_READY until prepareText ran", async () => {
  const e = await PdfEngine.create({ fontFetch: false, fonts: "strict" });
  const doc = e.open(syntheticPdf());
  const p = doc.analyzePage(0).paragraphs[0];
  const payload = { ...p, page: 0, ids: [p.id], runs: [{ text: "ภาษาไทย ทดสอบ", style: p.runs[0].style }] };
  const err = throwsCode(() => doc.editParagraph(payload), "FONTS_NOT_READY");
  assert.ok(err instanceof FontsNotReadyError);
  assert.match(err.needs, /ภาษาไทย/);
  await e.prepareText(err.needs);
  const r = doc.editParagraph(payload);
  assert.equal(r.changed, true);
  assert.match(doc.extractText(), /ภาษาไทย/);
  assert.ok(isPng(doc.renderPage(0, { scale: 0.5 })));
});

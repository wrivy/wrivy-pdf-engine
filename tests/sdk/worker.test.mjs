// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// The worker client in a Node worker thread: the same methods, as promises.
import test from "node:test";
import assert from "node:assert/strict";
import { PdfEngineWorker, WorkerDocument, WorkerParagraphDraft, WorkerRevision } from "../../src/worker-client.mjs";
import { PdfEngine } from "../../src/index.mjs";
import { DOCUMENT_METHODS, ENGINE_METHODS } from "../../src/internal/protocol.mjs";
import { richPdf, syntheticPdf, tinyPng, isPng, rejectsCode, HELVETICA } from "./helpers.mjs";

let worker;
test.before(async () => {
  worker = await PdfEngineWorker.create({ fontFetch: false });
});
test.after(() => worker?.terminate());

test("the worker surface mirrors the in-process API", async () => {
  for (const m of ENGINE_METHODS) assert.equal(typeof worker[m], "function", m);
  const doc = await worker.open(richPdf());
  assert.ok(doc instanceof WorkerDocument);
  for (const m of DOCUMENT_METHODS) assert.equal(typeof doc[m], "function", m);
  const e = await PdfEngine.create({ fontFetch: false });
  const local = e.open(richPdf());
  for (const m of DOCUMENT_METHODS) assert.equal(typeof local[m], "function", `in-process ${m}`);
});

test("engine methods through the worker", async () => {
  const doc = await worker.createDocument({ pageCount: 2 });
  assert.equal(await doc.pageCount, 2);
  const ocr = await worker.createFromOcr([{ width: 300, height: 200, paragraphs: [{ text: "From OCR", x: 10, y: 10, width: 200, size: 12 }] }]);
  assert.match(await ocr.extractText(), /From OCR/);
  const b = richPdf();
  const repaired = await worker.repair(b.slice(0, b.length - 100));
  assert.equal(repaired.pageCount, 3);
  assert.ok(repaired.document instanceof WorkerDocument);
  assert.deepEqual(await worker.missingGlyphs("😀"), ["😀"]);
  assert.ok(Array.isArray(await worker.listFallbackFonts()));
  const fs = await import("node:fs");
  const noto = fs.readFileSync(new URL("../../runtime/fonts/NotoSans-Regular.ttf", import.meta.url));
  await worker.importFont("WorkerFont", new Uint8Array(noto));
  assert.equal(await worker.addFallbackFont("WorkerFallback", new Uint8Array(noto)), true);
  await worker.prepareText("مرحبا");
  await worker.clearCaches();
  const s = await worker.getStats();
  assert.equal(typeof s.heapBytes, "number");
  await rejectsCode(worker.open(new TextEncoder().encode("nope")), "INVALID_PDF");
});

test("document reads and writes through the worker match in-process results", async (t) => {
  // a fresh worker: fonts registered by other tests would change the layout
  const fresh = await PdfEngineWorker.create({ fontFetch: false });
  t.after(() => fresh.terminate());
  const doc = await fresh.open(richPdf());
  const e = await PdfEngine.create({ fontFetch: false });
  const local = e.open(richPdf());
  assert.equal(await doc.pageCount, local.pageCount);
  assert.deepEqual(await doc.analyzePage(0), local.analyzePage(0));
  assert.deepEqual(await doc.listFormFields(), local.listFormFields());
  assert.deepEqual(await doc.getOutline(), local.getOutline());
  const p = (await doc.analyzePage(0)).paragraphs[1];
  const payload = { ...p, page: 0, ids: [p.id], runs: [{ text: "Worker edit مرحبا", style: p.runs[0].style }] };
  const r = await doc.editParagraph(payload, { deterministic: true });
  const l = local.editParagraph(payload, { deterministic: true });
  assert.equal(r.changed, true);
  assert.deepEqual(r.changedPages, l.changedPages);
  assert.deepEqual(await doc.getBytes(), local.bytes, "deterministic writes give the same bytes in a worker");
  assert.ok(isPng(await doc.renderPage(0, { scale: 0.3 })));
  const raster = await doc.renderPageRaster(0, { scale: 0.2 });
  assert.ok(raster.pixels instanceof Uint8ClampedArray);
  assert.equal((await doc.addImage(1, tinyPng(), [10, 10, 50, 50])).imageId, 0);
  assert.equal((await doc.addAnnotation(1, { type: "note", at: [20, 20], contents: "via worker" })).changed, true);
  assert.equal((await doc.listAnnotations({ pages: [1] }))[0].contents, "via worker");
  assert.equal(await doc.undo(), true);
  assert.equal(await doc.redo(), true);
  const out = await doc.save();
  assert.equal(e.open(out).pageCount, 3);
  await rejectsCode(doc.renderPage(9), "PAGE_OUT_OF_RANGE");
  await rejectsCode(doc.editParagraph({ ...payload, runs: [{ text: "x", style: HELVETICA }] }, { expectText: "stale" }), "STALE_CONTENT");
  await doc.close();
  await rejectsCode(doc.pageCount, "DRAFT_CLOSED");
});

test("drafts, revisions, snapshot and onBytes through the worker", async () => {
  const doc = await worker.open(richPdf());
  const draft = await doc.openParagraphDraft(0);
  assert.ok(draft instanceof WorkerParagraphDraft);
  assert.equal(typeof draft.handle, "string");
  const model = await draft.model;
  const p = model.paragraphs[1];
  const payload = { ...p, page: 0, ids: [p.id], runs: [{ text: "Draft in worker", style: p.runs[0].style }] };
  assert.ok(isPng((await draft.preview(payload)).png));
  const prepared = await draft.prepare(payload, { scale: 0.4 });
  assert.ok(prepared.background.pixels.length > 0);
  await draft.close();
  let early = null;
  const r = await doc.editParagraph(payload, { snapshot: { scale: 0.4 }, onBytes: (b) => (early = b) });
  assert.ok(early instanceof Uint8Array && early.length > 0);
  assert.ok(r.revision instanceof WorkerRevision);
  const pages = await r.revision.pages;
  assert.equal(pages[0].page, 0);
  await doc.warmPage(0, { revision: r.revision });
  const rev = await doc.createRevision([1]);
  assert.ok((await rev.renderRegion(1, { scale: 1, clip: [0, 0, 40, 40] })).pixels.length > 0);
  await rev.release();
  const od = await doc.openObjectDraft();
  assert.ok(isPng((await od.preview(0, 0, [{ type: "opacity", opacity: 0.5 }], { scale: 0.3 })).png));
  await od.close();
  const flow = { frames: [{ page: 1, rect: [72, 300, 300, 400] }], runs: [{ text: "Worker flow", style: HELVETICA }] };
  const fd = await doc.openFlowDraft(flow);
  assert.ok(isPng((await fd.preview(flow)).png));
  await fd.close();
  await rejectsCode(fd.preview(flow), "DRAFT_CLOSED");
});

test("rasterEncoding bmp, reader worker, font notices", async () => {
  const w = await PdfEngineWorker.create({ fontFetch: false, rasterEncoding: "bmp", readerWorkers: 1 });
  try {
    const doc = await w.open(syntheticPdf());
    const r = await doc.renderRegion(0, { scale: 1, clip: [0, 0, 64, 32] });
    assert.ok(r.bmp instanceof Blob);
    assert.equal(r.width, 64);
    assert.equal(r.bmp.size, 124 + 64 * 32 * 4);
    // reader lane renders the current version after a write
    await doc.rotatePages([0], 90);
    const png = await doc.renderPage(0, { scale: 0.2 });
    assert.ok(isPng(png));
    const size = await doc.getPageSize(0);
    assert.equal(size.width, 792);
    const off = w.onFontNotice(() => {});
    assert.equal(typeof off, "function");
    off();
  } finally {
    w.terminate();
  }
});

test("a crash restarts the worker; terminate rejects pending calls", async () => {
  const w = await PdfEngineWorker.create({ fontFetch: false });
  const doc = await w.open(syntheticPdf());
  await rejectsCode(w.__simulateCrash(), "ENGINE_CRASHED");
  await rejectsCode(doc.analyzePage(0), "ENGINE_CRASHED");
  const again = await w.open(syntheticPdf());
  assert.equal(await again.pageCount, 2);
  const pending = again.renderPage(0, { scale: 2 });
  w.terminate();
  await rejectsCode(pending, "WORKER_TERMINATED");
  await rejectsCode(w.open(syntheticPdf()), "WORKER_TERMINATED");
  await rejectsCode(PdfEngineWorker.create({ fontFetch: () => null }), "INVALID_ARGUMENT");
});

test("errors keep the engine's own message as cause; stats report the allocation hook", async () => {
  const doc = await worker.open(richPdf());
  await doc.addImage(1, tinyPng(), [10, 10, 50, 50]);
  const err = await doc.editImage(1, 0, { type: "replace", bytes: new Uint8Array([1, 2, 3]) }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err?.code);
  assert.ok(err.cause instanceof Error && err.cause.message.length > 0);
  assert.equal(typeof (await worker.getStats()).allocationHook, "boolean");
  await doc.close();
});

test("a worker whose module cannot load reports it instead of hanging", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrivy-worker-"));
  // the entry of src/worker.mjs, next to a missing worker body
  fs.copyFileSync(new URL("../../src/worker.mjs", import.meta.url), path.join(dir, "worker.mjs"));
  const started = PdfEngineWorker.create({ fontFetch: false, workerUrl: new URL(`file://${path.join(dir, "worker.mjs")}`) });
  await rejectsCode(started, "UNSUPPORTED");
});

test("worker complex paragraph edit with engineResult strips internal writer handles", async () => {
  const doc = await worker.open(syntheticPdf());
  try {
    const { paragraphs } = await doc.analyzePage(0);
    const p = paragraphs[0];
    const res = await doc.editParagraph(
      { ...p, page: 0, ids: [p.id], runs: [{ text: "مرحبا 123", style: p.runs[0].style }], direction: "rtl", complexLayout: true },
      { engineResult: true },
    );
    assert.equal(res.changed, true);
    assert.equal("form" in (res.engineResult?.layout || {}), false);
  } finally {
    await doc.close();
  }
});

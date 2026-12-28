// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Compile-only check that the public typings describe the documented usage.
import { PdfEngine, PdfEngineError, OPTIMIZE_DEFAULTS, type PageModel, type WriteResult, type Revision } from "../types/index";
import { PdfEngineWorker, type WorkerDocument, type WorkerRevision, type Promisified } from "../types/worker-client";
import { recognizeText, type Recognizer } from "../types/ocr";

export async function inProcess(bytes: Uint8Array) {
  const engine = await PdfEngine.create({ fontFetch: false, fonts: "substitute", historyLimit: 10 });
  const doc = engine.open(bytes, { password: "" });
  const page: PageModel = doc.analyzePage(0);
  const p = page.paragraphs[0];
  const r = doc.editParagraph({ ...p, page: 0, ids: [p.id], runs: [{ text: "Hi", style: p.runs[0].style }] }, { expectText: p.text, snapshot: { scale: 2 } });
  const lines: number = r.layout.lineCount;
  const rev: Revision | undefined = r.revision;
  rev?.release({ keep: true });
  const w: WriteResult = doc.rotatePages([0], 90);
  const { count } = doc.replaceAll("a", "b", { matchCase: true });
  const fields = doc.listFormFields().map((f) => f.name);
  doc.setFormFieldValues({ [fields[0]]: "x" });
  const { id } = doc.addAnnotation(0, { type: "highlight", quads: [[0, 0, 10, 10]] });
  doc.removeAnnotations([{ page: 0, id }]);
  doc.editLinks([{ page: 0, type: "create", rect: [0, 0, 10, 10], target: { page: 1 } }]);
  doc.optimize({ ...OPTIMIZE_DEFAULTS, preset: "lossless" });
  const out: Uint8Array = doc.extractPages([0]);
  const draft = doc.openParagraphDraft(0);
  draft.preview({ ...p, page: 0, ids: [p.id] });
  draft.close();
  try {
    doc.renderPage(99);
  } catch (e) {
    if (e instanceof PdfEngineError && e.code === "PAGE_OUT_OF_RANGE") console.log(e.page);
  }
  return [lines, w.changed, count, out.length] as const;
}

export async function inWorker(bytes: Uint8Array) {
  const engine = await PdfEngineWorker.create({ rasterEncoding: "bmp", readerWorkers: 1 });
  const doc: WorkerDocument = await engine.open(bytes);
  const pages: number = await doc.pageCount;
  const model: PageModel = await doc.analyzePage(0);
  const r = await doc.editParagraph({ ...model.paragraphs[0], page: 0, ids: [0], runs: [] }, { snapshot: { scale: 1 } });
  const rev: WorkerRevision | undefined = r.revision;
  await doc.warmPage(0, { revision: rev });
  const draft = await doc.openParagraphDraft(0);
  const m: PageModel = await draft.model;
  await draft.close();
  const out: Uint8Array = await doc.save();
  engine.terminate();
  return [pages, m.width, out.length] as const;
}

// The worker client has exactly the in-process engine's methods, as promises.
type EngineSurface = Promisified<Omit<PdfEngine, "dispose">>;
export const sameEngineSurface = (w: PdfEngineWorker): EngineSurface => w;

export async function ocr(bytes: Uint8Array, recognizer: Recognizer) {
  const engine = await PdfEngine.create();
  const doc = engine.open(bytes);
  const page = await recognizeText(doc, 0, { recognizer, languages: ["eng"] });
  doc.addTextLayer([{ page: 0, lines: page.lines }]);
  return engine.createFromOcr([page]);
}

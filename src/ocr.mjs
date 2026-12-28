// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Optional OCR entry: "wrivy-pdf-engine/ocr".
//
// The main package ships no OCR engine or language data. This module renders
// a page with the engine, hands the image to a recognizer and converts the
// result into the shapes the main API accepts:
//   - engine.createFromOcr(pages)        → OcrPage (paragraphs)
//   - doc.addTextLayer([{ page, lines }]) → OcrTextLine[] (lines + words)
//
// A recognizer is any object with `recognize(image, { languages })`. The
// bundled adapter createTesseractRecognizer() uses the optional peer
// dependency "tesseract.js", which downloads its own language data.
import { PdfEngineError, invalid } from "./errors.mjs";

/**
 * @typedef {{ text: string, bbox: [number, number, number, number], words?: { text: string, bbox: [number, number, number, number] }[] }} RecognizedLine
 * @typedef {{ lines: RecognizedLine[], paragraphs?: { lines: RecognizedLine[] }[] }} Recognition
 * @typedef {{ recognize(image: { png: Uint8Array, width: number, height: number }, options: { languages: string[] }): Promise<Recognition> }} Recognizer
 */

/**
 * Recognizes the text of one page.
 * @param {import("../types/index").PdfDocument | import("../types/worker-client").WorkerDocument} doc
 * @param {number} page 0-based page index
 * @param {{ recognizer?: Recognizer, languages?: string[], scale?: number }} [options]
 */
export async function recognizeText(doc, page, options = {}) {
  if (!doc || typeof doc.renderPage !== "function") throw invalid("doc must be a PdfDocument or a WorkerDocument.");
  const recognizer = options.recognizer ?? (await defaultRecognizer());
  if (!recognizer || typeof recognizer.recognize !== "function") throw invalid("recognizer must have a recognize(image, options) method.");
  const scale = options.scale ?? 2;
  if (!(scale > 0 && scale <= 8)) throw invalid("scale must be greater than 0 and at most 8.");
  const languages = options.languages ?? ["eng"];
  if (!Array.isArray(languages) || !languages.length || !languages.every((l) => typeof l === "string" && l))
    throw invalid("languages must be a non-empty array of language codes.");
  const size = await doc.getPageSize(page);
  const png = await doc.renderPage(page, { scale });
  const width = Math.round(size.width * scale),
    height = Math.round(size.height * scale);
  const recognized = await recognizer.recognize({ png, width, height }, { languages });
  return toOcrResult(recognized, size, scale);
}

/** Recognizes pages and adds an invisible, searchable text layer to them. */
export async function addRecognizedTextLayer(doc, pages, options = {}) {
  if (!Array.isArray(pages) || !pages.length) throw invalid("pages must be a non-empty array of page indexes.");
  const layer = [];
  for (const page of pages) {
    const r = await recognizeText(doc, page, options);
    layer.push({ page, lines: r.lines });
  }
  const { recognizer, languages, scale, ...writeOptions } = options;
  void recognizer;
  void languages;
  void scale;
  return doc.addTextLayer(layer, writeOptions);
}

const px = (v, scale) => Math.round((v / scale) * 100) / 100;
const rectOf = (b, scale) => [px(b[0], scale), px(b[1], scale), px(b[2], scale), px(b[3], scale)];

/** Converts recognizer output (pixel boxes) into OcrPage + OcrTextLine[] (points). */
export function toOcrResult(recognized, size, scale) {
  if (!recognized || !Array.isArray(recognized.lines)) throw new PdfEngineError("INVALID_ARGUMENT", "The recognizer returned no lines.");
  const valid = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[2] > b[0] && b[3] > b[1];
  const lines = recognized.lines
    .filter((l) => l && typeof l.text === "string" && l.text.trim() && valid(l.bbox))
    .map((l) => ({
      text: l.text.replace(/\s+/g, " ").trim(),
      rect: rectOf(l.bbox, scale),
      ...(Array.isArray(l.words) && l.words.length
        ? { words: l.words.filter((w) => w && typeof w.text === "string" && w.text.trim() && valid(w.bbox)).map((w) => ({ text: w.text.trim(), rect: rectOf(w.bbox, scale) })) }
        : {}),
    }));
  const groups = Array.isArray(recognized.paragraphs) && recognized.paragraphs.length ? recognized.paragraphs.map((p) => p.lines || []) : recognized.lines.map((l) => [l]);
  const paragraphs = [];
  for (const group of groups) {
    const ls = group.filter((l) => l && typeof l.text === "string" && l.text.trim() && valid(l.bbox));
    if (!ls.length) continue;
    const x0 = Math.min(...ls.map((l) => l.bbox[0])),
      y0 = Math.min(...ls.map((l) => l.bbox[1])),
      x1 = Math.max(...ls.map((l) => l.bbox[2]));
    const heights = ls.map((l) => l.bbox[3] - l.bbox[1]).sort((a, b) => a - b);
    const lineH = heights[heights.length >> 1];
    const pitch = ls.length > 1 ? (ls[ls.length - 1].bbox[1] - ls[0].bbox[1]) / (ls.length - 1) : lineH * 1.25;
    const sizePt = Math.max(3, (lineH / scale) * 0.78);
    paragraphs.push({
      text: ls.map((l) => l.text.replace(/\s+/g, " ").trim()).join("\n"),
      x: px(x0, scale),
      y: px(y0, scale),
      width: Math.max(px(x1 - x0, scale), sizePt),
      size: Math.round(sizePt * 100) / 100,
      lineHeight: Math.round(Math.max(sizePt, pitch / scale) * 100) / 100,
    });
  }
  return { width: size.width, height: size.height, paragraphs, lines };
}

let tesseract = null;
async function defaultRecognizer() {
  tesseract ??= createTesseractRecognizer();
  return tesseract;
}

/**
 * Recognizer backed by the optional peer dependency "tesseract.js".
 * @param {{ workerOptions?: Record<string, unknown> }} [options]
 * @returns {Recognizer & { terminate(): Promise<void> }}
 */
export function createTesseractRecognizer(options = {}) {
  let workerPromise = null,
    langs = "";
  const load = async () => {
    try {
      return await import("tesseract.js");
    } catch {
      throw new PdfEngineError("UNSUPPORTED", 'OCR needs the optional package "tesseract.js" (npm install tesseract.js), or pass your own recognizer.');
    }
  };
  return {
    async recognize(image, { languages }) {
      const T = await load();
      const lang = languages.join("+");
      if (!workerPromise || langs !== lang) {
        if (workerPromise) await (await workerPromise).terminate();
        langs = lang;
        workerPromise = (T.createWorker ?? T.default.createWorker)(lang, 1, options.workerOptions ?? {});
      }
      const worker = await workerPromise;
      const input = typeof Buffer !== "undefined" ? Buffer.from(image.png) : new Blob([image.png], { type: "image/png" });
      const { data } = await worker.recognize(input, {}, { blocks: true, text: true });
      const box = (b) => [b.x0, b.y0, b.x1, b.y1];
      const paragraphs = [],
        lines = [];
      for (const block of data.blocks ?? [])
        for (const para of block.paragraphs ?? []) {
          const pl = (para.lines ?? []).map((l) => ({
            text: l.text ?? "",
            bbox: box(l.bbox),
            words: (l.words ?? []).map((w) => ({ text: w.text ?? "", bbox: box(w.bbox) })),
          }));
          lines.push(...pl);
          paragraphs.push({ lines: pl });
        }
      return { lines, paragraphs };
    },
    async terminate() {
      if (workerPromise) await (await workerPromise).terminate();
      workerPromise = null;
    },
  };
}

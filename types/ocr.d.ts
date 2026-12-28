// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Optional OCR entry of wrivy-pdf-engine ("wrivy-pdf-engine/ocr").
// The main package ships no OCR engine; recognition is done by a recognizer
// you pass in, or by the optional peer dependency "tesseract.js".
import type { OcrPage, OcrTextLine, PageIndex, PageSize, PdfDocument, WriteOptions, WriteResult } from "./index";
import type { WorkerDocument } from "./worker-client";

export interface RecognizedWord {
  text: string;
  /** Pixel box in the rendered image: [x0, y0, x1, y1]. */
  bbox: [number, number, number, number];
}
export interface RecognizedLine extends RecognizedWord {
  words?: RecognizedWord[];
}
export interface Recognition {
  lines: RecognizedLine[];
  /** Optional grouping of lines into paragraphs (used for OcrPage paragraphs). */
  paragraphs?: { lines: RecognizedLine[] }[];
}
export interface RecognizerImage {
  /** PNG of the page. */
  png: Uint8Array;
  width: number;
  height: number;
}
export interface Recognizer {
  recognize(image: RecognizerImage, options: { languages: string[] }): Promise<Recognition>;
}
export interface RecognizeOptions {
  /** Default: a tesseract.js recognizer (needs the optional "tesseract.js" package). */
  recognizer?: Recognizer;
  /** Recognizer language codes, e.g. ["eng"], ["chi_sim", "eng"]. Default ["eng"]. */
  languages?: string[];
  /** Render scale for recognition (default 2). */
  scale?: number;
}
/** An OcrPage (for engine.createFromOcr) plus lines (for doc.addTextLayer). */
export interface OcrResult extends OcrPage {
  lines: OcrTextLine[];
}

export declare function recognizeText(doc: PdfDocument | WorkerDocument, page: PageIndex, options?: RecognizeOptions): Promise<OcrResult>;
export declare function addRecognizedTextLayer(
  doc: PdfDocument | WorkerDocument,
  pages: PageIndex[],
  options?: RecognizeOptions & { skipExisting?: boolean } & WriteOptions,
): Promise<WriteResult & { added: number; skipped: number }>;
export declare function toOcrResult(recognition: Recognition, size: PageSize, scale: number): OcrResult;
export declare function createTesseractRecognizer(options?: { workerOptions?: Record<string, unknown> }): Recognizer & { terminate(): Promise<void> };

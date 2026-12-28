// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Wrivy PDF Engine: public in-process API (Node 20+, browsers, Web Workers).
//
//   import { PdfEngine } from "wrivy-pdf-engine";
//   const engine = await PdfEngine.create();
//   const doc = engine.open(bytes);
//   const page = doc.analyzePage(0);
//
// The same API runs off the main thread through "wrivy-pdf-engine/worker-client",
// where every method returns a promise of the same result.
export const VERSION = "2.0.1";

export { PdfEngine } from "./engine.mjs";
export { PdfDocument } from "./document.mjs";
export { ParagraphDraft, ObjectDraft, FlowDraft, Revision } from "./drafts.mjs";
export {
  ERROR_CODES,
  PdfEngineError,
  PasswordError,
  SignedDocumentError,
  StaleContentError,
  FontsNotReadyError,
  EngineCrashedError,
  OutOfMemoryError,
} from "./errors.mjs";

/** Defaults of optimize() / estimateOptimization() (preset "default"). */
export const OPTIMIZE_DEFAULTS = Object.freeze({
  imageQuality: 75,
  targetDpi: 150,
  downsampleFactor: 1.5,
  recompressImages: true,
  subsetFonts: true,
  removeUnused: true,
  objectStreams: true,
  removeThumbnails: true,
  minImageBytes: 8 * 1024,
  maxImagePixels: 40_000_000,
});

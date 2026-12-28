// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Shared helpers of the SDK tests.
import assert from "node:assert/strict";
import { PdfEngine } from "../../src/index.mjs";
import { richPdf, signedPdf, tinyPng } from "../fixtures/rich.mjs";
import { syntheticPdf } from "../fixtures/synthetic.mjs";

export { richPdf, signedPdf, tinyPng, syntheticPdf };

let shared = null;
/** One engine per test file (the kernel is loaded once per process anyway). */
export function engine() {
  return (shared ??= PdfEngine.create({ fontFetch: false }));
}
export const isPng = (b) => b instanceof Uint8Array && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
export const CJK = /[\u3000-\u9fff\uff00-\uffef]/;

/** Asserts `fn` throws a PdfEngineError with `code` and an English message. */
export function throwsCode(fn, code) {
  let err;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err, `expected ${code}, nothing was thrown`);
  assert.equal(err.name.endsWith("Error"), true);
  assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
  assert.doesNotMatch(err.message, CJK);
  if (err.detail) assert.doesNotMatch(err.detail, CJK);
  return err;
}
export async function rejectsCode(promise, code) {
  let err;
  try {
    await promise;
  } catch (e) {
    err = e;
  }
  assert.ok(err, `expected ${code}, nothing was thrown`);
  assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
  assert.doesNotMatch(err.message, CJK);
  return err;
}
/** A paragraph of `page` whose text contains `needle`, as an edit payload base. */
export function paragraph(doc, page, needle) {
  const p = doc.analyzePage(page).paragraphs.find((q) => q.text.includes(needle));
  assert.ok(p, `no paragraph with "${needle}" on page ${page}`);
  return { ...p, page, ids: [p.id] };
}
export const style = (p) => p.runs[0].style;
export const HELVETICA = { font: "Helvetica", size: 12, color: "#000000", bold: false, italic: false };

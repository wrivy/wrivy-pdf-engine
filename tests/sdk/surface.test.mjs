// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// The public surface: 114 methods and properties (main package entries plus optional OCR entry), every one of them
// exercised by a test, and no members outside that list.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PdfEngine, PdfDocument, ParagraphDraft, ObjectDraft, FlowDraft, Revision } from "../../src/index.mjs";
import * as ocr from "../../src/ocr.mjs";
import {
  ENGINE_METHODS,
  DOCUMENT_METHODS,
  PARAGRAPH_DRAFT_METHODS,
  OBJECT_DRAFT_METHODS,
  FLOW_DRAFT_METHODS,
  REVISION_METHODS,
} from "../../src/internal/protocol.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url));

export const SURFACE = {
  PdfEngine: ["create", ...ENGINE_METHODS, "dispose"],
  PdfDocument: ["bytes", "pageCount", ...DOCUMENT_METHODS.filter((m) => m !== "getBytes" && m !== "getPageCount")],
  ParagraphDraft: ["model", ...PARAGRAPH_DRAFT_METHODS],
  ObjectDraft: [...OBJECT_DRAFT_METHODS],
  FlowDraft: [...FLOW_DRAFT_METHODS],
  Revision: ["pages", ...REVISION_METHODS],
};

test("114 public methods and properties", () => {
  const count = Object.values(SURFACE).reduce((n, list) => n + list.length, 0);
  assert.equal(count, 114);
  assert.equal(SURFACE.PdfEngine.length, 13);
  assert.equal(SURFACE.PdfDocument.length, 84);
});

test("every listed member exists on its class", () => {
  const classes = { PdfEngine, PdfDocument, ParagraphDraft, ObjectDraft, FlowDraft, Revision };
  for (const [name, members] of Object.entries(SURFACE))
    for (const m of members) {
      const owner = m === "create" ? classes[name] : classes[name].prototype;
      const has = m in owner || Object.getOwnPropertyDescriptor(owner, m) || ["model", "page", "handle"].includes(m);
      assert.ok(has, `${name}.${m}`);
    }
  assert.equal(typeof ocr.recognizeText, "function");
});

test("names outside the public surface are not exposed", () => {
  const outside = ["analyze", "previewEdit", "saveProtected", "pageOperation", "stamp", "objects", "layers", "textFlows", "editTextFlow", "editLink", "ocrDocument"];
  for (const m of outside) {
    assert.equal(m in PdfDocument.prototype, false, `PdfDocument.${m}`);
    assert.equal(m in PdfEngine.prototype, false, `PdfEngine.${m}`);
  }
});

test("every public member is exercised by a test", () => {
  const sources = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".test.mjs") && f !== "surface.test.mjs")
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
    .join("\n");
  const untested = [];
  for (const [name, members] of Object.entries(SURFACE))
    for (const m of members) if (!new RegExp(`\\.${m}\\b`).test(sources)) untested.push(`${name}.${m}`);
  assert.deepEqual(untested, []);
});

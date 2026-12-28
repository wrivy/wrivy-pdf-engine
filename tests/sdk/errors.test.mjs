// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Errors: kernel messages map to stable codes and public messages.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ERROR_CODES, PdfEngineError, PasswordError, SignedDocumentError, StaleContentError, FontsNotReadyError, EngineCrashedError, OutOfMemoryError } from "../../src/index.mjs";
import { translate, KERNEL_MESSAGE_PATTERNS } from "../../src/internal/messages.mjs";
import { toEngineError } from "../../src/internal/kernel.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CJK = /[\u3000-\u9fff\uff00-\uffef]/;

function kernelMessages() {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!["pdfium", "shaping", "vendor", "cmaps", "fonts", "icc"].includes(e.name)) walk(p);
      } else if (e.name.endsWith(".mjs")) {
        const src = fs.readFileSync(p, "utf8");
        for (const m of src.matchAll(/new (?:Range|Type)?Error\(\s*(`[^`]*`|"[^"]*"|'[^']*')/g)) out.push({ file: path.relative(root, p), literal: m[1] });
      }
    }
  };
  walk(path.join(root, "runtime/engine"));
  return out;
}
/** A concrete sample message for a literal, with template slots filled. */
function sample(literal) {
  return literal
    .slice(1, -1)
    .replace(/\$\{cp[^}]*\}/g, "4E2D")
    .replace(/\$\{[^}]*page[^}]*\}/gi, "3")
    .replace(/\$\{[^}]*(?:index|idx|overset)[^}]*\}/gi, "2")
    .replace(/\$\{[^}]*\?[^}]*\}/g, "height")
    .replace(/\$\{[^}]*\}/g, "X");
}

test("kernel error messages are English and every translation matches one", () => {
  const msgs = kernelMessages();
  assert.deepEqual(msgs.filter((m) => CJK.test(m.literal)), [], "kernel messages are English");
  // vector-edit.mjs builds this one from a label: label + " must be a finite number"
  const samples = [...msgs.map((m) => sample(m.literal)), "Stroke width must be a finite number"];
  const stale = KERNEL_MESSAGE_PATTERNS.filter((re) => !samples.some((s) => re.test(s)));
  assert.deepEqual(stale.map(String), [], "every table entry matches a message the kernel throws");
  const mapped = msgs.filter((m) => translate(sample(m.literal)));
  assert.ok(mapped.length > 100, `found ${mapped.length} mapped messages`);
  for (const m of mapped) {
    const t = translate(sample(m.literal));
    assert.ok(ERROR_CODES.includes(t.code), t.code);
    assert.doesNotMatch(t.message, CJK);
  }
});

test("toEngineError maps codes, classes and unknown messages", () => {
  assert.equal(toEngineError(new Error("ENGINE_STALE: the paragraph changed before the write; nothing was written")).code, "STALE_CONTENT");
  assert.ok(toEngineError(new Error("SIGNED: this PDF is digitally signed and an incremental save keeps the original content.")) instanceof SignedDocumentError);
  assert.ok(toEngineError(new Error("The correct document password is required")) instanceof PasswordError);
  assert.ok(toEngineError(new Error("The layer does not exist")) instanceof StaleContentError);
  assert.ok(toEngineError(new WebAssembly.RuntimeError("unreachable")) instanceof EngineCrashedError);
  assert.ok(toEngineError(new Error("renderer out of memory (5 bytes)")) instanceof OutOfMemoryError);
  const f = toEngineError(new Error('No loaded font covers "م". Import a TTF/OTF font that contains these characters; missing glyphs are never saved as boxes.'), { needs: "مرحبا" });
  assert.ok(f instanceof FontsNotReadyError);
  assert.equal(f.needs, "مرحبا");
  const unknown = toEngineError(new Error("some kernel error never seen before"));
  assert.equal(unknown.code, "UNSUPPORTED");
  assert.equal(unknown.message, "The engine could not complete the operation.");
  assert.equal(unknown.detail, "some kernel error never seen before", "an unknown kernel message is kept as detail only");
  assert.equal(toEngineError(new Error("garbage"), { parsing: true }).code, "INVALID_PDF");
});

test("error classes carry code, detail, page and serialize to JSON", () => {
  const e = new PdfEngineError("PAGE_OUT_OF_RANGE", "Page index 4 is out of range.", { page: 4, detail: "more" });
  assert.ok(e instanceof Error);
  assert.deepEqual(e.toJSON(), { name: "PdfEngineError", code: "PAGE_OUT_OF_RANGE", message: "Page index 4 is out of range.", detail: "more", page: 4 });
  assert.equal(new Set(ERROR_CODES).size, ERROR_CODES.length);
});

test("the documented error-code table lists exactly ERROR_CODES", () => {
  const doc = fs.readFileSync(path.join(root, "docs/errors.md"), "utf8");
  const listed = [...doc.matchAll(/^\| `([A-Z_]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual([...listed].sort(), [...ERROR_CODES].sort());
});

test("cause carries the underlying engine error", async () => {
  const { engine, richPdf, tinyPng } = await import("./helpers.mjs");
  const doc = (await engine()).open(richPdf());
  doc.addImage(1, tinyPng(), [10, 10, 50, 50]);
  try {
    doc.editImage(1, 0, { type: "replace", bytes: new Uint8Array([1, 2, 3]) });
    assert.fail("expected an error");
  } catch (e) {
    assert.ok(e.code);
    assert.ok(e.cause instanceof Error && e.cause.message.length > 0);
    assert.doesNotMatch(e.message, /[\u3000-\u9fff]/, "the public message stays English");
  }
});

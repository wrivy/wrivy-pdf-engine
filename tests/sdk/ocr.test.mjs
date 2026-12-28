// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// The optional OCR entry with a recognizer supplied by the test (the main
// package ships no OCR engine).
import test from "node:test";
import assert from "node:assert/strict";
import { recognizeText, addRecognizedTextLayer, toOcrResult, createTesseractRecognizer } from "../../src/ocr.mjs";
import { PdfEngineWorker } from "../../src/worker-client.mjs";
import { engine, rejectsCode } from "./helpers.mjs";

/** A fake recognizer that "reads" two lines and checks the image it got. */
function fakeRecognizer(seen) {
  return {
    async recognize(image, { languages }) {
      seen.push({ image, languages });
      return {
        lines: [
          { text: "Invoice  number 42", bbox: [80, 80, 600, 120], words: [{ text: "Invoice", bbox: [80, 80, 260, 120] }, { text: "number", bbox: [280, 80, 460, 120] }, { text: "42", bbox: [480, 80, 600, 120] }] },
          { text: "Total due", bbox: [80, 140, 400, 180] },
        ],
        paragraphs: [{ lines: [{ text: "Invoice number 42", bbox: [80, 80, 600, 120] }, { text: "Total due", bbox: [80, 140, 400, 180] }] }],
      };
    },
  };
}

test("recognizeText renders the page and converts pixel boxes to points", async () => {
  const doc = (await engine()).createDocument({ pageSize: { width: 400, height: 300 } });
  const seen = [];
  const r = await recognizeText(doc, 0, { recognizer: fakeRecognizer(seen), languages: ["eng", "deu"], scale: 2 });
  assert.equal(seen[0].image.width, 800);
  assert.equal(seen[0].image.png[1], 0x50);
  assert.deepEqual(seen[0].languages, ["eng", "deu"]);
  assert.equal(r.width, 400);
  assert.deepEqual(r.lines[0].rect, [40, 40, 300, 60]);
  assert.equal(r.lines[0].text, "Invoice number 42");
  assert.equal(r.lines[0].words.length, 3);
  assert.equal(r.paragraphs.length, 1);
  assert.equal(r.paragraphs[0].text, "Invoice number 42\nTotal due");
  // the result feeds createFromOcr directly
  const rebuilt = (await engine()).createFromOcr([r]);
  assert.match(rebuilt.extractText(), /Invoice number 42/);
});

test("addRecognizedTextLayer makes pages searchable (in-process and worker documents)", async () => {
  const doc = (await engine()).createDocument({ pageCount: 2, pageSize: { width: 400, height: 300 } });
  const r = await addRecognizedTextLayer(doc, [0, 1], { recognizer: fakeRecognizer([]) });
  assert.equal(r.added, 4);
  assert.deepEqual(r.changedPages, [0, 1]);
  assert.equal(doc.findText("Total due").total, 2);
  const w = await PdfEngineWorker.create({ fontFetch: false });
  try {
    const wd = await w.createDocument({ pageSize: { width: 400, height: 300 } });
    const wr = await addRecognizedTextLayer(wd, [0], { recognizer: fakeRecognizer([]) });
    assert.equal(wr.added, 2);
    assert.equal((await wd.findText("Invoice")).total, 1);
  } finally {
    w.terminate();
  }
});

test("toOcrResult drops empty and malformed lines", () => {
  const r = toOcrResult({ lines: [{ text: " ", bbox: [0, 0, 10, 10] }, { text: "ok", bbox: [0, 0, 20, 10] }, { text: "bad", bbox: [5, 5, 1, 1] }] }, { width: 100, height: 100 }, 1);
  assert.deepEqual(r.lines.map((l) => l.text), ["ok"]);
  assert.equal(r.paragraphs.length, 1);
});

test("without tesseract.js the default recognizer reports UNSUPPORTED", async (t) => {
  try {
    await import("tesseract.js");
    t.skip("tesseract.js is installed");
    return;
  } catch {}
  const doc = (await engine()).createDocument();
  await rejectsCode(recognizeText(doc, 0), "UNSUPPORTED");
  await rejectsCode(createTesseractRecognizer().recognize({ png: new Uint8Array(), width: 1, height: 1 }, { languages: ["eng"] }), "UNSUPPORTED");
  await rejectsCode(recognizeText(doc, 0, { recognizer: {} }), "INVALID_ARGUMENT");
});

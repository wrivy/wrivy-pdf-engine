// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// node examples/node/ocr-recognizer.mjs
// The optional OCR entry with your own recognizer (here a stand-in that
// "recognizes" fixed lines). With `npm install tesseract.js`, pass
// createTesseractRecognizer() instead.
import { PdfEngine } from "../../src/index.mjs";
import { recognizeText, addRecognizedTextLayer } from "../../src/ocr.mjs"; // "wrivy-pdf-engine/ocr"

const recognizer = {
  async recognize({ width, height }, { languages }) {
    console.log(`recognizer got a ${width}×${height} PNG, languages ${languages}`);
    return {
      lines: [
        { text: "INVOICE 2024-117", bbox: [100, 100, 700, 150], words: [{ text: "INVOICE", bbox: [100, 100, 400, 150] }, { text: "2024-117", bbox: [430, 100, 700, 150] }] },
        { text: "Amount due: 1,250.00", bbox: [100, 200, 800, 240] },
      ],
    };
  },
};
const engine = await PdfEngine.create({ fontFetch: false });
const scan = engine.createDocument({ pageSize: { width: 595, height: 842 } });
const result = await recognizeText(scan, 0, { recognizer, languages: ["eng"] });
console.log("lines:", result.lines.map((l) => `${l.text} @ ${l.rect.map(Math.round)}`));
await addRecognizedTextLayer(scan, [0], { recognizer });
console.log(`searchable now: ${scan.findText("INVOICE").total} hit(s) for "INVOICE"`);
const rebuilt = engine.createFromOcr([result]);
console.log(rebuilt.extractText().trim());

# OCR (optional entry)

The main package contains no OCR engine and no language data. It builds searchable PDFs from OCR results that the application supplies:

- `engine.createFromOcr(pages: OcrPage[])`: a new text-only PDF laid out like the scan.
- `doc.addTextLayer(pages: OcrTextPage[])`: an invisible (render mode 3), searchable text layer on existing pages, aligned to recognised lines and words.

The separate entry `wrivy-pdf-engine/ocr` connects a recognizer to those two methods. It works with in-process documents and worker documents alike.

```js
import { PdfEngine } from "wrivy-pdf-engine";
import { recognizeText, addRecognizedTextLayer, createTesseractRecognizer } from "wrivy-pdf-engine/ocr";

const engine = await PdfEngine.create();
const doc = engine.open(scanBytes);

// tesseract.js is an optional peer dependency: npm install tesseract.js
const recognizer = createTesseractRecognizer();
const page0 = await recognizeText(doc, 0, { recognizer, languages: ["eng", "chi_sim"], scale: 2 });
// page0: { width, height, paragraphs: OcrParagraph[], lines: OcrTextLine[] }

doc.addTextLayer([{ page: 0, lines: page0.lines }]);  // searchable scan
const rebuilt = engine.createFromOcr([page0]);        // or a clean text PDF

// both steps at once, for several pages:
await addRecognizedTextLayer(doc, [1, 2], { recognizer, languages: ["eng"] });
await recognizer.terminate();
```

## Bring your own recognizer

Any object with `recognize(image, { languages })` works: a cloud OCR service, a native binding, a model in a WebGPU worker. `image` is `{ png, width, height }` (the page rendered at `scale`); return pixel boxes in that image:

```js
const recognizer = {
  async recognize({ png, width, height }, { languages }) {
    const result = await myOcrService(png, languages);
    return {
      lines: result.lines.map((l) => ({
        text: l.text,
        bbox: [l.x0, l.y0, l.x1, l.y1],
        words: l.words?.map((w) => ({ text: w.text, bbox: [w.x0, w.y0, w.x1, w.y1] })),
      })),
      paragraphs: result.blocks?.map((b) => ({ lines: b.lines.map(/* same shape */) })),
    };
  },
};
```

`toOcrResult(recognition, pageSize, scale)` converts such a result into points without rendering anything.

Without `tesseract.js` installed and without a `recognizer` option, `recognizeText()` rejects with `UNSUPPORTED`.

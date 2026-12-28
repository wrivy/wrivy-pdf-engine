# Wrivy PDF Engine

A JavaScript library for reading, editing, and generating PDF files in Node.js and browsers. It edits text in the page content stream using the document's own fonts, and keeps the source glyph IDs, line matrices, and drawing order.

- The kernel is written in JavaScript (parsing, writing, fonts and CMaps, text extraction, the content interpreter, and redaction). Rasterization uses the BSD-licensed PDFium WebAssembly build.
- It runs in Node.js 20+, modern browsers, and Web Workers. Documents are processed locally and are never uploaded.
- Chinese, Japanese, Korean, Arabic, Hebrew, Indic scripts, and other scripts are supported through the bundled Noto fonts and HarfBuzz shaping. When a glyph is missing, the engine can download a pinned version of the font it needs. This download can be turned off.
- The same API can be used in two ways: synchronous calls in the current process (`PdfEngine`), or asynchronous calls in a worker (`PdfEngineWorker`). The worker client has the same method names and arguments, and each method returns a Promise.
- 114 public methods cover paragraph editing, pages, rendering, objects, images, links, annotations, forms, the outline, layers, redaction, the OCR text layer, optimization, PDF/A, fonts, the structure tree, and interactive drafts.

## Installation

```sh
npm install wrivy-pdf-engine
```

## Getting started (Node.js, synchronous calls in the current process)

```js
import fs from "node:fs";
import { PdfEngine } from "wrivy-pdf-engine";

const engine = await PdfEngine.create();          // The only call that needs await (it loads the WebAssembly modules).
const doc = engine.open(fs.readFileSync("in.pdf"));

const page = doc.analyzePage(0);                   // Paragraph model: text, styles, and geometry.
const p = page.paragraphs[0];
const r = doc.editParagraph({
  ...p,                                            // Original position, width, line spacing, and alignment.
  page: 0,
  ids: [p.id],                                     // Passing several ids merges those paragraphs.
  runs: [{ text: "New paragraph text", style: p.runs[0].style }],
});
console.log(r.changed, r.changedPages, r.layout.lineCount);

doc.replaceAll("2025", "2026");
doc.rotatePages([1], 90);
doc.setFormFieldValues({ name: "Jane Doe", agree: true });
doc.addAnnotation(0, { type: "highlight", quads: [[72, 90, 300, 104]] });
fs.writeFileSync("out.pdf", doc.save());
```

The following conventions apply to every method:

- Page numbers start at 0, in arguments and in results.
- Coordinates are in points in display space. The origin is the top-left corner, y increases downward, and the page rotation is already applied. A `Rect` is `[x0, y0, x1, y1]`.
- Every write returns `{ changed, changedPages, pageCount, ... }`. `changed: false` means that the document did not change; it is not an error.
- Writes are atomic. If a write throws, the document is left as it was. `undo()` and `redo()` keep 50 steps by default.
- Errors are instances of `PdfEngineError` or one of its subclasses, with a stable `code` and an English message. See [Error codes](docs/errors.md).

## Browsers (a worker is recommended so that the UI is not blocked)

```js
import { PdfEngineWorker } from "wrivy-pdf-engine/worker-client";

const engine = await PdfEngineWorker.create();
const doc = await engine.open(await file.arrayBuffer());
const page = await doc.analyzePage(0);               // Same name and arguments as the in-process call; returns a Promise.
const png = await doc.renderPage(0, { scale: 2 });
const out = await doc.save();
engine.terminate();
```

In Node.js, `PdfEngineWorker` uses `worker_threads` and works the same way. See [Using the worker](docs/worker.md).

Deployment requirements:

- Serve the whole package directory over HTTP(S), and keep `runtime/` in the same position relative to `src/`. Alternatively, set `runtimeUrl` to a copy of `runtime/` on a CDN. WebAssembly files must be served with the `application/wasm` MIME type.
- The engine loads fonts, CMaps, and WebAssembly files relative to `import.meta.url`. In a bundler such as Vite or webpack, exclude this package from pre-bundling or mark it as an external resource, or copy `node_modules/wrivy-pdf-engine` unchanged into your static directory.

## Fonts

Calls in the current process are synchronous. The default is `fonts: "substitute"`, which lays out text with the fallback fonts that are already loaded. In Node.js, the bundled fonts needed for complex scripts (such as Arabic, Hindi, and Thai) are loaded synchronously from disk. In a browser, call `await engine.prepareText(text)` before an in-process call, or use the worker, which loads the fonts it needs before each call. With `fonts: "strict"`, a call throws `FONTS_NOT_READY` when the fonts it needs are not ready, and `error.needs` lists the text that needs to be prepared.

## OCR (optional entry point)

The main package does not include an OCR engine or language data. It accepts recognition results that the application passes in (`engine.createFromOcr()` and `doc.addTextLayer()`). The optional entry point `wrivy-pdf-engine/ocr` renders pages, calls a recognizer, and converts its results. You can supply your own recognizer or install the optional `tesseract.js` package. See [OCR](docs/ocr.md).

## Documentation

- [Guide by area](docs/guide.md): usage and examples for each area
- [API reference](docs/API.md): signatures of all 114 methods
- [Using the worker](docs/worker.md)
- [Error codes](docs/errors.md)
- [Roadmap](docs/roadmap.md), including signature creation
- [OCR entry point](docs/ocr.md)
- Runnable examples: [examples/](examples/)

## Licensing and Corresponding Source

Copyright (C) 2026 Wrivy. The first-party engine code is licensed under the
GNU Affero General Public License, version 3 only (`AGPL-3.0-only`, full text in
[LICENSE](LICENSE)), or under a separate commercial licence from Wrivy (see
[COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md)).

**Corresponding Source (AGPL-3.0 Section 6(d)).** The npm package and the
`dist/` build ship the first-party JavaScript as readable, unminified source,
together with the generator scripts in `scripts/` that produce the derived data
tables. The complete Corresponding Source for every published version is
available at no charge from the public repository
https://github.com/wrivy/wrivy-pdf-engine, where each release is tagged with its
version number (for example `v2.0.1`). If you received this software in object
code form and cannot reach that repository, write to `support@wrivy.com` and we
will tell you where to obtain the Corresponding Source for your version.

If you modify this software and let users interact with it over a network,
AGPL-3.0 Section 13 requires you to offer those users the Corresponding Source of
your modified version.

Companies and developers who do not want to meet the source code obligations of
AGPL-3.0 can request a commercial licence from Wrivy. See
[COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md) or write to `support@wrivy.com`.

Third-party components keep their own licences. The code and data components
(PDFium, FreeType, HarfBuzz, Mozilla `pdf.js` components, and others) are under
permissive licences. The bundled fonts (Liberation, Noto, and others) are under
the SIL Open Font License 1.1 and are distributed alongside the engine as
separately licensed files; they may not be sold on their own. The upstream
repositories and revisions of the prebuilt WebAssembly modules are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Please read [CONTRIBUTING.md](CONTRIBUTING.md) before contributing code. A
Contributor License Agreement (CLA) must be signed before a contribution is merged.

## Development

The source is in `src/` and `runtime/engine/`. The runtime assets, fonts, and
third-party licenses are included in the repository. The `dist/` build output is
not committed to Git.

```sh
npm ci
npm test                        # SDK tests (every public method on real PDFs) and kernel tests
npm run typecheck               # tsc checks of the type declarations and examples
npm run build                   # Builds dist/ and runs a smoke test on the built package
npm run examples                # Runs every example in examples/node
npm run pack:release            # Builds the npm tarball in dist/
```

The optional browser worker smoke test requires Playwright and Chromium. After
installing them, run `npm run test:browser`. You can set `PLAYWRIGHT_MODULE` to
choose the Playwright module and `CHROMIUM_EXECUTABLE` to use a local Chromium
executable.

The tests use inputs that are generated from the repository (`tests/fixtures/`)
and do not depend on external files.

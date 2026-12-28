# Changelog

## 2.0.1 (2026-12-28)

Open-source release under `AGPL-3.0-only`, with commercial licensing available.

- One API for every host. In-process calls are synchronous, and the worker client (`PdfEngineWorker`) has the same method names, arguments and results, returned as promises. The worker runs in browsers and in Node.js worker threads, and supports an optional reader worker, BMP raster transport and automatic restart after a crash.
- 114 public members, grouped by area: engine and fonts, saving and protection, signatures (verification), metadata, undo and redo, page operations, rendering, text analysis and editing, text flows, objects, images, links, annotations, forms, outline, layers, redaction, OCR text layer, optimization, PDF/A, document fonts, structure tree, and interactive drafts and revisions.
- The members include `createDocument`, `getMetadata`, `redo`, `close`, `dispose`, `splitDocument`, `extractImage`, `listAnnotations`, `addAnnotation`, `removeAnnotations`, `listFormFields`, `setFormFieldValues`, `validatePdfA` and `listFonts`.
- Pages are 0-based everywhere. Every write returns `{ changed, changedPages, pageCount }` and accepts the `deterministic`, `snapshot` and `onBytes` options.
- Errors are typed (`PdfEngineError` and its subclasses) and have stable codes and English messages.
- `extractPages` returns a new file and leaves the document unchanged. `optimize({ preset: "lossless" })` compresses without loss. `editParagraph(…, { expectText })` checks the current paragraph text before it writes.
- The optional OCR entry point `wrivy-pdf-engine/ocr` uses a recognizer supplied by the host or the optional peer dependency `tesseract.js`. The main package ships no OCR data.
- Signature creation is not included (see docs/roadmap.md).
- Content cache: when identical bytes are opened again, or published as a revision, the engine reuses one parsed copy together with its analyses. `clearCaches()` keeps published revisions and drafts.
- Worker: `create()` rejects with `UNSUPPORTED` when the worker modules cannot load. The `fontBaseUrl` create option sets where fonts are loaded from. The bundled fallback font is fetched through Cache Storage. Allocation failures are reported as `OUT_OF_MEMORY` (see `getStats().allocationHook`).
- Errors keep the underlying engine error as `cause`, and font notices keep the engine's wording as `detail`.
- Interactive hosts: `editParagraph(…, { draft, substitutions: false })`, `warmPage(page, { forEditing })` (returns a boolean), `createRevision(…, { fast })` and `snapshot.fast` (raster page images, with a 1x base under a sharp region). Revision images for one-page revisions are rasters.
- Engine protocol options for hosts that call the engine through its own protocol: `engineResult: true` (engine-shaped results), `redact(…, { removeLinks: false })` and `createFromOcr(…, { title: null })` (see docs/API.md).
- The package has no `./runtime/*` export. Browser hosts serve `src/` and `runtime/` as static files (see docs/worker.md, "Hosting the runtime").
- Packaging: `npm run build` and `npm run pack:release` ship the first-party source unminified. The package includes the generator scripts for the derived data tables (`scripts/build-encodings.mjs`, `scripts/build-glyph-fallback.mjs` and `scripts/build-scripts-table.mjs`). The build script itself is not packaged.
- `scripts/build-scripts-table.mjs` generates `runtime/engine/shaping/scripts.mjs` from the UCD 17.0.0 files `Scripts.txt` and `PropertyValueAliases.txt`. The table is readable source.
- Fonts: the OS/2 serif check follows the OpenType `sFamilyClass` definition, in which class ID 8 (Sans Serif) is the only non-serif class. Faces in classes 9 (Ornamentals), 10 (Scripts), 12 (Symbolic), the reserved classes, and faces without a classification are reported as serif.
- Licensing documentation: third-party copyright lines and SPDX identifiers, upstream repositories and revisions for the prebuilt WebAssembly modules, the fast_float notice for the PDFium build, Liberation font versions and checksums, an AGPL-3.0 Section 6(d) note in the README, and the OFL-1.1 font notices.

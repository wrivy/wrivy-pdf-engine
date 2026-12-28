# Guide

Usage by area. Every snippet is in-process (`PdfEngine`); with the worker client (`PdfEngineWorker`) add `await` to each call. Signatures are listed in [API.md](API.md).

```js
import { PdfEngine } from "wrivy-pdf-engine";
const engine = await PdfEngine.create({ fontFetch: false });
const doc = engine.open(bytes);
```

## Conventions

- **Pages are 0-based**, in arguments and results.
- **Coordinates** are display-space points: origin top-left, y down, page rotation applied. `Rect = [x0, y0, x1, y1]`. `analyzePage()`, `findText()`, annotation and link rectangles all use this space.
- **Writes** return a `WriteResult`: `{ changed, changedPages, pageCount }` plus fields of their own. `changed: false` means the document did not change (no undo step), and it is not an error. A write that throws leaves the document unchanged.
- **Options objects**: required inputs are positional (page, target id, payload); everything optional goes into one options object, which for writes also takes the [WriteOptions](#write-options).
- **Bytes** inputs are `Uint8Array`, `ArrayBuffer` or any typed array; they are copied.

## Engine and lifecycle

```js
const engine = await PdfEngine.create({
  runtimeUrl,              // browser: where runtime/ is served
  fontFetch: false,        // never download missing-glyph fonts (or pass your own fetch)
  onFontNotice: (n) => {}, // { kind: "downloading", characters, message }
  fonts: "substitute",     // or "strict": throw FONTS_NOT_READY instead
  historyLimit: 50,        // undo steps per document (0 disables)
});
const doc = engine.open(bytes, { password });
const { document, pageCount, loadablePages } = engine.repair(damagedBytes);
const blank = engine.createDocument({ pageCount: 3, pageSize: { width: 595.28, height: 841.89 } });
const ocrPdf = engine.createFromOcr([{ width, height, paragraphs: [{ text, x, y, width, size }] }]);
engine.getStats();         // { heapBytes, revisions, drafts }
engine.clearCaches();      // drop content-cached parses and analyses (revisions and drafts stay)
engine.dispose();          // release everything; later calls throw DISPOSED
```

## Saving, protection, signatures, metadata

```js
doc.bytes;                                   // working snapshot (fast save, not for distribution)
doc.save();                                  // final: compacted, fonts subset
doc.save({ mode: "working" });               // fast prune-only save
doc.saveEncrypted({ userPassword: "u", ownerPassword: "o", permissions: -4 }); // AES-256
doc.saveDecrypted();
doc.isSigned();
doc.listSignatures();                        // verification only: status, signer, chain, problems
doc.saveIncrementalOver(originalSignedBytes); // this document as an update after the signed bytes
doc.getMetadata();                           // { title, author, …, creationDate (ISO 8601) }
doc.setMetadata({ title: "Report", modificationDate: new Date().toISOString() });
doc.undo(); doc.redo();
doc.close();
```

A signed file is always saved incrementally (its signed bytes stay untouched). Creating signatures is not supported yet; see the [roadmap](roadmap.md).

## Pages

```js
doc.getPageSize(0);                          // { width, height } with rotation applied
doc.listPageSizes([0, 1]);
doc.deletePages([2]);
doc.rotatePages([0, 1], 90);
doc.reorderPages([2, 0, 1]);                 // the new order of the old indexes
doc.insertBlankPage(1, { width: 612, height: 792 });
doc.duplicatePages([0], { at: 3 });
doc.insertPagesFrom(otherBytes, { at: 0, pages: [0, 4], password });
doc.replacePages([3], otherBytes);
doc.cropPages([0], [36, 36, 576, 756]);
const part = doc.extractPages([0, 2]);       // new file; this document is unchanged
const files = doc.splitDocument([[0, 1], [2]]);
doc.addStamp({ kind: "header", text: "Page {page} of {pages}", position: "footer", align: "center", size: 9 });
doc.addStamp({ kind: "watermark", text: "DRAFT", opacity: 0.25, angle: 45, tile: true });
doc.addStamp({ kind: "watermark", image: pngBytes, pages: [0] });
doc.listStamps();                            // { watermark: [pages], header: [pages] }
doc.removeStamps(["watermark"], { pages: [0] });
```

## Rendering

```js
doc.renderPage(0, { scale: 2 });                          // PNG bytes
doc.renderPageRaster(0, { scale: 1, alpha: true });       // { pixels (RGBA), width, height }
doc.renderRegion(0, { scale: 4, clip: [100, 100, 300, 200] }); // sharp zoomed region (null outside the page)
doc.renderPageWithoutStamps(0, ["watermark"]);            // preview background for a stamp panel
```

Regions over 16.7 million pixels are rendered at a lower scale.

## Text

### Analysis, extraction and search

```js
const page = doc.analyzePage(0);       // { width, height, paragraphs, fonts, images, links }
doc.extractText({ pages: [0, 1] });    // "--- 1 ---\n…"
doc.findText("invoice", { wholeWord: true, matchCase: false, regex: false, pages: [0], max: 100 });
// → { total, matches: [{ page, text, before, after, rects }], pageSizes, emptyPages, truncated }
doc.findTextOutsidePages([{ find: "ACME" }]);  // outline, info, XMP, annotations, form fields
```

### Paragraph editing

A paragraph edit takes the paragraph as `analyzePage()` reported it, plus new `runs`:

```js
const p = page.paragraphs[0];
const payload = { ...p, page: 0, ids: [p.id], runs: [{ text: "New text", style: p.runs[0].style }] };
doc.previewParagraph(payload, { scale: 2 });           // { png, glyphs, substitutions, unchanged }
const r = doc.editParagraph(payload);                  // { layout, substitutions, changedPages, … }
doc.editParagraph(payload, { expectText: p.text });    // STALE_CONTENT when the text changed meanwhile
doc.insertTextBox({ page: 0, runs, x: 72, y: 500, width: 300, angle: 0, lineHeight: 14, baseline: 11, align: "left" });
doc.editTextSpan(payload, { start: 4, length: 5, replacement: "fixed" });   // keeps per-character styles
doc.editTableCells(payload, { cells: [{ rows: [baseline], text: "42", box: [x0, top, x1, bottom], align: "right" }] });
doc.replaceAll("2025", "2026", { matchCase: true });
doc.replaceText("ACME", "Acme", { wholeWord: true, pages: [0, 1], expected: 3, refuseOverflow: true });
```

- Several `ids` merge paragraphs into one.
- To switch a run to another font (for example one registered with `engine.importFont(name, bytes)`), set `style.font` and remove `style.fontId`.
- `result.substitutions` lists characters drawn with a different font than requested.

### Text flows (linked frames)

```js
const flow = doc.setTextFlow({ frames: [{ page: 0, rect: [72, 72, 300, 400] }, { page: 1, rect: [72, 72, 300, 700] }], runs });
doc.setTextFlow({ id: flow.id, frames, runs: newRuns });   // update
doc.listTextFlows();
doc.removeTextFlow(flow.id);
```

## Objects

```js
const { objects } = doc.listObjects(0, { preview: false });        // [{ index, kind, rect, … }]
doc.listObjects(0, { path: [4] });                                  // inside group 4
doc.renderObjectSprites(0, { scale: 1, ids: [0, 3] });              // one transparent sprite per object
doc.editObject(0, 3, { type: "transform", matrix: [1, 0, 0, 1, 20, 0] });
doc.editObject(0, 3, { type: "order", direction: "front" });
doc.editObject(0, -1, { type: "create", path: "10 10 m 200 10 l 200 80 l h", fill: "#ff0000" });
doc.editObject(0, 2, { type: "batch", operations: [{ type: "opacity", opacity: 0.5 }, { type: "tag", role: "Figure", alt: "Logo" }], readback: true });
```

Operation types: `create`, `arrange`, `order`, `delete`, `tag`, `path`, `style`, `transform`, `layer`, `opacity`, `batch` (up to 50).

## Images

```js
doc.listImages(0);                                     // [{ id, rect, matrix, width, height }]
const { imageId } = doc.addImage(0, pngOrJpegBytes, [72, 72, 272, 222]);
doc.editImage(0, imageId, { type: "rotate", degrees: 90 });
doc.editImage(0, imageId, { type: "replace", bytes: otherPng });
doc.editImage(0, imageId, { type: "order", direction: "back" });
doc.extractImage(0, imageId);                          // PNG
doc.extractImage(0, imageId, { format: "original" });  // the stored JPEG / JPEG 2000 when there is one
```

## Links

```js
doc.listLinks({ pages: [0] });     // { 0: { width, height, links: [{ id, rect, uri, kind, targetPage, label }] } }
doc.editLinks([
  { page: 0, type: "create", rect: [72, 700, 200, 716], target: { url: "https://example.com" } },
  { page: 1, type: "update", id: 0, target: { page: 3 } },
  { page: 2, type: "delete", id: 1 },
]);                                 // one write, one undo step
```

Only `http`, `https`, `mailto` and `tel` URLs are accepted.

## Annotations

```js
doc.listAnnotations({ pages: [0] });   // [{ page, id, type, subtype, rect, color, contents, author, modified }]
const { id } = doc.addAnnotation(0, { type: "highlight", quads: [[72, 90, 300, 104]], color: "#ffeb3b", contents: "check" });
doc.addAnnotation(0, { type: "ink", strokes: [[[100, 100], [140, 130], [180, 110]]], width: 2 });
doc.addAnnotation(0, { type: "rectangle", rect: [50, 50, 150, 100], fill: "#e0f0ff" });
doc.addAnnotation(0, { type: "note", at: [500, 80], contents: "Please review" });
doc.addAnnotation(0, { type: "freeText", rect: [300, 600, 540, 640], text: "Approved", size: 12 });
doc.removeAnnotations([{ page: 0, id }]);
doc.flattenAnnotations();                          // bake annotations and form widgets into the page
doc.importAnnotations(carrierBytes, { mapping: [{ from: 0, to: 0 }] }); // copy from another PDF
```

Types: `highlight`, `underline`, `strikeout`, `squiggly`, `ink`, `rectangle`, `ellipse`, `line`, `note`, `freeText`. Each written annotation has an appearance stream, so it looks the same in every viewer; free text embeds a subset of the bundled Unicode font.

## Forms

```js
doc.listFormFields();
// [{ name, type: "text"|"checkbox"|"radio"|"choice"|"signature"|"button", value, options, page, rect, widgets, readOnly, required }]
doc.setFormFieldValues({ name: "Grace Hopper", agree: true, color: "blue", country: "Japan" });
doc.refreshFormAppearances({ mode: "wide" });      // redraw values the field font cannot show
doc.refreshFormAppearances({ mode: "all", dryRun: true });
doc.flattenForms();                                // fields become page content; other annotations stay
```

Choice values accept the display text or the export value. No form JavaScript is ever run.

## Outline (bookmarks)

```js
const items = doc.getOutline();     // [{ id, title, dest: { page, top, left, zoom } | null, action, items, … }]
doc.setOutline([
  ...items,                         // ids keep their actions
  { title: "Appendix", dest: { page: 9 }, bold: true, color: "#c00000", items: [{ title: "Website", url: "https://example.com" }] },
]);
doc.suggestOutline({ maxLevels: 3 });   // headings found by font size
```

## Layers (optional content)

```js
const { layers } = doc.getLayers();
doc.editLayers({ type: "visibility", id: layers[0].id, visible: false });
const { layerId } = doc.editLayers({ type: "create", name: "Review" });
```

Operation types: `create`, `delete`, `rename`, `visibility`, `lock`, `move`, `radio`, `usage`, `folder`, `renameFolder`, `deleteFolder`, `saveConfig`, `selectConfig`, `deleteConfig`.

## Redaction

```js
const hits = doc.findText("Jane Doe");
doc.redact(
  hits.matches.map((m) => ({ page: m.page, rects: m.rects })),
  { fill: "black", cleanText: [{ find: "Jane Doe" }] },
);   // → { linksRemoved, cleaned }
```

Text, image pixels and line art under the regions are removed from the file (`lineArt: "none" | "covered" | "touched"`); links over a region go too. `cleanText` also scrubs the outline, document info, XMP, annotations and form fields. Signed files are refused (`SIGNED_DOCUMENT`).

## OCR text layer

```js
doc.addTextLayer([{ page: 0, lines: [{ text: "Invoice 42", rect: [40, 40, 300, 60], words: [/* optional */] }] }]);
```

Recognition itself is in the optional entry `wrivy-pdf-engine/ocr`; see [ocr.md](ocr.md).

## Optimize

```js
doc.estimateOptimization({ preset: "lossless" });  // report only
doc.optimize({ preset: "lossless" });              // no image recompression (the old "compress")
doc.optimize({ imageQuality: 70, targetDpi: 150 }); // see OPTIMIZE_DEFAULTS
```

`changed: false` when the result would not be smaller. Optimizing a signed file needs `allowBreakSignatures: true`.

## PDF/A

```js
const { bytes, report } = doc.saveAsPdfA({ now: new Date().toISOString() });  // PDF/A-2b by construction
engine.open(bytes).validatePdfA();   // { claimed, conformant, errors, warnings } without rewriting
```

## Fonts

```js
engine.importFont("Brand Sans", ttfBytes);   // usable as style.font = "Brand Sans" (drop style.fontId)
engine.addFallbackFont("Extra", ttfBytes);   // consulted for glyphs no other font has
engine.listFallbackFonts();
engine.missingGlyphs("\u{20BB7}\u{1F600}");                // characters no available font draws
await engine.prepareText("مرحبا");           // load script fonts / download missing glyphs
doc.listFonts({ pages: [0] });               // [{ name, type, embedded, subset, pages }]
```

## Structure tree (tagged PDF)

```js
doc.getStructureTree();     // { tagged, language, children: [{ id, role, alt, actualText, language, children }] }
doc.editObject(0, 2, { type: "tag", role: "Figure", alt: "Company logo" });
doc.editStructure({ id, role: "H1", alt: "…", language: "en", move: "up" });
```

## Drafts and revisions (interactive editors)

Drafts keep an opened document in memory so an editor can preview each keystroke without serializing the file.

```js
const draft = doc.openParagraphDraft(0);               // draft.model is the page model
const prepared = draft.prepare(payload, { scale: 2, region: { scale: 3, clip, variants: ["original", "removed"], ink: true } });
draft.preview(payload);                                // { png, glyphs, … }
draft.layoutGlyphs(payload);                           // layout only: caret and selection
draft.renderPreviewRegion(payload, region);
draft.renderBackgroundRegion("removed", region);       // page without the edited paragraph
doc.editParagraph(payload);                            // reuses the draft's analysis automatically
draft.close();

const objects = doc.openObjectDraft();
objects.preview(0, 3, [{ type: "transform", matrix }], { scale: 1, region, regionOnly: false });
objects.close();

const flow = doc.openFlowDraft(flowPayload);
flow.preview(flowPayload); flow.renderRegion(flowPayload, region); flow.close();

const rev = doc.createRevision([0, 1], { scale: 2, regions: [{ page: 0, scale: 3, clip }] });
rev.pages;                    // [{ page, model, image (PNG), scale, region }]
rev.renderRegion(0, region);  // null once released or evicted
rev.openParagraphDraft(0);
rev.warm({ pages: [1] });
rev.release({ keep: true });  // keep: stays cached by content (opening these bytes again reuses it)
doc.warmPage(2);              // idle-time analysis
doc.combineParagraphs(0, [3, 4]);   // merged paragraph model + PNG of the original page
```

At most 16 drafts are open per engine (`LIMIT_EXCEEDED`).

## Write options

Every write accepts, in its options object:

| Option | Effect |
|---|---|
| `deterministic: true` | Random ids are seeded from the input bytes, the method and its arguments, so replaying the same step elsewhere (collaboration, version history) writes identical bytes. |
| `snapshot: { scale, regions? }` | When the write changed 1–4 pages, they are published as a `Revision` in the same call (`result.revision`). |
| `onBytes: (bytes) => …` | Receives the written file before the snapshot renders. |

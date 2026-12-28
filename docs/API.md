# API reference

The declarations are in `types/index.d.ts` (in-process), `types/worker-client.d.ts` (worker client) and `types/ocr.d.ts` (optional OCR entry). Pages are 0-based; coordinates are display-space points (top-left origin, y down, rotation applied). Usage examples are in [guide.md](guide.md).

The worker client has the same members; each returns a promise (see [worker.md](worker.md)). 114 members in total:

| Class | Members |
|---|---|
| `PdfEngine` | 13 |
| `PdfDocument` | 84 (plus the aliases `getBytes()` / `getPageCount()`) |
| `ParagraphDraft` | 7 |
| `ObjectDraft` | 2 |
| `FlowDraft` | 3 |
| `Revision` | 5 |

`WriteOptions` = `{ deterministic?, snapshot?: { scale, regions? }, onBytes? }`. Every write returns `WriteResult` = `{ changed, changedPages, pageCount, revision? }` extended as noted.

## PdfEngine

| Member | Returns | Description |
|---|---|---|
| `static create(options?)` | `Promise<PdfEngine>` | Loads the runtime. Options: `runtimeUrl`, `fontBaseUrl`, `fontFetch`, `onFontNotice`, `fonts`, `historyLimit`. |
| `open(data, { password? })` | `PdfDocument` | Throws `PasswordError`, `INVALID_PDF`. |
| `repair(data, { password? })` | `{ document, pageCount, loadablePages }` | Rebuilds a damaged file. `NO_PAGES` when nothing loads. |
| `createDocument({ pageSize?, pageCount? })` | `PdfDocument` | Blank pages (A4 by default). |
| `createFromOcr(pages)` | `PdfDocument` | Text PDF from `OcrPage[]`. |
| `clearCaches()` | `void` | Drops documents cached by content and each document's private parse and analyses. Published revisions and open drafts stay usable. |
| `getStats()` | `{ heapBytes, revisions, drafts }` | |
| `dispose()` | `void` | Releases everything; later calls throw `DISPOSED`. |
| `importFont(name, data)` | `void` | A TTF/OTF usable as `style.font = name`. |
| `addFallbackFont(name, data)` | `boolean` | Adds a glyph fallback font; `false` when the data is unusable. |
| `listFallbackFonts()` | `string[]` | |
| `missingGlyphs(text)` | `string[]` | Characters no available font draws. |
| `prepareText(text \| payload, options?)` | `Promise<void>` | Loads script fonts and downloads missing glyphs. |

## PdfDocument

### Bytes, saving, protection, signatures, metadata, history

| Member | Returns | Description |
|---|---|---|
| `bytes` | `Uint8Array` | Working snapshot. Alias `getBytes()`. |
| `pageCount` | `number` | Alias `getPageCount()`. |
| `save({ mode? })` | `Uint8Array` | `"final"` (default) or `"working"`. Signed files are saved incrementally. |
| `saveEncrypted({ userPassword, ownerPassword?, permissions? })` | `Uint8Array` | AES-256. |
| `saveDecrypted()` | `Uint8Array` | |
| `saveIncrementalOver(base)` | `Uint8Array \| null` | This document as an incremental update after signed `base`; `null` when `base` is unsigned or encrypted. |
| `isSigned()` | `boolean` | |
| `listSignatures()` | `SignatureInfo[]` | Verification only. |
| `getMetadata()` | `DocumentMetadata` | Dates as ISO 8601. |
| `setMetadata(values, options?)` | `WriteResult` | camelCase keys; other keys are written as given. |
| `undo()` / `redo()` | `boolean` | |
| `close()` | `void` | Later calls throw `DISPOSED`. |

### Pages

| Member | Returns |
|---|---|
| `getPageSize(page)` | `{ width, height }` |
| `listPageSizes(pages?)` | `Record<page, { width, height }>` |
| `deletePages(pages, options?)` | `WriteResult` |
| `rotatePages(pages, degrees, options?)` | `WriteResult` |
| `reorderPages(order, options?)` | `WriteResult` |
| `insertBlankPage(at, { width?, height?, …WriteOptions })` | `WriteResult` |
| `duplicatePages(pages, { at, …WriteOptions })` | `WriteResult` |
| `insertPagesFrom(source, { at, password?, pages?, …WriteOptions })` | `WriteResult` |
| `replacePages(pages, source, { password?, …WriteOptions })` | `WriteResult` |
| `cropPages(pages, rect, options?)` | `WriteResult` |
| `extractPages(pages)` | `Uint8Array` (document unchanged) |
| `splitDocument(groups)` | `Uint8Array[]` |
| `addStamp(options)` | `WriteResult` |
| `removeStamps(kinds, { pages?, …WriteOptions })` | `WriteResult & { removed }` |
| `listStamps()` | `{ watermark: page[], header: page[] }` |

### Rendering

| Member | Returns |
|---|---|
| `renderPage(page, { scale? = 1.5 })` | PNG `Uint8Array` |
| `renderPageRaster(page, { scale? = 1.5, alpha? })` | `Raster` (straight RGBA) |
| `renderRegion(page, { scale, clip, offset? })` | `Raster \| null` |
| `renderPageWithoutStamps(page, kinds, { scale? = 1 })` | PNG `Uint8Array` |

### Text

| Member | Returns |
|---|---|
| `analyzePage(page, { fonts? = true })` | `PageModel` |
| `extractText({ pages? })` | `string` |
| `findText(query, { matchCase?, wholeWord?, regex?, pages?, max?, context? })` | `{ total, matches, pageSizes, emptyPages, truncated }` |
| `findTextOutsidePages(queries)` | `{ outline, info, xmp, annotations, formFields }` |
| `previewParagraph(payload, { scale? })` | `ParagraphPreview` |
| `editParagraph(payload, { expectText?, nativeLayout?, …WriteOptions })` | `WriteResult & { layout, substitutions, justified? }` |
| `insertTextBox(payload, options?)` | same as `editParagraph` |
| `editTextSpan(payload, { start, length, replacement, expectText?, allowReflow?, dryRun?, … })` | `WriteResult & { predicted, overflow }` |
| `editTableCells(payload, { cells, expectText?, dryRun?, … })` | `WriteResult & { overflow, cells }` |
| `replaceAll(search, replacement, { matchCase?, only?, … })` | `WriteResult & { count }` |
| `replaceText(search, replacement, { matchCase?, wholeWord?, pages?, max?, expected?, dryRun?, maxLocations?, context?, refuseOverflow?, … })` | `WriteResult & { total, count, locations, emptyPages, overflow, … }` |
| `listTextFlows()` | `TextFlow[]` |
| `setTextFlow(payload, options?)` | `WriteResult & { id, frames, addedPages }` |
| `removeTextFlow(id, options?)` | `WriteResult` |

### Objects and images

| Member | Returns |
|---|---|
| `listObjects(page, { path?, preview?, deterministic? })` | `{ objects, width, height, png?, … }` |
| `renderObjectSprites(page, { scale, path?, ids?, layers?, layersAlpha?, splitPath?, rest? })` | `{ sprites, count, scale, … }` |
| `editObject(page, objectId, operation, { path?, …WriteOptions })` | `WriteResult & { index, object? }` |
| `listImages(page)` | `ImageInfo[]` |
| `addImage(page, data, rect, options?)` | `WriteResult & { imageId }` |
| `editImage(page, imageId, operation, options?)` | `WriteResult & { imageId }` |
| `extractImage(page, imageId, { format? = "png" })` | `Uint8Array` |

### Links, annotations, forms

| Member | Returns |
|---|---|
| `listLinks({ pages? })` | `Record<page, { width, height, links }>` |
| `editLinks(operations, options?)` | `WriteResult` |
| `importAnnotations(carrier \| null, { mapping?, removeOrigins?, layers?, … })` (null: only removals and layer changes) | `WriteResult` |
| `flattenAnnotations(options?)` | `WriteResult` |
| `listAnnotations({ pages? })` | `AnnotationInfo[]` |
| `addAnnotation(page, annotation, options?)` | `WriteResult & { id }` |
| `removeAnnotations(refs, options?)` | `WriteResult & { removed }` |
| `refreshFormAppearances({ mode?, dryRun?, … })` | `WriteResult & { fields, wouldChange? }` |
| `flattenForms(options?)` | `WriteResult` |
| `listFormFields()` | `FormField[]` |
| `setFormFieldValues(values, options?)` | `WriteResult & { fields }` |

### Outline, layers, redaction, OCR layer, optimize, PDF/A, fonts, structure

| Member | Returns |
|---|---|
| `getOutline()` | `OutlineItem[]` |
| `setOutline(items, options?)` | `WriteResult & { outline }` |
| `suggestOutline({ pages?, maxLevels?, maxItems? })` | `{ items, bodySize, scannedPages }` |
| `getLayers()` | `LayerModel` |
| `editLayers(operation, options?)` | `WriteResult & { layerId? }` |
| `redact(regions, { fill?, cleanText?, … })` | `WriteResult & { linksRemoved, cleaned? }` |
| `addTextLayer(pages, { skipExisting?, … })` | `WriteResult & { added, skipped }` |
| `optimize({ preset?, …OptimizeOptions, allowBreakSignatures?, … })` | `WriteResult & { report }` |
| `estimateOptimization(options?)` | `OptimizeReport & { signed }` |
| `saveAsPdfA({ part?, now?, producer? })` | `{ bytes, report }` |
| `validatePdfA()` | `{ conformance, claimed, conformant, errors, warnings }` |
| `listFonts({ pages? })` | `DocumentFont[]` |
| `getStructureTree()` | `StructureTree` |
| `editStructure({ id, role?, alt?, language?, actualText?, move? }, options?)` | `WriteResult` |

### Drafts and revisions

| Member | Returns |
|---|---|
| `openParagraphDraft(page)` | `ParagraphDraft` |
| `openObjectDraft()` | `ObjectDraft` |
| `openFlowDraft(payload)` | `FlowDraft` |
| `createRevision(pages, { scale?, regions?, fast? })` | `Revision` (an empty `pages` list publishes the file without page images) |
| `warmPage(page, { revision?, forEditing? })` | `boolean` (false when nothing could be prepared ahead) |
| `combineParagraphs(page, ids, { scale? })` | `{ paragraph, original }` |

## ParagraphDraft

`handle`, `page`, and: `model` · `prepare(payload, { scale?, region? })` → `{ background, preview, backgroundRegions? }` · `preview(payload)` · `layoutGlyphs(payload)` · `renderPreviewRegion(payload, region)` · `renderBackgroundRegion("original" | "removed", region)` · `close()`.

## ObjectDraft

`handle`, and: `preview(page, objectId, operations, { path?, scale?, region?, regionOnly? })` → `{ png?, region?, width, height }` · `close()`.

## FlowDraft

`handle`, and: `preview(payload)` → `FlowPreview` · `renderRegion(payload, region)` · `close()`.

## Revision

`handle`, and: `pages` → `[{ page, model, image, scale, region? }]` (`image` is PNG bytes, or a Raster for a one-page revision and for `fast` snapshots) · `renderRegion(page, region)` (`null` after release) · `openParagraphDraft(page)` · `warm({ pages? })` · `release({ keep? })` (`keep: true` leaves it cached by content).

## Module exports

- `wrivy-pdf-engine`: `PdfEngine`, `PdfDocument`, `ParagraphDraft`, `ObjectDraft`, `FlowDraft`, `Revision`, `PdfEngineError` and subclasses, `ERROR_CODES`, `OPTIMIZE_DEFAULTS`, `VERSION`.
- `wrivy-pdf-engine/worker-client`: `PdfEngineWorker`, `WorkerDocument`, `WorkerParagraphDraft`, `WorkerObjectDraft`, `WorkerFlowDraft`, `WorkerRevision`, `PdfEngineError`.
- `wrivy-pdf-engine/worker`: the worker entry (for `workerUrl`).
- `wrivy-pdf-engine/ocr`: `recognizeText`, `addRecognizedTextLayer`, `toOcrResult`, `createTesseractRecognizer`.

The runtime (`runtime/`) is not a module export: a browser host serves it as static files and passes `runtimeUrl` (see [worker.md](worker.md#hosting-the-runtime)).

## Content cache

The engine keeps recently opened files parsed, keyed by their bytes. Opening identical bytes again (another `open()` of the same file, or the bytes a write just published as a revision) reuses the parsed copy, its page analyses and its working-save form, so a host that keeps the file as bytes and opens a document per call pays the parse once. At most two such entries are kept besides published revisions, within a 320 MB budget; files over 80 MB are not cached.

## Engine protocol options

These options are for hosts that call the engine through its own protocol and need its result shapes:

- `engineResult: true` on any write returns the engine's own result object (without the bytes) as `result.engineResult`, and engine-shaped page models in a snapshot revision.
- The same option on `analyzePage`, `listObjects`, `findText`, `findTextOutsidePages`, `listLinks`, `listSignatures`, `listStamps`, `getOutline`, `suggestOutline`, `estimateOptimization`, `saveAsPdfA` and `openParagraphDraft` returns the engine's own shape; on `setOutline` it takes the engine's own tree.
- `editParagraph(payload, { draft })` reuses an open paragraph draft of the same bytes and page (also one opened on another document object); `substitutions: false` skips the substitution report.
- `redact(regions, { removeLinks: false })` is the engine's plain redaction (black boxes, link annotations stay).
- `createFromOcr(pages, { title: null })` keeps the engine's own document title.
- Errors keep the underlying engine error as `cause` (its message is untranslated and not stable); font notices keep the engine's wording as `detail`.

These shapes are not covered by semantic versioning.

// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

export { ByteStore, asBytes } from "./bytes.mjs";
export {
  Affine,
  Bounds,
  transformPoint,
  transformDelta,
  transformRect,
  normalizeRect,
  intersectRect,
  rectOverlaps,
  rectContainsRect,
} from "./geometry.mjs";
export { ColorModel, NoColorSpace, loadColorSpace, initialColor } from "./colorspace.mjs";
export { PixelSurface } from "./surface.mjs";
export { BitmapSource, setImageDecoder, jpegInfo, decodePNG } from "./bitmap.mjs";
export {
  VectorShape,
  PenStyle,
  GlyphRun,
  computePathBounds,
  expandBoundsForStroke,
  maxMatrixScale,
} from "./vector.mjs";
export { CanvasSink, ShadingDict, PDF_BLEND_MODES } from "./canvas-sink.mjs";
export { PdfValue, nameIn, nameOut, writeObject } from "./values.mjs";
export { PdfFile, PageImporter, openPdf } from "./file.mjs";
export { saveDocument } from "./serializer.mjs";
export { saveIncremental, incrementalFrom, changedObjects } from "./incremental.mjs";
export { PageView, annotationAppearance, computeAppearanceMatrix, paintAnnotationAppearance } from "./page.mjs";
export { PageAnnotation, FormField } from "./annot.mjs";
export { redactPage, redactionRegions } from "./redact.mjs";
export { ContentStreamWriter, imageToXObject, writeType0Font, makeSubsetTag } from "./content-writer.mjs";
export { cidMapper, cidOfGlyph, runAllAppearances } from "./embed.mjs";
export { Typeface, FontProgram, base14Name, loadBase14, fontName, programFlags } from "./font/font.mjs";
export { ResolvedPdfFont, resolvePdfFont, clearPdfFontCache } from "./font/pdffont.mjs";
export { Interpreter, readContent, usesBlendModes, matrixOf, rectOf } from "./interpret.mjs";
export { TextCollector, PageTextMap, extractPageText, normalizeExtractOptions } from "./text-extract.mjs";
export {
  RasterPainter,
  PageComposer,
  rendererReady,
  rendererHeapBytes,
  setAllocationFailure,
  releaseRendering,
  releaseAllRendering,
  clearRenderCache,
  pagePDF,
  roundRect,
} from "./render.mjs";

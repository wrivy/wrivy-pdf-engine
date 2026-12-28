// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Worker wire protocol, version 1 (internal). Only the method names listed
// here are dispatched by the worker; there is no generic dispatch.
export const PROTOCOL_VERSION = 1;

export const ENGINE_METHODS = Object.freeze([
  "open",
  "repair",
  "createDocument",
  "createFromOcr",
  "clearCaches",
  "getStats",
  "importFont",
  "addFallbackFont",
  "listFallbackFonts",
  "missingGlyphs",
  "prepareText",
]);

export const DOCUMENT_METHODS = Object.freeze([
  // 4.2
  "getBytes",
  "getPageCount",
  "save",
  "saveEncrypted",
  "saveDecrypted",
  "saveIncrementalOver",
  "isSigned",
  "listSignatures",
  "getMetadata",
  "setMetadata",
  "undo",
  "redo",
  "close",
  // 4.3
  "getPageSize",
  "listPageSizes",
  "deletePages",
  "rotatePages",
  "reorderPages",
  "insertBlankPage",
  "duplicatePages",
  "insertPagesFrom",
  "replacePages",
  "cropPages",
  "extractPages",
  "splitDocument",
  "addStamp",
  "removeStamps",
  "listStamps",
  // 4.4
  "renderPage",
  "renderPageRaster",
  "renderRegion",
  "renderPageWithoutStamps",
  // 4.5
  "analyzePage",
  "extractText",
  "findText",
  "findTextOutsidePages",
  "previewParagraph",
  "editParagraph",
  "insertTextBox",
  "editTextSpan",
  "editTableCells",
  "replaceAll",
  "replaceText",
  "listTextFlows",
  "setTextFlow",
  "removeTextFlow",
  // 4.6
  "listObjects",
  "renderObjectSprites",
  "editObject",
  // 4.7
  "listImages",
  "addImage",
  "editImage",
  "extractImage",
  // 4.8
  "listLinks",
  "editLinks",
  // 4.9
  "importAnnotations",
  "flattenAnnotations",
  "listAnnotations",
  "addAnnotation",
  "removeAnnotations",
  // 4.10
  "refreshFormAppearances",
  "flattenForms",
  "listFormFields",
  "setFormFieldValues",
  // 4.11
  "getOutline",
  "setOutline",
  "suggestOutline",
  // 4.12
  "getLayers",
  "editLayers",
  // 4.13
  "redact",
  // 4.14
  "addTextLayer",
  // 4.15
  "optimize",
  "estimateOptimization",
  // 4.16
  "saveAsPdfA",
  "validatePdfA",
  // 4.17
  "listFonts",
  // 4.18
  "getStructureTree",
  "editStructure",
  // 4.19
  "openParagraphDraft",
  "openObjectDraft",
  "openFlowDraft",
  "createRevision",
  "warmPage",
  "combineParagraphs",
]);

export const PARAGRAPH_DRAFT_METHODS = Object.freeze([
  "prepare",
  "preview",
  "layoutGlyphs",
  "renderPreviewRegion",
  "renderBackgroundRegion",
  "close",
]);
export const OBJECT_DRAFT_METHODS = Object.freeze(["preview", "close"]);
export const FLOW_DRAFT_METHODS = Object.freeze(["preview", "renderRegion", "close"]);
export const REVISION_METHODS = Object.freeze(["renderRegion", "openParagraphDraft", "warm", "release"]);

/** Methods that never change the document (may run on the reader worker). */
export const READ_METHODS = new Set([
  "getBytes",
  "getPageCount",
  "save",
  "saveEncrypted",
  "saveDecrypted",
  "saveIncrementalOver",
  "isSigned",
  "listSignatures",
  "getMetadata",
  "getPageSize",
  "listPageSizes",
  "extractPages",
  "splitDocument",
  "listStamps",
  "renderPage",
  "renderPageRaster",
  "renderRegion",
  "renderPageWithoutStamps",
  "analyzePage",
  "extractText",
  "findText",
  "findTextOutsidePages",
  "previewParagraph",
  "listTextFlows",
  "listObjects",
  "renderObjectSprites",
  "listImages",
  "extractImage",
  "listLinks",
  "listAnnotations",
  "listFormFields",
  "getOutline",
  "suggestOutline",
  "getLayers",
  "estimateOptimization",
  "saveAsPdfA",
  "validatePdfA",
  "listFonts",
  "getStructureTree",
  "combineParagraphs",
]);
/** Read methods the client sends to the reader worker when it has one. */
export const READER_LANE = new Set(["renderObjectSprites", "renderPage", "renderPageWithoutStamps", "listObjects"]);
/** Engine methods sent to every worker. */
export const BROADCAST = new Set(["importFont", "addFallbackFont", "clearCaches"]);

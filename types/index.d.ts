// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Type definitions for wrivy-pdf-engine 2.0.
//
// Conventions: page indexes are 0-based everywhere (arguments and results);
// geometry is in display-space points (top-left origin, y down, page rotation
// applied); Rect = [x0, y0, x1, y1]. In-process methods are synchronous
// except PdfEngine.create() and PdfEngine.prepareText().

export declare const VERSION: string;

// ===========================================================================
// Shared primitives

export type Rect = [number, number, number, number];
/** 0-based page index. */
export type PageIndex = number;
/** A list of 0-based page indexes; omitted = every page. */
export type PageSelection = PageIndex[];
export type Color = `#${string}`;
export type StampKind = "watermark" | "header";
/** Byte input. Inputs are copied, never retained. */
export type Bytes = Uint8Array | ArrayBuffer | ArrayBufferView;

/** Straight (non-premultiplied) RGBA pixels. */
export interface Raster {
  pixels: Uint8ClampedArray;
  width: number;
  height: number;
  [k: string]: unknown;
}
/** A raster delivered by the worker client with rasterEncoding: "bmp". */
export interface BmpRaster {
  bmp: Blob;
  width: number;
  height: number;
  [k: string]: unknown;
}
/** A region of a page rendered at its own scale (zoomed editing surfaces). */
export interface RasterRegion {
  scale: number;
  clip: Rect;
  offset?: [number, number];
}

/** Publish the pages a write changed (at most 4) as a ready Revision in the same call. */
export interface SnapshotRequest {
  scale: number;
  /** On-screen regions to render sharp with the snapshot. */
  regions?: (RasterRegion & { page: PageIndex })[];
  /**
   * Fast hand-off: page images come as a Raster, and a page with a sharp
   * region gets a 1x base image (the region covers what is on screen).
   */
  fast?: boolean;
}

/** Options every write accepts (merged into its own options object). */
export interface WriteOptions {
  /** Seed the engine's random ids from input bytes + method + arguments, so a replay writes identical bytes. */
  deterministic?: boolean;
  /** Also publish the changed pages as a Revision (`result.revision`). */
  snapshot?: SnapshotRequest;
  /** Receives the written file before the snapshot renders. */
  onBytes?: (bytes: Uint8Array) => void;
  /**
   * Also return the engine's own result object (without the bytes) as
   * `engineResult`, and engine-shaped page models in a snapshot. This option is
   * for hosts that call the engine through its own protocol. Its shape is not
   * covered by semantic versioning.
   */
  engineResult?: boolean;
}

/** See WriteOptions.engineResult: the read returns the engine's own result shape (unstable). */
export interface EngineResultOption {
  engineResult?: boolean;
}

export interface WriteResult {
  /** false = the document is unchanged (no snapshot swap, no undo step). */
  changed: boolean;
  /** 0-based pages whose content changed; empty for document-level changes. */
  changedPages: PageIndex[];
  /** Page count after the write. */
  pageCount: number;
  /** Present when `snapshot` was requested and the write changed 1 to 4 pages. */
  revision?: Revision;
  /** Present with `engineResult: true` (unstable shape). */
  engineResult?: Record<string, unknown>;
}

export interface FontSubstitution {
  /** Font the text asked for. */
  font: string;
  /** Font actually used. */
  used: string;
  characters: string;
}

// ===========================================================================
// Errors

export type PdfErrorCode =
  | "INVALID_ARGUMENT"
  | "INVALID_PDF"
  | "PASSWORD_REQUIRED"
  | "WRONG_PASSWORD"
  | "PAGE_OUT_OF_RANGE"
  | "NOT_FOUND"
  | "STALE_CONTENT"
  | "SIGNED_DOCUMENT"
  | "LAYOUT_OVERFLOW"
  | "FONTS_NOT_READY"
  | "LIMIT_EXCEEDED"
  | "DRAFT_CLOSED"
  | "UNSUPPORTED"
  | "OUT_OF_MEMORY"
  | "ENGINE_CRASHED"
  | "WORKER_TERMINATED"
  | "NO_PAGES"
  | "DISPOSED";

export declare const ERROR_CODES: readonly PdfErrorCode[];

export declare class PdfEngineError extends Error {
  readonly code: PdfErrorCode;
  /** More detail, in English, when there is any. */
  readonly detail?: string;
  /** The page the error concerns, when it concerns one. */
  readonly page?: PageIndex;
  constructor(code: PdfErrorCode, message: string, options?: { detail?: string; page?: PageIndex; cause?: unknown });
  toJSON(): { name: string; code: PdfErrorCode; message: string; detail?: string; page?: PageIndex; needs?: string };
}
export declare class PasswordError extends PdfEngineError {
  readonly code: "PASSWORD_REQUIRED" | "WRONG_PASSWORD";
}
export declare class SignedDocumentError extends PdfEngineError {
  readonly code: "SIGNED_DOCUMENT";
}
export declare class StaleContentError extends PdfEngineError {
  readonly code: "STALE_CONTENT" | "NOT_FOUND";
}
export declare class FontsNotReadyError extends PdfEngineError {
  readonly code: "FONTS_NOT_READY";
  /** Text to pass to `engine.prepareText` before retrying. */
  readonly needs: string;
}
export declare class EngineCrashedError extends PdfEngineError {
  readonly code: "ENGINE_CRASHED";
}
export declare class OutOfMemoryError extends PdfEngineError {
  readonly code: "OUT_OF_MEMORY";
}

// ===========================================================================
// Page model (analyzePage)

export interface TextStyle {
  font: string;
  fontId?: string;
  tracking?: number;
  horizontalScale?: number;
  size: number;
  color: string;
  bold: boolean;
  italic: boolean;
  serif?: boolean;
  mono?: boolean;
  underline?: boolean;
}
export interface TextRun {
  group?: number;
  text: string;
  style: TextStyle;
}
export interface GroupSegment {
  flow?: number;
  flowLeading?: number;
  flowing?: boolean;
  id: number;
  x: number;
  y: number;
  angle: number;
  width: number;
  height: number;
  lineHeight: number;
  baseline: number;
  align: Paragraph["align"];
}
export interface NativeGlyph {
  owner?: string;
  group?: number;
  c: string;
  style: TextStyle;
  x?: number;
  y?: number;
  width?: number;
  hardBreak?: boolean;
  transform?: number[];
  gid?: number;
}
export interface Paragraph {
  id: number;
  text: string;
  runs: TextRun[];
  rect: Rect;
  x: number;
  y: number;
  width: number;
  height: number;
  frameHeight?: number;
  angle: number;
  lineHeight: number;
  baseline: number;
  align: "left" | "center" | "right" | "justify";
  lineCount: number;
  glyphs?: NativeGlyph[];
  complexLayout?: boolean;
  flowId?: string;
  direction?: "auto" | "ltr" | "rtl";
  writingMode?: "horizontal-tb" | "vertical-rl" | "vertical-lr";
  textOrientation?: "mixed" | "upright" | "sideways";
  language?: string;
  flowing?: boolean;
  segments?: GroupSegment[];
  groupAlign?: Paragraph["align"];
  groupLineHeight?: number;
}
export interface LinkInfo {
  /** Index in the page's annotation array (what editLinks takes). */
  id: number;
  rect: Rect;
  uri: string;
  kind: "url" | "page" | "other";
  /** 0-based target page of a page link. */
  targetPage?: PageIndex;
  label: string;
}
export interface PageModel {
  width: number;
  height: number;
  paragraphs: Paragraph[];
  fonts: { name: string; data?: Uint8Array; [k: string]: unknown }[];
  images: ImageInfo[];
  links: LinkInfo[];
  [k: string]: unknown;
}
/** A paragraph edit: the paragraph's geometry plus its new runs. */
export interface EditPayload {
  page: PageIndex;
  /** Paragraph ids being replaced (one or more, from analyzePage). */
  ids: number[];
  runs: TextRun[];
  x: number;
  y: number;
  width: number;
  angle: number;
  lineHeight: number;
  baseline: number;
  align: string;
  groupAlign?: Paragraph["align"];
  groupLineHeight?: number;
  nativeLayout?: boolean;
  frameHeight?: number;
  complexLayout?: boolean;
  direction?: string;
  writingMode?: string;
  textOrientation?: string;
  language?: string;
  orderOnly?: boolean;
  order?: "forward" | "backward" | "front" | "back";
  positions?: { x: number; y: number; width: number }[];
  /** Flat patch painted under the new text (replacing a scanned OCR line). */
  cover?: { rect: Rect; color: string };
  [k: string]: unknown;
}
/** A new text box: an EditPayload without source paragraph ids. */
export type NewTextPayload = Omit<EditPayload, "ids"> & { ids?: [] };

// ===========================================================================
// 4.1 Engine

export interface FontNotice {
  kind: "downloading" | "info";
  characters?: string;
  message: string;
  /** The engine's own wording of the notice (untranslated; not stable). */
  detail?: string;
}
export interface CreateOptions {
  /** Where runtime/ is served from (browser deployments with a CDN or a custom path). */
  runtimeUrl?: string | URL;
  /**
   * Where the bundled shaping / fallback fonts (runtime/fonts/) are served
   * from, when not next to the runtime. Ends with "/".
   */
  fontBaseUrl?: string;
  /** false: never download missing-glyph fonts; or a custom fetch for them. */
  fontFetch?: false | ((url: string, init?: RequestInit) => Promise<Response>);
  onFontNotice?: (notice: FontNotice) => void;
  /**
   * "substitute" (default): write with the fonts available (in Node the bundled
   * script fonts load synchronously from disk). "strict": throw FONTS_NOT_READY
   * whenever text needs a font that is not loaded yet.
   */
  fonts?: "substitute" | "strict";
  /** Undo steps kept per document (default 50; 0 disables history). */
  historyLimit?: number;
}
export interface OpenOptions {
  password?: string;
}
export interface EngineStats {
  /** WebAssembly heap in use by the rasteriser. */
  heapBytes: number;
  /** Documents held by the content cache (published revisions included). */
  revisions: number;
  drafts: number;
  /** Allocation failures are reported as OUT_OF_MEMORY (not as a crash). */
  allocationHook: boolean;
}
export interface RepairResult {
  document: PdfDocument;
  pageCount: number;
  loadablePages: number;
}
export interface OcrParagraph {
  text: string;
  x: number;
  y: number;
  width: number;
  size: number;
  lineHeight?: number;
  font?: "Helvetica" | "Times-Roman";
  bold?: boolean;
  /** CJK glyph pitch adjustment, in points. */
  tracking?: number;
  align?: "left" | "center" | "right" | "justify";
}
export interface OcrPage {
  width: number;
  height: number;
  paragraphs: OcrParagraph[];
}
export interface PrepareTextOptions {
  /** The text will be laid out as a text flow (always loads shaping fonts). */
  flow?: boolean;
  direction?: "auto" | "ltr" | "rtl";
  language?: string;
  complexLayout?: boolean;
}

export declare class PdfEngine {
  private constructor();
  static create(options?: CreateOptions): Promise<PdfEngine>;
  open(data: Bytes, options?: OpenOptions): PdfDocument;
  repair(data: Bytes, options?: OpenOptions): RepairResult;
  createDocument(options?: { pageSize?: { width: number; height: number }; pageCount?: number }): PdfDocument;
  /** `title`: the document title ("OCR text" by default; null keeps the engine's own title). */
  createFromOcr(pages: OcrPage[], options?: { title?: string | null }): PdfDocument;
  clearCaches(): void;
  getStats(): EngineStats;
  dispose(): void;
  // 4.17 fonts
  importFont(name: string, data: Bytes): void;
  addFallbackFont(name: string, data: Bytes): boolean;
  listFallbackFonts(): string[];
  missingGlyphs(text: string): string[];
  prepareText(text: string | EditPayload, options?: PrepareTextOptions): Promise<void>;
}

// ===========================================================================
// 4.2 Save, protect, signatures, metadata

export interface SaveOptions {
  /** "final" (default): compact, subset fonts. "working": fast prune-only save. */
  mode?: "final" | "working";
}
export interface EncryptOptions {
  userPassword: string;
  ownerPassword?: string;
  /** PDF permission bits; default all (-1). */
  permissions?: number;
}
export interface CertificateInfo {
  subject?: string;
  issuer?: string;
  serial?: string;
  notBefore?: string;
  notAfter?: string;
  [k: string]: unknown;
}
export interface SignatureInfo {
  field: string;
  page: PageIndex | null;
  rect: Rect | null;
  visible: boolean;
  signed: boolean;
  /** valid | valid_modified_after | invalid | unsigned */
  status: "valid" | "valid_modified_after" | "invalid" | "unsigned" | (string & {});
  subFilter?: string;
  signerName?: string | null;
  signer?: CertificateInfo;
  certificateChain?: CertificateInfo[];
  claimedSigningTime?: string | null;
  signingTime?: string;
  byteRange?: number[];
  coversWholeDocument?: boolean;
  modifiedAfterSigning?: boolean;
  integrityOk?: boolean;
  signatureOk?: boolean;
  /** Trust is never evaluated (no root store, no revocation checks). */
  trusted?: false;
  problems?: string[];
  [k: string]: unknown;
}
export interface DocumentMetadata {
  title: string;
  author: string;
  subject: string;
  keywords: string;
  creator: string;
  producer: string;
  /** ISO 8601 when the file's date parses, else the raw value. */
  creationDate: string;
  modificationDate: string;
}

// ===========================================================================
// 4.3 Pages

export interface PageSize {
  width: number;
  height: number;
}
export interface StampOptions extends WriteOptions {
  pages?: PageSelection;
  kind?: StampKind;
  /** Supports {page} and {pages} placeholders. */
  text?: string;
  /** PNG or JPEG image watermark. */
  image?: Bytes;
  position?: "header" | "footer" | "center";
  align?: "left" | "center" | "right";
  x?: number;
  y?: number;
  size?: number;
  color?: Color;
  angle?: number;
  opacity?: number;
  tile?: boolean;
}

// ===========================================================================
// 4.5 Text

export interface EditLayout {
  lineCount: number;
  height: number;
  fonts: string[];
  overflow: boolean;
  structureOnly?: boolean;
  complex?: boolean;
}
export interface ParagraphPreview {
  glyphs: NativeGlyph[];
  /** PNG of the paragraph's ink. */
  png: Uint8Array;
  /** The requested on-screen region, when one was asked for. */
  region?: Raster | null;
  substitutions: FontSubstitution[];
  unchanged: boolean;
  segments?: unknown[];
}
export interface ParagraphEditOptions extends WriteOptions {
  /** Refuse (STALE_CONTENT) when the paragraph's current text differs. */
  expectText?: string;
  /** Lay out with source glyph ids and shaping (default true). */
  nativeLayout?: boolean;
  /**
   * An open ParagraphDraft on the same bytes and page whose analysis and
   * working-save form the write reuses (ignored with `deterministic`).
   */
  draft?: HandleRef;
  /** false: skip computing `substitutions` (saves a layout pass; the result has []). */
  substitutions?: boolean;
}
export interface ParagraphEditResult extends WriteResult {
  layout: EditLayout;
  substitutions: FontSubstitution[];
  justified?: boolean;
}
export interface TextSpanOptions extends WriteOptions {
  start: number;
  length: number;
  replacement: string;
  /** Defaults to the paragraph's current text (no staleness check). */
  expectText?: string;
  allowReflow?: boolean;
  dryRun?: boolean;
}
export interface TextSpanResult extends WriteResult {
  predicted: { text: string; fits: boolean; linesBefore: number; linesAfter: number; rect: Rect; [k: string]: unknown };
  overflow: boolean;
  dryRun?: boolean;
}
export interface TableCellEdit {
  /** Baselines (display pt) of the cell's lines. */
  rows: number[];
  /** New text; "\n" = line break. */
  text: string;
  /** [x0, top, x1, bottom] of the cell. */
  box: Rect;
  align?: "left" | "center" | "right";
}
export interface TableCellsOptions extends WriteOptions {
  cells: TableCellEdit[];
  expectText?: string;
  dryRun?: boolean;
}
export interface TableCellsResult extends WriteResult {
  overflow: boolean;
  cells: { [k: string]: unknown }[];
  dryRun?: boolean;
}
export interface FindTextOptions {
  matchCase?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  pages?: PageSelection | null;
  /** Matches returned (default 1000). */
  max?: number;
  /** Characters of context before / after (default 30). */
  context?: number;
}
export interface TextMatch {
  page: PageIndex;
  text: string;
  before: string;
  after: string;
  /** Glyph-exact boxes, display pt. */
  rects: Rect[];
}
export interface FindTextResult {
  total: number;
  matches: TextMatch[];
  pageSizes: Record<PageIndex, PageSize>;
  /** Pages without any text (likely scans). */
  emptyPages: PageIndex[];
  truncated: boolean;
}
export interface TextQuery {
  find: string;
  matchCase?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
}
export interface OutsideTextHits {
  /** Outline items that match. */
  outline: number;
  /** Document information keys that match. */
  info: string[];
  /** 1 when the XMP metadata matches. */
  xmp: number;
  annotations: number;
  formFields: number;
  outlineTitles?: string[];
}
export interface ReplaceAllOptions extends WriteOptions {
  matchCase?: boolean;
  /** Replace only the index-th match (reading order) on this page. */
  only?: { page: PageIndex; index: number };
}
export interface ReplaceTextOptions extends WriteOptions {
  matchCase?: boolean;
  wholeWord?: boolean;
  /** A contiguous range of pages (default all). */
  pages?: PageSelection;
  max?: number;
  /** Refuse (count 0, mismatch) unless exactly this many matches exist. */
  expected?: number;
  dryRun?: boolean;
  maxLocations?: number;
  context?: number;
  /** Write nothing when a replacement would not fit its paragraph. */
  refuseOverflow?: boolean;
  allowReflow?: boolean;
}
export interface ReplaceLocation {
  page: PageIndex;
  block: number;
  rect: Rect;
  pageWidth: number;
  pageHeight: number;
  match?: string;
  before?: string;
  after?: string;
}
export interface ReplaceTextResult extends WriteResult {
  total: number;
  count: number;
  locations: ReplaceLocation[];
  emptyPages: PageIndex[];
  overflow: boolean;
  overflowBlocks: { page: PageIndex; block: number; [k: string]: unknown }[];
  dryRun?: boolean;
  mismatch?: boolean;
  wouldReplace?: number;
  layoutOverflow?: boolean;
}
export interface TextFlowFrame {
  page: PageIndex;
  rect: Rect;
}
export interface TextFlowPayload {
  /** Absent = create a new flow. */
  id?: string;
  frames: TextFlowFrame[];
  runs: TextRun[];
  align?: Paragraph["align"];
  lineHeight?: number;
  direction?: "auto" | "ltr" | "rtl";
  language?: string;
  /** Add pages and frames when the text does not fit. */
  autoContinue?: boolean;
  [k: string]: unknown;
}
export interface TextFlow {
  id: string;
  frames: (TextFlowFrame & { owner?: string })[];
  runs: TextRun[];
  [k: string]: unknown;
}
export interface TextFlowResult extends WriteResult {
  id: string;
  frames: (TextFlowFrame & { start: number; end: number; [k: string]: unknown })[];
  addedPages: number;
}

// ===========================================================================
// 4.6 Objects

export type ObjectKind = "text" | "vector" | "image" | "shading" | "group" | "form" | (string & {});
export interface PageObject {
  index: number;
  uid?: string;
  kind: ObjectKind;
  rect?: Rect;
  text?: string;
  visible?: boolean;
  layer?: string | number | null;
  tagged?: boolean;
  [k: string]: unknown;
}
export interface ObjectModel {
  objects: PageObject[];
  width: number;
  height: number;
  path: number[];
  /** PNG of the scope (unless preview: false). */
  png?: Uint8Array;
  [k: string]: unknown;
}
export interface ListObjectsOptions {
  /** Nested group path (object indexes from the page root). */
  path?: number[];
  preview?: boolean;
  /** Seed object ids exactly like a deterministic editObject on the same page and path. */
  deterministic?: boolean;
}
export interface ObjectSpritesOptions {
  path?: number[];
  ids?: number[] | null;
  scale: number;
  layers?: boolean;
  layersAlpha?: boolean;
  splitPath?: number;
  rest?: boolean;
  deterministic?: boolean;
}
export interface ObjectSprites {
  width: number;
  height: number;
  scale: number;
  count: number;
  sprites: { id: number; raster: (Raster & { rect: Rect }) | null }[];
  rest?: Raster;
  below?: Raster;
  above?: Raster;
  [k: string]: unknown;
}
export type ObjectOperation =
  /** path: PDF path operators (m l c v y h re) in display coordinates, e.g. "10 10 m 100 10 l 100 60 l h". */
  | { type: "create"; path: string; fill?: Color | null; stroke?: Color | null; strokeWidth?: number }
  | { type: "arrange"; action: "group" | "ungroup" | (string & {}); indexes?: number[] }
  | { type: "order"; direction: "forward" | "backward" | "front" | "back" }
  | { type: "delete" }
  | { type: "tag"; role: string | null; alt?: string }
  | { type: "path"; path: string }
  | { type: "style"; fill?: Color | null; stroke?: Color | null; strokeWidth?: number; dash?: number[] }
  /** Display-space matrix applied on top of the object's current placement. */
  | { type: "transform"; matrix: [number, number, number, number, number, number] }
  | { type: "layer"; layer: string | number | null }
  | { type: "opacity"; opacity: number };
export type ObjectOperationOrBatch = ObjectOperation | { type: "batch"; operations: ObjectOperation[]; readback?: boolean };
export interface ObjectEditResult extends WriteResult {
  /** Index of the object after the edit. */
  index: number;
  /** Fresh description when `readback` was requested. */
  object?: PageObject;
}

// ===========================================================================
// 4.7 Images

export interface ImageInfo {
  /** Paint-order index on the page (what editImage / extractImage take). */
  id: number;
  rect: Rect;
  matrix: number[];
  width: number;
  height: number;
}
export type ImageOperation =
  | { type: "replace"; bytes: Bytes }
  | { type: "rotate"; degrees: number }
  | { type: "flipH" }
  | { type: "flipV" }
  | { type: "transform"; rect: Rect }
  | { type: "delete" }
  | { type: "order"; direction: "forward" | "backward" | "front" | "back" };

// ===========================================================================
// 4.8 Links

export type LinkTarget = { url: string } | { page: PageIndex };
export interface PageLinks {
  width: number;
  height: number;
  links: LinkInfo[];
}
export type LinkEdit = { page: PageIndex } & (
  | { type: "create"; rect: Rect; target: LinkTarget; label?: string }
  | { type: "update"; id: number; rect?: Rect; target?: LinkTarget; label?: string }
  | { type: "delete"; id: number }
);

// ===========================================================================
// 4.9 Annotations

export interface ImportAnnotationsOptions extends WriteOptions {
  /** Which carrier page's annotations go onto which page of this document. */
  mapping?: { from: PageIndex; to: PageIndex }[];
  /** Annotations of this document to remove first, as "<object number>R". */
  removeOrigins?: string[];
  /** Markup layers (optional content) the imported annotations belong to. */
  layers?: { id: string; name: string; parent?: string; [k: string]: unknown }[];
}
export interface AnnotationRef {
  page: PageIndex;
  /** The annotation's /NM name, or "#<index>" for an unnamed one. */
  id: string;
}
interface AnnotationCommon {
  color?: Color;
  author?: string;
  opacity?: number;
}
export type AnnotationInput =
  | (AnnotationCommon & { type: "highlight" | "underline" | "strikeout" | "squiggly"; quads: Rect[]; contents?: string })
  | (AnnotationCommon & { type: "ink"; strokes: [number, number][][]; width?: number; contents?: string })
  | (AnnotationCommon & { type: "rectangle" | "ellipse"; rect: Rect; fill?: Color | null; width?: number; contents?: string })
  | (AnnotationCommon & { type: "line"; from: [number, number]; to: [number, number]; width?: number; contents?: string })
  | (AnnotationCommon & { type: "note"; at: [number, number]; contents: string })
  | (AnnotationCommon & { type: "freeText"; rect: Rect; text: string; size?: number });
export interface AnnotationInfo extends AnnotationRef {
  type: AnnotationInput["type"] | "stamp" | "polygon" | "polyline" | "caret" | "fileAttachment" | "redact" | (string & {});
  /** The PDF annotation subtype. */
  subtype: string;
  rect: Rect;
  color?: Color;
  contents?: string;
  text?: string;
  author?: string;
  modified?: string;
  opacity?: number;
}

// ===========================================================================
// 4.10 Forms

export interface FormAppearanceOptions extends WriteOptions {
  mode?: "wide" | "missing" | "all";
  dryRun?: boolean;
}
export interface FormField {
  /** Fully qualified field name. */
  name: string;
  label?: string;
  type: "text" | "checkbox" | "radio" | "choice" | "signature" | "button";
  value: string | boolean | string[] | null;
  /** Choice options (display text), or the on-states of check boxes and radio groups. */
  options?: string[];
  multiSelect?: boolean;
  editable?: boolean;
  multiline?: boolean;
  maxLength?: number;
  page: PageIndex | null;
  rect: Rect | null;
  widgets: { page: PageIndex; rect: Rect }[];
  readOnly: boolean;
  required: boolean;
}

// ===========================================================================
// 4.11 Outline

export interface OutlineDestination {
  page: PageIndex;
  top?: number | null;
  left?: number | null;
  zoom?: number | null;
}
export interface OutlineItemInput {
  /** Id from getOutline(); keeps the item's existing action when dest is left out. */
  id?: string;
  /** Title as read (protects against a renumbered file). */
  t0?: string;
  title: string;
  open?: boolean;
  /** null removes the target; undefined keeps an existing item's action. */
  dest?: OutlineDestination | null;
  url?: string;
  bold?: boolean;
  italic?: boolean;
  color?: Color | null;
  items?: OutlineItemInput[];
}
export interface OutlineItem extends OutlineItemInput {
  id: string;
  open: boolean;
  dest: OutlineDestination | null;
  action: "goto" | "uri" | "named" | "other" | "none";
  bold: boolean;
  italic: boolean;
  color: Color | null;
  items: OutlineItem[];
}
export interface OutlineSuggestion {
  items: OutlineItemInput[];
  /** Body text size the headings were measured against. */
  bodySize: number;
  scannedPages: number;
}

// ===========================================================================
// 4.12 Optional content

export interface Layer {
  id: number;
  name: string;
  visible: boolean;
  locked: boolean;
  print?: boolean;
  export?: boolean;
  [k: string]: unknown;
}
export interface LayerModel {
  layers: Layer[];
  order: unknown[];
  name: string;
  configs: { id: number | string; name: string; [k: string]: unknown }[];
  [k: string]: unknown;
}
export type LayerId = number | string;
export type LayerOperation =
  | { type: "create"; name: string; folder?: unknown }
  | { type: "delete"; id: LayerId }
  | { type: "rename"; id: LayerId; name: string }
  | { type: "visibility"; id: LayerId; visible: boolean }
  | { type: "lock"; id: LayerId; locked: boolean }
  | { type: "move"; id: LayerId; [k: string]: unknown }
  | { type: "radio"; [k: string]: unknown }
  | { type: "usage"; id: LayerId; print?: boolean; export?: boolean; [k: string]: unknown }
  | { type: "folder"; name: string; [k: string]: unknown }
  | { type: "renameFolder"; name: string; [k: string]: unknown }
  | { type: "deleteFolder"; [k: string]: unknown }
  | { type: "saveConfig"; name: string; [k: string]: unknown }
  | { type: "selectConfig"; [k: string]: unknown }
  | { type: "deleteConfig"; [k: string]: unknown };

// ===========================================================================
// 4.13 Redaction

export interface RedactRegion {
  page: PageIndex;
  rects: Rect[];
  /** Line art under the regions: kept, removed when covered, or removed when touched (default). */
  lineArt?: "none" | "covered" | "touched";
}
export interface RedactOptions extends WriteOptions {
  fill?: "black" | "white" | "none";
  /** Also scrub these strings from the outline, info, XMP, annotations and form fields. */
  cleanText?: TextQuery[];
  /**
   * false: the engine's plain redaction (black boxes; link annotations over
   * the regions stay). Only with the default fill and without lineArt or
   * cleanText. Default true.
   */
  removeLinks?: boolean;
}
export interface RedactResult extends WriteResult {
  linksRemoved: number;
  cleaned?: OutsideTextHits;
}

// ===========================================================================
// 4.14 OCR text layer

export interface OcrTextLine {
  text: string;
  rect: Rect;
  words?: { text: string; rect: Rect }[];
}
export interface OcrTextPage {
  page: PageIndex;
  lines: OcrTextLine[];
}

// ===========================================================================
// 4.15 Optimize / 4.16 PDF/A

export interface OptimizeOptions {
  /** "lossless" = no image recompression or downsampling. */
  preset?: "default" | "lossless";
  imageQuality?: number;
  targetDpi?: number;
  downsampleFactor?: number;
  recompressImages?: boolean;
  subsetFonts?: boolean;
  removeUnused?: boolean;
  objectStreams?: boolean;
  removeThumbnails?: boolean;
  minImageBytes?: number;
  maxImagePixels?: number;
}
export declare const OPTIMIZE_DEFAULTS: Readonly<Required<Omit<OptimizeOptions, "preset">>>;
export interface OptimizeReport {
  before: number;
  after: number;
  noGain: boolean;
  [k: string]: unknown;
}
export interface PdfAReport {
  conformance: "PDF/A-2b";
  conformantByConstruction: boolean;
  fixed: string[];
  errors: string[];
  warnings: string[];
  before?: number;
  after?: number;
}
export interface PdfAValidation {
  conformance: "PDF/A-2b";
  /** What the file's XMP metadata claims, e.g. "PDF/A-2b", or null. */
  claimed: string | null;
  conformant: boolean;
  errors: string[];
  warnings: string[];
}

// ===========================================================================
// 4.17 Fonts / 4.18 Structure

export interface DocumentFont {
  name: string;
  /** PDF font subtype, "Type0/<descendant subtype>" for composite fonts. */
  type: string;
  embedded: boolean;
  subset: boolean;
  pages: PageIndex[];
}
export interface StructureElement {
  id: number;
  role: string;
  alt: string;
  actualText: string;
  language: string;
  children: StructureElement[];
}
export interface StructureTree {
  tagged: boolean;
  language: string;
  children: StructureElement[];
}
export interface StructureOperation {
  id: number;
  role?: string;
  alt?: string;
  language?: string;
  actualText?: string;
  move?: "up" | "down";
}

// ===========================================================================
// 4.19 Drafts and revisions

/** On-screen region of a draft, rendered at screen resolution. */
export interface PrepareRegion extends RasterRegion {
  /** Background variants to render: page as-is and/or without the edited paragraphs. */
  variants?: ("original" | "removed")[];
  /** Also render the preview ink for this region. */
  ink?: boolean;
}
export interface DraftPrepared {
  /** Page without the edited paragraphs. */
  background: Raster;
  preview: ParagraphPreview;
  backgroundRegions?: { original?: Raster; removed?: Raster };
}
export interface ObjectPreviewOptions {
  path?: number[];
  scale?: number;
  region?: RasterRegion | null;
  regionOnly?: boolean;
}
export interface ObjectPreview {
  png?: Uint8Array;
  region?: Raster | null;
  width: number;
  height: number;
}
export interface FlowPreview {
  /** The frame's page rendered without the flow's old text (PNG). */
  background?: Uint8Array;
  /** The flow's new ink (PNG). */
  png?: Uint8Array;
  region?: Raster | null;
  scale?: number;
  page?: PageIndex;
  width?: number;
  height?: number;
  frames: { page: PageIndex; rect: Rect; lineCount?: number; [k: string]: unknown }[];
  /** Characters that do not fit. */
  overset: number;
  addedPages?: number;
  characters?: number;
}
export interface RevisionPage {
  page: PageIndex;
  model: PageModel;
  /** PNG of the page; a Raster for a one-page revision and for `fast` snapshots. */
  image: Uint8Array | Raster;
  scale: number;
  region?: Raster | null;
}

/** Anything that names a draft or revision: in-process objects and worker proxies alike. */
export interface HandleRef {
  readonly handle: string;
}
export declare class ParagraphDraft implements HandleRef {
  private constructor();
  readonly handle: string;
  readonly page: PageIndex;
  readonly model: PageModel;
  prepare(payload: EditPayload, options?: { scale?: number; region?: PrepareRegion }): DraftPrepared;
  preview(payload: EditPayload): ParagraphPreview;
  layoutGlyphs(payload: EditPayload): { glyphs: NativeGlyph[]; segments?: unknown[] };
  renderPreviewRegion(payload: EditPayload, region: RasterRegion): Raster | null;
  renderBackgroundRegion(variant: "original" | "removed", region: RasterRegion): Raster | null;
  close(): void;
}
export declare class ObjectDraft implements HandleRef {
  private constructor();
  readonly handle: string;
  preview(page: PageIndex, objectId: number, operations: ObjectOperation[], options?: ObjectPreviewOptions): ObjectPreview;
  close(): void;
}
export declare class FlowDraft implements HandleRef {
  private constructor();
  readonly handle: string;
  preview(payload: TextFlowPayload): FlowPreview;
  renderRegion(payload: TextFlowPayload, region: RasterRegion): Raster | null;
  close(): void;
}
export declare class Revision implements HandleRef {
  private constructor();
  readonly handle: string;
  readonly pages: RevisionPage[];
  renderRegion(page: PageIndex, region: RasterRegion): Raster | null;
  openParagraphDraft(page: PageIndex, options?: EngineResultOption): ParagraphDraft;
  warm(options?: { pages?: PageSelection }): boolean;
  release(options?: { keep?: boolean }): void;
}

// ===========================================================================
// PdfDocument

export declare class PdfDocument {
  private constructor();
  // 4.2
  readonly bytes: Uint8Array;
  readonly pageCount: number;
  getBytes(): Uint8Array;
  getPageCount(): number;
  save(options?: SaveOptions): Uint8Array;
  saveEncrypted(options: EncryptOptions): Uint8Array;
  saveDecrypted(): Uint8Array;
  saveIncrementalOver(base: Bytes): Uint8Array | null;
  isSigned(): boolean;
  listSignatures(): SignatureInfo[];
  listSignatures(options: { engineResult: true }): unknown;
  getMetadata(): DocumentMetadata;
  setMetadata(values: Partial<DocumentMetadata> & Record<string, string>, options?: WriteOptions): WriteResult;
  undo(): boolean;
  redo(): boolean;
  close(): void;

  // 4.3
  getPageSize(page: PageIndex): PageSize;
  listPageSizes(pages?: PageSelection): Record<PageIndex, PageSize>;
  deletePages(pages: PageSelection, options?: WriteOptions): WriteResult;
  rotatePages(pages: PageSelection, degrees: 90 | 180 | 270 | -90 | -180 | -270, options?: WriteOptions): WriteResult;
  reorderPages(order: PageIndex[], options?: WriteOptions): WriteResult;
  insertBlankPage(at: PageIndex, options?: { width?: number; height?: number } & WriteOptions): WriteResult;
  duplicatePages(pages: PageSelection, options: { at: PageIndex } & WriteOptions): WriteResult;
  insertPagesFrom(source: Bytes, options: { at: PageIndex; password?: string; pages?: PageSelection } & WriteOptions): WriteResult;
  replacePages(pages: PageSelection, source: Bytes, options?: { password?: string } & WriteOptions): WriteResult;
  cropPages(pages: PageSelection, rect: Rect, options?: WriteOptions): WriteResult;
  extractPages(pages: PageIndex[]): Uint8Array;
  splitDocument(groups: PageIndex[][]): Uint8Array[];
  addStamp(options: StampOptions): WriteResult;
  removeStamps(kinds: StampKind[], options?: { pages?: PageSelection } & WriteOptions): WriteResult & { removed: number };
  listStamps(options?: EngineResultOption): Record<StampKind, PageIndex[]>;

  // 4.4
  renderPage(page: PageIndex, options?: { scale?: number }): Uint8Array;
  renderPageRaster(page: PageIndex, options?: { scale?: number; alpha?: boolean }): Raster;
  renderRegion(page: PageIndex, region: RasterRegion): Raster | null;
  renderPageWithoutStamps(page: PageIndex, kinds: StampKind[], options?: { scale?: number }): Uint8Array;

  // 4.5
  analyzePage(page: PageIndex, options?: { fonts?: boolean } & EngineResultOption): PageModel;
  extractText(options?: { pages?: PageSelection }): string;
  findText(query: string, options?: FindTextOptions & EngineResultOption): FindTextResult;
  findTextOutsidePages(queries: TextQuery[], options?: EngineResultOption): OutsideTextHits;
  previewParagraph(payload: EditPayload, options?: { scale?: number }): ParagraphPreview;
  editParagraph(payload: EditPayload, options?: ParagraphEditOptions): ParagraphEditResult;
  insertTextBox(payload: NewTextPayload, options?: WriteOptions & { substitutions?: boolean }): ParagraphEditResult;
  editTextSpan(payload: EditPayload, options: TextSpanOptions): TextSpanResult;
  editTableCells(payload: EditPayload, options: TableCellsOptions): TableCellsResult;
  replaceAll(search: string, replacement: string, options?: ReplaceAllOptions): WriteResult & { count: number };
  replaceText(search: string, replacement: string, options?: ReplaceTextOptions): ReplaceTextResult;
  listTextFlows(): TextFlow[];
  setTextFlow(payload: TextFlowPayload, options?: WriteOptions): TextFlowResult;
  removeTextFlow(id: string, options?: WriteOptions): WriteResult;

  // 4.6
  listObjects(page: PageIndex, options?: ListObjectsOptions & EngineResultOption): ObjectModel;
  renderObjectSprites(page: PageIndex, options: ObjectSpritesOptions): ObjectSprites;
  editObject(page: PageIndex, objectId: number, operation: ObjectOperationOrBatch, options?: { path?: number[] } & WriteOptions): ObjectEditResult;

  // 4.7
  listImages(page: PageIndex): ImageInfo[];
  addImage(page: PageIndex, data: Bytes, rect: Rect, options?: WriteOptions): WriteResult & { imageId: number };
  editImage(page: PageIndex, imageId: number, operation: ImageOperation, options?: WriteOptions): WriteResult & { imageId: number };
  extractImage(page: PageIndex, imageId: number, options?: { format?: "png" | "original" }): Uint8Array;

  // 4.8
  listLinks(options?: { pages?: PageSelection | null } & EngineResultOption): Record<PageIndex, PageLinks>;
  editLinks(operations: LinkEdit[], options?: WriteOptions): WriteResult;

  // 4.9
  /** `carrier` null: only removeOrigins and layer changes (renames, visibility, nesting) are applied. */
  importAnnotations(carrier: Bytes | null, options?: ImportAnnotationsOptions): WriteResult;
  flattenAnnotations(options?: WriteOptions): WriteResult;
  listAnnotations(options?: { pages?: PageSelection }): AnnotationInfo[];
  addAnnotation(page: PageIndex, annotation: AnnotationInput, options?: WriteOptions): WriteResult & { id: string };
  removeAnnotations(ids: AnnotationRef[], options?: WriteOptions): WriteResult & { removed: number };

  // 4.10
  refreshFormAppearances(options?: FormAppearanceOptions): WriteResult & { fields: string[]; wouldChange?: number };
  flattenForms(options?: WriteOptions): WriteResult;
  listFormFields(): FormField[];
  setFormFieldValues(values: Record<string, string | boolean | string[] | null>, options?: WriteOptions): WriteResult & { fields: string[] };

  // 4.11
  getOutline(options?: EngineResultOption): OutlineItem[];
  /** With `engineResult: true`, `items` is the engine's own tree (unstable shape). */
  setOutline(items: OutlineItemInput[], options?: WriteOptions): WriteResult & { outline: OutlineItem[] };
  suggestOutline(options?: { pages?: PageSelection; maxLevels?: 1 | 2 | 3 | 4; maxItems?: number } & EngineResultOption): OutlineSuggestion;

  // 4.12
  getLayers(): LayerModel;
  editLayers(operation: LayerOperation, options?: WriteOptions): WriteResult & { layerId?: LayerId };

  // 4.13
  redact(regions: RedactRegion[], options?: RedactOptions): RedactResult;

  // 4.14 (recognition lives in "wrivy-pdf-engine/ocr")
  addTextLayer(pages: OcrTextPage[], options?: { skipExisting?: boolean } & WriteOptions): WriteResult & { added: number; skipped: number };

  // 4.15
  optimize(options?: OptimizeOptions & { allowBreakSignatures?: boolean } & WriteOptions): WriteResult & { report: OptimizeReport };
  estimateOptimization(options?: OptimizeOptions & EngineResultOption): OptimizeReport & { signed: boolean };

  // 4.16
  saveAsPdfA(options?: { part?: "2b"; now?: string; producer?: string } & EngineResultOption): { bytes: Uint8Array; report: PdfAReport };
  validatePdfA(): PdfAValidation;

  // 4.17
  listFonts(options?: { pages?: PageSelection }): DocumentFont[];

  // 4.18
  getStructureTree(): StructureTree;
  editStructure(operation: StructureOperation, options?: WriteOptions): WriteResult;

  // 4.19
  openParagraphDraft(page: PageIndex, options?: EngineResultOption): ParagraphDraft;
  openObjectDraft(): ObjectDraft;
  openFlowDraft(payload: TextFlowPayload): FlowDraft;
  createRevision(pages: PageIndex[], options?: { scale?: number; regions?: (RasterRegion & { page: PageIndex })[]; fast?: boolean }): Revision;
  /** Idle-time preparation; false when nothing could be prepared ahead. */
  warmPage(page: PageIndex, options?: { revision?: HandleRef; forEditing?: boolean }): boolean;
  combineParagraphs(page: PageIndex, ids: number[], options?: { scale?: number }): { paragraph: Paragraph; original: Uint8Array };
}

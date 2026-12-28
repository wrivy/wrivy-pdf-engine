// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import { takeFont } from "./worker-font.mjs";
import { hookMalloc, heapBytes, EngineMemoryError } from "./wasm-memory.mjs";
import { ensureComplexFonts, requiresShaping } from "./complex-layout.mjs";
import * as E from "./core.mjs";
import { ensureGlyphs, onGlyphFontNotice, textOf } from "./glyph-fonts.mjs";
import { randomUUID } from "./sha256.mjs";
import * as pdf from "./pdf/index.mjs";
import { optionalRegion } from "./raster.mjs";
let ready;
async function ensureFont() {
  return (ready ??= takeFont()
    .then(E.setFallback)
    .catch((e) => {
      ready = null;
      throw e;
    }));
}
const mallocHooked = hookMalloc();
/* Region rasters (zoomed editing surfaces) travel as uncompressed 32-bit
 * BMPs: no compression work on either side, decoded off-thread by the
 * browser into an <img>. An <img> is painted into its editing plane's own
 * raster; a canvas would be a separately composited layer, which Chrome
 * places through scaled parents with sub-pixel error (resampled, soft). */
const isRaster = (v) =>
  !!v &&
  typeof v === "object" &&
  v.pixels instanceof Uint8ClampedArray &&
  v.width > 0 &&
  v.height > 0;
/** BI_BITFIELDS with a V4 header (straight alpha), top-down rows; the pixel
 * data starts at a 4-byte boundary so it can be written as 32-bit words. */
function bmpCanvas(width, height) {
  const offset = 124,
    buffer = new ArrayBuffer(offset + width * height * 4),
    v = new DataView(buffer);
  v.setUint16(0, 0x4d42, true); // "BM"
  v.setUint32(2, buffer.byteLength, true);
  v.setUint32(10, offset, true);
  v.setUint32(14, 108, true); // BITMAPV4HEADER
  v.setInt32(18, width, true);
  v.setInt32(22, -height, true);
  v.setUint16(26, 1, true);
  v.setUint16(28, 32, true);
  v.setUint32(30, 3, true); // BI_BITFIELDS
  v.setUint32(34, width * height * 4, true);
  v.setInt32(38, 2835, true);
  v.setInt32(42, 2835, true);
  v.setUint32(54, 0x00ff0000, true);
  v.setUint32(58, 0x0000ff00, true);
  v.setUint32(62, 0x000000ff, true);
  v.setUint32(66, 0xff000000, true);
  v.setUint32(70, 0x73524742, true); // "sRGB"
  return { buffer, dst: new Uint32Array(buffer, offset) };
}
function bmp(pixels, width, height) {
  const { buffer, dst } = bmpCanvas(width, height),
    src = new Uint32Array(pixels.buffer, pixels.byteOffset, width * height);
  // RGBA → BGRA (little-endian words)
  for (let i = 0; i < src.length; i++) {
    const p = src[i];
    dst[i] = (p & 0xff00ff00) | ((p & 0xff) << 16) | ((p >>> 16) & 0xff);
  }
  return new Blob([buffer], { type: "image/bmp" });
}
/** RGB(A) samples of a whole page -> 32-bit BMP (uncompressed: about 3 times faster than PNG encoding, and <img> decodes it
 *  faster too; only used for preview frames shown briefly). */
function bmpRGB({ samples, width, height, n }) {
  const { buffer, dst } = bmpCanvas(width, height),
    count = width * height;
  if (n === 4)
    for (let i = 0, j = 0; i < count; i++, j += 4)
      dst[i] = (samples[j + 3] << 24) | (samples[j] << 16) | (samples[j + 1] << 8) | samples[j + 2];
  else if (n === 1)
    for (let i = 0; i < count; i++) {
      const g = samples[i];
      dst[i] = 0xff000000 | (g << 16) | (g << 8) | g;
    }
  else
    for (let i = 0, j = 0; i < count; i++, j += 3)
      dst[i] = 0xff000000 | (samples[j] << 16) | (samples[j + 1] << 8) | samples[j + 2];
  return new Blob([buffer], { type: "image/bmp" });
}
function encode(raster) {
  const { pixels, ...rest } = raster;
  return { ...rest, bmp: bmp(pixels, raster.width, raster.height) };
}
function reply(id, result) {
  if (result && typeof result === "object") {
    if (isRaster(result.detail)) result.detail = encode(result.detail);
    if (isRaster(result.rest)) result.rest = encode(result.rest);
    if (isRaster(result.below)) result.below = encode(result.below);
    if (isRaster(result.above)) result.above = encode(result.above);
    if (isRaster(result.split?.below)) result.split.below = encode(result.split.below);
    if (isRaster(result.split?.above)) result.split.above = encode(result.split.above);
    if (Array.isArray(result.sprites))
      for (const sprite of result.sprites)
        if (isRaster(sprite?.raster)) sprite.raster = encode(sprite.raster);
    if (Array.isArray(result.pages))
      for (const page of result.pages)
        if (isRaster(page?.detail)) page.detail = encode(page.detail);
    if (Array.isArray(result.snapshot?.pages))
      for (const page of result.snapshot.pages)
        if (isRaster(page?.detail)) page.detail = encode(page.detail);
  }
  self.postMessage({ id, result });
}
const drafts = new Map();
const revisions = new Map();
function releaseContext(context) {
  if (!context) return;
  context.background?.close();
  context.background = null;
  context.originalView?.close();
  context.originalView = null;
  if (context.revision) {
    context.revision.refs--;
    if (context.revision.retired && !context.revision.refs)
      context.revision.doc.close();
  } else context.doc?.close();
}
/** A WASM trap leaves the renderer's heap in an unknown state: the worker
 * must not be reused. */
const isFatal = (e) =>
  e instanceof WebAssembly.RuntimeError ||
  /memory access out of bounds|unreachable|Aborted\(/i.test(e?.message || "");
const isMemory = (e) =>
  e instanceof EngineMemoryError ||
  /out of memory|malloc.*fail|cannot enlarge memory|allocation failed|invalid (typed )?array( buffer)? length/i.test(
    e?.message || "",
  );
/** Give memory back after an allocation failure: drop cached revisions that
 * no draft is using and empty the renderer's document cache. */
function relieveMemory() {
  for (const [handle, revision] of [...revisions])
    if (!revision.refs) retireRevision(handle);
  try {
    pdf.clearRenderCache();
  } catch {}
}
/** Keep cached revisions within a byte budget: each holds a fully opened
 * document, so large files (textbooks, scans) keep only one or two. */
const REVISION_BUDGET = 320 * 1048576;
const revisionSize = (r) =>
  r.bytes.length +
  (r.normalized && r.normalized !== r.bytes ? r.normalized.length : 0);
// Output of the last text edit (a working save). A working save of the
// unmodified document re-opened from it is byte-identical, so a revision
// published from exactly these bytes is its own normalised form.
let lastWorking = null;
// Very large files keep no second (normalised) copy per revision and are
// not cached by content.
const SHARED_LIMIT = REVISION_BUDGET / 4;
function trimRevisions(incoming) {
  let total = incoming;
  for (const revision of revisions.values()) total += revisionSize(revision);
  // Unpinned (content-cached) documents go first, then the least recently
  // used revisions.
  const order = [...revisions].sort(
    ([, a], [, b]) => (b.kept ? 1 : 0) - (a.kept ? 1 : 0),
  );
  for (const [handle, revision] of order) {
    if (revisions.size < 6 && total <= REVISION_BUDGET) break;
    total -= revisionSize(revision);
    retireRevision(handle);
  }
}
/* Content-addressed reuse. A file posted again with identical bytes, such as the
 * page analysis that prewarms text editing and then the paragraph opened on it, or
 * the reader's copy of a native revision after the hand-off, is served from
 * the already opened document with its analyses and normalised bytes instead
 * of being parsed, analysed and re-serialised again. Such unpinned entries
 * ("kept") are evicted first and at most KEEP of them stay. */
const KEEP = 2;
function findRevision(bytes, password = "") {
  if (!bytes?.length) return null;
  const want = password || "";
  for (const [handle, revision] of revisions)
    if (
      !revision.retired &&
      (revision.password || "") === want &&
      revision.bytes.length === bytes.length &&
      sameBytes(revision.bytes, bytes)
    ) {
      // Most recently used last.
      revisions.delete(handle);
      revisions.set(handle, revision);
      return revision;
    }
  return null;
}
function trimKept() {
  const kept = [...revisions].filter(([, revision]) => revision.kept);
  for (const [handle] of kept.slice(0, Math.max(0, kept.length - KEEP)))
    retireRevision(handle);
}
function revisionOf(bytes, password) {
  const found = findRevision(bytes, password);
  if (found || !bytes?.length || bytes.length > SHARED_LIMIT) return found;
  trimRevisions(bytes.length);
  const revision = {
    doc: E.open(bytes, password),
    bytes,
    password: password || "",
    analyses: new Map(),
    refs: 0,
    retired: false,
    kept: true,
  };
  revisions.set(crypto.randomUUID(), revision);
  trimKept();
  return revision;
}
/** The canonical working bytes of a draft's document. Drafts opened on the
 * same revision share them as long as the revision document is unmodified
 * (`_version`), so only the first paragraph opened per revision (or the
 * idle-time warm-up right after the revision was published) pays for the
 * full re-serialisation. */
function normalizedFor(context) {
  if (context.normalized) return context.normalized;
  const owner = context.revision,
    version = context.doc._version || 0;
  if (owner?.normalized && owner.normalizedVersion === version)
    return (context.normalized = owner.normalized);
  context.doc._working = true;
  context.normalized = E.save(context.doc, {}, false);
  if (owner && !owner.retired && context.normalized.length <= SHARED_LIMIT) {
    owner.normalized = context.normalized;
    owner.normalizedVersion = context.doc._version || 0;
  }
  return context.normalized;
}
/** Byte equality of two (large) buffers, a word at a time. */
function sameBytes(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  const n = a.length;
  let i = 0;
  if (a.byteOffset % 4 === 0 && b.byteOffset % 4 === 0) {
    const wa = new Uint32Array(a.buffer, a.byteOffset, n >> 2),
      wb = new Uint32Array(b.buffer, b.byteOffset, n >> 2);
    for (let k = 0; k < wa.length; k++) if (wa[k] !== wb[k]) return false;
    i = wa.length << 2;
  }
  for (; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}
function retireRevision(handle) {
  const revision = revisions.get(handle);
  if (!revision) return;
  revisions.delete(handle);
  revision.retired = true;
  if (!revision.refs) revision.doc.close();
}
// Match the largest visible snapshot request. Scrolling through a document
// must not retain every page's glyph graph. Open drafts own their analysis
// directly, so evicting a cache entry never invalidates a live draft.
const ANALYSIS_PAGES = 8;
function analysisFor(revision, page) {
  const cache = revision.analyses;
  const analysis = cache.get(page) ?? E.analyze(revision.doc, page);
  cache.delete(page);
  cache.set(page, analysis);
  if (cache.size > ANALYSIS_PAGES) cache.delete(cache.keys().next().value);
  return analysis;
}

const workingMethods = new Set([
  "edit",
  "editImage",
  "editLink",
  "orderImage",
  "editLayers",
  "editStructure",
  "editOutline",
  "editObject",
  "editTextFlow",
  "removeTextFlow",
  "fixFormAppearances",
]);
/* Page operations (rotate, delete, duplicate, reorder, ...), watermarks and page numbers also use the fast working save
 * (removes unreferenced objects and compresses content streams, without whole-file font subsetting, deduplication or image
 * recompression), so single-page operations on large files are an order of magnitude faster. "Compress" and "flatten"
 * are operations that optimize the whole file and still do a full save. */
const isWorking = (method, args) =>
  workingMethods.has(method) ||
  method === "stamp" ||
  (method === "pageOperation" && !["compress", "flatten", "optimize"].includes(args?.[0]?.type));
/* Side-effect-free inspections of a whole posted file. They run on the
 * content-addressed document cache, so the object panel's `objects` +
 * `layers` reload after an edit (same bytes as the published revision) does
 * not parse the file again; and neither does a hover/preview `render`. */
const readOnlyMethods = new Set([
  "objects",
  "objectSprites",
  "layers",
  "render",
  "combine",
  "text",
  "structure",
  "outline",
  "headingOutline",
  "textFlows",
  "geometry",
  "listSignatures",
  "signedState",
  "stampInfo",
]);
/** A published revision of `bytes`: the opened document plus its page
 * analyses, registered under `handle` for later `revisionDetail` /
 * `openRevisionDraft` calls. Shared by `editingSnapshot` and the combined
 * object-edit call. The caller passes an already opened `doc` of exactly
 * these bytes and gives up ownership. */
function publishRevision(doc, bytes, requestedPages, scale, details, raw = false) {
  const handle = crypto.randomUUID();
  const revision = {
    doc,
    bytes,
    password: "",
    analyses: new Map(),
    refs: 0,
    retired: false,
  };
  if (lastWorking && sameBytes(lastWorking, bytes)) {
    // The edit output is already in working-save form: the revision is its
    // own normalised copy, so the next draft opened on it skips the full
    // re-serialisation.
    revision.normalized = bytes;
    revision.normalizedVersion = 0;
  }
  lastWorking = null;
  const pages = [...new Set(requestedPages || [])].map((page) => {
    const analysis = analysisFor(revision, page),
      m = analysis.model;
    traceMark?.("an");
    const want = details.find((d) => d?.page === page);
    // When an engine write also publishes (raw) and this page has a screen-resolution sharp region (containing everything that
    // is visible), the full-page background is rendered only at 1x (the off-screen part; the sharp layer fills it in on
    // demand when scrolled to), which saves most of the rendering time.
    const effective = Math.min(
      raw && want ? 1 : scale,
      Math.sqrt(8_000_000 / (m.width * m.height)),
    );
    return {
      page: page + 1,
      model: m,
      // A single-page hand-off is short-lived. Use the same lossless BMP
      // transport as published revisions, without reducing its requested scale.
      ...(raw || requestedPages.length === 1
        ? (() => {
            const rgb = E.renderRGB(doc, page, effective);
            traceMark?.("rd");
            const bmp = bmpRGB(rgb);
            traceMark?.("bmp");
            return { bmp };
          })()
        : { png: E.render(doc, page, effective) }),
      scale: effective,
      handle,
      ...(want
        ? { detail: optionalRegion(() => E.renderRegion(doc, page, want)) }
        : {}),
    };
  });
  traceMark?.("det");
  trimRevisions(bytes.length);
  // Content cached for earlier states of the file is superseded.
  for (const [cached, entry] of [...revisions])
    if (entry.kept) retireRevision(cached);
  revisions.set(handle, revision);
  return { handle, pages };
}

// Deterministic calls (deterministic): the engine call's random numbers are seeded from "input bytes + method + arguments",
// so replaying the same change elsewhere writes the same bytes
// (object unit ids, opacity resource names and the like all use crypto.randomUUID). Only the part that really runs
// E[method] is wrapped; draft and snapshot handles stay random as usual.
function seedOf(bytes, method, args) {
  let h = 0x811c9dc5;
  const b = bytes || new Uint8Array();
  for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 16777619);
  let t = "";
  try {
    // Reading objects, writing objects and the first step of object cropping all split this page into object units (unit ids
    // are random): the same page and the same set of paths use the same seed, so the ids read match the ids left in the file after the write
    // The text write `edit` is seeded only from the paragraph content (args[0]): the draft handle and the snapshot request
    // (scale / region) in args[1] only matter on the writing side, and including them in the seed would make a replay write different bytes
    t = ["objects", "editObject", "objectSprites"].includes(method)
      ? "objunits" + JSON.stringify([args[0], args[1] ?? []])
      : method === "edit"
        ? "edit" + JSON.stringify([args[0]], (k, v) => (ArrayBuffer.isView(v) ? v.byteLength : v))
        : method + JSON.stringify(args, (k, v) => (ArrayBuffer.isView(v) ? v.byteLength : v));
  } catch {
    t = method;
  }
  for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619);
  return (h ^ b.length) >>> 0 || 1;
}
function withSeed(data, fn) {
  if (!data.seed) return fn();
  let s = seedOf(data.bytes, data.method, data.args);
  const next = () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
  const saved = crypto.randomUUID;
  crypto.randomUUID = () => {
    const b = new Uint8Array(16);
    for (let i = 0; i < 16; i += 4) {
      const v = next();
      b[i] = v & 255;
      b[i + 1] = (v >>> 8) & 255;
      b[i + 2] = (v >>> 16) & 255;
      b[i + 3] = (v >>> 24) & 255;
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const x = [...b].map((v) => v.toString(16).padStart(2, "0")).join("");
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
  };
  try {
    return fn();
  } finally {
    crypto.randomUUID = saved;
  }
}
// Not a secure context (plain HTTP on a LAN address): no crypto.randomUUID.
if (typeof crypto.randomUUID !== "function") crypto.randomUUID = randomUUID;
let queue = Promise.resolve();
/** Performance cases: the timing function of the current task (when the task carries trace) */
let traceMark = null;
onGlyphFontNotice((notice) => self.postMessage({ notice }));
self.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    const { id, method, bytes, password, args = [] } = data;
    let doc;
    // Performance cases: when a task carries trace, the time of each step (ms, relative to the start) goes into _timing of the result
    const T0 = performance.now(),
      marks = data.trace ? [] : null,
      mark = (k) => marks?.push(k + "@" + Math.round(performance.now() - T0));
    traceMark = marks ? mark : null;
    try {
      await ensureFont();
      const payload =
        method === "projectDraft" ||
        method === "draftGlyphs" ||
        method === "previewFlow" ||
        method === "inkDetail" ||
        method === "flowDetail"
          ? args[1]
          : [
                "edit",
                "project",
                "previewTextFlow",
                "editTextFlow",
                "openFlowDraft",
                "insertTextBlock",
                "setParagraphChecked",
                "editTextSpan",
                "editCellLines",
              ].includes(method)
            ? args[0]
            : null;
      if (payload) {
        const text =
          payload.runs?.map((r) => r.text).join("") ?? payload.text ?? "";
        if (method.includes("Flow") || requiresShaping(text, payload))
          await ensureComplexFonts(text, payload.runs);
      }
      // Characters no bundled font draws: fetch a font that has them before
      // the engine lays the text out (never fails the job by itself).
      const strings = textOf(args);
      if (strings.some((t) => /[^\x00-\x7f]/.test(t))) {
        const text = strings.join("\n");
        // a cold worker loads shaping fonts before layout (text may sit outside
        // payload.runs; replaceAll / replaceTextMatches have no payload). Metadata /
        // outlines draw no text and keep the best-effort glyph check only.
        if ((payload || method === "replaceAll" || method === "replaceTextMatches") && requiresShaping(text))
          await ensureComplexFonts(text, payload?.runs?.map((r) => ({ ...r, text })));
        await ensureGlyphs(text);
      }

      if (method === "engineStats") {
        self.postMessage({
          id,
          result: {
            heap: heapBytes(),
            mallocHooked,
            revisions: revisions.size,
            drafts: drafts.size,
          },
        });
        return;
      }
      if (method === "__fault")
        // Test hook: behave like a WASM trap so recovery can be verified.
        throw new WebAssembly.RuntimeError("memory access out of bounds");
      if (method === "importFont") {
        E.importFont(...args);
        self.postMessage({ id, result: true });
        return;
      }
      if (method === "releaseDraft") {
        releaseContext(drafts.get(args[0]));
        drafts.delete(args[0]);
        self.postMessage({ id, result: true });
        return;
      }
      if (method === "releaseRevision") {
        // `keep`: the reader took over exactly these bytes (hand-off), so
        // the next analysis or paragraph posts them again, stay cached.
        const revision = revisions.get(args[0]);
        if (
          args[1] === true &&
          revision &&
          !revision.retired &&
          revision.bytes.length <= SHARED_LIMIT
        ) {
          revision.kept = true;
          trimKept();
        } else retireRevision(args[0]);
        self.postMessage({ id, result: true });
        return;
      }
      if (method === "releaseCached") {
        for (const [handle, revision] of [...revisions])
          if (revision.kept) retireRevision(handle);
        self.postMessage({ id, result: true });
        return;
      }
      if (method === "analyze") {
        const revision = revisionOf(bytes, password);
        if (revision) {
          const model = analysisFor(revision, args[0]).model;
          // Idle-time analysis (the reader resting on a page): also prepare
          // the normalised bytes the first paragraph opened on it needs.
          if (args[1]?.warm) normalizedFor({ doc: revision.doc, revision });
          self.postMessage({ id, result: model });
          return;
        }
      }
      if (method === "warmDraftPage") {
        // Idle-time: the page analysis a paragraph draft needs, so the first
        // paragraph opened on a page starts as fast as any other.
        const revision = args[1] ? revisions.get(args[1]) : revisionOf(bytes, password);
        if (revision) analysisFor(revision, args[0]);
        self.postMessage({ id, result: { warmed: !!revision } });
        return;
      }
      if (method === "openDraft") {
        if (drafts.size >= 16)
          throw new Error("Too many body text drafts are open; finish editing another draft first");
        const revision = revisionOf(bytes, password);
        if (revision) {
          const page = args[0],
            analysis = analysisFor(revision, page),
            handle = crypto.randomUUID();
          revision.refs++;
          drafts.set(handle, {
            doc: revision.doc,
            page,
            analysis,
            revision,
            sourceBytes: revision.bytes,
          });
          self.postMessage({ id, result: { handle, model: analysis.model } });
          return;
        }
      }
      if (method === "warmRevision") {
        // Idle-time preparation right after a revision was published: the
        // next paragraph opened on it starts without re-serialising the file.
        const revision = revisions.get(args[0]),
          usable =
            !!revision &&
            !revision.retired &&
            revision.bytes.length <= SHARED_LIMIT;
        if (usable) {
          if (Array.isArray(args[1]))
            for (const page of args[1])
              if (
                Number.isInteger(page) &&
                page >= 0 &&
                page < revision.doc.pageCount()
              )
                analysisFor(revision, page);
          normalizedFor({ doc: revision.doc, revision });
        }
        self.postMessage({ id, result: usable });
        return;
      }
      if (method === "openRevisionDraft") {
        const revision = revisions.get(args[0]);
        if (!revision) {
          self.postMessage({ id, result: { cacheMiss: true } });
          return;
        }
        if (drafts.size >= 16) throw new Error("Too many drafts are open");
        const page = args[1],
          analysis = analysisFor(revision, page),
          handle = crypto.randomUUID();
        revision.refs++;
        drafts.set(handle, {
          doc: revision.doc,
          page,
          analysis,
          revision,
          sourceBytes: revision.bytes,
        });
        self.postMessage({ id, result: { handle, model: analysis.model } });
        return;
      }
      if (method === "prepareDraft") {
        const context = drafts.get(args[0]);
        if (!context) throw new Error("The in-place edit session is closed");
        const payload = args[1],
          scale = args[2] || 1.5,
          // { scale, clip, offset, variants: ["original" | "removed"], ink }:
          // the on-screen region at screen resolution, so a zoomed-in draft is
          // sharp from its first frame. Both background variants when the
          // draft shows the original page until the first edit.
          detail = args[3];
        const text = payload.runs?.map((r) => r.text).join("") || "";
        if (requiresShaping(text, payload)) await ensureComplexFonts(text, payload.runs);
        const background = E.open(
          normalizedFor(context),
          context.doc._password || "",
        );
        try {
          E.removeAnalyzed(
            background,
            context.page,
            payload.ids,
            context.analysis,
          );
          // OCR line replacement: the draft already shows the cleaned patch.
          if (payload.cover) E.paintCover(background, context.page, payload.cover);
          // The app's own annotations are drawn (dimmed) by the
          // annotation layer, not baked opaque into the draft's page image.
          const appAnnots = E.appAnnotsOnPage(background, context.page, true);
          if (appAnnots && !context.originalView && (detail?.variants || []).includes("original")) {
            context.originalView = E.open(normalizedFor(context), context.doc._password || "");
            E.appAnnotsOnPage(context.originalView, context.page, true);
          }
          const bmp = bmpRGB(E.renderRGB(background, context.page, scale)),
            projection = E.project(
              context.doc,
              { ...payload, scale, ...(detail?.ink ? { detail } : {}) },
              context.analysis,
            );
          if (isRaster(projection.detail))
            projection.detail = encode(projection.detail);
          let backgroundDetails;
          if (detail) {
            backgroundDetails = {};
            for (const variant of new Set(detail.variants || ["removed"])) {
              const region = optionalRegion(() =>
                E.renderRegion(
                  variant === "original" ? context.originalView || context.doc : background,
                  context.page,
                  detail,
                ),
              );
              if (isRaster(region)) backgroundDetails[variant] = encode(region);
            }
          }
          // Kept for later zoomed regions of the background (released with
          // the draft).
          context.background?.close();
          context.background = background;
          self.postMessage({
            id,
            result: { bmp, projection, backgroundDetails },
          });
        } catch (e) {
          if (context.background !== background) background.close();
          throw e;
        }
        return;
      }
      if (method === "draftDetail") {
        const context = drafts.get(args[0]);
        if (!context) throw new Error("The in-place edit session is closed");
        const [, variant, region] = args,
          doc = variant === "original" ? context.originalView || context.doc : context.background;
        if (!doc) {
          self.postMessage({ id, result: { cacheMiss: true } });
          return;
        }
        reply(id, { detail: E.renderRegion(doc, context.page, region) });
        return;
      }
      if (method === "inkDetail") {
        const context = drafts.get(args[0]);
        if (!context) throw new Error("The edit preview session is closed; enter the paragraph again");
        if (args[1].page !== context.page) throw new Error("The preview page does not match");
        reply(id, {
          detail: E.projectDetail(context.doc, args[1], context.analysis, args[2]),
        });
        return;
      }
      if (method === "revisionDetail") {
        const revision = revisions.get(args[0]);
        if (!revision) {
          self.postMessage({ id, result: { cacheMiss: true } });
          return;
        }
        reply(id, { detail: E.renderRegion(revision.doc, args[1], args[2]) });
        return;
      }
      if (method === "projectObjectDraft") {
        const context = drafts.get(args[0]);
        if (!context?.objectSource) throw new Error("The object preview session is closed");
        const temporary = E.open(context.objectSource, context.password || "");
        try {
          reply(id, E.previewObject(temporary, ...args.slice(1)));
        } finally {
          temporary.close();
        }
        return;
      }
      if (method === "previewFlow") {
        const context = drafts.get(args[0]);
        if (!context?.flow) throw new Error("The text flow preview session is closed");
        reply(id, E.previewFlowDraft(context.doc, context.flow, args[1]));
        return;
      }
      if (method === "flowDetail") {
        const context = drafts.get(args[0]);
        if (!context?.flow) throw new Error("The text flow preview session is closed");
        reply(id, {
          detail: E.previewFlowDetail(context.doc, args[1], args[2]),
        });
        return;
      }
      if (method === "draftGlyphs") {
        const context = drafts.get(args[0]);
        if (!context) throw new Error("The in-place edit session is closed");
        reply(id, E.projectGlyphs(context.doc, args[1], context.analysis));
        return;
      }
      if (method === "projectDraft") {
        const context = drafts.get(args[0]);
        if (!context) throw new Error("The edit preview session is closed; enter the paragraph again");
        if (args[1].page !== context.page) throw new Error("The preview page does not match");
        reply(id, E.project(context.doc, args[1], context.analysis));
        return;
      }
      if (method === "openObjectDraft") {
        if (drafts.size >= 16) throw new Error("Too many drafts are open");
        // Only the source bytes are kept: every preview opens its own
        // temporary copy, so holding an opened document would just pin a
        // second full copy of the file in the WASM heap. Handled before the
        // generic open below; parsing the whole file here would be wasted.
        const handle = crypto.randomUUID();
        drafts.set(handle, { objectSource: bytes, password });
        self.postMessage({ id, result: { handle } });
        return;
      }
      if (readOnlyMethods.has(method)) {
        const shared = revisionOf(bytes, password);
        if (shared) {
          reply(id, withSeed(data, () => E[method](shared.doc, ...args)));
          return;
        }
      }
      let reuse;
      // Seeded calls do not reuse a draft's parse: the replaying side does not have this draft and can only parse again from the
      // document bytes; the writing side takes the same path, so both sides write exactly the same bytes (not reusing costs one more parse of the page)
      if (method === "edit" && args[1]?.draft && !data.seed) {
        const candidate = drafts.get(args[1].draft),
          source = candidate?.sourceBytes;
        if (candidate?.page === args[0].page && sameBytes(source, bytes))
          reuse = candidate;
      }
      mark("pre");
      doc = E.open(reuse?.normalized || bytes, password);
      mark("open");
      if (method === "editingSnapshot") {
        // [{ page, scale, clip, offset }] in args[2]: on-screen regions of
        // zoomed pages, rendered with the snapshot so the new revision
        // appears sharp.
        const result = publishRevision(
          doc,
          bytes,
          args[0] || [],
          args[1] || 1.5,
          Array.isArray(args[2]) ? args[2] : [],
        );
        doc = null;
        reply(id, result);
        return;
      }
      if (method === "openFlowDraft") {
        if (drafts.size >= 16)
          throw new Error("Too many drafts are open; finish another edit first");
        const handle = crypto.randomUUID(),
          flow = E.prepareFlowDraft(doc, args[0]);
        drafts.set(handle, { doc, flow });
        doc = null;
        self.postMessage({ id, result: { handle } });
        return;
      }
      if (method === "openDraft") {
        if (drafts.size >= 16)
          throw new Error("Too many body text drafts are open; finish editing another draft first");
        const handle = crypto.randomUUID(),
          page = args[0],
          analysis = E.analyze(doc, page);
        drafts.set(handle, { doc, page, analysis, sourceBytes: bytes });
        doc = null;
        self.postMessage({ id, result: { handle, model: analysis.model } });
        return;
      }
      doc._working = isWorking(method, args);
      let result;
      result = withSeed(data, () => {
        if (method === "edit") return E.edit(doc, args[0], reuse?.analysis);
        if (method === "analyze") return E.analyze(doc, ...args).model;
        if (method === "editObject")
          return E.editObject(doc, args[0], args[1], args[2], args[3]);
        if (typeof E[method] === "function") return E[method](doc, ...args);
        throw new Error("Unknown edit request");
      });
      mark("run");
      // Working methods end with a working save of this document: record it
      // so the revision published from exactly these bytes knows it is its
      // own normalised form (no re-serialisation on the next draft).
      if (isWorking(method, args) && result?.bytes instanceof Uint8Array)
        lastWorking = result.bytes;
      // A text paragraph `edit` can also carry a snapshot request (args[1].snapshot), so it is ready in one round trip like object editing
      // Any write can carry `snapshot` on the task (not in args, so it is not part of the recipe or the seed):
      // the written pages (result.changedPages, 1-based, at most 4 pages) are published as a ready revision in the same message,
      // so the main thread does not have to send the whole new file back for editingSnapshot (one round trip less to redraw after a write).
      const jobSnapshot =
        data.snapshot &&
        Array.isArray(result?.changedPages) &&
        result.changedPages.length > 0 &&
        result.changedPages.length <= 4
          ? {
              pages: result.changedPages.map((p) => p - 1),
              scale: data.snapshot.scale,
              details: (data.snapshot.details || []).filter((d) =>
                result.changedPages.includes(d.page + 1),
              ),
            }
          : null;
      const snapshotRequest =
        method === "editObject"
          ? args[4] ?? jobSnapshot
          : method === "edit"
            ? args[1]?.snapshot
            : jobSnapshot;
      if (snapshotRequest?.pages && result?.bytes instanceof Uint8Array) {
        // Combined call: publish the edited bytes as a ready revision in the
        // same message; the main thread installs the previews directly
        // instead of posting the whole file back for `editingSnapshot`.
        // The written file is final now: hand it over before the snapshot
        // renders, so work that only needs the new bytes (opening the 3D
        // reorder view on them) starts in parallel.
        if (method === "editObject" && args[4]) self.postMessage({ id, early: { bytes: result.bytes } });
        let revisionDoc = E.open(result.bytes, password);
        try {
          result = {
            ...result,
            snapshot: publishRevision(
              revisionDoc,
              result.bytes,
              snapshotRequest.pages,
              snapshotRequest.scale || 1.5,
              Array.isArray(snapshotRequest.details) ? snapshotRequest.details : [],
              snapshotRequest === jobSnapshot,
            ),
          };
          revisionDoc = null;
        } finally {
          revisionDoc?.close();
        }
        mark("snap");
      }
      if (marks && result && typeof result === "object") result._timing = marks.join(" ");
      reply(id, result);
    } catch (e) {
      const fatal = isFatal(e),
        memory = !fatal && isMemory(e);
      if (memory) relieveMemory();
      self.postMessage({ id, error: e?.message || String(e), fatal, memory });
      if (fatal) {
        doc = null; // never touch the broken heap again
        self.close();
      }
    } finally {
      try {
        doc?.close();
      } catch {}
    }
  });
};
// Module initialization awaits WASM. Announce readiness before the main thread
// posts jobs, otherwise an early message can arrive before onmessage is bound.
self.postMessage({ ready: true });

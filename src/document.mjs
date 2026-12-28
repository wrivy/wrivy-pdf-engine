// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// PdfDocument: one PDF held as an immutable byte snapshot. Reads run on a
// cached parse of the snapshot; a write opens the snapshot, changes it,
// serializes it and swaps the snapshot only when it succeeded, so a failing
// write leaves the document exactly as it was.
import { PdfEngineError, SignedDocumentError, StaleContentError, invalid } from "./errors.mjs";
import { toEngineError, seedOf, withSeed, copyBytes, runsText, toRgba, sameBytes } from "./internal/kernel.mjs";
import {
  INTERNAL,
  camel,
  pages0,
  publicModel,
  publicLink,
  outlineIn,
  outlineOut,
  checkRect,
  checkArray,
  checkObject,
  checkString,
  ALL_STAMP_KINDS,
} from "./internal/shared.mjs";
import { ParagraphDraft, ObjectDraft, FlowDraft, publishRevision } from "./drafts.mjs";
import * as annotations from "./features/annotations.mjs";
import * as forms from "./features/forms.mjs";
import * as info from "./features/info.mjs";
import { analysisFor as cachedAnalysis, normalizedFor } from "./internal/content-cache.mjs";

/** Methods whose kernel write ends with a fast "working" save (same set as the editor's worker). */
const WORKING = new Set([
  "edit",
  "editImage",
  "editLink",
  "editLinks",
  "orderImage",
  "editLayers",
  "editStructure",
  "editOutline",
  "editObject",
  "editTextFlow",
  "removeTextFlow",
  "fixFormAppearances",
  "stamp",
]);
const isWorking = (method, args) =>
  WORKING.has(method) || (method === "pageOperation" && !["compress", "flatten", "optimize"].includes(args?.[0]?.type));

const ANALYSIS_PAGES = 8;
const LAYER_OPERATIONS = ["create", "delete", "rename", "visibility", "lock", "move", "radio", "usage", "folder", "renameFolder", "deleteFolder", "saveConfig", "selectConfig", "deleteConfig"];
const LOSSLESS = { recompressImages: false, imageQuality: 100, targetDpi: 100000, downsampleFactor: 1 };

export class PdfDocument {
  #engine;
  #E;
  #K;
  #bytes;
  #password;
  #history = [];
  #future = [];
  #closed = false;
  #shared = null;
  #analyses = new Map();
  #pageCount = -1;

  /** @private documents come from PdfEngine.open() and friends */
  constructor(engine, bytes, password, token) {
    if (token !== INTERNAL) throw invalid("Documents are created by PdfEngine.open().");
    this.#engine = engine;
    this.#K = engine[INTERNAL].K;
    this.#E = this.#K.E;
    this.#bytes = bytes;
    this.#password = password;
  }

  // =========================================================================
  // internals

  #check() {
    this.#engine[INTERNAL].check();
    if (this.#closed) throw new PdfEngineError("DISPOSED", "The document was closed.");
  }
  #err(e, ctx = {}) {
    return toEngineError(e, { K: this.#K, ...ctx });
  }
  #open(bytes = this.#bytes) {
    try {
      return this.#E.open(bytes, this.#password);
    } catch (e) {
      throw this.#err(e, { parsing: true });
    }
  }
  /** The engine's content-cached parse of the current bytes (null for very large files). */
  #cached() {
    try {
      return this.#engine[INTERNAL].cache.get(this.#bytes, this.#password);
    } catch (e) {
      throw this.#err(e, { parsing: true });
    }
  }
  #doc() {
    if (this.#shared) return this.#shared;
    return this.#cached()?.doc ?? (this.#shared = this.#open());
  }
  #dropCaches() {
    this.#shared?.close();
    this.#shared = null;
    this.#analyses.clear();
  }
  /** Read on the cached parse (kernel functions that do not modify the document). */
  #peek(fn, ctx) {
    this.#check();
    try {
      return fn(this.#E, this.#doc());
    } catch (e) {
      throw this.#err(e, ctx);
    }
  }
  /** Read on a private parse (kernel functions that modify the opened copy). */
  #scratch(fn, ctx) {
    this.#check();
    const d = this.#open();
    try {
      return fn(this.#E, d);
    } catch (e) {
      throw this.#err(e, ctx);
    } finally {
      d.close();
    }
  }
  #analysis(page) {
    if (!this.#shared) {
      const state = this.#cached();
      if (state) return cachedAnalysis(this.#K, state, page);
    }
    const cache = this.#analyses;
    const a = cache.get(page) ?? this.#E.analyze(this.#doc(), page);
    cache.delete(page);
    cache.set(page, a);
    if (cache.size > ANALYSIS_PAGES) cache.delete(cache.keys().next().value);
    return a;
  }
  #count() {
    if (this.#pageCount < 0) this.#pageCount = this.#doc().pageCount();
    return this.#pageCount;
  }
  #page(page, what = "page") {
    this.#check();
    if (!Number.isInteger(page)) throw invalid(`${what} must be a 0-based integer page index.`);
    const n = this.#count();
    if (page < 0 || page >= n) throw new PdfEngineError("PAGE_OUT_OF_RANGE", `Page index ${page} is out of range (the document has ${n} pages).`, { page });
    return page;
  }
  #pages(list, what = "pages", { empty = false } = {}) {
    if (list === undefined || list === null) return [...Array(this.#count()).keys()];
    checkArray(list, what);
    if (!empty && !list.length) throw invalid(`${what} must not be empty.`);
    for (const p of list) this.#page(p, `${what} entry`);
    return list;
  }
  #fonts(text, runs, payload) {
    return this.#engine[INTERNAL].prepareSync(text, runs, payload);
  }

  /**
   * Runs one write.
   * @param {object} spec
   * @param {string} spec.method kernel method name (seed input; working-save choice)
   * @param {unknown[]} spec.args kernel arguments (seed input)
   * @param {(E: any, d: any) => any} spec.run
   * @param {object} [spec.options] the caller's WriteOptions
   * @param {(r: any, before: number, after: number) => number[]} [spec.pages] changed pages (0-based)
   * @param {(r: any) => object} [spec.extra] method-specific result fields
   * @param {string} [spec.needs] text whose fonts the write needs (FONTS_NOT_READY detail)
   * @param {number} [spec.page] page the write concerns (error detail)
   * @param {Uint8Array} [spec.source] bytes to open instead of the snapshot (draft reuse)
   */
  #write(spec) {
    this.#check();
    const options = spec.options ?? {};
    if (options.snapshot !== undefined) checkObject(options.snapshot, "snapshot");
    const before = this.#bytes;
    const seed = options.deterministic ? seedOf(before, spec.method, spec.args) : 0;
    const d = this.#open(spec.source ?? before);
    let r, pageCount;
    const countBefore = this.#pageCount >= 0 ? this.#pageCount : d.pageCount();
    try {
      d._working = isWorking(spec.method, spec.args);
      r = withSeed(seed, () => spec.run(this.#E, d));
      pageCount = d.pageCount();
    } catch (e) {
      throw this.#err(e, { page: spec.page, needs: spec.needs });
    } finally {
      d.close();
    }
    const extra = spec.extra ? spec.extra(r) : {};
    // the engine's own result (without the bytes), for hosts that use the engine protocol
    if (options.engineResult) {
      const { bytes: _b, ...raw } = r && typeof r === "object" ? r : {};
      if (raw.layout && typeof raw.layout === "object" && "form" in raw.layout) {
        const { form: _f, ...layout } = raw.layout;
        raw.layout = layout;
      }
      extra.engineResult = raw;
    }
    if (!(r?.bytes instanceof Uint8Array)) return { changed: false, changedPages: [], pageCount: countBefore, ...extra };
    // a revision published from exactly these bytes is its own working-save form
    if (isWorking(spec.method, spec.args)) this.#engine[INTERNAL].cache.lastWorking = r.bytes;
    const changedPages = spec.pages ? spec.pages(r, countBefore, pageCount) : pages0(r.changedPages);
    this.#commit(r.bytes, pageCount);
    const result = { changed: true, changedPages, pageCount, ...extra };
    if (typeof options.onBytes === "function") options.onBytes(this.#bytes);
    if (options.snapshot && changedPages.length > 0 && changedPages.length <= 4) {
      const snap = options.snapshot;
      const doc = this.#open();
      try {
        result.revision = publishRevision(this.#engine, this, doc, this.#bytes, this.#password, changedPages, snap.scale || 1.5, Array.isArray(snap.regions) ? snap.regions.filter((g) => changedPages.includes(g.page)) : [], !!snap.fast, !!options.engineResult);
      } catch (e) {
        doc.close();
        throw this.#err(e);
      }
    }
    return result;
  }
  #commit(bytes, pageCount) {
    const limit = this.#engine[INTERNAL].historyLimit;
    if (limit > 0) {
      this.#history.push(this.#bytes);
      if (this.#history.length > limit) this.#history.shift();
    }
    this.#future = [];
    this.#bytes = bytes;
    this.#dropCaches();
    this.#pageCount = pageCount ?? -1;
  }
  #swap(bytes) {
    this.#bytes = bytes;
    this.#dropCaches();
    this.#pageCount = -1;
  }

  // =========================================================================
  // 4.2 bytes, save, protect, signatures, metadata, history

  /** The current working snapshot (fast save; use save() for distribution). */
  get bytes() {
    this.#check();
    return this.#bytes;
  }
  get pageCount() {
    this.#check();
    try {
      return this.#count();
    } catch (e) {
      throw this.#err(e);
    }
  }
  getBytes() {
    return this.bytes;
  }
  getPageCount() {
    return this.pageCount;
  }

  /** Output bytes. "final" (default) compacts and subsets fonts; "working" is a fast save. */
  save(options = {}) {
    const mode = options?.mode ?? "final";
    if (mode !== "final" && mode !== "working") throw invalid('mode must be "final" or "working".');
    return this.#scratch((E, d) => {
      if (mode === "working") {
        d._working = true;
        return E.save(d, {}, false);
      }
      return E.save(d);
    });
  }
  /** AES-256 encrypted copy. */
  saveEncrypted(options) {
    checkObject(options, "options");
    const { userPassword, ownerPassword, permissions = -1 } = options;
    const len = typeof userPassword === "string" ? new TextEncoder().encode(userPassword).length : 0;
    if (len < 1 || len > 127) throw invalid("userPassword must be 1 to 127 bytes long in UTF-8.");
    if (ownerPassword !== undefined) {
      const ol = typeof ownerPassword === "string" ? new TextEncoder().encode(ownerPassword).length : 0;
      if (ol < 1 || ol > 127) throw invalid("ownerPassword must be 1 to 127 bytes long in UTF-8.");
    }
    if (!Number.isInteger(permissions)) throw invalid("permissions must be an integer (PDF permission bits).");
    const final = this.save();
    this.#check();
    const d = this.#open(final);
    try {
      const buf = d.serialize({
        cleanup: "compact",
        deflateStreams: true,
        encryption: "aes-256",
        userPassword,
        ownerPassword: ownerPassword || userPassword,
        permissions,
      });
      const out = buf.asUint8Array().slice();
      return out;
    } catch (e) {
      throw this.#err(e);
    } finally {
      d.close();
    }
  }
  /** A copy without encryption. */
  saveDecrypted() {
    return this.#scratch((E, d) => E.protect(d, { remove: true }).bytes);
  }
  /** This document written as an incremental update after `base` (keeps base's signatures valid). */
  saveIncrementalOver(base) {
    const b = copyBytes(base, "base");
    return this.#scratch((E, d) => E.incrementalOver(d, b).bytes ?? null);
  }
  isSigned() {
    return this.#peek((E, d) => E.signedState(d).signed);
  }
  /** Signature fields and their verification. Signing is not supported. */
  listSignatures(options = {}) {
    if (options?.engineResult) return this.#peek((E, d) => E.listSignatures(d));
    return this.#peek((E, d) => {
      const list = E.listSignatures(d).signatures;
      return list.map((s) => {
        const page = Number.isInteger(s.page) ? s.page - 1 : null;
        let rect = null;
        if (page !== null && Array.isArray(s.rect)) {
          const p = d.page(page);
          rect = this.#K.pdf.Bounds.mapped(s.rect, p.getTransform());
        }
        const { page: _p, rect: _r, ...rest } = camel(s);
        return { ...rest, page, rect, status: s.status, signed: !!s.signed };
      });
    });
  }
  getMetadata() {
    return this.#peek((E, d) => info.getMetadata(d));
  }
  setMetadata(values, options = {}) {
    const mapped = info.metadataValues(values);
    return this.#write({
      method: "pageOperation",
      args: [{ type: "metadata", values: mapped }],
      run: (E, d) => E.pageOperation(d, { type: "metadata", values: mapped }),
      options,
      pages: () => [],
    });
  }
  undo() {
    this.#check();
    if (!this.#history.length) return false;
    this.#future.push(this.#bytes);
    this.#swap(this.#history.pop());
    return true;
  }
  redo() {
    this.#check();
    if (!this.#future.length) return false;
    this.#history.push(this.#bytes);
    this.#swap(this.#future.pop());
    return true;
  }
  /** Frees the document's caches and history. Further calls throw DISPOSED. */
  close() {
    if (this.#closed) return;
    this.#dropCaches();
    this.#history = [];
    this.#future = [];
    this.#closed = true;
    this.#engine[INTERNAL].forget(this);
  }

  // =========================================================================
  // 4.3 pages

  getPageSize(page) {
    this.#page(page);
    return this.#peek((E, d) => E.geometry(d, page), { page });
  }
  listPageSizes(pages) {
    const list = this.#pages(pages, "pages", { empty: true });
    return this.#peek((E, d) => E.pageSizes(d, list).pages);
  }
  deletePages(pages, options = {}) {
    const list = this.#pages(pages);
    if (new Set(list).size >= this.#count()) throw invalid("A PDF must keep at least one page.");
    const op = { type: "delete", pages: list };
    return this.#pageOp(op, options, () => []);
  }
  rotatePages(pages, degrees, options = {}) {
    const list = this.#pages(pages);
    if (![90, 180, 270, -90, -180, -270].includes(degrees)) throw invalid("degrees must be 90, 180, 270 or -90.");
    return this.#pageOp({ type: "rotate", pages: list, degrees }, options, () => [...new Set(list)].sort((a, b) => a - b));
  }
  reorderPages(order, options = {}) {
    const n = this.#count();
    checkArray(order, "order");
    if (order.length !== n || new Set(order).size !== n || !order.every((p) => Number.isInteger(p) && p >= 0 && p < n))
      throw invalid("order must list every page index exactly once.");
    return this.#pageOp({ type: "reorder", pages: order }, options, () => order.map((p, i) => (p !== i ? i : -1)).filter((i) => i >= 0));
  }
  insertBlankPage(at, options = {}) {
    this.#check();
    const n = this.#count();
    if (!Number.isInteger(at) || at < 0 || at > n) throw new PdfEngineError("PAGE_OUT_OF_RANGE", `at must be between 0 and ${n}.`);
    const op = { type: "blank", at };
    if (options.width !== undefined) op.width = options.width;
    if (options.height !== undefined) op.height = options.height;
    if ((op.width !== undefined && !(op.width > 0)) || (op.height !== undefined && !(op.height > 0))) throw invalid("width and height must be positive.");
    return this.#pageOp(op, options, () => [at]);
  }
  duplicatePages(pages, options) {
    const list = this.#pages(pages);
    checkObject(options, "options");
    const n = this.#count();
    if (!Number.isInteger(options.at) || options.at < 0 || options.at > n) throw new PdfEngineError("PAGE_OUT_OF_RANGE", `at must be between 0 and ${n}.`);
    return this.#pageOp({ type: "duplicate", pages: list, at: options.at }, options, () => list.map((_, i) => options.at + i));
  }
  insertPagesFrom(source, options) {
    checkObject(options, "options");
    let bytes = copyBytes(source, "source");
    const n = this.#count();
    const at = options.at;
    if (!Number.isInteger(at) || at < 0 || at > n) throw new PdfEngineError("PAGE_OUT_OF_RANGE", `at must be between 0 and ${n}.`);
    const password = options.password ?? "";
    if (options.pages) {
      const src = this.#sourceDoc(bytes, password);
      try {
        checkArray(options.pages, "pages");
        const count = src.pageCount();
        if (!options.pages.length || !options.pages.every((p) => Number.isInteger(p) && p >= 0 && p < count))
          throw new PdfEngineError("PAGE_OUT_OF_RANGE", "pages must be page indexes of the source document.");
        bytes = this.#E.extract(src, options.pages).bytes;
      } catch (e) {
        throw this.#err(e);
      } finally {
        src.close();
      }
    } else this.#sourceDoc(bytes, password).close();
    const op = { type: "merge", bytes, password: options.pages ? "" : password, at };
    return this.#pageOp(op, options, (r, before, after) => Array.from({ length: after - before }, (_, i) => at + i));
  }
  replacePages(pages, source, options = {}) {
    const list = this.#pages(pages);
    const bytes = copyBytes(source, "source");
    const password = options.password ?? "";
    this.#sourceDoc(bytes, password).close();
    const first = Math.min(...list);
    const op = { type: "replace", pages: list, bytes, password };
    return this.#pageOp(op, options, (r, before, after) => Array.from({ length: after - before + new Set(list).size }, (_, i) => first + i));
  }
  cropPages(pages, rect, options = {}) {
    const list = this.#pages(pages);
    checkRect(rect, "rect");
    if (!(rect[2] > rect[0] && rect[3] > rect[1])) throw invalid("rect must have a positive width and height.");
    const pdfRect = this.#peek((E, d) => {
      const p = d.page(list[0]);
      return this.#K.pdf.Bounds.mapped(rect, this.#K.pdf.Affine.inverse(p.getTransform()));
    });
    void pdfRect;
    return this.#pageOp({ type: "crop", pages: list, rect }, options, () => [...new Set(list)].sort((a, b) => a - b));
  }
  /** A new PDF of the given pages (in that order). This document is unchanged. */
  extractPages(pages) {
    const list = this.#pages(pages);
    return this.#scratch((E, d) => E.extract(d, list).bytes);
  }
  /** One new PDF per group of pages. */
  splitDocument(groups) {
    checkArray(groups, "groups");
    if (!groups.length) throw invalid("groups must not be empty.");
    return groups.map((g, i) => {
      checkArray(g, `groups[${i}]`);
      return this.extractPages(g);
    });
  }
  /** Watermark or header/footer (text with {page} / {pages}, or an image). */
  addStamp(options) {
    checkObject(options, "options");
    const pages = this.#pages(options.pages);
    if (options.kind !== undefined && !ALL_STAMP_KINDS.includes(options.kind)) throw invalid('kind must be "watermark" or "header".');
    if (!options.text && !options.image) throw invalid("A stamp needs text or an image.");
    const { deterministic, snapshot, onBytes, engineResult, image, ...rest } = options;
    const op = { ...rest, pages };
    if (image) op.image = copyBytes(image, "image");
    if (op.text) this.#fonts(String(op.text), null);
    return this.#write({
      method: "stamp",
      args: [op],
      run: (E, d) => E.stamp(d, op),
      options: { deterministic, snapshot, onBytes, engineResult },
      pages: () => [...new Set(pages)].sort((a, b) => a - b),
      needs: op.text,
    });
  }
  removeStamps(kinds, options = {}) {
    checkArray(kinds, "kinds");
    if (!kinds.length || !kinds.every((k) => ALL_STAMP_KINDS.includes(k))) throw invalid('kinds must list "watermark" and/or "header".');
    const pages = this.#pages(options.pages);
    const op = { pages, remove: kinds };
    return this.#write({
      method: "stamp",
      args: [op],
      run: (E, d) => E.stamp(d, op),
      options,
      pages: () => [...new Set(pages)].sort((a, b) => a - b),
      extra: (r) => ({ removed: r?.removed ?? 0 }),
    });
  }
  listStamps(options = {}) {
    return this.#peek((E, d) => {
      const s = E.stampInfo(d);
      if (options?.engineResult) return s;
      return { watermark: pages0(s.watermark), header: pages0(s.header) };
    });
  }
  #pageOp(op, options, pages) {
    return this.#write({ method: "pageOperation", args: [op], run: (E, d) => E.pageOperation(d, op), options, pages });
  }
  #sourceDoc(bytes, password) {
    try {
      return this.#E.open(bytes, password);
    } catch (e) {
      const t = this.#err(e, { parsing: true });
      if (t.code === "WRONG_PASSWORD" && !password) throw new PdfEngineError("PASSWORD_REQUIRED", "The source document is encrypted; pass its password.", { cause: t.cause });
      throw t;
    }
  }

  // =========================================================================
  // 4.4 rendering

  renderPage(page, options = {}) {
    this.#page(page);
    const scale = this.#scale(options?.scale ?? 1.5);
    return this.#peek((E, d) => E.render(d, page, scale), { page });
  }
  renderPageRaster(page, options = {}) {
    this.#page(page);
    const scale = this.#scale(options?.scale ?? 1.5);
    if (!options?.alpha) return this.#peek((E, d) => toRgba(E.renderRGB(d, page, scale)), { page });
    return this.#peek((E, d) => {
      const { pdf } = this.#K;
      const p = d.page(page);
      const pix = p.render({ transform: pdf.Affine.stretch(scale, scale), channels: pdf.ColorModel.rgb, alpha: true, annotations: true });
      const out = new Uint8ClampedArray(pix.w * pix.h * 4);
      const s = pix.samples;
      for (let i = 0; i < out.length; i += 4) {
        const a = s[i + 3];
        out[i + 3] = a;
        if (a === 255 || a === 0) {
          out[i] = a ? s[i] : 0;
          out[i + 1] = a ? s[i + 1] : 0;
          out[i + 2] = a ? s[i + 2] : 0;
        } else for (let k = 0; k < 3; k++) out[i + k] = Math.min(255, Math.round((s[i + k] * 255) / a));
      }
      const r = { pixels: out, width: pix.w, height: pix.h };
      return r;
    }, { page });
  }
  renderRegion(page, region) {
    this.#page(page);
    this.#region(region);
    return this.#peek((E, d) => this.#K.R.optionalRegion(() => E.renderRegion(d, page, region)) ?? null, { page });
  }
  renderPageWithoutStamps(page, kinds, options = {}) {
    this.#page(page);
    checkArray(kinds, "kinds");
    if (!kinds.every((k) => ALL_STAMP_KINDS.includes(k))) throw invalid('kinds must list "watermark" and/or "header".');
    const scale = this.#scale(options?.scale ?? 1);
    return this.#scratch((E, d) => E.renderWithoutStamps(d, page, kinds, scale), { page });
  }
  #scale(s) {
    if (!(s > 0 && s <= 24)) throw invalid("scale must be a number greater than 0 and at most 24.");
    return s;
  }
  #region(region) {
    checkObject(region, "region");
    if (!(region.scale > 0) || !Array.isArray(region.clip) || region.clip.length !== 4 || !region.clip.every(Number.isFinite))
      throw invalid("region must be { scale, clip: [x0, y0, x1, y1], offset? }.");
  }

  // =========================================================================
  // 4.5 text

  analyzePage(page, options = {}) {
    this.#page(page);
    if (options?.engineResult) return this.#peek(() => this.#analysis(page).model, { page });
    if (options?.fonts === false) return this.#peek((E, d) => publicModel(E.analyze(d, page, false).model), { page });
    return this.#peek(() => publicModel(this.#analysis(page).model), { page });
  }
  extractText(options = {}) {
    const list = this.#pages(options?.pages, "pages", { empty: true });
    return this.#peek((E, d) => {
      let out = "";
      for (const i of list) {
        const p = d.page(i);
        const s = p.extractText();
        out += `--- ${i + 1} ---\n${s.plainText()}\n`;
      }
      return out;
    });
  }
  findText(query, options = {}) {
    checkString(query, "query");
    const { engineResult, ...rest } = options ?? {};
    const pages = rest.pages == null ? null : this.#pages(rest.pages, "pages", { empty: true });
    const opts = { ...rest, pages };
    return this.#peek((E, d) => {
      const r = E.findTextBoxes(d, query, opts);
      if (engineResult) return r;
      return {
        total: r.total,
        matches: r.matches.map(({ index, ...m }) => ({ page: index, ...m })),
        pageSizes: r.pages,
        emptyPages: r.empty,
        truncated: r.truncated,
      };
    });
  }
  findTextOutsidePages(queries, options = {}) {
    checkArray(queries, "queries");
    for (const q of queries) if (!q || typeof q.find !== "string" || !q.find) throw invalid("Each query needs a non-empty find string.");
    if (options?.engineResult) return this.#peek((E, d) => E.documentTextHits(d, queries));
    return this.#peek((E, d) => outsideHits(E.documentTextHits(d, queries)));
  }
  previewParagraph(payload, options = {}) {
    const p = this.#payload(payload);
    const scale = this.#scale(options?.scale ?? 1.5);
    return this.#peek(() => {
      const { detail, ...rest } = this.#E.project(this.#doc(), { ...p, scale }, this.#analysis(p.page));
      return { ...rest, ...(detail !== undefined ? { region: detail ?? null } : {}) };
    }, { page: p.page, needs: runsText(p) });
  }
  editParagraph(payload, options = {}) {
    const p = this.#payload(payload);
    if (options.nativeLayout === false) p.nativeLayout = false;
    const expect = options.expectText;
    if (expect !== undefined && typeof expect !== "string") throw invalid("expectText must be a string.");
    const draft = !options.deterministic && expect === undefined ? this.#draftFor(p.page, options.draft) : null;
    const wantSubs = options.substitutions !== false;
    let subs = [];
    return this.#write({
      method: expect !== undefined ? "setParagraphChecked" : "edit",
      args: expect !== undefined ? [p, expect] : [p],
      source: draft?.normalized,
      run: (E, d) => {
        const a = draft?.analysis ?? (wantSubs ? E.analyze(d, p.page, false) : undefined);
        if (wantSubs) subs = safeSubs(E, d, p, a);
        if (expect !== undefined) {
          const r = E.setParagraphChecked(d, p, expect);
          return r;
        }
        return { ...E.edit(d, p, a), changedPages: [p.page + 1] };
      },
      options,
      page: p.page,
      needs: runsText(p),
      extra: (r) => ({ layout: layoutOut(r?.layout), substitutions: subs, ...(r?.justified ? { justified: true } : {}) }),
    });
  }
  insertTextBox(payload, options = {}) {
    const p = this.#payload(payload?.ids ? payload : { ...payload, ids: [] });
    if (p.ids.length) throw invalid("A new text box must not name existing paragraph ids.");
    const wantSubs = options.substitutions !== false;
    let subs = [];
    return this.#write({
      method: "insertTextBlock",
      args: [p],
      run: (E, d) => {
        if (wantSubs) subs = safeSubs(E, d, p);
        return E.insertTextBlock(d, p);
      },
      options,
      page: p.page,
      needs: runsText(p),
      extra: (r) => ({ layout: layoutOut(r?.layout), substitutions: subs }),
    });
  }
  editTextSpan(payload, options) {
    const p = this.#payload(payload);
    checkObject(options, "options");
    const { deterministic, snapshot, onBytes, engineResult, ...opts } = options;
    if (!Number.isInteger(opts.start) || !Number.isInteger(opts.length) || typeof opts.replacement !== "string")
      throw invalid("start and length must be integers and replacement a string.");
    this.#fonts(opts.replacement, p.runs, p);
    if (opts.expectText === undefined) opts.expectText = this.#currentText(p);
    return this.#write({
      method: "editTextSpan",
      args: [p, opts],
      run: (E, d) => E.editTextSpan(d, p, opts),
      options: { deterministic, snapshot, onBytes, engineResult },
      page: p.page,
      needs: opts.replacement,
      extra: (r) => ({ predicted: r?.predicted, overflow: !!(r?.overflow && (Array.isArray(r.overflow) ? r.overflow.length : r.overflow)), ...(opts.dryRun ? { dryRun: true } : {}) }),
    });
  }
  editTableCells(payload, options) {
    const p = this.#payload(payload);
    checkObject(options, "options");
    const { deterministic, snapshot, onBytes, engineResult, ...opts } = options;
    checkArray(opts.cells, "cells");
    this.#fonts(opts.cells.map((c) => c?.text ?? "").join("\n"), p.runs, p);
    if (opts.expectText === undefined) opts.expectText = this.#currentText(p);
    return this.#write({
      method: "editCellLines",
      args: [p, opts],
      run: (E, d) => E.editCellLines(d, p, opts),
      options: { deterministic, snapshot, onBytes, engineResult },
      page: p.page,
      extra: (r) => ({ overflow: !!(r?.overflow && (Array.isArray(r.overflow) ? r.overflow.length : r.overflow)), cells: r?.cells ?? [], ...(opts.dryRun ? { dryRun: true } : {}) }),
    });
  }
  replaceAll(search, replacement, options = {}) {
    checkString(search, "search");
    if (typeof replacement !== "string") throw invalid("replacement must be a string.");
    const only = options.only ?? null;
    if (only) {
      this.#page(only.page, "only.page");
      if (!Number.isInteger(only.index) || only.index < 0) throw invalid("only.index must be a non-negative integer.");
    }
    this.#fonts(replacement, null);
    const matchCase = !!options.matchCase;
    const pattern = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), matchCase ? "gu" : "giu");
    const hit = only
      ? [only.page]
      : this.#peek(() =>
          [...Array(this.#count()).keys()].filter((i) =>
            this.#analysis(i).paragraphs.some((q) => {
              pattern.lastIndex = 0;
              return pattern.test(q.runs.map((r) => r.text).join(""));
            }),
          ),
        );
    return this.#write({
      method: "replaceAll",
      args: only ? [search, replacement, matchCase, only] : [search, replacement, matchCase],
      run: (E, d) => {
        const r = E.replaceAll(d, search, replacement, matchCase, only);
        return r.count ? r : { count: 0 };
      },
      options,
      needs: replacement,
      pages: () => hit,
      extra: (r) => ({ count: r?.count ?? 0 }),
    });
  }
  replaceText(search, replacement, options = {}) {
    checkString(search, "search");
    if (typeof replacement !== "string") throw invalid("replacement must be a string.");
    const { deterministic, snapshot, onBytes, engineResult, pages, ...rest } = options;
    const opts = { ...rest };
    if (pages) {
      const list = this.#pages(pages);
      opts.from = Math.min(...list);
      opts.to = Math.max(...list);
      if (list.length !== opts.to - opts.from + 1 || new Set(list).size !== list.length)
        throw invalid("replaceText pages must be a contiguous range of page indexes.");
    }
    this.#fonts(replacement, null);
    return this.#write({
      method: "replaceTextMatches",
      args: [search, replacement, opts],
      run: (E, d) => E.replaceTextMatches(d, search, replacement, opts),
      options: { deterministic, snapshot, onBytes, engineResult },
      needs: replacement,
      extra: (r) => {
        const out = {
          total: r.total,
          count: r.count,
          locations: (r.locations || []).map(({ match, ...l }) => ({ ...l, ...(match !== undefined ? { match } : {}) })),
          emptyPages: r.emptyPages || [],
          overflow: (r.overflow || []).length > 0,
          overflowBlocks: r.overflow || [],
        };
        if (r.dryRun) out.dryRun = true;
        if (r.mismatch) out.mismatch = true;
        if (r.wouldReplace !== undefined) out.wouldReplace = r.wouldReplace;
        if (r.layoutOverflow) out.layoutOverflow = true;
        return out;
      },
    });
  }
  listTextFlows() {
    return this.#peek((E, d) => E.textFlows(d));
  }
  setTextFlow(payload, options = {}) {
    checkObject(payload, "payload");
    checkArray(payload.frames, "payload.frames");
    this.#fonts(runsText(payload), payload.runs, { ...payload, flow: true });
    return this.#write({
      method: "editTextFlow",
      args: [payload],
      run: (E, d) => E.editTextFlow(d, payload),
      options,
      needs: runsText(payload),
      pages: (r, before, after) =>
        r.changedPages ? pages0(r.changedPages) : [...new Set([...(r.frames || []).map((f) => f.page), ...Array.from({ length: after - before }, (_, i) => before + i)])].sort((a, b) => a - b),
      extra: (r) => ({ id: r?.flowId, frames: r?.frames ?? [], addedPages: r?.addedPages ?? 0 }),
    });
  }
  removeTextFlow(id, options = {}) {
    checkString(id, "id");
    const frames = this.listTextFlows().find((f) => f.id === id)?.frames ?? [];
    return this.#write({
      method: "removeTextFlow",
      args: [id],
      run: (E, d) => E.removeTextFlow(d, id),
      options,
      pages: () => [...new Set(frames.map((f) => f.page))].sort((a, b) => a - b),
    });
  }
  #payload(payload) {
    checkObject(payload, "payload");
    this.#page(payload.page, "payload.page");
    if (!Array.isArray(payload.runs)) throw invalid("payload.runs must be an array of text runs.");
    if (payload.ids !== undefined && !Array.isArray(payload.ids)) throw invalid("payload.ids must be an array of paragraph ids.");
    this.#fonts(runsText(payload), payload.runs, payload);
    // a complete payload is passed on unchanged (the same arguments give the same deterministic ids)
    if (payload.nativeLayout !== undefined && payload.ids !== undefined) return payload;
    return { nativeLayout: true, ...payload, ids: payload.ids ?? [] };
  }
  /** The current text of the paragraph `payload.ids[0]` (null when it does not exist). */
  #currentText(p) {
    return this.#peek(() => {
      const q = this.#analysis(p.page).paragraphs.find((x) => x.id === p.ids?.[0]);
      if (!q) throw new StaleContentError("NOT_FOUND", `Paragraph ${p.ids?.[0]} does not exist on page ${p.page}.`, { page: p.page });
      return q.runs.map((r) => r.text).join("");
    }, { page: p.page });
  }
  /**
   * An open paragraph draft on the current bytes and page, for reuse of its
   * analysis and working-save form: the one named by `ref` (any draft of this
   * engine, e.g. opened on another document object of the same bytes), else
   * a prepared draft opened on this document.
   */
  #draftFor(page, ref) {
    if (ref) {
      const draft = this.#engine[INTERNAL].resolve(ref);
      const c = draft instanceof ParagraphDraft ? draft[INTERNAL].context : null;
      return c && c.page === page && sameBytes(c.sourceBytes, this.#bytes) ? c : null;
    }
    for (const draft of this.#drafts) {
      const c = draft[INTERNAL].context;
      if (c && c.page === page && c.normalized && sameBytes(c.sourceBytes, this.#bytes)) return c;
    }
    return null;
  }
  #drafts = new Set();

  // =========================================================================
  // 4.6 objects

  listObjects(page, options = {}) {
    this.#page(page);
    const path = options?.path ?? [];
    const args = [page, path, { preview: options?.preview !== false }];
    const seed = options?.deterministic ? seedOf(this.#bytes, "objects", args) : 0;
    return this.#objectRead(!!options?.deterministic, (E, d) => {
      const r = withSeed(seed, () => E.objects(d, page, path, args[2]));
      if (options?.engineResult) return r;
      const { objects, ...rest } = r;
      return { ...rest, objects: (objects || []).map(({ id, ...o }) => ({ index: id, ...o })) };
    }, { page });
  }
  renderObjectSprites(page, options) {
    this.#page(page);
    checkObject(options, "options");
    const { path = [], ids = null, deterministic, ...opts } = options;
    if (!(opts.scale > 0)) throw invalid("options.scale must be a positive number.");
    const seed = deterministic ? seedOf(this.#bytes, "objectSprites", [page, path]) : 0;
    return this.#objectRead(!!deterministic, (E, d) => withSeed(seed, () => E.objectSprites(d, page, path, ids, opts)), { page });
  }
  /**
   * Object listing and sprites only read the page. They run on the cached
   * parse (the editor's interactive path: no new parse per call); a
   * deterministic call (collaboration replay) keeps a private parse so its
   * result never depends on what earlier calls did to the shared copy.
   */
  #objectRead(deterministic, fn, ctx) {
    return deterministic ? this.#scratch(fn, ctx) : this.#peek(fn, ctx);
  }
  editObject(page, objectId, operation, options = {}) {
    this.#page(page);
    if (!Number.isInteger(objectId)) throw invalid("objectId must be an integer (-1 to create).");
    checkObject(operation, "operation");
    const path = options.path ?? [];
    return this.#write({
      method: "editObject",
      args: [page, path, objectId, operation],
      run: (E, d) => E.editObject(d, page, path, objectId, operation),
      options,
      page,
      extra: (r) => ({ index: r?.index, ...(r?.object ? { object: r.object } : {}) }),
    });
  }

  // =========================================================================
  // 4.7 images

  listImages(page) {
    this.#page(page);
    return this.#peek((E, d) => info.listImages(this.#K, d, page), { page });
  }
  addImage(page, data, rect, options = {}) {
    this.#page(page);
    const bytes = copyBytes(data, "data");
    checkRect(rect, "rect");
    let imageId = -1;
    return this.#write({
      method: "addImage",
      args: [page, bytes, rect],
      run: (E, d) => {
        const r = E.addImage(d, page, bytes, rect);
        const p = d.page(page);
        imageId = E.imageObjects(p).length - 1;
        return r;
      },
      options,
      page,
      pages: () => [page],
      extra: () => ({ imageId }),
    });
  }
  editImage(page, imageId, operation, options = {}) {
    this.#page(page);
    if (!Number.isInteger(imageId)) throw invalid("imageId must be an integer.");
    checkObject(operation, "operation");
    if (operation.type === "order") {
      const op = { direction: operation.direction };
      return this.#write({
        method: "orderImage",
        args: [page, imageId, op],
        run: (E, d) => E.orderImage(d, page, imageId, op),
        options,
        page,
        pages: () => [page],
        extra: (r) => ({ imageId: r?.imageId ?? imageId }),
      });
    }
    const op = operation.type === "replace" ? { ...operation, bytes: copyBytes(operation.bytes, "operation.bytes") } : operation;
    return this.#write({
      method: "editImage",
      args: [page, imageId, op],
      run: (E, d) => E.editImage(d, page, imageId, op),
      options,
      page,
      pages: () => [page],
      extra: (r) => ({ imageId: r?.imageId ?? imageId }),
    });
  }
  extractImage(page, imageId, options = {}) {
    this.#page(page);
    return this.#scratch((E, d) => info.extractImage(this.#K, d, page, imageId, options?.format ?? "png"), { page });
  }

  // =========================================================================
  // 4.8 links

  listLinks(options = {}) {
    const list = options?.pages == null ? null : this.#pages(options.pages, "pages", { empty: true });
    if (options?.engineResult) return this.#peek((E, d) => E.listLinks(d, list));
    return this.#peek((E, d) => {
      const out = {};
      for (const [k, v] of Object.entries(E.listLinks(d, list).pages)) out[k] = { ...v, links: v.links.map(publicLink) };
      return out;
    });
  }
  editLinks(operations, options = {}) {
    checkArray(operations, "operations");
    if (!operations.length) throw invalid("operations must not be empty.");
    const ops = operations.map((o, i) => {
      checkObject(o, `operations[${i}]`);
      const { page, ...operation } = o;
      this.#page(page, `operations[${i}].page`);
      if (operation.target !== undefined) operation.target = linkTarget(operation.target, this.#count());
      return { index: page, operation };
    });
    return this.#write({
      method: "editLinks",
      args: [ops],
      run: (E, d) => E.editLinks(d, ops),
      options,
      pages: () => [...new Set(ops.map((o) => o.index))].sort((a, b) => a - b),
    });
  }

  // =========================================================================
  // 4.9 annotations

  importAnnotations(carrier, options = {}) {
    // carrier null / undefined: nothing new to graft; removeOrigins and
    // layers (renames, visibility, nesting of existing markup layers) still apply
    const bytes = carrier == null ? null : copyBytes(carrier, "carrier");
    const { deterministic, snapshot, onBytes, engineResult, ...rest } = options;
    const arg = { carrier: bytes, mapping: rest.mapping ?? [], removeOrigins: rest.removeOrigins ?? [], layers: rest.layers ?? [] };
    if (!bytes && arg.mapping.length) throw invalid("mapping needs a carrier document.");
    return this.#write({
      method: "applyAnnotations",
      args: [arg],
      run: (E, d) => E.applyAnnotations(d, arg),
      options: { deterministic, snapshot, onBytes, engineResult },
      pages: (r, before, after) =>
        arg.removeOrigins.length ? [...Array(after).keys()] : [...new Set(arg.mapping.map((m) => m.to))].sort((a, b) => a - b),
    });
  }
  flattenAnnotations(options = {}) {
    return this.#pageOp({ type: "flatten" }, options, (r, before, after) => [...Array(after).keys()]);
  }
  listAnnotations(options = {}) {
    const list = this.#pages(options?.pages, "pages", { empty: true });
    return this.#peek((E, d) => annotations.listAnnotations(this.#K, d, list));
  }
  addAnnotation(page, annotation, options = {}) {
    this.#page(page);
    checkObject(annotation, "annotation");
    if (annotation.type === "freeText" && typeof annotation.text === "string") this.#fonts(annotation.text, null);
    let id = null;
    return this.#write({
      method: "addAnnotation",
      args: [page, annotation],
      run: (E, d) => {
        id = annotations.addAnnotation(this.#K, d, page, annotation, this.#K.fallbackFont);
        return { bytes: E.save(d) };
      },
      options,
      page,
      pages: () => [page],
      extra: () => ({ id }),
    });
  }
  removeAnnotations(ids, options = {}) {
    checkArray(ids, "ids");
    if (!ids.length) throw invalid("ids must not be empty.");
    for (const r of ids) this.#page(r?.page, "ids entry page");
    return this.#write({
      method: "removeAnnotations",
      args: [ids],
      run: (E, d) => {
        annotations.removeAnnotations(d, ids);
        return { bytes: E.save(d) };
      },
      options,
      pages: () => [...new Set(ids.map((r) => r.page))].sort((a, b) => a - b),
      extra: () => ({ removed: ids.length }),
    });
  }

  // =========================================================================
  // 4.10 forms

  refreshFormAppearances(options = {}) {
    const mode = options.mode ?? "wide";
    if (!["wide", "missing", "all"].includes(mode)) throw invalid('mode must be "wide", "missing" or "all".');
    if (options.dryRun) {
      const r = this.#scratch((E, d) => E.formAppearances(d, { mode }));
      return { changed: false, changedPages: [], pageCount: this.pageCount, fields: r.fields ?? [], wouldChange: r.changed ?? 0 };
    }
    let fields = [];
    return this.#write({
      method: "fixFormAppearances",
      args: [{ mode }],
      run: (E, d) => {
        const r = E.fixFormAppearances(d, { mode });
        fields = r.fields ?? [];
        return r;
      },
      options,
      pages: (r, before, after) => [...Array(after).keys()],
      extra: () => ({ fields }),
    });
  }
  flattenForms(options = {}) {
    return this.#pageOp({ type: "flattenForms" }, options, (r, before, after) => [...Array(after).keys()]);
  }
  listFormFields() {
    return this.#peek((E, d) => forms.listFormFields(d));
  }
  setFormFieldValues(values, options = {}) {
    const text = Object.values(values ?? {}).flat().filter((v) => typeof v === "string").join("\n");
    if (text) this.#fonts(text, null);
    let names = [];
    return this.#write({
      method: "setFormFieldValues",
      args: [values],
      run: (E, d) => {
        names = forms.setFormFieldValues(this.#K, d, values);
        return names.length ? { bytes: E.save(d) } : {};
      },
      options,
      pages: () => {
        const list = forms.listFormFields(this.#doc()).filter((f) => names.includes(f.name));
        return [...new Set(list.flatMap((f) => f.widgets.map((w) => w.page)))].sort((a, b) => a - b);
      },
      extra: () => ({ fields: names }),
    });
  }

  // =========================================================================
  // 4.11 outline

  getOutline(options = {}) {
    if (options?.engineResult) return this.#peek((E, d) => E.outline(d));
    return this.#peek((E, d) => outlineOut(E.outline(d).items));
  }
  setOutline(items, options = {}) {
    // engineResult: `items` is the engine's own tree (1-based targets, as getOutline({ engineResult }) reads it)
    const tree = options.engineResult ? checkArray(items, "items") : outlineIn(items);
    return this.#write({
      method: "editOutline",
      args: [tree],
      run: (E, d) => E.editOutline(d, tree),
      options,
      pages: () => [],
      extra: (r) => ({ outline: outlineOut(r?.outline?.items ?? r?.outline ?? []) }),
    });
  }
  suggestOutline(options = {}) {
    if (options?.engineResult) {
      const { engineResult: _r, ...raw } = options;
      return this.#peek((E, d) => E.headingOutline(d, raw));
    }
    const opts = {};
    if (options?.pages) opts.pages = this.#pages(options.pages);
    if (options?.maxLevels !== undefined) {
      if (![1, 2, 3, 4].includes(options.maxLevels)) throw invalid("maxLevels must be 1, 2, 3 or 4.");
      opts.maxLevels = options.maxLevels;
    }
    if (options?.maxItems !== undefined) opts.maxItems = options.maxItems;
    return this.#peek((E, d) => {
      const r = E.headingOutline(d, opts);
      return { items: outlineOut(r.items), bodySize: r.body, scannedPages: r.scanned };
    });
  }

  // =========================================================================
  // 4.12 layers

  getLayers() {
    return this.#peek((E, d) => E.layers(d));
  }
  editLayers(operation, options = {}) {
    checkObject(operation, "operation");
    if (!LAYER_OPERATIONS.includes(operation.type)) throw invalid(`Unknown layer operation "${operation.type}".`);
    return this.#write({
      method: "editLayers",
      args: [operation],
      run: (E, d) => E.editLayers(d, operation),
      options,
      extra: (r) => (r?.layerId !== undefined && r?.layerId !== null ? { layerId: r.layerId } : {}),
    });
  }

  // =========================================================================
  // 4.13 redaction

  redact(regions, options = {}) {
    checkArray(regions, "regions");
    const perPage = regions.map((g, i) => {
      checkObject(g, `regions[${i}]`);
      this.#page(g.page, `regions[${i}].page`);
      checkArray(g.rects, `regions[${i}].rects`);
      for (const r of g.rects) checkRect(r, `regions[${i}].rects entry`);
      if (g.lineArt !== undefined && !["none", "covered", "touched"].includes(g.lineArt)) throw invalid('lineArt must be "none", "covered" or "touched".');
      return { index: g.page, rects: g.rects, ...(g.lineArt ? { lineArt: g.lineArt } : {}) };
    });
    const fill = options.fill ?? "black";
    if (!["black", "white", "none"].includes(fill)) throw invalid('fill must be "black", "white" or "none".');
    const opts = { fill, ...(options.cleanText?.length ? { clean: options.cleanText } : {}) };
    // a signed document is refused by the engine itself (SIGNED_DOCUMENT)
    if (options.removeLinks === false) {
      // the engine's plain redaction: black boxes, link annotations stay
      if (fill !== "black" || opts.clean || perPage.some((p) => p.lineArt)) throw invalid("removeLinks: false works with the default fill and without lineArt or cleanText.");
      const pages = perPage.filter((p) => p.rects.length);
      return this.#write({
        method: "redact",
        args: pages.length === 1 ? [pages[0].index, pages[0].rects] : [pages],
        run: (E, d) => {
          let r = {};
          for (const p of pages) r = E.redact(d, p.index, p.rects);
          return r;
        },
        options,
        pages: () => [...new Set(pages.map((p) => p.index))].sort((a, b) => a - b),
      });
    }
    return this.#write({
      method: "redactRegions",
      args: [perPage, opts],
      run: (E, d) => E.redactRegions(d, perPage, opts),
      options,
      pages: () => [...new Set(perPage.filter((p) => p.rects.length).map((p) => p.index))].sort((a, b) => a - b),
      extra: (r) => ({ linksRemoved: r?.linksRemoved ?? 0, ...(r?.cleaned ? { cleaned: outsideHits(r.cleaned) } : {}) }),
    });
  }

  // =========================================================================
  // 4.14 OCR text layer

  addTextLayer(pages, options = {}) {
    checkArray(pages, "pages");
    for (const [i, p] of pages.entries()) {
      checkObject(p, `pages[${i}]`);
      this.#page(p.page, `pages[${i}].page`);
      checkArray(p.lines, `pages[${i}].lines`);
    }
    const text = pages.flatMap((p) => p.lines.map((l) => l?.text ?? "")).join("\n");
    this.#fonts(text, null);
    const opts = options.skipExisting === false ? { skipExisting: false } : {};
    return this.#write({
      method: "addInvisibleText",
      args: [pages, opts],
      run: (E, d) => E.addInvisibleText(d, pages, opts),
      options,
      needs: text,
      extra: (r) => ({ added: r?.added ?? 0, skipped: r?.skipped ?? 0 }),
    });
  }

  // =========================================================================
  // 4.15 optimize

  optimize(options = {}) {
    const { deterministic, snapshot, onBytes, engineResult, allowBreakSignatures, ...rest } = options;
    const o = optimizeOptions(rest, this.#K);
    let report = null;
    return this.#write({
      method: "pageOperation",
      args: [{ type: "optimize", options: o, allowBreakSignatures: !!allowBreakSignatures }],
      run: (E, d) => {
        const r = E.pageOperation(d, { type: "optimize", options: o, allowBreakSignatures: !!allowBreakSignatures });
        report = r.report;
        return r;
      },
      options: { deterministic, snapshot, onBytes, engineResult },
      pages: (r, before, after) => [...Array(after).keys()],
      extra: () => ({ report: optimizeReport(report) }),
    });
  }
  estimateOptimization(options = {}) {
    const { engineResult, ...rest } = options ?? {};
    const o = engineResult ? rest : optimizeOptions(rest, this.#K);
    return this.#scratch((E, d) => {
      const r = E.optimizePreview(d, o);
      if (engineResult) return r;
      return { ...optimizeReport(r.report), signed: !!r.signed };
    });
  }

  // =========================================================================
  // 4.16 PDF/A

  saveAsPdfA(options = {}) {
    if (options?.part !== undefined && options.part !== "2b") throw invalid('part must be "2b".');
    return this.#scratch((E, d) => {
      const r = E.exportPdfA(d, { now: options?.now, producer: options?.producer });
      if (options?.engineResult) return r;
      return { bytes: r.bytes, report: pdfaReport(r.report) };
    });
  }
  /** Checks this file against PDF/A-2b without changing it. */
  validatePdfA() {
    return this.#scratch((E, d) => validatePdfA(this.#K, d));
  }

  // =========================================================================
  // 4.17 fonts

  listFonts(options = {}) {
    const list = this.#pages(options?.pages, "pages", { empty: true });
    return this.#peek((E, d) => info.listFonts(d, list));
  }

  // =========================================================================
  // 4.18 structure

  getStructureTree() {
    return this.#peek((E, d) => E.structure(d));
  }
  editStructure(operation, options = {}) {
    checkObject(operation, "operation");
    const { move, ...rest } = operation;
    if (move !== undefined && move !== "up" && move !== "down") throw invalid('move must be "up" or "down".');
    const op = { ...rest, ...(move ? { direction: move } : {}) };
    return this.#write({
      method: "editStructure",
      args: [op],
      run: (E, d) => E.editStructure(d, op),
      options,
      pages: () => [],
    });
  }

  // =========================================================================
  // 4.19 drafts and revisions

  openParagraphDraft(page, options = {}) {
    this.#page(page);
    const raw = !!options?.engineResult;
    const state = this.#shared ? null : this.#cached();
    let context;
    if (state) {
      // shares the cached parse (and its working-save form) of these bytes
      let analysis;
      try {
        analysis = cachedAnalysis(this.#K, state, page);
      } catch (e) {
        throw this.#err(e, { page });
      }
      state.refs++;
      context = { doc: state.doc, page, analysis, revision: state, sourceBytes: state.bytes, password: this.#password };
      try {
        const draft = new ParagraphDraft(this.#engine, { ...context, raw }, INTERNAL);
        return this.#track(draft);
      } catch (e) {
        state.refs--;
        throw e;
      }
    }
    const d = this.#open();
    let analysis;
    try {
      analysis = this.#E.analyze(d, page);
    } catch (e) {
      d.close();
      throw this.#err(e, { page });
    }
    context = { doc: d, page, analysis, sourceBytes: this.#bytes, password: this.#password, raw };
    let draft;
    try {
      draft = new ParagraphDraft(this.#engine, context, INTERNAL);
    } catch (e) {
      d.close();
      throw e;
    }
    return this.#track(draft);
  }
  #track(draft) {
    this.#drafts.add(draft);
    const close = draft.close.bind(draft);
    draft.close = () => {
      this.#drafts.delete(draft);
      close();
    };
    return draft;
  }
  openObjectDraft() {
    this.#check();
    return new ObjectDraft(this.#engine, { bytes: this.#bytes, password: this.#password }, INTERNAL);
  }
  openFlowDraft(payload) {
    checkObject(payload, "payload");
    this.#fonts(runsText(payload), payload.runs, { ...payload, flow: true });
    const d = this.#open();
    return this.#track(new FlowDraft(this.#engine, d, payload, INTERNAL));
  }
  createRevision(pages, options = {}) {
    const list = this.#pages(pages, "pages", { empty: true });
    const scale = this.#scale(options?.scale ?? 1.5);
    const regions = Array.isArray(options?.regions) ? options.regions : [];
    const d = this.#open();
    try {
      return publishRevision(this.#engine, this, d, this.#bytes, this.#password, list, scale, regions, !!options?.fast, !!options?.engineResult);
    } catch (e) {
      d.close();
      throw this.#err(e);
    }
  }
  /**
   * Idle-time preparation of a page's analysis, on this document or on a
   * revision. With `forEditing: true` it also prepares the working-save form
   * the first paragraph draft opened on these bytes needs. Returns false when
   * nothing could be prepared ahead (the revision is gone or the file is too
   * large to cache).
   */
  warmPage(page, options = {}) {
    this.#page(page);
    if (options?.revision) {
      const r = this.#engine[INTERNAL].resolve(options.revision);
      const state = r?.[INTERNAL]?.state;
      if (!state || state.retired) return false;
      this.#peek(() => void cachedAnalysis(this.#K, state, page), { page });
      return true;
    }
    const state = this.#shared ? null : this.#cached();
    if (!state) return false;
    this.#peek(() => {
      cachedAnalysis(this.#K, state, page);
      if (options?.forEditing) normalizedFor(this.#K, { doc: state.doc, revision: state });
    }, { page });
    return true;
  }
  combineParagraphs(page, ids, options = {}) {
    this.#page(page);
    checkArray(ids, "ids");
    const scale = this.#scale(options?.scale ?? 1.5);
    return this.#peek((E, d) => E.combine(d, page, ids, scale), { page });
  }

  /** @internal */
  get [INTERNAL]() {
    return {
      dropCaches: () => this.#dropCaches(),
    };
  }
}

// ---------------------------------------------------------------------------

function layoutOut(l) {
  if (!l) return l;
  const out = { lineCount: l.lineCount, height: l.height, fonts: l.fonts ?? [], overflow: !!l.overflow };
  if (l.structureOnly) out.structureOnly = true;
  if (l.complex) out.complex = true;
  return out;
}
function safeSubs(E, d, p, a) {
  const bare = (n) => String(n ?? "").replace(/^[A-Z]{6}\+/, "");
  try {
    return E.projectionSubstitutions(d, p, a).filter((s) => bare(s.font) !== bare(s.used));
  } catch {
    return [];
  }
}
function outsideHits(r) {
  return {
    outline: r.outline ?? 0,
    info: r.info ?? [],
    xmp: r.xmp ? 1 : 0,
    annotations: r.annotations ?? 0,
    formFields: r.form_fields ?? 0,
    ...(r.outline_titles?.length ? { outlineTitles: r.outline_titles } : {}),
  };
}
function linkTarget(t, count) {
  if (!t || typeof t !== "object") throw invalid("A link target must be { url } or { page }.");
  if (typeof t.url === "string") return { kind: "url", uri: t.url };
  if (Number.isInteger(t.page)) {
    if (t.page < 0 || t.page >= count) throw new PdfEngineError("PAGE_OUT_OF_RANGE", `Link target page ${t.page} is out of range.`);
    return { kind: "page", page: t.page + 1 };
  }
  throw invalid("A link target must be { url } or { page }.");
}
function optimizeOptions(options, K) {
  if (options && typeof options !== "object") throw invalid("options must be an object.");
  const { preset, ...rest } = options ?? {};
  if (preset !== undefined && preset !== "default" && preset !== "lossless") throw invalid('preset must be "default" or "lossless".');
  return { ...K.O.OPTIMIZE_DEFAULTS, ...(preset === "lossless" ? LOSSLESS : {}), ...rest };
}
function optimizeReport(report) {
  if (!report) return { before: 0, after: 0, noGain: true };
  const r = camel(report);
  return { ...r, noGain: !!report.no_gain };
}
function pdfaReport(report) {
  const r = camel(report);
  return {
    ...r,
    conformance: "PDF/A-2b",
    conformantByConstruction: !!report.conformant_by_construction,
    errors: report.errors ?? [],
    warnings: report.warnings ?? [],
  };
}

/** PDF/A-2b check: runs the PDF/A preparation on a scratch copy and reports
 * what it would have to change, plus the file's own identification. */
function validatePdfA(K, d) {
  const errors = [],
    warnings = [];
  const root = d.trailer.lookup("Root");
  let claimed = null;
  try {
    const meta = root.lookup("Metadata");
    if (meta.hasStream()) {
      const xml = new TextDecoder().decode(meta.decodedBytes().asUint8Array());
      const part = /pdfaid:part(?:="|>)\s*(\d)/.exec(xml)?.[1];
      const conf = /pdfaid:conformance(?:="|>)\s*([A-Za-z])/.exec(xml)?.[1];
      if (part) claimed = `PDF/A-${part}${(conf || "").toLowerCase()}`;
    }
  } catch {}
  if (!claimed) errors.push("the XMP metadata does not identify the file as PDF/A (pdfaid:part / pdfaid:conformance)");
  else if (claimed !== "PDF/A-2b" && claimed !== "PDF/A-2u" && claimed !== "PDF/A-2a") warnings.push(`the file claims ${claimed}, not PDF/A-2`);
  if (d.security) errors.push("the file is encrypted (PDF/A forbids encryption)");
  const oi = root.lookup("OutputIntents");
  let hasIntent = false;
  if (oi.holdsList())
    for (let i = 0; i < oi.length; i++) if (oi.lookup(i).lookup("S").nameValue() === "GTS_PDFA1" && oi.lookup(i).lookup("DestOutputProfile").hasStream()) hasIntent = true;
  if (!hasIntent) errors.push("no PDF/A output intent with an ICC profile (GTS_PDFA1)");
  const fonts = info.listFonts(d, [...Array(d.pageCount()).keys()]);
  for (const f of fonts) if (!f.embedded) errors.push(`font "${f.name}" is not embedded`);
  const report = K.PA.preparePdfA(d, { now: undefined, signed: false });
  // The preparation always (re)writes identification and the output intent;
  // those count only when the file lacks them (checked above).
  const IGNORE = /^(added sRGB OutputIntent|wrote XMP metadata)/;
  for (const f of report.fixed || []) if (!IGNORE.test(f)) errors.push(`needs fixing: ${f}`);
  for (const e of report.errors || []) if (!errors.includes(e)) errors.push(e);
  for (const w of report.warnings || []) warnings.push(w);
  return { conformance: "PDF/A-2b", claimed, conformant: errors.length === 0, errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

export { StaleContentError };

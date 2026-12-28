// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// PdfEngine: the in-process entry point (Node 20+, browsers, Web Workers).
// Every method is synchronous except create() and prepareText().
import { PdfEngineError, FontsNotReadyError, PasswordError, invalid } from "./errors.mjs";
import {
  DEFAULT_RUNTIME,
  loadKernel,
  loadFontsSync,
  toEngineError,
  copyBytes,
  runsText,
  kernelDetail,
} from "./internal/kernel.mjs";
import { INTERNAL, checkArray } from "./internal/shared.mjs";
import { PdfDocument } from "./document.mjs";
import { Revision } from "./drafts.mjs";
import { ContentCache } from "./internal/content-cache.mjs";

const MAX_DRAFTS = 16;

// Glyph-font notices are global in the kernel; fan them out to every engine.
const noticeListeners = new Set();
let noticeHooked = false;
function hookNotices(K) {
  if (noticeHooked) return;
  noticeHooked = true;
  K.G.onGlyphFontNotice((text) => {
    const notice = fontNotice(text);
    for (const fn of noticeListeners)
      try {
        fn(notice);
      } catch {}
  });
}
/** Kernel notice text → English FontNotice. */
export function fontNotice(text) {
  const s = String(text ?? "");
  const m = /^Downloading glyphs for "(.*)"/s.exec(s);
  // `detail` keeps the engine's own wording (not stable)
  if (m)
    return { kind: "downloading", characters: m[1], message: `Downloading glyphs for "${m[1]}"…`, detail: s };
  return { kind: "info", message: kernelDetail(s) ?? "Font notice.", detail: s };
}

export class PdfEngine {
  #K;
  #options;
  #disposed = false;
  #listener = null;
  #fontsStrict;
  #history;
  #drafts = new Set();
  #revisions = new Map();
  #handles = new Map();
  #docs = new Set();
  #cache;

  /** @private use PdfEngine.create() */
  constructor(K, options, token) {
    if (token !== INTERNAL) throw new PdfEngineError("INVALID_ARGUMENT", "Use PdfEngine.create() to create an engine.");
    this.#K = K;
    this.#options = options;
    this.#cache = new ContentCache(K);
    this.#fontsStrict = options.fonts === "strict";
    this.#history = Number.isInteger(options.historyLimit) && options.historyLimit >= 0 ? options.historyLimit : 50;
    if (options.onFontNotice) {
      this.#listener = options.onFontNotice;
      noticeListeners.add(this.#listener);
    }
  }

  /**
   * Loads the runtime (WebAssembly rasteriser and shaper) and returns an engine.
   * @param {import("../types/index").CreateOptions} [options]
   */
  static async create(options = {}) {
    if (options === null || typeof options !== "object") throw invalid("options must be an object.");
    if (options.fonts !== undefined && options.fonts !== "substitute" && options.fonts !== "strict")
      throw invalid('fonts must be "substitute" or "strict".');
    if (options.historyLimit !== undefined && !(Number.isInteger(options.historyLimit) && options.historyLimit >= 0))
      throw invalid("historyLimit must be a non-negative integer.");
    const runtime = options.runtimeUrl ? new URL(options.runtimeUrl, globalThis.location?.href) : DEFAULT_RUNTIME;
    const K = await loadKernel(runtime);
    if (options.fontFetch === false)
      K.G.setGlyphFontFetcher(() => Promise.reject(new Error("online glyph fonts disabled")));
    else if (typeof options.fontFetch === "function") K.G.setGlyphFontFetcher(options.fontFetch);
    else if (options.fontFetch !== undefined) throw invalid("fontFetch must be false or a fetch function.");
    if (options.fontBaseUrl !== undefined) {
      if (typeof options.fontBaseUrl !== "string") throw invalid("fontBaseUrl must be a URL string.");
      try {
        K.F.setFontBase(options.fontBaseUrl || null);
      } catch (e) {
        throw invalid("fontBaseUrl must be an http(s) or file: URL.", { detail: kernelDetail(e?.message) });
      }
    }
    hookNotices(K);
    return new PdfEngine(K, { ...options }, INTERNAL);
  }

  // ---- documents ---------------------------------------------------------

  /**
   * Opens a PDF. The input is copied.
   * @param {import("../types/index").Bytes} data
   * @param {{ password?: string }} [options]
   */
  open(data, options = {}) {
    this.#check();
    const bytes = copyBytes(data, "data");
    const password = options?.password ?? "";
    if (typeof password !== "string") throw invalid("password must be a string.");
    this.#validate(bytes, password);
    return this.#adopt(bytes, password);
  }

  /** Repairs a damaged file and opens the repaired copy. */
  repair(data, options = {}) {
    this.#check();
    const bytes = copyBytes(data, "data");
    const password = options?.password ?? "";
    let d;
    try {
      d = this.#K.E.open(bytes, password);
    } catch (e) {
      throw this.#passwordError(e, bytes, password);
    }
    try {
      d._working = false;
      const r = this.#K.E.repairDocument(d);
      return { document: this.#adopt(r.bytes, password), pageCount: r.pages, loadablePages: r.loadable };
    } catch (e) {
      throw toEngineError(e, { K: this.#K });
    } finally {
      d.close();
    }
  }

  /** A new document with blank pages (A4 unless pageSize is given). */
  createDocument(options = {}) {
    this.#check();
    const size = options?.pageSize ?? { width: 595.28, height: 841.89 };
    const count = options?.pageCount ?? 1;
    if (!(size.width > 0 && size.height > 0 && size.width <= 14400 && size.height <= 14400))
      throw invalid("pageSize must have a width and height between 0 and 14400 pt.");
    if (!(Number.isInteger(count) && count >= 1 && count <= 10000)) throw invalid("pageCount must be an integer from 1 to 10000.");
    const { E, pdf } = this.#K;
    const d = new pdf.PdfFile();
    try {
      for (let i = 0; i < count; i++) d.insertPage(-1, d.addPage([0, 0, size.width, size.height], 0, {}, ""));
      d.setDocInfo("Producer", "Wrivy PDF Engine");
      return this.#adopt(E.save(d), "");
    } catch (e) {
      throw toEngineError(e, { K: this.#K });
    } finally {
      d.close();
    }
  }

  /** A searchable text PDF rebuilt from OCR results. */
  createFromOcr(pages, options = {}) {
    this.#check();
    checkArray(pages, "pages");
    for (const [i, p] of pages.entries()) {
      if (!p || !(p.width > 0) || !(p.height > 0) || !Array.isArray(p.paragraphs))
        throw invalid(`pages[${i}] must be { width, height, paragraphs[] }.`);
      for (const q of p.paragraphs)
        if (!q || typeof q.text !== "string" || ![q.x, q.y, q.width, q.size].every(Number.isFinite))
          throw invalid(`pages[${i}].paragraphs entries need text, x, y, width and size.`);
    }
    if (!pages.length) return this.createDocument();
    const text = pages.flatMap((p) => p.paragraphs.map((q) => q.text)).join("\n");
    this.#prepareSync(text, null);
    const { E } = this.#K;
    try {
      const raw = E.ocrDocument(null, pages).bytes;
      if (options?.title === null) return this.#adopt(raw, "");
      // Replace the kernel's default title with the SDK's (or the caller's).
      const d = E.open(raw, "");
      try {
        d.setDocInfo("Title", typeof options?.title === "string" ? options.title : "OCR text");
        return this.#adopt(E.save(d), "");
      } finally {
        d.close();
      }
    } catch (e) {
      throw toEngineError(e, { K: this.#K, needs: text });
    }
  }

  // ---- caches and lifecycle ------------------------------------------------

  /**
   * Drops documents cached by content and each document's private parse and
   * analyses. Published revisions and open drafts stay usable.
   */
  clearCaches() {
    this.#check();
    for (const doc of this.#docs) doc[INTERNAL].dropCaches();
    this.#cache.dropKept();
  }

  getStats() {
    this.#check();
    let heapBytes = 0;
    try {
      heapBytes = this.#K.W.heapBytes() || 0;
    } catch {}
    return { heapBytes, revisions: this.#cache.states.size, drafts: this.#drafts.size, allocationHook: !!this.#K.allocationHook };
  }

  /** Releases every document, draft, revision and cache of this engine. */
  dispose() {
    if (this.#disposed) return;
    for (const draft of [...this.#drafts]) draft.close();
    this.#revisions.clear();
    for (const doc of [...this.#docs]) doc.close();
    this.#cache.clear();
    if (this.#listener) noticeListeners.delete(this.#listener);
    try {
      this.#K.pdf.clearRenderCache();
    } catch {}
    this.#disposed = true;
  }

  // ---- fonts ---------------------------------------------------------------

  importFont(name, data) {
    this.#check();
    if (typeof name !== "string" || !name) throw invalid("name must be a non-empty string.");
    try {
      this.#K.E.importFont(name, copyBytes(data, "data"));
    } catch (e) {
      throw new PdfEngineError("INVALID_ARGUMENT", `"${name}" is not a usable TrueType or OpenType font.`, { detail: kernelDetail(e?.message), cause: e });
    }
  }
  addFallbackFont(name, data) {
    this.#check();
    if (typeof name !== "string" || !name) throw invalid("name must be a non-empty string.");
    return this.#K.E.addFallbackFont(name, copyBytes(data, "data"));
  }
  listFallbackFonts() {
    this.#check();
    return this.#K.E.fallbackFontNames();
  }
  missingGlyphs(text) {
    this.#check();
    return this.#K.E.missingGlyphs(String(text ?? ""));
  }
  /** Loads the fonts laying out `text` (or a payload's runs) needs. */
  async prepareText(text, options = {}) {
    this.#check();
    const { C, G } = this.#K;
    const runs = typeof text === "object" && text ? text.runs : null;
    const s = typeof text === "object" && text ? runsText(text) : String(text ?? "");
    const opts = typeof text === "object" && text ? { ...text, ...options } : options;
    try {
      if (C.requiresShaping(s, opts) || opts.flow) await C.ensureComplexFonts(s, runs);
    } catch (e) {
      throw toEngineError(e, { K: this.#K, needs: s });
    }
    if (/[^\x00-\x7f]/.test(s)) await G.ensureGlyphs(s);
  }

  /** Test builds only: behaves like a WebAssembly trap. */
  __simulateCrash() {
    throw new PdfEngineError("ENGINE_CRASHED", "Simulated engine crash.");
  }

  // ---- internals -----------------------------------------------------------

  #check() {
    if (this.#disposed) throw new PdfEngineError("DISPOSED", "The engine was disposed.");
  }
  #passwordError(e, bytes, password) {
    const t = toEngineError(e, { K: this.#K, parsing: true });
    if (t.code === "WRONG_PASSWORD" && !password)
      return new PasswordError("PASSWORD_REQUIRED", "The document is encrypted; a password is required.", { cause: t.cause });
    return t;
  }
  #validate(bytes, password) {
    let d, cached;
    try {
      // bytes opened before (or published as a revision) are not parsed again
      cached = this.#cache.get(bytes, password);
      d = cached ? cached.doc : this.#K.E.open(bytes, password);
      if (d.pageCount() < 1) throw new PdfEngineError("NO_PAGES", "The document has no pages.");
    } catch (e) {
      throw this.#passwordError(e, bytes, password);
    } finally {
      if (!cached) d?.close();
    }
  }
  #adopt(bytes, password) {
    const doc = new PdfDocument(this, bytes, password, INTERNAL);
    this.#docs.add(doc);
    return doc;
  }
  #prepareSync(text, runs, payload) {
    const needs = loadFontsSync(this.#K, text, runs, { strict: this.#fontsStrict });
    if (needs && this.#fontsStrict)
      throw new FontsNotReadyError("Fonts for this text are not loaded yet; await engine.prepareText(needs) and retry.", needs);
    void payload;
    return needs;
  }

  /** @internal */
  get [INTERNAL]() {
    const self = this;
    return {
      K: this.#K,
      historyLimit: this.#history,
      strictFonts: this.#fontsStrict,
      check: () => this.#check(),
      prepareSync: (text, runs, payload) => this.#prepareSync(text, runs, payload),
      forget: (doc) => this.#docs.delete(doc),
      addDraft(draft) {
        self.#check();
        if (self.#drafts.size >= MAX_DRAFTS)
          throw new PdfEngineError("LIMIT_EXCEEDED", `Too many drafts are open (at most ${MAX_DRAFTS}); close one first.`);
        self.#drafts.add(draft);
        self.#handles.set(draft.handle, draft);
      },
      removeDraft(draft) {
        self.#drafts.delete(draft);
        self.#handles.delete(draft.handle);
      },
      cache: this.#cache,
      /** Registers a published revision (the content cache decides when it is evicted). */
      addRevision(revision) {
        for (const [handle, r] of [...self.#revisions])
          if (r[INTERNAL].retired) {
            self.#revisions.delete(handle);
            self.#handles.delete(handle);
          }
        self.#revisions.set(revision.handle, revision);
        self.#handles.set(revision.handle, revision);
      },
      forgetRevision(handle) {
        self.#revisions.delete(handle);
        self.#handles.delete(handle);
      },
      /** After an allocation failure: drop unused cached documents and renderer copies. */
      relieveMemory() {
        self.#cache.relieve();
        for (const doc of self.#docs) doc[INTERNAL].dropCaches();
        try {
          self.#K.pdf.clearRenderCache();
        } catch {}
      },
      resolve: (ref) => (ref && typeof ref.handle === "string" ? (this.#handles.get(ref.handle) ?? null) : null),
      Revision,
    };
  }
}

// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Interactive editing sessions: paragraph, object and flow drafts, and
// published revisions. They keep an opened document in memory so an editor
// can preview every keystroke without serializing the file. In-process they
// are plain objects; the worker client returns proxies with the same methods.
import { PdfEngineError, invalid } from "./errors.mjs";
import { toEngineError, toRgba, runsText, copyBytes } from "./internal/kernel.mjs";
import { INTERNAL, publicModel, checkObject } from "./internal/shared.mjs";

const closedError = () => new PdfEngineError("DRAFT_CLOSED", "The draft or revision was closed or evicted.");
import { analysisFor as cachedAnalysis, normalizedFor as cachedNormalized, SHARED_LIMIT } from "./internal/content-cache.mjs";

const analysisFor = cachedAnalysis;
const normalizedFor = cachedNormalized;

function checkRegion(region, what = "region") {
  checkObject(region, what);
  if (!(region.scale > 0) || !Array.isArray(region.clip) || region.clip.length !== 4 || !region.clip.every(Number.isFinite))
    throw invalid(`${what} must be { scale, clip: [x0, y0, x1, y1], offset? }.`);
  return region;
}
function optional(K, fn) {
  return K.R.optionalRegion(fn) ?? null;
}

// ---------------------------------------------------------------------------

export class Revision {
  #engine;
  #state;
  #pages;
  constructor(engine, state, pages, token) {
    if (token !== INTERNAL) throw invalid("Revisions are created by PdfDocument.createRevision().");
    this.#engine = engine;
    this.#state = state;
    this.#pages = pages;
    this.handle = state.handle;
  }
  get pages() {
    return this.#pages ?? [];
  }
  /** A sharp region of one page, or null when released, evicted or over the pixel budget. */
  renderRegion(page, region) {
    const { K } = this.#engine[INTERNAL];
    if (this.#state.retired) return null;
    checkRegion(region);
    this.#checkPage(page);
    try {
      return optional(K, () => K.E.renderRegion(this.#state.doc, page, region));
    } catch (e) {
      throw toEngineError(e, { K, page });
    }
  }
  openParagraphDraft(page, options = {}) {
    if (this.#state.retired) throw closedError();
    this.#checkPage(page);
    const { K } = this.#engine[INTERNAL];
    const s = this.#state;
    let analysis;
    try {
      analysis = analysisFor(K, s, page);
    } catch (e) {
      throw toEngineError(e, { K, page });
    }
    s.refs++;
    try {
      return new ParagraphDraft(this.#engine, { doc: s.doc, page, analysis, revision: s, sourceBytes: s.bytes, password: s.password, raw: !!options?.engineResult }, INTERNAL);
    } catch (e) {
      s.refs--;
      throw e;
    }
  }
  /** Idle-time preparation: page analyses and the working-save form. False when the revision is gone or too large to share. */
  warm(options = {}) {
    const s = this.#state;
    if (s.retired || s.bytes.length > SHARED_LIMIT) return false;
    const { K } = this.#engine[INTERNAL];
    try {
      for (const page of options?.pages ?? []) if (Number.isInteger(page) && page >= 0 && page < s.doc.pageCount()) analysisFor(K, s, page);
      normalizedFor(K, { doc: s.doc, revision: s });
      return true;
    } catch (e) {
      throw toEngineError(e, { K });
    }
  }
  /** Frees the revision. With keep: true it stays cached by content (documents opened on the same bytes reuse it). */
  release(options = {}) {
    const engine = this.#engine[INTERNAL];
    // the page images and models are not needed any more (they can be large: full-page rasters)
    this.#pages = null;
    engine.forgetRevision(this.handle);
    if (this.#state.retired) return;
    if (options?.keep) engine.cache.keep(this.handle);
    else engine.cache.retire(this.handle);
  }
  #checkPage(page) {
    if (!Number.isInteger(page) || page < 0 || page >= this.#state.doc.pageCount())
      throw new PdfEngineError("PAGE_OUT_OF_RANGE", `Page index ${page} is out of range.`, { page });
  }
  get [INTERNAL]() {
    const s = this.#state;
    return {
      state: s,
      get refs() {
        return s.refs;
      },
      get retired() {
        return s.retired;
      },
    };
  }
}

/**
 * Publishes `bytes` (already opened as `doc`, ownership passes) as a revision.
 * Page images are PNG, or a Raster for a one-page revision and for `fast`
 * write snapshots (whose base image is 1x when a sharp region covers the view).
 * @returns {Revision}
 */
export function publishRevision(engine, _owner, doc, bytes, password, pages, scale, regions = [], fast = false, raw = false) {
  const { K } = engine[INTERNAL];
  const state = engine[INTERNAL].cache.publish(doc, bytes, password);
  try {
    const requested = [...new Set(pages || [])];
    const list = requested.map((page) => {
      const m = analysisFor(K, state, page).model;
      const want = regions.find((r) => r?.page === page);
      const effective = Math.min(fast && want ? 1 : scale, Math.sqrt(8_000_000 / (m.width * m.height)));
      return {
        page,
        model: raw ? m : publicModel(m),
        image: fast || requested.length === 1 ? toRgba(K.E.renderRGB(doc, page, effective)) : K.E.render(doc, page, effective),
        scale: effective,
        ...(want ? { region: optional(K, () => K.E.renderRegion(doc, page, want)) } : {}),
      };
    });
    const revision = new Revision(engine, state, list, INTERNAL);
    engine[INTERNAL].addRevision(revision);
    return revision;
  } catch (e) {
    engine[INTERNAL].cache.retire(state.handle);
    throw e;
  }
}

// ---------------------------------------------------------------------------

export class ParagraphDraft {
  #engine;
  #c;
  constructor(engine, context, token) {
    if (token !== INTERNAL) throw invalid("Drafts are opened by PdfDocument.openParagraphDraft().");
    this.#engine = engine;
    this.#c = context;
    this.handle = crypto.randomUUID();
    this.page = context.page;
    this.model = context.raw ? context.analysis.model : publicModel(context.analysis.model);
    engine[INTERNAL].addDraft(this);
  }
  #ctx() {
    if (!this.#c) throw closedError();
    return this.#c;
  }
  #payload(payload) {
    checkObject(payload, "payload");
    if (payload.page === undefined) payload = { ...payload, page: this.page };
    if (payload.page !== this.page) throw invalid("The payload's page does not match the draft's page.");
    this.#engine[INTERNAL].prepareSync(runsText(payload), payload.runs, payload);
    return { nativeLayout: true, ...payload };
  }
  /** Page background without the edited paragraphs, plus the preview. */
  prepare(payload, options = {}) {
    const c = this.#ctx();
    payload = this.#payload(payload);
    const { K } = this.#engine[INTERNAL];
    const scale = options?.scale ?? 1.5;
    const region = options?.region ? checkRegion(options.region) : null;
    let background;
    try {
      background = K.E.open(normalizedFor(K, c), c.password || "");
      K.E.removeAnalyzed(background, c.page, payload.ids || [], c.analysis);
      if (payload.cover) K.E.paintCover(background, c.page, payload.cover);
      const appAnnots = K.E.appAnnotsOnPage(background, c.page, true);
      if (appAnnots && !c.originalView && (region?.variants || []).includes("original")) {
        c.originalView = K.E.open(normalizedFor(K, c), c.password || "");
        K.E.appAnnotsOnPage(c.originalView, c.page, true);
      }
      const bg = toRgba(K.E.renderRGB(background, c.page, scale));
      const preview = K.E.project(c.doc, { ...payload, scale, ...(region?.ink ? { detail: region } : {}) }, c.analysis);
      let backgroundRegions;
      if (region) {
        backgroundRegions = {};
        for (const variant of new Set(region.variants || ["removed"])) {
          const r = optional(K, () => K.E.renderRegion(variant === "original" ? c.originalView || c.doc : background, c.page, region));
          if (r) backgroundRegions[variant] = r;
        }
      }
      c.background?.close();
      c.background = background;
      return { background: bg, preview: previewOut(preview), ...(backgroundRegions ? { backgroundRegions } : {}) };
    } catch (e) {
      if (background && c.background !== background) background.close();
      throw toEngineError(e, { K, page: c.page, needs: runsText(payload) });
    }
  }
  preview(payload) {
    const c = this.#ctx();
    payload = this.#payload(payload);
    const { K } = this.#engine[INTERNAL];
    try {
      return previewOut(K.E.project(c.doc, payload, c.analysis));
    } catch (e) {
      throw toEngineError(e, { K, page: c.page, needs: runsText(payload) });
    }
  }
  layoutGlyphs(payload) {
    const c = this.#ctx();
    payload = this.#payload(payload);
    const { K } = this.#engine[INTERNAL];
    try {
      return K.E.projectGlyphs(c.doc, payload, c.analysis);
    } catch (e) {
      throw toEngineError(e, { K, page: c.page, needs: runsText(payload) });
    }
  }
  renderPreviewRegion(payload, region) {
    const c = this.#ctx();
    payload = this.#payload(payload);
    checkRegion(region);
    const { K } = this.#engine[INTERNAL];
    try {
      return optional(K, () => K.E.projectDetail(c.doc, payload, c.analysis, region));
    } catch (e) {
      throw toEngineError(e, { K, page: c.page, needs: runsText(payload) });
    }
  }
  /** "original": the page as it is; "removed": without the edited paragraphs (after prepare()). */
  renderBackgroundRegion(variant, region) {
    const c = this.#c;
    if (!c) return null;
    if (variant !== "original" && variant !== "removed") throw invalid('variant must be "original" or "removed".');
    checkRegion(region);
    const { K } = this.#engine[INTERNAL];
    const doc = variant === "original" ? c.originalView || c.doc : c.background;
    if (!doc) return null;
    try {
      return optional(K, () => K.E.renderRegion(doc, c.page, region));
    } catch (e) {
      throw toEngineError(e, { K, page: c.page });
    }
  }
  close() {
    const c = this.#c;
    if (!c) return;
    this.#c = null;
    c.background?.close();
    c.originalView?.close();
    if (c.revision) {
      c.revision.refs--;
      if (c.revision.retired && !c.revision.refs) c.revision.doc.close();
    } else c.doc?.close();
    this.#engine[INTERNAL].removeDraft(this);
  }
  get [INTERNAL]() {
    return { context: this.#c };
  }
}

function previewOut(p) {
  const { detail, ...rest } = p;
  return { ...rest, ...(detail !== undefined ? { region: detail ?? null } : {}) };
}

export class ObjectDraft {
  #engine;
  #source;
  constructor(engine, source, token) {
    if (token !== INTERNAL) throw invalid("Drafts are opened by PdfDocument.openObjectDraft().");
    this.#engine = engine;
    this.#source = source;
    this.handle = crypto.randomUUID();
    engine[INTERNAL].addDraft(this);
  }
  preview(page, objectId, operations, options = {}) {
    if (!this.#source) throw closedError();
    if (!Array.isArray(operations)) throw invalid("operations must be an array of object operations.");
    if (!Number.isInteger(objectId)) throw invalid("objectId must be an integer.");
    const { K } = this.#engine[INTERNAL];
    const { bytes, password } = this.#source;
    let doc;
    try {
      doc = K.E.open(bytes, password);
      if (!Number.isInteger(page) || page < 0 || page >= doc.pageCount())
        throw new PdfEngineError("PAGE_OUT_OF_RANGE", `Page index ${page} is out of range.`, { page });
      if (options?.region) checkRegion(options.region);
      const r = K.E.previewObject(doc, page, options?.path ?? [], objectId, operations, options?.scale ?? 1, options?.region ?? null, !!options?.regionOnly);
      const { detail, ...rest } = r;
      return { ...rest, ...(detail !== undefined ? { region: detail ?? null } : {}) };
    } catch (e) {
      throw toEngineError(e, { K, page });
    } finally {
      doc?.close();
    }
  }
  close() {
    if (!this.#source) return;
    this.#source = null;
    this.#engine[INTERNAL].removeDraft(this);
  }
}

export class FlowDraft {
  #engine;
  #c;
  constructor(engine, doc, payload, token) {
    if (token !== INTERNAL) throw invalid("Drafts are opened by PdfDocument.openFlowDraft().");
    const { K } = engine[INTERNAL];
    this.#engine = engine;
    this.handle = crypto.randomUUID();
    try {
      engine[INTERNAL].addDraft(this);
    } catch (e) {
      doc.close();
      throw e;
    }
    try {
      this.#c = { doc, flow: K.E.prepareFlowDraft(doc, payload) };
    } catch (e) {
      engine[INTERNAL].removeDraft(this);
      doc.close();
      throw toEngineError(e, { K, needs: runsText(payload) });
    }
  }
  #ctx(payload) {
    if (!this.#c) throw closedError();
    checkObject(payload, "payload");
    this.#engine[INTERNAL].prepareSync(runsText(payload), payload.runs, { ...payload, flow: true });
    return this.#c;
  }
  preview(payload) {
    const c = this.#ctx(payload);
    const { K } = this.#engine[INTERNAL];
    try {
      const { detail, ...rest } = K.E.previewFlowDraft(c.doc, c.flow, payload);
      return { ...rest, ...(detail !== undefined ? { region: detail ?? null } : {}) };
    } catch (e) {
      throw toEngineError(e, { K, needs: runsText(payload) });
    }
  }
  renderRegion(payload, region) {
    const c = this.#ctx(payload);
    checkRegion(region);
    const { K } = this.#engine[INTERNAL];
    try {
      return optional(K, () => K.E.previewFlowDetail(c.doc, payload, region));
    } catch (e) {
      throw toEngineError(e, { K, needs: runsText(payload) });
    }
  }
  close() {
    const c = this.#c;
    if (!c) return;
    this.#c = null;
    c.doc.close();
    this.#engine[INTERNAL].removeDraft(this);
  }
}

export { copyBytes };

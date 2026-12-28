// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Text search with exact glyph boxes, multi-page redaction and batched link
// operations. These reuse the primitives of single-page redaction
// (core.redact) and link editing (core.editLink): Redact annotation →
// commitRedaction → redactPage, pruneRedactedLayouts; links.changeLink; so
// the result is the same as redacting or editing links one page at a time.
//
// Coordinates here are display-space points (page.getTransform(): rotation
// applied, origin top-left), the space of text extraction boxes, of
// annotation.setRect and of analyze().model; the caller converts to and from
// its own page coordinates.
import { collectGlyphs } from "./glyph-model.mjs";
import { pruneRedactedLayouts } from "./layout.mjs";
import { changeLink, linkObjects } from "./links.mjs";
import * as pdf from "./pdf/index.mjs";

const qrect = (q) => [
  Math.min(q[0], q[2], q[4], q[6]),
  Math.min(q[1], q[3], q[5], q[7]),
  Math.max(q[0], q[2], q[4], q[6]),
  Math.max(q[1], q[3], q[5], q[7]),
];
const overlaps = (a, b) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
const WORD = /[\p{L}\p{N}_]/u;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The search pattern: literal text (whitespace in the query matches any
 * run of whitespace / line breaks in the page) or a JS regular expression. */
export function compilePattern(query, { matchCase = false, regex = false } = {}) {
  const flags = "gu" + (matchCase ? "" : "i");
  if (regex) return new RegExp(query, flags);
  const parts = String(query).trim().split(/\s+/).filter(Boolean).map(esc);
  if (!parts.length) throw new Error("empty search text");
  return new RegExp(parts.join("\\s+"), flags);
}

/** One page's text in reading order with a quad per UTF-16 code unit
 * (null for the line / block breaks we insert). */
function pageChars(page) {
  const st = page.extractText();
  let text = "";
  const boxes = [],
    lineOf = [];
  let line = -1;
  st.visit({
    rowStart() {
      line++;
    },
    character({ value: c, anchor: origin, face: font, points: size, corners: quad }) {
      const r = qrect(quad);
      for (let k = 0; k < c.length; k++) {
        boxes.push(r);
        lineOf.push(line);
      }
      text += c;
    },
    rowEnd() {
      text += "\n";
      boxes.push(null);
      lineOf.push(-1);
    },
  });
  return { text, boxes, lineOf };
}

/** Rectangles covering text[s, e): one per line, horizontally inset a hair so
 * the neighbouring glyphs (which share an edge with the match) survive. */
function rectsOf(chars, s, e) {
  const out = [];
  let cur = null,
    curLine = -2;
  for (let i = s; i < e; i++) {
    const b = chars.boxes[i];
    if (!b) continue;
    if (chars.text[i] === " " && (i === s || i === e - 1)) continue;
    if (cur && chars.lineOf[i] === curLine) {
      cur[0] = Math.min(cur[0], b[0]);
      cur[1] = Math.min(cur[1], b[1]);
      cur[2] = Math.max(cur[2], b[2]);
      cur[3] = Math.max(cur[3], b[3]);
    } else {
      if (cur) out.push(cur);
      cur = [...b];
      curLine = chars.lineOf[i];
    }
  }
  if (cur) out.push(cur);
  return out
    .filter((r) => r[2] > r[0] && r[3] > r[1])
    .map((r) => {
      const inset = Math.min(0.3, (r[2] - r[0]) / 8);
      return [r[0] + inset, r[1], r[2] - inset, r[3]];
    });
}

/**
 * Find text and the exact glyph boxes of each match.
 * opts: { matchCase, wholeWord, regex, pages: 0-based indices | null (all),
 *         max (matches returned), context (chars before / after) }.
 * Returns { total, matches: [{ index, text, before, after, rects }],
 *           pages: { [index]: { width, height } }, empty: indices of pages
 *           without any text (scans), truncated }.
 */
export function findTextBoxes(d, query, opts = {}) {
  const re = compilePattern(query, opts);
  const max = opts.max ?? 1000,
    ctx = opts.context ?? 30;
  const indices = Array.isArray(opts.pages) ? opts.pages : [...Array(d.pageCount()).keys()];
  const matches = [],
    pages = {},
    empty = [];
  let total = 0;
  for (const index of indices) {
    if (!Number.isInteger(index) || index < 0 || index >= d.pageCount()) continue;
    const page = d.page(index);
    const b = page.getBounds();
    pages[index] = { width: b[2] - b[0], height: b[3] - b[1] };
    const chars = pageChars(page);
    if (!chars.text.trim()) empty.push(index);
    re.lastIndex = 0;
    for (let m = re.exec(chars.text); m; m = re.exec(chars.text)) {
      if (!m[0].length) {
        re.lastIndex++;
        continue;
      }
      const s = m.index,
        e = s + m[0].length;
      if (opts.wholeWord) {
        const before = chars.text[s - 1] || "",
          after = chars.text[e] || "";
        if ((before && WORD.test(before)) || (after && WORD.test(after))) continue;
      }
      const rects = rectsOf(chars, s, e);
      if (!rects.length) continue;
      total++;
      if (matches.length < max)
        matches.push({
          index,
          text: m[0],
          before: chars.text.slice(Math.max(0, s - ctx), s).replace(/\s+/g, " "),
          after: chars.text.slice(e, e + ctx).replace(/\s+/g, " "),
          rects,
        });
      if (total > 100_000) break;
    }
  }
  return { total, matches, pages, empty, truncated: total > matches.length };
}

/** Page sizes in display points (for the host's fraction ↔ point mapping). */
export function pageSizes(d, indices) {
  const out = {};
  for (const index of indices) {
    if (!Number.isInteger(index) || index < 0 || index >= d.pageCount()) continue;
    const p = d.page(index),
      b = p.getBounds();
    out[index] = { width: b[2] - b[0], height: b[3] - b[1] };
  }
  return out;
}

const LINE_ART = { none: "keep", covered: "covered", touched: "touching" };

/**
 * True redaction of display-space rectangles, page by page (no save).
 * perPage: [{ index, rects: [[x0,y0,x1,y1]...], lineArt?: "none"|"covered"|"touched" }].
 * fill: "black" (default) | "white" | "none" (no cover box).
 * Glyphs overlapping a region are taken out of the content stream, image
 * pixels under it are blanked, line art per lineArt; form XObjects are copied
 * before rewriting (redactPage). Link annotations whose rectangle overlaps a
 * region are removed too (their target can leak the redacted text).
 * Returns { linksRemoved }.
 */
export function redactRegionsOn(d, perPage, { fill = "black" } = {}) {
  let linksRemoved = 0;
  for (const { index, rects, lineArt } of perPage) {
    if (!Number.isInteger(index) || index < 0 || index >= d.pageCount()) throw new Error(`page ${index + 1} does not exist`);
    const regions = rects.filter((r) => Array.isArray(r) && r.length === 4 && r.every(Number.isFinite) && r[2] > r[0] && r[3] > r[1]);
    if (!regions.length) continue;
    const p = d.page(index);
    for (const r of regions) {
      const a = p.createAnnotation("Redact");
      a.setRect(r);
      if (fill === "white") a.setInteriorColor([1, 1, 1]);
      a.commitRedaction({ cover: fill !== "none", paths: LINE_ART[lineArt] ?? "touching" });
    }
    const transform = p.getTransform();
    const annots = p.getObject().lookup("Annots");
    if (annots.holdsList())
      for (let i = annots.length - 1; i >= 0; i--) {
        const a = annots.lookup(i);
        if (a.lookup("Subtype").nameValue() !== "Link") continue;
        const raw = a.lookup("Rect").toNative();
        if (!Array.isArray(raw) || raw.length !== 4 || !raw.every(Number.isFinite)) continue;
        const r = pdf.Bounds.mapped(raw, transform);
        if (regions.some((g) => overlaps(r, g))) {
          annots.removeEntry(i);
          linksRemoved++;
        }
      }
    pruneRedactedLayouts(p, collectGlyphs(p));
  }
  return { linksRemoved };
}

/**
 * Several link changes in one document write (one undo step).
 * ops: [{ index (0-based page), operation }] where operation is exactly what
 * links.changeLink takes: { type: "create", rect, target, label? } |
 * { type: "update", id, rect?, target?, label? } | { type: "delete", id }.
 * Rects are display-space points. Deletions on one page are applied from the
 * highest annotation index down so earlier ids stay valid.
 */
export function linkOperationsOn(d, ops) {
  const order = ops
    .map((o, i) => ({ ...o, i }))
    .sort((a, b) => {
      const da = a.operation.type === "delete",
        db = b.operation.type === "delete";
      if (da !== db) return da ? 1 : -1; // creates / updates first (ids still original)
      if (da && db) return a.index - b.index || b.operation.id - a.operation.id;
      return a.i - b.i;
    });
  for (const o of order) changeLink(d, o.index, o.operation);
}

/** Link annotations of the given pages (all when null): { pages: { [index]:
 * { width, height, links: linkObjects(page) } } }: rects in display pt,
 * id = index in the page's /Annots (what changeLink takes). */
export function listLinks(d, indices = null) {
  const out = {};
  for (const index of indices ?? [...Array(d.pageCount()).keys()]) {
    if (!Number.isInteger(index) || index < 0 || index >= d.pageCount()) continue;
    const p = d.page(index),
      b = p.getBounds();
    out[index] = { width: b[2] - b[0], height: b[3] - b[1], links: linkObjects(p) };
  }
  return { pages: out };
}

/* ---- Redaction also clears the same strings at document level (bookmark / outline titles, document info, XMP metadata) ---- */
export const REDACTED_MARK = "[redacted]";
const INFO_KEYS = ["Title", "Author", "Subject", "Keywords", "Creator", "Producer"];
/**
 * finds = [{ find, matchCase?, wholeWord?, regex? }]. Matched parts are replaced with "[redacted]":
 * /Title of every outline item (the whole /Outlines tree), the common keys of the /Info dictionary, and /Root /Metadata
 * (XMP; the whole text is replaced and stored as a new stream).
 * Returns { outline: number of items changed, info: [changed keys], xmp: whether it changed }. A read-only check (dryRun)
 * changes nothing and only counts.
 */
export function cleanDocumentText(d, finds, { dryRun = false } = {}) {
  const pats = (finds || [])
    .filter((f) => f && f.find)
    .map((f) => {
      const p = compilePattern(f.find, { matchCase: !!f.matchCase, regex: !!f.regex });
      if (!f.wholeWord) return p;
      return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${p.source})(?![\\p{L}\\p{N}_])`, p.flags);
    });
  const out = { outline: 0, info: [], xmp: false, outline_titles: [], annotations: 0, form_fields: 0 };
  if (!pats.length) return out;
  const scrub = (s) => {
    let t = s;
    for (const p of pats) t = t.replace(p, REDACTED_MARK);
    return t;
  };
  const root = d.getTrailer().lookup("Root");
  // Outline
  const outlines = root.lookup("Outlines");
  if (outlines && !outlines.isAbsent()) {
    const seen = new Set();
    const walk = (parent, depth) => {
      let item = parent.lookup("First");
      let guard = 0;
      while (item && !item.isAbsent() && guard++ < 100000 && depth < 64) {
        const key = item.isReference() ? item.objectNumber() : null;
        if (key !== null) {
          if (seen.has(key)) break;
          seen.add(key);
        }
        const title = item.lookup("Title");
        if (!title.isAbsent()) {
          const s = title.stringValue();
          const t = scrub(s);
          if (t !== s) {
            out.outline++;
            if (out.outline_titles.length < 20) out.outline_titles.push(t);
            if (!dryRun) item.assign("Title", d.newString(t));
          }
        }
        walk(item, depth + 1);
        item = item.lookup("Next");
      }
    };
    walk(outlines, 0);
  }
  // Document information
  const info = d.getTrailer().lookup("Info");
  if (info && !info.isAbsent() && info.holdsDictionary())
    for (const k of INFO_KEYS) {
      const v = info.lookup(k);
      if (v.isAbsent()) continue;
      const s = v.stringValue();
      const t = scrub(s);
      if (t !== s) {
        out.info.push(k);
        if (!dryRun) info.assign(k, d.newString(t));
      }
    }
  // XMP
  const meta = root.lookup("Metadata");
  if (meta && !meta.isAbsent()) {
    try {
      const s = meta.decodedBytes().stringValue();
      const t = scrub(s);
      if (t !== s) {
        out.xmp = true;
        if (!dryRun) root.assign("Metadata", d.addStream(t, { Type: d.newName("Metadata"), Subtype: d.newName("XML") }));
      }
    } catch {
      /* Ignore XMP that cannot be read */
    }
  }
  // Annotation contents, authors and rich text, link addresses, form text values (verify used to only list them and leave
  // the deletion to the caller)
  let acroDirty = false;
  const n = d.pageCount();
  for (let pi = 0; pi < n; pi++) {
    const page = d.page(pi);
    const annots = page.getObject().lookup("Annots");
    if (!annots || !annots.holdsList()) continue;
    for (let k = 0; k < annots.length; k++) {
      const an = annots.lookup(k);
      if (!an || !an.holdsDictionary()) continue;
      const sub = an.lookup("Subtype");
      const kind = sub && !sub.isAbsent() ? sub.nameValue() : "";
      let hit = false;
      // T on form controls is the field name (not an author); leave it
      for (const key of kind === "Widget" ? ["Contents"] : ["Contents", "T", "RC", "Subj"]) {
        const v = an.lookup(key);
        if (!v || v.isAbsent() || !v.holdsString()) continue;
        const s0 = v.stringValue();
        const t = scrub(s0);
        if (t === s0) continue;
        hit = true;
        if (!dryRun) an.assign(key, d.newString(t));
      }
      const act = an.lookup("A");
      if (act && !act.isAbsent() && act.holdsDictionary()) {
        const uri = act.lookup("URI");
        if (uri && !uri.isAbsent() && uri.holdsString()) {
          const s0 = uri.stringValue();
          const t = scrub(s0);
          if (t !== s0) {
            hit = true;
            if (!dryRun) act.assign("URI", d.newString(t));
          }
        }
      }
      if (kind === "Widget") {
        // The value may be on the parent field
        let f = an,
          guard = 0;
        while (guard++ < 32 && f.lookup("V").isAbsent() && !f.lookup("Parent").isAbsent()) f = f.lookup("Parent");
        const v = f.lookup("V");
        if (v && !v.isAbsent() && v.holdsString()) {
          const s0 = v.stringValue();
          const t = scrub(s0);
          if (t !== s0) {
            out.form_fields++;
            acroDirty = true;
            if (!dryRun) {
              f.assign("V", d.newString(t));
              // The appearance stream draws the old value: delete it, and readers redraw it from the new value (AcroForm NeedAppearances)
              an.removeEntry("AP");
            }
          }
        }
      }
      if (hit) {
        out.annotations++;
        // FreeText and similar appearance streams draw the old text
        if (!dryRun && kind !== "Link" && kind !== "Popup") an.removeEntry("AP");
      }
    }
  }
  if (acroDirty && !dryRun) {
    const af = root.lookup("AcroForm");
    if (af && !af.isAbsent() && af.holdsDictionary()) af.assign("NeedAppearances", true);
  }
  return out;
}

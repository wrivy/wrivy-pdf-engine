// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import {
  flowModels,
  createFlowContext,
  previewFlow,
  previewFlowRegion,
  writeFlow,
  deleteFlow,
} from "./text-flows.mjs";
import {
  registerShapeFont,
  requiresShaping,
  layoutShaped,
  drawingGlyphs,
  paragraphDirections,
  boldStyle,
  isBoldFace,
} from "./complex-layout.mjs";
import { presentationForm } from "./pdf/unicode.mjs";
import {
  writeComplexParagraph,
  complexParagraphs,
  suppressComplexText,
} from "./complex-text.mjs";
import { objectModel, changeObject, objectSprites as spritesOf } from "./vector-edit.mjs";
import { layerModel, changeLayers, markupGroups, registerMarkupGroups } from "./optional-content.mjs";
import {
  structureModel,
  changeStructure,
  reconcileStructure,
  textTagTarget,
  tagTextForm,
  pruneEmptied,
} from "./structure-tree.mjs";
import {
  captureTextOrder,
  captureTextOrders,
  restoreTextOrder,
  reorderImage,
  reorderText,
  setTextSegmenter,
} from "./object-order.mjs";
import { linkObjects, changeLink } from "./links.mjs";
import { readOutline, writeOutline, outlineHeadings } from "./outline.mjs";
import { transformedImageMatrix } from "./image-transform.mjs";
import { rewriteImageContent } from "./image-content.mjs";
import { removeSourceText, ShiftUnsupported } from "./source-content.mjs";
import { preserveWrittenUnicode } from "./image-rewrite.mjs";
import {
  textOwners,
  removeOwnedText,
  adoptLegacyOwners,
  pinOwnedFormsForRewrite,
} from "./owned-content.mjs";
import { flowAnchoredGlyphs } from "./anchored-flow.mjs";
import { planPush, mapLinkRect, compressPlan } from "./reflow-push.mjs";
import { refreshFormAppearances } from "./form-appearance.mjs";
/* Native PDF content editing. The engine (./pdf) removes glyphs from content
 * streams, without painting cover rectangles. Replacement text is embedded as
 * Type0 PDF fonts. No PDF JavaScript is enabled. All coordinates are in
 * display-page space (the rotated page box, origin top left, y down). */
import * as pdf from "./pdf/index.mjs";
import { setFallbackFace } from "./pdf/font/font.mjs";
import { saveIncremental, incrementalFrom } from "./pdf/incremental.mjs";
import { isSigned, listSignatures as listSignaturesIn } from "./signatures.mjs";
import { optimizeDocument } from "./optimize.mjs";
import { preparePdfA } from "./pdfa.mjs";
import {
  collectGlyphs,
  paragraphGlyphs,
  flowGlyphs,
  renderGlyphs,
  renderGlyphRegion,
  drawGlyphs,
  updatePaint,
} from "./glyph-model.mjs";
import {
  renderPageRegion,
  rasterize,
  runPage,
  optionalRegion,
} from "./raster.mjs";
import {
  combineParagraphs,
  assignGroups,
  flowGroup,
  unchangedGroup,
  originalRecords,
} from "./group-model.mjs";
import {
  restoreLayouts,
  pruneRedactedLayouts,
  rememberLayout,
  forgetLayouts,
  combineLayouts,
} from "./layout.mjs";
const ID = [1, 0, 0, 1, 0, 0];
const fmt = (n) => Number(n.toFixed(5));
const union = (a, b) => [
  Math.min(a[0], b[0]),
  Math.min(a[1], b[1]),
  Math.max(a[2], b[2]),
  Math.max(a[3], b[3]),
];
const qrect = (q) => [
  Math.min(q[0], q[2], q[4], q[6]),
  Math.min(q[1], q[3], q[5], q[7]),
  Math.max(q[0], q[2], q[4], q[6]),
  Math.max(q[1], q[3], q[5], q[7]),
];
const rgb = (c) =>
  c.length === 1
    ? [c[0], c[0], c[0]]
    : c.length === 4
      ? [
          1 - Math.min(1, c[0] + c[3]),
          1 - Math.min(1, c[1] + c[3]),
          1 - Math.min(1, c[2] + c[3]),
        ]
      : c.slice(0, 3);
const hex = (c) =>
  "#" +
  rgb(c)
    .map((v) =>
      Math.round(Math.max(0, Math.min(1, v)) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("");
const color = (h) =>
  [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fontKey = (s) =>
  s
    .replace(/^[A-Z]{6}\+/, "")
    .replace(/[\s,-]/g, "")
    .toLowerCase();
let fallbackData;
const sharedFonts = new Map();
export function setFallback(data) {
  fallbackData = data;
  setFallbackFace(data);
  registerShapeFont("NotoSansSC", data);
  sharedFonts.delete("fallback");
}
export function open(bytes, password = "") {
  const d = pdf.openPdf(bytes);
  if (d.isEncrypted() && !d.unlock(password).ok) {
    d.close();
    throw new Error("The correct document password is required");
  }
  d._password = password;
  return d;
}
// Damaged-file repair (the logic is in repair.mjs; it is only exported here, and the worker calls it by method name)
export { repairDocument } from "./repair.mjs";
export function save(d, options = {}, subset = true, full = false) {
  // Documents with digital signatures are always saved incrementally (the original bytes stay untouched and
  // changes are appended), so the bytes the signatures cover stay the same and can still be verified.
  // Only full=true (optimize, PDF/A, extraction and other operations that produce a new file) rewrites the whole file.
  if (!full && d.bytes && !options.encryption && isSigned(d)) {
    const out = saveIncremental(d);
    return out === d.bytes ? out.slice() : out;
  }
  const working = !!d._working && !Object.keys(options).length;
  if (d._needsCanonicalSave && !working) {
    // Temporary scope pages leave engine page/resource caches alive. Canonicalize
    // before destructive xref compaction; interactive prune-only saves do not
    // need this pass. Regression: a live Group Form otherwise loses its stream.
    const snapshot = d.serialize({ cleanup: "prune", deflateStreams: true });
    let canonical;
    try {
      canonical = open(snapshot.asUint8Array().slice(), d._password || "");
      return save(canonical, options, subset, full);
    } finally {
      canonical?.close();
    }
  }
  if (subset && !working) {
    mergeFallbackSubsets(d);
    d.subsetEmbeddedFonts();
  }
  const buf = d.serialize({
    cleanup: working ? "prune" : "compact",
    deflateStreams: true,
    deflateImages: !working,
    ...options,
  });
  const bytes = buf.asUint8Array().slice();
  return bytes;
}
/** Each save subsets only the fallback fonts embedded by this edit. Subsets from earlier saves
 * (ABCDEF+NotoSansSC, ABCDEF+Helvetica-Bold, ...; subsets keep glyph ids) are not merged with it,
 * so every save after editing another paragraph adds one more copy (about 60 KB each).
 * Before a full save, the subsets that come from the same font (same name without the prefix,
 * same glyph count as the shared full font) are replaced with one copy of the full font and the
 * prefix is removed; subsetFonts then writes a single subset of every glyph in use. Glyph ids do
 * not change, so W, the encoding and ToUnicode stay as they are. */
function sfntNumGlyphs(b) {
  if (!b || b.length < 12) return -1;
  const n = (b[4] << 8) | b[5];
  for (let i = 0; i < n; i++) {
    const o = 12 + i * 16;
    if (o + 16 > b.length) return -1;
    if (String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]) !== "maxp") continue;
    const off = ((b[o + 8] << 24) | (b[o + 9] << 16) | (b[o + 10] << 8) | b[o + 11]) >>> 0;
    return off + 6 <= b.length ? (b[off + 4] << 8) | b[off + 5] : -1;
  }
  return -1;
}
function mergeFallbackSubsets(d) {
  const groups = new Map(); // twin key -> { twin, files: Map(fileNum -> [fd]) }
  const fds = [];
  const fonts = [];
  for (let num = 1; num < d.xref.length; num++) {
    const e = d.xref[num];
    if (!e || e.type === "f") continue;
    let o;
    try {
      o = d._entryObject(num);
    } catch {
      continue;
    }
    if (o?.t !== "dict") continue;
    const type = o.lookup("Type").nameValue();
    if (type === "FontDescriptor") fds.push(o);
    else if (type === "Font") fonts.push(o);
  }
  for (const fd of fds) {
    const ff = fd.lookup("FontFile2");
    if (!ff.isReference() || !ff.hasStream()) continue;
    // Prefixed fonts are subsets from earlier saves; unprefixed ones are full fallback fonts embedded by this edit (they are merged too)
    const m = /^(?:[A-Z]{6}\+)?(.+)$/.exec(fd.lookup("FontName").nameValue());
    if (!m) continue;
    let key = null,
      twin = null;
    if (/^NotoSansSC/.test(m[1]) && fallbackData) {
      key = "fallback";
      if (!sharedFonts.has(key)) sharedFonts.set(key, new pdf.Typeface("Noto Sans SC", fallbackData));
    } else if (BASE14_FAMILY.test(m[1]) && m[1] !== "Times") {
      key = m[1];
      if (!sharedFonts.has(key)) sharedFonts.set(key, new pdf.Typeface(key));
    }
    twin = key && sharedFonts.get(key);
    if (!twin?.program?.sfnt || twin.program.cff) continue;
    let bytes;
    try {
      bytes = ff.decodedBytes().asUint8Array();
    } catch {
      continue;
    }
    if (sfntNumGlyphs(bytes) !== twin.program.numGlyphs) continue;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { twin, files: new Map() }));
    const list = g.files.get(ff.objectNumber()) || [];
    list.push(fd);
    g.files.set(ff.objectNumber(), list);
  }
  const untag = (obj, k) => {
    const v = obj.lookup(k);
    const s = v.holdsName() ? v.nameValue() : null;
    if (s && /^[A-Z]{6}\+/.test(s)) obj.assign(k, d.newName(s.slice(7)));
  };
  for (const { twin, files } of groups.values()) {
    if (files.size < 2) continue;
    const bytes = twin.program.bytes;
    const full = d.addRawStream(bytes, { Length1: bytes.length });
    const moved = new Set();
    for (const list of files.values())
      for (const fd of list) {
        fd.assign("FontFile2", full);
        untag(fd, "FontName");
        moved.add(fd);
      }
    for (const f of fonts) {
      const sub = f.lookup("Subtype").nameValue();
      if (sub === "CIDFontType2" || sub === "TrueType") {
        if (moved.has(f.lookup("FontDescriptor").dereference())) untag(f, "BaseFont");
      } else if (sub === "Type0") {
        const desc = f.lookup("DescendantFonts").lookup(0);
        if (desc.holdsDictionary() && moved.has(desc.lookup("FontDescriptor").dereference())) {
          untag(f, "BaseFont");
          untag(desc, "BaseFont");
        }
      }
    }
  }
}
export function finalize(d) {
  return { bytes: save(d) };
}
function fontFiles(page) {
  const out = [],
    seen = new Set(),
    names = new Set();
  function visit(res, depth = 0) {
    if (depth > 32 || res.isAbsent()) return;
    const fonts = res.lookup("Font");
    fonts.eachEntry((f) => {
      const name = f.lookup("BaseFont").nameValue();
      if (!name || names.has(name)) return;
      let fd = f.lookup("FontDescriptor");
      if (fd.isAbsent()) fd = f.lookup("DescendantFonts", 0, "FontDescriptor");
      if (fd.isAbsent()) return;
      for (const k of ["FontFile2", "FontFile3", "FontFile"]) {
        const stream = fd.lookup(k);
        if (!stream.hasStream()) continue;
        const b = stream.decodedBytes();
        out.push({ name, data: b.asUint8Array().slice() });
        names.add(name);
        break;
      }
    });
    res.lookup("XObject").eachEntry((x) => {
      const n = x.objectNumber();
      if (seen.has(n)) return;
      seen.add(n);
      if (x.lookup("Subtype").nameValue() === "Form")
        visit(x.lookup("Resources"), depth + 1);
    });
  }
  visit(page.getObject().inherited("Resources"));
  return out;
}
function appendRun(runs, text, style, group) {
  if (!text) return;
  const last = runs.at(-1);
  if (last && last.group === group && eq(last.style, style)) last.text += text;
  else runs.push({ text, style: { ...style }, group });
}
/** A vertical line runs downward (page y grows downward) and its glyphs are not rotated (they stand upright). */
function isVerticalLine(l) {
  if (!(Math.abs(l.dir[0]) < 0.05 && l.dir[1] > 0.95)) return false;
  if (l.wmode === 1) return true;
  const gs = l.chars.filter((c) => c.c.trim() && c._glyph?.matrix);
  if (!gs.length) return false;
  const upright = gs.filter((c) => {
    const m = c._glyph.matrix;
    return m[0] > 0 && Math.abs(m[1]) < Math.abs(m[0]) * 0.05;
  });
  return upright.length >= gs.length * 0.6;
}
/** Vertical lines are joined into paragraphs from right to left: similar font size, top edges aligned
 *  (difference <= 1.5 em), gap between neighbouring columns <= 2.4 em.
 *  Each paragraph is a complex layout box (writingMode vertical-rl, angle 0) and is edited through
 *  layoutShaped / writeComplexParagraph. */
function verticalParagraphs(lines, native) {
  // Structured text gives each character of vertical text its own "line": first join them into columns by x centre and vertical contact
  const pieces = lines
    .filter((l) => l.chars.some((c) => c.c.trim()))
    .map((l) => {
      const q = l.chars.map((c) => qrect(c.quad));
      const x0 = Math.min(...q.map((r) => r[0])),
        x1 = Math.max(...q.map((r) => r[2]));
      return { l, x0, x1, xc: (x0 + x1) / 2, y0: Math.min(...q.map((r) => r[1])), y1: Math.max(...q.map((r) => r[3])), size: l.chars[0].style.size };
    })
    // Join from top to bottom (sorting by x centre first split columns: upright Latin letters in vertical text have boxes a few pt
    // to the right of the CJK characters, so they formed a column of their own and split the real column into pieces)
    .sort((a, b) => a.y0 - b.y0 || b.xc - a.xc);
  const merged = [];
  for (const p of pieces) {
    const col = merged.find(
      (c) => Math.min(c.x1, p.x1) - Math.max(c.x0, p.x0) >= Math.min(c.x1 - c.x0, p.x1 - p.x0, p.size) * 0.5 && Math.abs(c.size - p.size) < Math.max(1, p.size * 0.16) && p.y0 - c.y1 < p.size * 0.8 && p.y0 - c.y1 > -p.size * 0.3,
    );
    if (col) {
      col.l.chars.push(...p.l.chars);
      col.y1 = Math.max(col.y1, p.y1);
      col.x0 = Math.min(col.x0, p.x0);
      col.x1 = Math.max(col.x1, p.x1);
    } else merged.push({ ...p, l: { ...p.l, chars: [...p.l.chars] } });
  }
  // Vertical glyphs have a different origin in the glyph table than in structured text (find cannot match them by origin):
  // fill in the source glyph as "the same character, nearest to the box centre"; deleting the original text needs it
  if (native) {
    const taken = new Set(merged.flatMap((c) => c.l.chars.map((ch) => ch._glyph).filter(Boolean)));
    for (const col of merged)
      for (const ch of col.l.chars) {
        if (ch._glyph) continue;
        const q = qrect(ch.quad),
          cx = (q[0] + q[2]) / 2,
          cy = (q[1] + q[3]) / 2,
          lim = Math.max(q[2] - q[0], q[3] - q[1], 1) * 2.5;
        let best = null,
          bd = Infinity;
        for (const g of native.drawn) {
          if (g.c !== ch.c || taken.has(g)) continue;
          const dist = Math.hypot(g.matrix[4] - cx, g.matrix[5] - cy);
          if (dist < bd) {
            bd = dist;
            best = g;
          }
        }
        if (best && bd < lim) {
          ch._glyph = best;
          taken.add(best);
        }
      }
  }
  const cols = merged
    .map(({ l }) => {
      const xs = l.chars.flatMap((c) => [c.quad[0], c.quad[2], c.quad[4], c.quad[6]]),
        ys = l.chars.flatMap((c) => [c.quad[1], c.quad[3], c.quad[5], c.quad[7]]);
      return { l, x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys), size: l.chars[0].style.size };
    })
    .sort((a, b) => b.x1 - a.x1 || a.y0 - b.y0);
  const groups = [];
  for (const c of cols) {
    const g = groups.find((g) => {
      const last = g.at(-1);
      return (
        Math.abs(last.size - c.size) < Math.max(1, c.size * 0.16) &&
        Math.abs(last.y0 - c.y0) <= c.size * 1.5 &&
        last.x0 - c.x1 >= -c.size * 0.3 &&
        last.x0 - c.x1 <= c.size * 1.4
      );
    });
    if (g) g.push(c);
    else groups.push([c]);
  }
  return groups.map((g) => {
    const size = Math.max(...g.map((c) => c.size));
    const centers = g.map((c) => (c.x0 + c.x1) / 2);
    const pitches = centers.slice(1).map((x, i) => centers[i] - x).sort((a, b) => a - b);
    const pitch = pitches.length ? pitches[Math.floor(pitches.length / 2)] : size * 1.5;
    const x0 = Math.min(...g.map((c) => c.x0)),
      x1 = Math.max(...g.map((c) => c.x1)),
      y0 = Math.min(...g.map((c) => c.y0)),
      y1 = Math.max(...g.map((c) => c.y1));
    const fx = x0 - Math.max(0, pitch - size) / 2,
      width = x1 - fx + Math.max(0, pitch - size) / 2;
    const runs = [],
      glyphs = [],
      chars = [];
    g.forEach((c, row) => {
      for (const ch of c.l.chars) {
        appendRun(runs, ch.c, ch.style);
        chars.push(ch);
        const q = qrect(ch.quad);
        glyphs.push({ c: ch.c, style: ch.style, x: q[0] - fx, y: q[3] - y0, width: q[2] - q[0], line: row, vertical: true });
      }
    });
    return {
      id: 0,
      text: runs.map((r) => r.text).join(""),
      runs,
      glyphs,
      rect: [x0, y0, x1, y1],
      x: fx,
      y: y0,
      width,
      height: y1 - y0,
      frameHeight: Math.max(y1 - y0, size),
      angle: 0,
      lineHeight: pitch,
      baseline: size,
      align: "left",
      lineCount: g.length,
      flowing: g.length > 1,
      writingMode: "vertical-rl",
      // The characters on a vertical line are all upright (see isVerticalLine), and Latin letters and digits also run downward
      // one by one, upright. After an edit they stay upright (previously Latin text was laid on its side as in CSS mixed, and the
      // rotated glyphs overlapped the CJK characters above and below)
      textOrientation: "upright",
      complexLayout: true,
      _chars: chars,
    };
  });
}
/** Start of a list item or caption (begins a new paragraph). The number is followed by a space or directly by CJK text (for example "1." immediately followed by a CJK word). */
export const LIST_START =
  /^(?:[•●▪‣◦■□▶►✓✔]|[\u2013\u2014-](?=\s))\s*|^(?:\(?\d{1,3}[.)](?:\s|(?=[\u2e80-\u9fff]))|\d{1,3}[\u3001\uFF0E](?!\d)|[\uFF08(](?:\d{1,3}|[\u4E00\u4E8C\u4E09\u56DB\u4E94\u516D\u4E03\u516B\u4E5D\u5341]{1,3}|[a-z])[\uFF09)]|[\u4E00\u4E8C\u4E09\u56DB\u4E94\u516D\u4E03\u516B\u4E5D\u5341]{1,3}\u3001|[\u2460-\u2473\u2776-\u277f]|\u7B2C[\u4E00\u4E8C\u4E09\u56DB\u4E94\u516D\u4E03\u516B\u4E5D\u5341\u767E\d]{1,4}[\u6761\u7AE0\u8282\u6B3E])/;
export const CAPTION_START = /^(?:(?:Figure|Fig\.|Table|Listing|Algorithm)\s*\d+(?:\.\d+)*\s*[.:]|[\u56FE\u8868]\s*\d+(?:[-.]\d+)*(?=[\s\uFF1A:]))/;
/** Paragraph g already has >= 2 lines with aligned left edges (a left-aligned column), and the new line l reaches more than 2 em past its left or right edge. */
function outsideAlignedColumn(g, l, s) {
  if (g.lines.length < 2) return false;
  const lefts = g.lines.map((x) => x.rect[0]);
  const left = lefts.find((a) => lefts.filter((b) => Math.abs(a - b) < s * 0.5).length >= 2);
  if (left === undefined) return false;
  const right = Math.max(...g.lines.map((x) => x.rect[2]));
  return l.rect[0] < left - s * 2 || l.rect[2] > right + s * 2;
}
function mergeContinuations(groups, columnMetrics, lineWidth) {
  const textOf = (l) => l.chars.map((c) => c.c).join("");
  // Main font size and baseline of a line: the size most glyphs use (footnote numbers and superscripts at the start of the line do not count)
  const main = (l) => {
    if (l._main) return l._main;
    const sizes = l.chars.filter((c) => c.c.trim()).map((c) => c.style.size).sort((a, b) => a - b);
    const size = sizes.length ? sizes[Math.floor(sizes.length / 2)] : l.chars[0].style.size;
    return (l._main = l.chars.find((c) => c.c.trim() && Math.abs(c.style.size - size) < 0.01) || l.chars[0]);
  };
  const along = (l, u) => main(l).origin[0] * u[0] + main(l).origin[1] * u[1];
  for (let changed = true; changed; ) {
    changed = false;
    outer: for (const A of groups)
      for (const B of groups) {
        if (A === B || Math.abs(A.angle - B.angle) > 0.015) continue;
        const l = B.lines[0],
          s = main(l).style.size;
        if (main(l).style.mono) continue;
        const u = [Math.cos(A.angle), Math.sin(A.angle)],
          v = [-u[1], u[0]];
        const tail = [...A.lines].reverse().find((x) => Math.abs(main(x).style.size - s) < Math.max(0.6, s * 0.08) && !!main(x).style.bold === !!main(l).style.bold);
        if (!tail) continue;
        const ty = along(tail, v);
        // tail is the bottom line of A, l is the top line of B
        if (A.lines.some((x) => along(x, v) > ty + s * 0.5) || B.lines.some((x) => along(x, v) < along(l, v) - s * 0.5)) continue;
        const dy = along(l, v) - ty;
        // Measure the left edge along the line direction (on a rotated page rect[0] is not the line start)
        const start = (x) => Math.min(...x.chars.filter((c) => c.quad && c.c.trim()).flatMap((c) => [0, 2, 4, 6].map((i) => c.quad[i] * u[0] + c.quad[i + 1] * u[1])));
        if (dy < s * 0.85 || dy > s * 1.75 || Math.abs(start(tail) - start(l)) > s * 1.2) continue;
        const metric = columnMetrics.get(l);
        if (!(metric.width > s * 15) || lineWidth(tail) < metric.width * 0.9 || lineWidth(l) > metric.width + s) continue;
        const prevText = textOf(tail).trimEnd(),
          nextText = textOf(l);
        if (LIST_START.test(nextText.trimStart()) || CAPTION_START.test(nextText.trimStart())) continue;
        if (!(/^[a-z]/.test(nextText) ? /[a-z,]$/.test(prevText) : /^[\u4e00-\u9fff]/.test(nextText) && /[\u4e00-\u9fff\uFF0C\u3001]$/.test(prevText))) continue;
        // No line of another paragraph may lie between them
        const lo = ty,
          hi = along(l, v),
          x0 = Math.min(start(tail), start(l)),
          x1 = Math.max(start(tail) + lineWidth(tail), start(l) + lineWidth(l));
        if (groups.some((G) => G !== A && G !== B && Math.abs(G.angle - A.angle) < 0.015 && G.lines.some((x) => { const y = along(x, v); const sx = start(x); return y > lo + s * 0.3 && y < hi - s * 0.3 && sx + lineWidth(x) > x0 && sx < x1; }))) continue;
        A.lines.push(...B.lines);
        A.rect = union(A.rect, B.rect);
        groups.splice(groups.indexOf(B), 1);
        changed = true;
        break outer;
      }
  }
}
function mergeInlineFragments(lines) {
  const pending = lines.map((l) => ({ ...l, chars: [...l.chars] }));
  const project = (p, u) => p[0] * u[0] + p[1] * u[1];
  const extent = (l) => {
    const xs = l.chars.flatMap((c) =>
      [0, 2, 4, 6].map((i) => project([c.quad[i], c.quad[i + 1]], l.dir)),
    );
    return [Math.min(...xs), Math.max(...xs)];
  };
  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let i = 0; i < pending.length; i++)
      for (let j = i + 1; j < pending.length; j++) {
        const a = pending[i],
          b = pending[j],
          u = a.dir,
          v = [-u[1], u[0]],
          size = Math.max(a.chars[0].style.size, b.chars[0].style.size);
        if (
          Math.hypot(u[0] - b.dir[0], u[1] - b.dir[1]) > 0.02 ||
          Math.abs(
            project(a.chars[0].origin, v) - project(b.chars[0].origin, v),
          ) >
            size * 0.12
        )
          continue;
        const ea = extent(a),
          eb = extent(b),
          left = ea[0] < eb[0] ? a : b,
          right = left === a ? b : a,
          le = left === a ? ea : eb,
          re = left === a ? eb : ea,
          gap = re[0] - le[1];
        if (gap < -0.15 || gap > size * 1.1) continue;
        const chars = [...left.chars],
          last = chars.at(-1),
          first = right.chars[0];
        if (gap > size * 0.15 && !/\s/.test(last.c) && !/\s/.test(first.c))
          chars.push({ ...last, c: " ", _synthetic: true });
        chars.push(...right.chars);
        pending[i] = { ...left, chars, rect: union(left.rect, right.rect) };
        pending.splice(j, 1);
        changed = true;
        break outer;
      }
  }
  return pending;
}
// Text units for object editing are split and merged by the text-editing paragraphs (the same grouping, so both modes select the same range)
setTextSegmenter((page) => {
  const a = analyze(page._doc, page.index, false);
  return { paragraphs: a.paragraphs, drawn: a.fonts._glyphs.drawn };
});
// Sorted gaps: count neighbours in the open interval (gap ± tolerance).
// The first maximum is the smallest gap (ties go to the smaller leading).
function usualLeading(gaps, tolerance) {
  let lo = 0, hi = 0, best = 0, leading = gaps[0];
  for (const gap of gaps) {
    while (gap - gaps[lo] >= tolerance) lo++;
    while (hi < gaps.length && gaps[hi] - gap < tolerance) hi++;
    if (hi - lo > best) {
      best = hi - lo;
      leading = gap;
    }
  }
  return leading;
}
export function analyze(d, index, includeFonts = true) {
  const page = d.page(index);
  const bounds = page.getBounds();
  adoptLegacyOwners(page);
  const nativeGlyphs = collectGlyphs(page, `page:${index}:`);
  const fonts = nativeGlyphs.fonts;
  fonts._glyphs = nativeGlyphs;
  fonts._type3 = new Set(
    [...fonts.values()]
      .filter((f) => type3Font(d, page, f))
      .map((f) => f.identityKey),
  );
  const lines = [];
  let line;
  const complex = complexParagraphs(page, nativeGlyphs);
  const restoreComplex = complex.length ? suppressComplexText(page) : () => {};
  const st = page.extractText({ literalLigatures: true });
  st.visit({
    rowStart({ bounds: bbox, writingMode: wmode, direction: dir }) {
      line = { rect: bbox, dir, wmode, chars: [] };
    },
    character({ value: c, anchor: origin, face: font, points: size, corners: quad, rgb: col }) {
      const name = font.getName(),
        source = nativeGlyphs.find(c, origin, font);
      if (!fonts.has(name)) fonts.set(name, font);
      const fontId = nativeGlyphs.byPointer.get(font.identityKey);
      line.chars.push({
        _glyph: source,
        c,
        origin,
        quad,
        style: {
          font: name,
          fontId,
          size: source?.size || size,
          color: hex(col),
          bold: font.isBold(),
          italic: font.isItalic(),
          serif: font.isSerif(),
          mono: font.isMono(),
        },
      });
    },
    rowEnd() {
      if (line.chars.length && line.chars.some((c) => c.c.trim()))
        lines.push(line);
    },
  });
  restoreComplex();
  // Preserve text-state spacing and horizontal scale as style, not browser metrics.
  for (const l of lines) {
    const samples = new Map();
    for (let i = 0; i < l.chars.length; i++) {
      const c = l.chars[i],
        n = l.chars[i + 1],
        g = c._glyph;
      if (!g) continue;
      const scale = Math.hypot(g.matrix[0], g.matrix[1]) / g.size;
      if (Math.abs(scale - 1) > 0.0001) c.style.horizontalScale = scale;
      if (
        !n ||
        n.style.fontId !== c.style.fontId ||
        Math.abs(n.style.size - c.style.size) > 0.01 ||
        !c.c.trim()
      )
        continue;
      const delta =
        (n.origin[0] - c.origin[0]) * l.dir[0] +
        (n.origin[1] - c.origin[1]) * l.dir[1] -
        fonts.get(c.style.fontId).glyphAdvance(g.gid) * g.size * scale;
      if (Math.abs(delta) < c.style.size * 0.3) {
        const k = c.style.fontId + "|" + c.style.size;
        if (!samples.has(k)) samples.set(k, []);
        samples.get(k).push(delta);
      }
    }
    // Everyone with the same font and size on this line uses one median.
    for (const deltas of samples.values())
      if (deltas.length > 2) deltas.sort((a, b) => a - b);
    for (const c of l.chars) {
      const deltas = samples.get(c.style.fontId + "|" + c.style.size);
      if (deltas?.length > 2) {
        const tracking = deltas[Math.floor(deltas.length / 2)];
        if (Math.abs(tracking) > 0.02) c.style.tracking = tracking;
      }
    }
  }
  // Group physical lines into paragraphs. Do not use individual text-show operators
  // as edit units: many PDFs encode one character or one line per operator.
  // Vertical text (WMode 1: lines run downward, glyphs stand upright) cannot be treated as horizontal lines rotated
  // by 90 degrees; edited text would then lie on its side or overlap. It is grouped separately into vertical
  // paragraphs (vertical-rl, written back with complex layout); see verticalParagraphs.
  const verticalLines = [];
  for (let i = lines.length - 1; i >= 0; i--)
    if (isVerticalLine(lines[i])) verticalLines.unshift(...lines.splice(i, 1));
  const restored = restoreLayouts(page, lines);
  const groups = [];
  const sourceLines = mergeInlineFragments(restored.lines);
  const widths = new Map();
  for (const l of sourceLines) {
    const u = l.dir;
    let lo = Infinity,
      hi = -Infinity;
    for (const ch of l.chars)
      for (let i = 0; i < 8; i += 2) {
        const x = ch.quad[i] * u[0] + ch.quad[i + 1] * u[1];
        lo = Math.min(lo, x);
        hi = Math.max(hi, x);
      }
    widths.set(l, hi - lo);
  }
  const lineWidth = (line) => widths.get(line);
  const mainChar = (line) => {
    const ink = line.chars.filter((c) => c.c.trim() && !c._synthetic);
    if (!ink.length) return line.chars[0];
    const maxSz = Math.max(...ink.map((c) => c.style.size));
    return ink.find((c) => c.style.size >= maxSz * 0.92) || ink[0];
  };
  const columnMetrics = new Map();
  for (const line of sourceLines) {
    const mc = mainChar(line),
      size = mc.style.size,
      u = line.dir,
      v = [-u[1], u[0]],
      o = line.chars[0].origin;
    const peers = sourceLines.filter((other) => {
      const om = mainChar(other),
        first = other.chars[0];
      return (
        Math.abs(om.style.size - size) < size * 0.14 &&
        Math.abs(other.dir[0] - u[0]) + Math.abs(other.dir[1] - u[1]) < 0.02 &&
        Math.abs(
          (first.origin[0] - o[0]) * u[0] + (first.origin[1] - o[1]) * u[1],
        ) <
          size * 2.1
      );
    });
    const ys = peers
        .map((p) => {
          const pm = mainChar(p).origin;
          return pm[0] * v[0] + pm[1] * v[1];
        })
        .sort((a, b) => a - b),
      gaps = ys
        .slice(1)
        .map((y, i) => y - ys[i])
        .filter((g) => g > size * 0.7 && g < size * 3.0)
        .sort((a, b) => a - b);
    const usableSingleGap = gaps.length !== 1 || gaps[0] < size * 1.52;
    columnMetrics.set(line, {
      width: Math.max(...peers.map(lineWidth), lineWidth(line)),
      measured: gaps.length >= 2 || (gaps.length === 1 && usableSingleGap),
      leading: gaps.length && usableSingleGap ? usualLeading(gaps, size * 0.08) : size * 1.25,
    });
  }
  const normFam = (f) =>
    (f || "")
      .replace(/^[A-Z]{6}\+/, "")
      .replace(/[-,](Bold|Ital|Oblique|Regu|Medi|Rom|Light|Medium|Regular|Italic|Slant).*$/i, "")
      .toLowerCase();
  for (const l of sourceLines) {
    const ml = mainChar(l),
      s = ml.style.size;
    const angle = Math.atan2(l.dir[1], l.dir[0]);
    let chosen;
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i],
        prev = g.lines.at(-1),
        mp = mainChar(prev);
      if (Math.abs(g.angle - angle) > 0.015) continue;
      const u = l.dir,
        v = [-u[1], u[0]];
      const origin = l.chars[0].origin,
        po = prev.chars[0].origin;
      const dy = (ml.origin[0] - mp.origin[0]) * v[0] + (ml.origin[1] - mp.origin[1]) * v[1];
      const dx = (origin[0] - po[0]) * u[0] + (origin[1] - po[1]) * u[1];
      const ps = mp.style.size;
      // "Centre aligned" is only for blocks that are really centred. When a paragraph already has >= 2 lines with aligned
      // left edges (a left-aligned column) and the new line reaches more than 2 em past the column's left or right edge, it is
      // not the same paragraph. Example: on a two-column code page, a long code line in the left column reached into the
      // comment column on the right, its centre happened to match, and it was merged into the comment paragraph.
      const centers =
        Math.abs((l.rect[0] + l.rect[2] - prev.rect[0] - prev.rect[2]) / 2) <
          s * 1.2 && !outsideAlignedColumn(g, l, s);
      const metric = columnMetrics.get(l);
      const previousText = prev.chars
          .map((c) => c.c)
          .join("")
          .trimEnd(),
        nextText = l.chars.map((c) => c.c).join("");
      const shortEnding =
        lineWidth(prev) < metric.width * 0.88 &&
        (/[.!?\u3002\uFF01\uFF1F\uFF1A:]$/.test(previousText) || /^[\uFF08(][^\uFF08\uFF09()]+[\uFF09)]$/.test(previousText.trim()));
      // List items (bullets, 1. / 1) / (1) / a number with the CJK enumeration comma / a CJK numeral with that comma / a CJK numeral in full-width parentheses / ① / (a) /
      // CJK ordinal clause numbers, including a number followed directly by CJK text) and figure or table captions
      // (Figure 3. / Table 2: / the CJK figure and table labels) each start a new paragraph
      const startsList = LIST_START.test(nextText.trimStart()) || CAPTION_START.test(nextText.trimStart());

      const prevInk = prev.chars.filter((c) => c.c.trim() && !c._synthetic && c.style.size > ps * 0.86),
        curInk = l.chars.filter((c) => c.c.trim() && !c._synthetic && c.style.size > s * 0.86);
      const prevUniformBold = prevInk.length > 0 && prevInk.every((c) => c.style.bold),
        curAnyBold = curInk.some((c) => c.style.bold);
      const prevUniformFam =
          prevInk.length > 0 && prevInk.every((c) => normFam(c.style.font) === normFam(prevInk[0].style.font))
            ? normFam(prevInk[0].style.font)
            : null,
        curStartFam = curInk.length > 0 ? normFam(curInk[0].style.font) : null;
      const standaloneHeadingBreak =
        g.lines.length === 1 &&
        ((prevUniformBold && !curAnyBold && lineWidth(l) >= s * 6) ||
          (!centers && prevUniformFam && curStartFam && prevUniformFam !== curStartFam && lineWidth(prev) < metric.width * 0.85));

      const prevFlushLeft =
        g.lines.length >= 2 &&
        Math.abs(
          (prev.chars[0].origin[0] - g.lines[g.lines.length - 2].chars[0].origin[0]) * u[0] +
            (prev.chars[0].origin[1] - g.lines[g.lines.length - 2].chars[0].origin[1]) * u[1],
        ) < s * 0.5;
      const nextReturnsLeft =
        dx > s * 0.65 &&
        dx <= s * 3.5 &&
        sourceLines.some((nx) => {
          if (nx === l || nx === prev) return false;
          if (Math.abs(Math.atan2(nx.dir[1], nx.dir[0]) - angle) > 0.015) return false;
          const no = nx.chars[0].origin,
            nm = mainChar(nx).origin;
          const ndy = (nm[0] - ml.origin[0]) * v[0] + (nm[1] - ml.origin[1]) * v[1];
          const ndx = (no[0] - po[0]) * u[0] + (no[1] - po[1]) * u[1];
          return ndy > s * 0.55 && ndy < s * 1.9 && Math.abs(ndx) < s * 0.5;
        });
      const startsIndentedParagraph =
        dx > s * 0.65 &&
        dx <= s * 3.5 &&
        (!centers || prevFlushLeft || nextReturnsLeft) &&
        (nextReturnsLeft ||
          (g.lines.length > 1
            ? lineWidth(prev) < metric.width - s * 0.6 || /[.!?\u3002\uFF01\uFF1F\uFF1B;”"’')\]]$/.test(previousText)
            : /[.!?\u3002\uFF01\uFF1F]$/.test(previousText)));
      if (
        startsList ||
        standaloneHeadingBreak ||
        startsIndentedParagraph ||
        (shortEnding && /^[A-Z\u2e80-\uffef]/.test(nextText))
      )
        continue;
      // Follow the column's actual leading, not an arbitrary 1.9-em distance
      // that joined every body paragraph in a whole column into one edit target.
      if (
        dy > s * 0.55 &&
        ((metric.measured &&
          metric.leading > s * 1.7 &&
          Math.abs(dy - metric.leading) < s * 0.18) ||
          dy <
            Math.min(
              Math.max(s, ps) * 1.9,
              (metric.leading > s * 1.7 ? s * 1.25 : metric.leading) * 1.28 +
                0.35,
            )) &&
        (Math.abs(dx) < s * 2.1 || centers) &&
        Math.abs(s - ps) < Math.min(s, ps) * 0.14
      ) {
        chosen = g;
        break;
      }
    }
    if (chosen) {
      chosen.lines.push(l);
      chosen.rect = union(chosen.rect, l.rect);
    } else groups.push({ lines: [l], rect: l.rect, angle });
  }
  // Line broken in mid-sentence: the last line of the previous paragraph (a body line of the same size) fills the column and
  // does not end with sentence punctuation, and the first line of the next paragraph starts with a lowercase letter or CJK text,
  // has the same left edge and is the next line down. The sentence continues (a wrapped heading, a continuation line in another
  // font, the second line of a footnote), so the two are joined. Text extraction does not always give lines from top to bottom
  // (a continuation line can come first), so the pairs are checked after grouping.
  mergeContinuations(groups, columnMetrics, lineWidth);
  const paragraphs = groups.map((g, id) => {
    const u = [Math.cos(g.angle), Math.sin(g.angle)],
      v = [-u[1], u[0]];
    const chars = g.lines.flatMap((l) => l.chars);
    let xmin = Infinity,
      ymin = Infinity,
      xmax = -Infinity,
      ymax = -Infinity;
    for (const c of chars)
      for (let i = 0; i < 8; i += 2) {
        const x = c.quad[i] * u[0] + c.quad[i + 1] * u[1],
          y = c.quad[i] * v[0] + c.quad[i + 1] * v[1];
        xmin = Math.min(xmin, x);
        xmax = Math.max(xmax, x);
        ymin = Math.min(ymin, y);
        ymax = Math.max(ymax, y);
      }
    // Alignment is judged in the paragraph's own coordinate system (along the line = x): on a /Rotate 180 page the line start
    // is on the right in display space, and comparing line boxes in display space takes a left-aligned paragraph for a
    // right-aligned one, which shifts the start of each line after an edit
    const frameLines = g.angle
        ? g.lines.map((l) => {
            let a = Infinity,
              b = -Infinity;
            for (const c of l.chars)
              for (let i = 0; i < 8; i += 2) {
                const x = c.quad[i] * u[0] + c.quad[i + 1] * u[1];
                a = Math.min(a, x);
                b = Math.max(b, x);
              }
            return { rect: [a, 0, b, 0] };
          })
        : g.lines,
      frameRect = g.angle ? [xmin, 0, xmax, 0] : g.rect;
    const first = g.lines[0].chars[0];
    const baseline = first.origin[0] * v[0] + first.origin[1] * v[1] - ymin;
    const distances = g.lines.slice(1).map((l, i) => {
      const p = g.lines[i].chars[0].origin,
        o = l.chars[0].origin;
      return (o[0] - p[0]) * v[0] + (o[1] - p[1]) * v[1];
    });
    // A single-line paragraph has no line spacing of its own: the most common baseline gap in the column is used only when it
    // looks like body line spacing. Above 1.45 em it is most likely the space before the next paragraph (so that a second line
    // does not overlap the next paragraph when the paragraph grows), and 1.2 em is used instead.
    const single = columnMetrics.get(g.lines[0]),
      singleSize = g.lines[0].chars[0].style.size;
    const lineHeight = distances.length
      ? distances.sort((a, b) => a - b)[Math.floor(distances.length / 2)]
      : single.leading > singleSize * 1.45
        ? singleSize * 1.2
        : single.leading;
    const runs = [];
    g.lines.forEach((l, i) => {
      if (i) {
        const prev = runs.at(-1);
        const a = prev?.text.at(-1) || "",
          b = l.chars[0].c;
        const sep =
          // CJK / fullwidth lines join without a space; Arabic presentation
          // forms (U+FB50–FDFF, U+FE70–FEFF) are letters of a spaced script
          /[\u2e80-\ufb4f\ufe00-\ufe6f\uff00-\uffef]/.test(a) && /[\u2e80-\ufb4f\ufe00-\ufe6f\uff00-\uffef]/.test(b)
            ? ""
            : /\s/.test(a) || /\s/.test(b)
              ? ""
              : " ";
        appendRun(runs, sep, prev.style);
      }
      for (const c of l.chars) appendRun(runs, c.c, c.style);
    });
    return {
      id,
      text: runs.map((r) => r.text).join(""),
      runs,
      rect: g.rect,
      x: xmin * u[0] + ymin * v[0],
      y: xmin * u[1] + ymin * v[1],
      width: Math.max(xmax - xmin, first.style.size),
      height: ymax - ymin,
      angle: (g.angle * 180) / Math.PI,
      lineHeight,
      baseline,
      align: paragraphAlign(g, frameLines, frameRect, first.style.size),
      lineCount: g.lines.length,
      flowing:
        g.lines.length > 1 &&
        g.lines
          .slice(0, -1)
          .every((l) => lineWidth(l) >= columnMetrics.get(l).width * 0.85),
      _chars: chars,
    };
  });
  paragraphs.push(...restored.paragraphs, ...complex, ...verticalParagraphs(verticalLines, nativeGlyphs));
  paragraphs.sort((a, b) => a.rect[1] - b.rect[1] || a.rect[0] - b.rect[0]);
  paragraphs.forEach((p, i) => {
    p.id = i;
    if (!p.complexLayout) p.glyphs = paragraphGlyphs(p);
  });
  const images = imageObjects(page);
  const model = {
    width: bounds[2] - bounds[0],
    height: bounds[3] - bounds[1],
    paragraphs: paragraphs.map(({ _chars, _layoutId, _sourceIds, ...p }) => p),
    fonts: includeFonts ? fontFiles(page) : [],
    glyphFontLabels: Object.fromEntries(
      [...new Set(fonts.values())].filter((face) => face.generatedName)
        .map((face) => [face.name, face.objectNumber]),
    ),
    images,
    links: linkObjects(page),
  };
  return { model, paragraphs, fonts };
}
// Both imported glyphs and editor-owned Forms are removed by source identity.
// Geometry is never a deletion selector: independently overlapping text survives.
export function removeParagraphs(page, paragraphs, shifts = null, clipPrograms = null) {
  const knownOwners = textOwners(page);
  const selectedOwners = new Set(
    paragraphs
      .flatMap((p) => p._chars.map((c) => c._owner))
      .filter((id) => knownOwners.has(id)),
  );
  const selectedSource = new Set(
    paragraphs
      .flatMap((p) => p._chars)
      .filter((c) => !knownOwners.has(c._owner) && !c._synthetic && c._glyph)
      .map((c) => c._glyph.sourceId),
  );
  removeSourceText(page, selectedSource, shifts, clipPrograms);
  forgetLayouts(page, paragraphs);
  if (selectedOwners.size) removeOwnedText(page, selectedOwners, () => {});
}
export function render(d, index, scale = 1.5) {
  const p = d.page(index);
  const pix = p.render({ transform: pdf.Affine.stretch(scale, scale), channels: pdf.ColorModel.rgb, alpha: false, annotations: true });
  const bytes = pix.asPNG().slice();
  return bytes;
}
/** RGB bitmap of the whole page (not encoded as PNG: the ready revision published after a write is made into a BMP directly, see publishRevision in worker.mjs). */
export function renderRGB(d, index, scale = 1.5) {
  const p = d.page(index);
  const pix = p.render({ transform: pdf.Affine.stretch(scale, scale), channels: pdf.ColorModel.rgb, alpha: false, annotations: true });
  const out = { samples: pix.samples, width: pix.w, height: pix.h, n: pix.n };
  return out;
}
/** Straight RGBA raster of a region `{ scale, clip, offset }` of page
 * `index` (zoomed editing surfaces render only what is on screen). */
export function renderRegion(d, index, region) {
  return renderPageRegion(d, index, region);
}
export function prepare(d, index, ids, scale = 1.5) {
  const a = analyze(d, index);
  const p = d.page(index);
  removeParagraphs(
    p,
    a.paragraphs.filter((b) => ids.includes(b.id)),
  );
  return { png: render(d, index, scale), model: a.model };
}
/** The font can really draw this character. Subset fonts often keep the code in the cmap but drop the glyph outline
 *  (Calibri or SimSun subsets): glyphForCodePoint returns a glyph id, but it draws nothing (it looks like a missing
 *  character). Whitespace characters have no outline anyway. */
function drawsGlyph(font, ch) {
  const gid = font.glyphForCodePoint(ch);
  if (!(gid > 0)) return false;
  if (/\s/.test(ch) || ignorable(ch) || !font.glyphBox || !font.program) return true;
  try {
    return !!font.glyphBox(gid);
  } catch {
    return true;
  }
}
function fontFor(style, ch, fonts, cache) {
  const original = fonts.get(style.fontId) || fonts.get(style.font);
  if (
    original &&
    // A Type3 font only has the glyphs drawn on the page (resolveGlyphs
    // reuses those); glyphForCodePoint() would return a GID with no glyph.
    !fonts._type3?.has(original.identityKey) &&
    (!original.isBold() || !!style.bold) &&
    (!original.isItalic() || !!style.italic) &&
    drawsGlyph(original, ch)
  )
    return original;
  // "Noto Sans SC" is a bundled font; the whole paragraph is written with it
  if (!original && fontKey(style.font || "") === "notosanssc" && fallbackData) {
    if (!cache.has("fallback")) cache.set("fallback", new pdf.Typeface("Noto Sans SC", fallbackData));
    const sc = cache.get("fallback");
    if (sc.glyphForCodePoint(ch) > 0) return sc;
  }
  let family =
    /courier|mono/i.test(style.font) || style.mono
      ? "Courier"
      : // Exclude sans-serif names such as "Sans Serif" and "Arial" first, so sans-serif paragraphs do not end up in Times
        !/sans|arial|helvet|gothic|grotesk|verdana|tahoma|segoe/i.test(style.font) &&
          (/times|serif|rom|cmr/i.test(style.font) || style.serif)
        ? "Times"
        : "Helvetica";
  if (family === "Times")
    family += style.bold
      ? style.italic
        ? "-BoldItalic"
        : "-Bold"
      : style.italic
        ? "-Italic"
        : "-Roman";
  else
    family += style.bold
      ? style.italic
        ? "-BoldOblique"
        : "-Bold"
      : style.italic
        ? "-Oblique"
        : "";
  if (!cache.has(family)) cache.set(family, new pdf.Typeface(family));
  const f = cache.get(family);
  if (f.glyphForCodePoint(ch) > 0) return f;
  // For characters the standard fonts lack (CJK and others), first look for another font on the page (a fully embedded
  // Arial Unicode, SimSun, ...) with the same weight and style that can really draw them. Only when there is none use the
  // bundled Noto Sans SC (Noto used to be used directly, so CJK text on one page ended up in different fonts)
  const seen = new Set();
  for (const other of fonts.values()) {
    if (!other || typeof other.glyphForCodePoint !== "function" || other === original || seen.has(other)) continue;
    seen.add(other);
    if (fonts._type3?.has(other.identityKey) || unembeddable.has(other) || !other.program || other.substitute) continue;
    if (!!other.isBold() !== !!style.bold || !!other.isItalic() !== !!style.italic) continue;
    if (drawsGlyph(other, ch)) return other;
  }
  if (!cache.has("fallback")) {
    if (!fallbackData) throw new Error("The Unicode fallback font is not loaded");
    cache.set("fallback", new pdf.Typeface("Noto Sans SC", fallbackData));
  }
  const fb = cache.get("fallback");
  if (fb.glyphForCodePoint(ch) > 0) return fb;
  // Bundled Noto Sans and the fonts fetched on demand for this text
  // (engine/glyph-fonts.mjs), in the order they were added.
  for (const extra of glyphFallbacks) if (extra.font.glyphForCodePoint(ch) > 0) return extra.font;
  // Do not silently save tofu. Caller keeps the live edit on failure and can
  // select an imported font covering this codepoint.
  const cp = ch.codePointAt(0) ?? 0;
  throw new Error(
    `No available glyph for "${ch}" (U+${cp.toString(16).toUpperCase().padStart(4, "0")}): neither the bundled fonts nor the online font library have it (the online library needs a network connection). Import a font that contains this character and try again.`,
  );
}
/** Fonts consulted after Noto Sans SC when no other font has a glyph. */
const glyphFallbacks = [];
const glyphCoverage = new Map();
/** Adds a fallback font (bundled Noto Sans, or one fetched for a missing
 * glyph). Returns false when the data is not a usable font. */
export function addFallbackFont(name, data) {
  if (glyphFallbacks.some((f) => f.name === name)) return true;
  let font;
  try {
    font = new pdf.Typeface(name, data);
  } catch {
    return false;
  }
  glyphFallbacks.push({ name, font });
  registerShapeFont(name, data);
  // newly covered characters must be found again
  for (const [cp, ok] of glyphCoverage) if (!ok) glyphCoverage.delete(cp);
  return true;
}
export const fallbackFontNames = () => glyphFallbacks.map((f) => f.name);
/** Characters that draw nothing and need no glyph of their own. */
export const ignorable = (ch) => /^[\p{Default_Ignorable_Code_Point}\p{Cc}]$/u.test(ch);
/**
 * Characters of `text` that no font the engine can always use draws: the
 * standard Helvetica substitute, Noto Sans SC and the fallbacks added so
 * far. (A document's own font may still have them.) Unique, in order.
 */
export function missingGlyphs(text) {
  const out = [];
  if (!text) return out;
  if (!sharedFonts.has("Helvetica")) sharedFonts.set("Helvetica", new pdf.Typeface("Helvetica"));
  if (!sharedFonts.has("fallback") && fallbackData)
    sharedFonts.set("fallback", new pdf.Typeface("Noto Sans SC", fallbackData));
  const base = sharedFonts.get("Helvetica"),
    fb = sharedFonts.get("fallback");
  const seen = new Set();
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80 || seen.has(cp)) continue;
    seen.add(cp);
    let ok = glyphCoverage.get(cp);
    if (ok === undefined) {
      ok =
        /\s/.test(ch) ||
        ignorable(ch) ||
        (cp >= 0xd800 && cp <= 0xdfff) ||
        base.glyphForCodePoint(cp) > 0 ||
        (fb ? fb.glyphForCodePoint(cp) > 0 : false) ||
        glyphFallbacks.some((f) => f.font.glyphForCodePoint(cp) > 0);
      glyphCoverage.set(cp, ok);
    }
    if (!ok) out.push(ch);
  }
  return out;
}
export function importFont(name, data) {
  importedFonts.set(name, new pdf.Typeface(name, data));
  registerShapeFont(name, data);
}
const importedFonts = new Map();
export function writeParagraph(
  d,
  index,
  edit,
  fonts = new Map(),
  resolvedPlan = null,
  clip = null,
) {
  try {
    return writeParagraphOnce(d, index, edit, fonts, resolvedPlan, clip);
  } catch (e) {
    if (!(e instanceof UnembeddableFont)) throw e;
    // Lay the text out again with substitutes for the font(s) without data.
    return writeParagraphOnce(d, index, edit, fonts, null, clip);
  }
}
function writeParagraphOnce(d, index, edit, fonts, resolvedPlan, clip) {
  if (clip) {
    if (resolvedPlan?.complex) throw new Error("Editing clipped text that needs complex shaping is not supported yet");
    clip.glyphs = [];
  }
  if (resolvedPlan?.complex)
    return writeComplexParagraph(d, index, edit, resolvedPlan, {
      encodedFont,
      subsetParagraphForm,
      // Complex layout paragraphs are attached back to the structure tree as well
      appendForm: (dd, page, form) => {
        if (edit._tag && !edit._tagDone) {
          edit._tagDone = true;
          tagTextForm(page, form, edit._tag, (edit.runs || []).map((r) => r.text).join(""));
        }
        appendForm(dd, page, form);
      },
    });
  importedFonts.forEach((f, n) => fonts.set(n, f));
  const page = d.page(index),
    obj = page.getObject();
  const resources = d.newDictionary();
  const fdict = d.newDictionary();
  resources.assign("Font", fdict);
  const refs = new Map();
  const usedFonts = new Map();
  const encodings = new Map();
  const chars = resolvedPlan || resolveGlyphs(edit.runs, fonts);
  if (edit.positions) {
    const visible = chars.filter((ch) => ch.c !== "\n");
    if (edit.positions.length !== visible.length)
      throw new Error("The edit layout data is out of sync with the text; save again");
    edit.positions.forEach((p, i) => {
      if (![p.x, p.y, p.width].every(Number.isFinite) || p.width < 0)
        throw new Error("Invalid glyph positions");
      visible[i].position = p;
    });
  }
  const lines = [];
  let current = [],
    width = 0,
    lastBreak = -1;
  const push = () => {
    lines.push(current);
    current = [];
    width = 0;
    lastBreak = -1;
  };
  for (const ch of chars) {
    if (ch.c === "\n") {
      push();
      continue;
    }
    if (current.length && width + ch.advance > Math.max(1, edit.width)) {
      if (lastBreak >= 0) {
        const tail = current.splice(lastBreak + 1);
        push();
        current = tail;
        width = tail.reduce((s, c) => s + c.advance, 0);
      } else push();
    }
    current.push(ch);
    width += ch.advance;
    if (/\s|[-\u2e80-\uffef]/.test(ch.c)) lastBreak = current.length - 1;
  }
  if (current.length) push();
  const angle = (edit.angle * Math.PI) / 180,
    u = [Math.cos(angle), Math.sin(angle)],
    v = [-u[1], u[0]];
  const inv = pdf.Affine.inverse(page.getTransform());
  let content = "q\n" + inv.map(fmt).join(" ") + " cm\n";
  const nativeId = crypto.randomUUID(),
    glyphRecords = [];
  let underlineContent = "";
  let y = edit.baseline;
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const w = line.reduce((a, c) => a + c.advance, 0);
    let x =
      edit.align === "center"
        ? (edit.width - w) / 2
        : edit.align === "right"
          ? edit.width - w
          : 0;
    const spaces = line.filter((c) => c.c === " ").length;
    const extra =
      edit.align === "justify" && li < lines.length - 1 && spaces
        ? (edit.width - w) / spaces
        : 0;
    for (const ch of line) {
      const { font, gid, style } = ch;
      const px = ch.position?.x ?? x,
        py = ch.position?.y ?? y;
      // The native plan owns both glyph origins and the original PDF matrix.
      // Browser interaction geometry never becomes saved font geometry.
      const tx = edit.x + u[0] * px + v[0] * py,
        ty = edit.y + u[1] * px + v[1] * py;
      glyphRecords.push({
        owner: nativeId,
        font: font.getName(),
        gid,
        origin: [tx, ty],
        style: {
          size: style.size,
          bold: !!style.bold,
          italic: !!style.italic,
          underline: !!style.underline,
        },
        breaks: ch.breaks,
        group: ch.group,
        space: !ch.c.trim(),
      });
      if (gid < 0) {
        x += ch.advance;
        continue;
      }
      const encodedText = ch.unicode || ch.c;
      let key = refs.get(font.identityKey);
      if (key && encodings.get(key).type3) {
        // Type3: the glyph id is the original 1-byte character code.
      } else if (key) {
        const previous = encodings.get(key).glyphs.get(gid);
        const enc = encodings.get(key);
        if (
          // a simple font has 255 one-byte codes
          (enc.simple && !enc.chars.has(encodedText) && enc.chars.size >= 255) ||
          (previous && previous !== encodedText) ||
          (encodings.get(key).chars.get(encodedText)?.gid !== undefined &&
            encodings.get(key).chars.get(encodedText).gid !== gid)
        )
          key = null;
      }
      if (!key) {
        key = "E" + encodings.size;
        refs.set(font.identityKey, key);
        usedFonts.set(key, font.getName());
        encodings.set(key, {
          font,
          chars: new Map(),
          glyphs: new Map(),
          type3: type3Font(d, page, font),
          simple: isBareType1(font),
        });
      }
      const encoding = encodings.get(key);
      encoding.glyphs.set(gid, encodedText);
      if (!encoding.chars.has(encodedText))
        encoding.chars.set(encodedText, { gid, code: encoding.chars.size + 1 });
      const code = encoding.type3 ? gid : encoding.chars.get(encodedText).code,
        codeHex = encoding.type3 || encoding.simple
          ? code.toString(16).padStart(2, "0")
          : code.toString(16).padStart(4, "0");
      const synthBold = style.bold && !font.isBold(),
        shear = style.italic && !font.isItalic() ? 0.2 : 0;
      const t = ch.transform || [1, 0, -shear, 1],
        paint = ch.paint || {
          fill: style.color,
          alpha: 1,
          stroke: synthBold ? style.color : null,
          strokeWidth: style.size * 0.022,
        };
      const matrix = [u[0] * t[0] + v[0] * t[1], u[1] * t[0] + v[1] * t[1], -u[0] * t[2] - v[0] * t[3], -u[1] * t[2] - v[1] * t[3], tx, ty];
      if (clip) clip.glyphs.push({ key, size: style.size, matrix, codeHex, c: ch.c });
      // edit.invisible = OCR text layer (Tr 3: invisible, but searchable, selectable and copyable)
      const mode = edit.invisible ? 3 : paint.stroke ? (paint.fill ? 2 : 1) : 0;
      const stateKey =
        "GS" +
        key +
        "_" +
        Math.round((paint.alpha ?? 1) * 1000) +
        "_" +
        Math.round((paint.strokeAlpha ?? 1) * 1000);
      if (resources.lookup("ExtGState").isAbsent())
        resources.assign("ExtGState", d.newDictionary());
      resources.lookup("ExtGState").assign(stateKey, {
        Type: "ExtGState",
        ca: paint.alpha ?? 1,
        CA: paint.strokeAlpha ?? 1,
      });
      content += `/${stateKey} gs BT /${key} ${fmt(style.size)} Tf ${mode} Tr ${fmt(paint.strokeWidth || style.size * 0.022)} w ${color(
        paint.stroke || style.color,
      )
        .map(fmt)
        .join(" ")} RG ${color(paint.fill || style.color)
        .map(fmt)
        .join(
          " ",
        )} rg ${matrix.map(fmt).join(" ")} Tm <${codeHex}> Tj ET\n`;
      if (style.underline) {
        const yoff = style.size * 0.12,
          h = Math.hypot(t[0], t[1]) || 1,
          ux = (u[0] * t[0] + v[0] * t[1]) / h,
          uy = (u[1] * t[0] + v[1] * t[1]) / h;
        underlineContent += `${color(style.color).map(fmt).join(" ")} RG ${fmt(Math.max(0.5, style.size / 20))} w ${fmt(tx - uy * yoff)} ${fmt(ty + ux * yoff)} m ${fmt(tx + ux * (ch.position?.width ?? ch.advance) - uy * yoff)} ${fmt(ty + uy * (ch.position?.width ?? ch.advance) + ux * yoff)} l S\n`;
      }
      x += ch.advance + (ch.c === " " ? extra : 0);
    }
    y += Math.max(edit.lineHeight, ...line.map((c) => c.style.size * 1.05), 1);
  }
  content += "Q\n";
  let unusable = false;
  for (const [key, { font, chars, type3, simple }] of encodings)
    try {
      fdict.assign(key, type3 || (simple ? simpleType1Font(d, font, chars) : encodedFont(d, font, chars)));
    } catch (e) {
      if (!/no embeddable program/.test(e?.message)) throw e;
      unembeddable.add(font);
      unusable = true;
    }
  if (unusable) throw new UnembeddableFont("no font file");
  // Add a self-contained Form XObject, so existing /Resources and text state
  // cannot be overwritten. Form coordinates use the original PDF user space.
  let form = d.addStream(content, {
    WrivyTextId: d.newString(nativeId),
    Type: "XObject",
    Subtype: "Form",
    BBox: obj.inherited("MediaBox"),
    Resources: resources,
  });
  if (d._working) form = subsetParagraphForm(d, page, form);
  // Reuse the same subset/encoding as normal edits, but write the glyphs
  // inside the original clipping scope rather than appending a painted Form.
  let tagged = false;
  if (clip) clip.fonts = form.lookup("Resources", "Font");
  else {
    // In documents with a structure tree, new text is attached to the original structure element (a new paragraph gets a P;
    // text that was an Artifact stays an Artifact)
    tagged = edit._tag
      ? tagTextForm(page, form, edit._tag, chars.map((c) => (c.c === "\n" ? " " : c.c)).join(""))
      : false;
    appendForm(d, page, form);
    if (underlineContent)
      appendForm(
        d,
        page,
        d.addStream(
          "q\n" + inv.map(fmt).join(" ") + " cm\n" + underlineContent + "Q\n",
          {
            Type: "XObject",
            Subtype: "Form",
            BBox: obj.inherited("MediaBox"),
            WrivyUnderlineId: d.newString(nativeId),
          },
        ),
      );
    rememberLayout(page, edit, glyphRecords, nativeId);
  }
  const boundsPage = d.page(index),
    bounds = boundsPage.getBounds();
  return {
    nativeId,
    ...(tagged ? { tagged: true } : {}),
    lineCount: edit.positions
      ? new Set(edit.positions.map((p) => Math.round(p.y * 10))).size
      : lines.length,
    height: edit.positions ? Math.max(0, ...edit.positions.map((p) => p.y)) : y,
    fonts: [...usedFonts.values()],
    overflow: edit.positions
      ? chars
          .filter((c) => !c.hardBreak && c.position)
          .some((c) => {
            const q = c.position;
            return [
              [q.x, q.y - c.style.size],
              [q.x + q.width, q.y - c.style.size],
              [q.x + q.width, q.y + c.style.size * 0.3],
              [q.x, q.y + c.style.size * 0.3],
            ].some(([x, y]) => {
              const px = edit.x + u[0] * x + v[0] * y,
                py = edit.y + u[1] * x + v[1] * y;
              return (
                px < bounds[0] ||
                py < bounds[1] ||
                px > bounds[2] ||
                py > bounds[3]
              );
            });
          })
      : edit.y + y > bounds[3],
  };
}

// Only the newly authored Form needs new font subsets. Traversing/subsetting
// every untouched page on each keystroke commit is unnecessary; skipping all
// subsets instead is worse (a single CJK glyph would embed megabytes).
/** Takes out the fonts in Form resources that reuse a CIDFont of the original document (so they are not subset in the
 * temporary document) and returns a function that puts them back. */
function holdReusedFonts(d, form) {
  const reused = d._reusedFonts;
  const fonts = form.lookup("Resources", "Font");
  if (!reused?.size || !fonts.holdsDictionary()) return (f) => f;
  const held = [];
  fonts.eachEntry((v, k) => {
    if (v.isReference() && reused.has(v.objectNumber())) held.push([k, v]);
  });
  for (const [k] of held) fonts.removeEntry(k);
  return (out) => {
    const res = out.lookup("Resources");
    let f = res.lookup("Font");
    if (!f.holdsDictionary()) {
      res.assign("Font", d.newDictionary());
      f = res.lookup("Font");
    }
    for (const [k, v] of held) {
      f.assign(k, v);
      fonts.assign(k, v);
    }
    return out;
  };
}
function subsetParagraphForm(d, page, form) {
  const restore = holdReusedFonts(d, form);
  const temp = new pdf.PdfFile();
  let canonical;
  try {
    const imported = temp.importValue({ value: form });
    temp.insertPage(
      -1,
      temp.addPage(
        page.getObject().inherited("MediaBox").toNative(),
        0,
        { XObject: { Edited: imported } },
        "q /Edited Do Q",
      ),
    );
    temp.subsetEmbeddedFonts();
    const buffer = temp.serialize({ cleanup: "prune", deflateStreams: true });
    canonical = open(buffer.asUint8Array().slice());
    return restore(
      d.importValue({ value: canonical.pageRef(0).lookup("Resources", "XObject", "Edited") }),
    );
  } catch (e) {
    restore(form);
    throw e;
  } finally {
    canonical?.close();
    temp.close();
  }
}

// Type3 fonts (e.g. Chrome/Skia "print to PDF" headings) draw glyphs with
// content-stream procedures and have no font file, so they cannot be embedded
// again. Reuse the original font dictionary instead: a Type3 glyph id is the
// 1-byte character code, so the kept
// glyphs render exactly as before. Characters the font lacks were already
// given a substitute font by resolveGlyphs.
function type3Font(d, page, font) {
  const { displayName: name, subtype, objectNumber } = font.description();
  if (font.generatedName && subtype === "Type3" && objectNumber) {
    const ref = d.newIndirect(objectNumber);
    if (ref.lookup("Subtype").nameValue() === "Type3") return ref;
  }
  // Named Type3 fonts report their /Name: look them up in the page's (and
  // nested forms') font resources.
  const seen = new Set();
  const scan = (res, depth) => {
    if (!res?.holdsDictionary() || depth > 8) return null;
    let found = null;
    res.lookup("Font").eachEntry((f) => {
      if (
        !found &&
        f.lookup("Subtype").nameValue() === "Type3" &&
        f.lookup("Name").nameValue() === name
      )
        found = f;
    });
    if (found) return found;
    res.lookup("XObject").eachEntry((x) => {
      if (found || !x.isReference() || seen.has(x.objectNumber())) return;
      seen.add(x.objectNumber());
      if (x.lookup("Subtype").nameValue() === "Form")
        found = scan(x.lookup("Resources"), depth + 1);
    });
    return found;
  };
  return scan(page.getObject().inherited("Resources"), 0);
}
/** Fonts that could neither be embedded again nor reused; the paragraph is
 * laid out once more with a substitute for them. */
const unembeddable = new WeakSet();
class UnembeddableFont extends Error {}
// Explicit character codes + Encoding/ToUnicode maps preserve the exact input
// Unicode, including CJK compatibility aliases sharing the same glyph ID.
/** A Type0 font embedded in the original document reuses its CIDFont directly (the same font file and W); only a new
 * encoding CMap and ToUnicode are written. On save the old and new text share one subset instead of embedding a whole
 * CJK font a second time. Glyph id -> CID follows this CIDFont's own rules; every character is checked back with
 * pdf.cidToGid, and if one does not match, the font is not reused (a new font is embedded as before). */
function reusableCIDFont(d, font, chars) {
  const pdf = font?.pdf;
  if (!pdf || pdf.simple || !pdf.descendant || !font.embedded || font.substitute || font.t3 || !font.program) return null;
  const top = pdf.dict,
    desc = pdf.descendant;
  if (top.lookup("Subtype").nameValue() !== "Type0" || pdf.wmode) return null;
  const num = desc.isReference() ? desc.objectNumber() : desc._num;
  if (!num) return null;
  const ref = d.newIndirect(num),
    target = ref.dereference();
  if (!target.holdsDictionary()) return null;
  if (desc._doc !== d) {
    // Another open of the same file (the worker reuses a draft's analysis): the same font only when both the object number and the content match
    const file = (x) => {
      const fd = x.lookup("FontDescriptor");
      for (const k of ["FontFile2", "FontFile3", "FontFile"]) if (!fd.lookup(k).isAbsent()) return k + ":" + fd.lookup(k).lookup("Length").numberValue();
      return "";
    };
    if (
      target.lookup("Subtype").nameValue() !== desc.lookup("Subtype").nameValue() ||
      target.lookup("BaseFont").nameValue() !== desc.lookup("BaseFont").nameValue() ||
      !file(desc) ||
      file(target) !== file(desc)
    )
      return null;
  }
  const sub = desc.lookup("Subtype").nameValue();
  let cidOf;
  if (sub === "CIDFontType2") {
    const map = desc.lookup("CIDToGIDMap");
    if (!(map.isAbsent() || map.nameValue() === "Identity")) return null;
    cidOf = (g) => g;
  } else if (sub === "CIDFontType0") {
    const cff = font.program.cff;
    cidOf = cff?.isCID ? (g) => cff.cidOfGid(g) : (g) => g;
  } else return null;
  for (const [, { gid }] of chars) {
    const cid = cidOf(gid);
    if (!(cid >= 0 && cid < 65536) || pdf.cidToGid(cid) !== gid) return null;
  }
  const info = desc.lookup("CIDSystemInfo");
  return {
    ref,
    cidOf,
    baseFont: top.lookup("BaseFont").nameValue() || desc.lookup("BaseFont").nameValue() || "Font",
    registry: info.lookup("Registry").stringValue() || "Adobe",
    ordering: info.lookup("Ordering").stringValue() || "Identity",
    supplement: info.lookup("Supplement").numberValue() || 0,
  };
}
function encodedFont(d, font, chars) {
  const reuse = reusableCIDFont(d, font, chars),
    dict = d.newDictionary();
  if (reuse) {
    const list = d.newArray();
    list.appendItem(reuse.ref);
    dict.assign("Type", d.newName("Font"));
    dict.assign("Subtype", d.newName("Type0"));
    dict.assign("BaseFont", d.newName(reuse.baseFont));
    dict.assign("DescendantFonts", list);
  } else d.embedFont(font).eachEntry((v, k) => dict.assign(k, v));
  const registry = reuse?.registry || "Adobe",
    ordering = reuse?.ordering || "Identity",
    supplement = reuse?.supplement || 0;
  const h = (n) => n.toString(16).padStart(4, "0");
  let enc =
    `/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n/CIDSystemInfo << /Registry (${registry}) /Ordering (${ordering}) /Supplement ${supplement} >> def\n/CMapName /NativeEncoding def /CMapType 1 def /WMode 0 def\n1 begincodespacerange <0000> <FFFF> endcodespacerange\n`;
  let uni =
    "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /NativeUnicode def /CMapType 2 def\n1 begincodespacerange <0000> <FFFF> endcodespacerange\n";
  const entries = [...chars];
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    enc += `${chunk.length} begincidchar\n`;
    uni += `${chunk.length} beginbfchar\n`;
    for (const [ch, { gid, code, unicode = ch }] of chunk) {
      // The Identity encoding writes CIDs; in a CID-keyed CFF the CID is not the glyph id (it is mapped through the charset)
      enc += `<${h(code)}> ${reuse ? reuse.cidOf(gid) : pdf.cidOfGlyph(font, gid)}\n`;
      const utf16 = unicode
        .split("")
        .map((c) => h(c.charCodeAt(0)))
        .join("");
      uni += `<${h(code)}> <${utf16}>\n`;
    }
    enc += "endcidchar\n";
    uni += "endbfchar\n";
  }
  const end = "endcmap CMapName currentdict /CMap defineresource pop end end";
  dict.assign(
    "Encoding",
    d.addStream(enc + end, {
      Type: "CMap",
      CMapName: "NativeEncoding",
      CIDSystemInfo: {
        Registry: d.newString(registry),
        Ordering: d.newString(ordering),
        Supplement: supplement,
      },
    }),
  );
  dict.assign("ToUnicode", d.addStream(uni + end, {}));
  const ref = d.addObject(dict);
  // Fonts that reuse the original CIDFont: skipped when the new Form is subset on its own (otherwise the font would be
  // copied), and share one subset with the original text on a full save
  if (reuse) (d._reusedFonts ??= new Set()).add(ref.objectNumber());
  return ref;
}

// A bare Type 1 program (FontFile) has no CID-keyed form: written as a
// CIDFontType0 the meaning of a CID depends on each viewer's glyph order
// (FreeType moves /.notdef to glyph 0, PDF.js does not), so text renders as
// shifted letters. Write such fonts as a simple Type1 font that
// selects glyphs by name through /Differences instead: every viewer agrees.
const isBareType1 = (font) =>
  !font?.t3 && font?.program && !font.program.sfnt && !font.program.cff && font.program.kind === "Type1";
function simpleType1Font(d, font, chars) {
  const base = d.embedFont(font),
    descriptor = base.lookup("DescendantFonts").lookup(0).lookup("FontDescriptor");
  const h = (n) => n.toString(16).padStart(2, "0");
  const entries = [...chars].sort((a, b) => a[1].code - b[1].code);
  const differences = [1],
    widths = [];
  let uni =
    "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /NativeUnicode def /CMapType 2 def\n1 begincodespacerange <00> <FF> endcodespacerange\n";
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    uni += `${chunk.length} beginbfchar\n`;
    for (const [ch, { gid, code, unicode = ch }] of chunk) {
      differences.push(font.program.glyphName(gid) || ".notdef");
      widths.push(Math.trunc(font.glyphAdvance(gid) * 1000));
      const utf16 = unicode
        .split("")
        .map((c) => c.charCodeAt(0).toString(16).padStart(4, "0"))
        .join("");
      uni += `<${h(code)}> <${utf16}>\n`;
    }
    uni += "endbfchar\n";
  }
  uni += "endcmap CMapName currentdict /CMap defineresource pop end end";
  const dict = d.newDictionary();
  dict.assign("Type", d.newName("Font"));
  dict.assign("Subtype", d.newName("Type1"));
  dict.assign("BaseFont", base.lookup("DescendantFonts").lookup(0).lookup("BaseFont"));
  dict.assign("FirstChar", 1);
  dict.assign("LastChar", entries.length);
  const w = d.newArray();
  widths.forEach((v) => w.appendItem(v));
  dict.assign("Widths", w);
  const enc = d.newDictionary(),
    diff = d.newArray();
  enc.assign("Type", d.newName("Encoding"));
  differences.forEach((v, i) => diff.appendItem(i ? d.newName(v) : v));
  enc.assign("Differences", diff);
  dict.assign("Encoding", enc);
  dict.assign("FontDescriptor", descriptor);
  dict.assign("ToUnicode", d.addStream(uni, {}));
  return d.addObject(dict);
}

function appendForm(d, page, form) {
  const obj = page.getObject(),
    oldres = obj.inherited("Resources"),
    res = d.newDictionary();
  oldres.eachEntry((v, k) => res.assign(k, v));
  const xs = d.newDictionary();
  oldres.lookup("XObject").eachEntry((v, k) => xs.assign(k, v));
  let key = "NativeEdit";
  let i = 0;
  while (!xs.lookup(key).isAbsent()) key = "NativeEdit" + ++i;
  xs.assign(key, form);
  res.assign("XObject", xs);
  obj.assign("Resources", res);
  const old = obj.lookup("Contents"),
    arr = d.newArray();
  arr.appendItem(d.addStream("q\n", {}));
  if (old.holdsList()) old.eachEntry((v) => arr.appendItem(v));
  else if (!old.isAbsent()) arr.appendItem(old);
  arr.appendItem(d.addStream(`\nQ\nq /${key} Do Q\n`, {}));
  obj.assign("Contents", arr);
}
const hasClip = (p) => p._chars.some((c) => c._glyph?.clip);
function encodeClip(d, index, a, original, edit, plan, programs) {
  const glyphs = original._chars.filter((c) => !c._synthetic && c._glyph).map((c) => c._glyph);
  if (!glyphs.every((g) => g.clip)) throw new Error("Edit clipped text and unclipped text separately");
  const program = {};
  const positions = plan?.filter((g) => !g.hardBreak).map(({ x, y, width }) => ({ x, y, width }));
  const layout = writeParagraph(d, index, positions ? { ...edit, positions } : edit, a.fonts, plan, program);
  for (const g of glyphs) programs.set(g.sourceId, program);
  return layout;
}
export function edit(d, payload, analysis) {
  if (
    !Number.isFinite(payload.width) ||
    payload.width < 1 ||
    (payload.frameHeight !== undefined &&
      (!Number.isFinite(payload.frameHeight) || payload.frameHeight < 1))
  )
    throw new Error("Invalid text box size");
  const { page: index, ids } = payload;
  const a = analysis || analyze(d, index, false);
  const selected = a.paragraphs.filter((b) => ids.includes(b.id));
  const original = selected.length === 1 ? selected[0] : null;
  if (original?.complexLayout)
    payload = {
      ...Object.fromEntries(
        [
          "complexLayout",
          "direction",
          "writingMode",
          "textOrientation",
          "language",
        ].map((k) => [k, original[k]]),
      ),
      ...payload,
    };
  const unchanged =
    original &&
    JSON.stringify(original.runs) === JSON.stringify(payload.runs) &&
    [
      "x",
      "y",
      "width",
      "angle",
      "lineHeight",
      "baseline",
      "align",
      "frameHeight",
    ].every((k) => payload[k] === original[k]);
  if (payload.order && (payload.orderOnly || unchanged)) {
    const page = d.page(index);
    reorderText(page, selected, payload.order);
    reconcileStructure(d);
    return { bytes: save(d), layout: { overflow: false, structureOnly: true } };
  }
  const plan = payload.nativeLayout ? makeProjection(a, payload) : null;
  if (selected.some(hasClip)) {
    if (!original) throw new Error("Edit each clipped paragraph separately");
    const clips = new Map();
    const layout = encodeClip(d, index, a, original, payload, plan, clips);
    const page = d.page(index);
    removeParagraphs(page, selected, null, clips);
    return { bytes: save(d), layout };
  }
  const p = d.page(index);
  const ordered =
    payload.order ||
    p.getObject().lookup("WrivyObjectOrder").boolValue() ||
    !d.getTrailer().lookup("Root", "StructTreeRoot").isAbsent();
  const preceding = ordered
    ? captureTextOrder(
        p,
        a.paragraphs.filter((b) => ids.includes(b.id)),
      )
    : null;
  const group = originalGroup(a, payload);
  if (
    ids.length > 1 &&
    plan &&
    !payload.order &&
    unchangedGroup(group, payload, plan)
  ) {
    combineLayouts(
      p,
      a.paragraphs.filter((b) => ids.includes(b.id)),
      { ...group, frameHeight: payload.frameHeight },
      originalRecords(group),
    );
    return {
      bytes: save(d),
      layout: {
        lineCount: group.lineCount,
        height: group.height,
        fonts: [...new Set(group.runs.map((r) => r.style.font))],
        overflow: false,
        structureOnly: true,
      },
    };
  }
  // The paragraph grew taller, so the text blocks below it in the same column are pushed down (not for forms, tables,
  // writes with autoFit:false, or pages with a structure tree or object order)
  let pushes = plan && original ? planFollowing(p, a, original, plan, payload) : [];
  // Pages with a structure tree or object order: each pushed paragraph records its drawing order and is put back in place
  // after the rewrite (with too many, nothing is pushed, since splitting the page is slow)
  let pushOrders = null;
  if (preceding && pushes.length) {
    const reason = pushes.length > 12 ? "ordered-many" : null;
    if (!reason)
      try {
        pushOrders = pushes.map((m) => captureTextOrder(p, [m.q]));
      } catch {
        pushOrders = null;
      }
    if (!pushOrders) {
      pushes = [];
      pushes.reason = reason || "ordered";
    }
  }
  // Documents with a structure tree: before deleting text, record which structure element the new text belongs to
  // (one for the edited paragraph and one for each pushed paragraph)
  const tagged = !d.getTrailer().lookup("Root", "StructTreeRoot").isAbsent();
  const mainTag = tagged
    ? textTagTarget(p, preceding?.tagSources || [], preceding?.unitRefs || [], selected.map((b) => b.text).join(" "))
    : null;
  const pushTags = tagged && pushOrders ? pushes.map((m, i) => textTagTarget(p, pushOrders[i].tagSources || [], pushOrders[i].unitRefs || [], m.q.text)) : [];
  // Cannot push (form, table, no room below, ...): tighten this paragraph's line spacing so it overlaps the text below as little as possible
  if (!pushes.length && ["form", "table", "no-room", "blocked", "ordered", "ordered-many"].includes(pushes.reason) && compressPlan(a, original, plan, payload))
    pushes.reason += "+tight";
  // A pushed paragraph that is original text is moved in place (Ts) instead of being deleted and rewritten as a NativeEdit:
  // the original content stream, fonts, tags and drawing order stay as they are.
  // When that is not possible (a Form written by the engine, one text operator spanning two paragraphs, ...), it is deleted
  // and rewritten as before.
  const selectedParas = a.paragraphs.filter((b) => ids.includes(b.id));
  let shiftedInPlace = false;
  let shifts = pushes.length ? sourceShifts(p, pushes) : null;
  // When pushed paragraphs are moved in place they stay in the original content stream. If the new Form of the edited
  // paragraph were appended at the end of the stream, tools that read text in content-stream order (other readers,
  // select-all and copy, screen readers) would read it last, after the final line of the previous paragraph.
  // Pages without object order or a structure tree also record the edited paragraph's original drawing position and put it
  // back after the write (if the page-split check fails, fall back to deleting and rewriting).
  let inPlaceOrder = null;
  if (shifts && !preceding)
    try {
      inPlaceOrder = captureTextOrder(p, selectedParas);
      shifts = sourceShifts(p, pushes);
    } catch {
      inPlaceOrder = null;
      shifts = null;
    }
  if (shifts)
    try {
      removeParagraphs(p, selectedParas, shifts);
      shiftedInPlace = true;
    } catch (e) {
      if (!(e instanceof ShiftUnsupported)) throw e;
    }
  if (!shiftedInPlace && pushes.some((m) => m.inPlaceOnly)) {
    // Vertical paragraphs can only be moved in place: if that is not possible, do not push (no delete and rewrite)
    pushes = [];
    pushes.reason = "vertical-rewrite";
  }
  if (!shiftedInPlace) removeParagraphs(p, [...selectedParas, ...pushes.map((m) => m.q)]);
  // Replacing a recognised (OCR) line of a scan: retire its pixels first so
  // the new text is painted on top of a clean patch.
  if (payload.cover) paintCover(d, index, payload.cover);
  if (plan?.shapedAlign) payload = { ...payload, align: plan.shapedAlign };
  const actual = plan
    ? {
        ...payload,
        flowing: group?.flowing,
        segments: (plan.segments || group?.segments)?.map((s) => ({
          ...s,
          lineHeight: payload.groupLineHeight ?? s.lineHeight,
          align: payload.groupAlign ?? s.align,
        })),
        positions: plan
          .filter((g) => !g.hardBreak)
          .map((g) => ({ x: g.x, y: g.y, width: g.width })),
      }
    : payload;
  const layout = writeParagraph(d, index, mainTag ? { ...actual, _tag: mainTag } : actual, a.fonts, plan);
  // The new Form carries its own tags: when it is put back in its original drawing order it is not wrapped in the old MCID again
  if (layout.tagged && preceding) preceding.tagSources = [];
  if (pushes.length && !shiftedInPlace) {
    pushes.forEach((m, i) => {
      const r = writeParagraph(d, index, { ...m.actual, x: m.actual.x + m.tx, y: m.actual.y + m.ty, ...(pushTags[i] ? { _tag: pushTags[i] } : {}) }, a.fonts, m.plan);
      m.owner = r.nativeId;
      if (r.tagged && pushOrders?.[i]) pushOrders[i].tagSources = [];
    });
    // dx / dy = movement on the page (on a rotated page, pushing a paragraph "down" moves it left or right on the page)
    layout.pushed = pushes.map((m) => ({ id: m.q.id, dx: m.tx, dy: m.ty }));
  } else if (pushes.length) {
    layout.pushed = pushes.map((m) => ({ id: m.q.id, dx: m.tx, dy: m.ty }));
    layout.pushedInPlace = true;
  } else if (pushes.reason) layout.pushReason = pushes.reason;
  if (plan && original) followLinks(d, index, a, original, plan, payload, pushes);
  if (!preceding && shiftedInPlace && inPlaceOrder) {
    const page = d.page(index);
    restoreTextOrder(page, inPlaceOrder, layout.nativeId);
  }
  if (preceding) {
    const page = d.page(index);
    // Put the pushed paragraphs back first (from last to first: each position counts "the units that were before it and are
    // still there", so inserting later ones first does not shift earlier indexes), and the edited paragraph last
    if (!shiftedInPlace) for (let i = pushes.length - 1; i >= 0; i--) restoreTextOrder(page, pushOrders[i], pushes[i].owner);
    restoreTextOrder(page, preceding, layout.nativeId, payload.order);
  }
  reconcileStructure(d);
  if (tagged) pruneEmptied(d, [mainTag, ...(shiftedInPlace ? [] : pushTags)]);
  delete layout.tagged;
  delete layout.form;
  return { bytes: save(d), layout };
}
/** Plans and prepares the paragraphs to push down: each block is laid out again from its original glyphs (the text has not
 * changed, so the positions should match the original). Blocks whose positions do not match or that would need a
 * substitute font are left in place (as obstacles), so pushed paragraphs are only moved as a whole. */
/** Bounding boxes of the lines and filled areas on the page (rules, table lines, frames); text pushed down must not cross them.
 *  Backgrounds and frames covering more than half the page, and white fills, do not count. */
function vectorRects(page, a) {
  const out = [],
    W = a.model.width,
    Hh = a.model.height;
  const add = (path, stroke, ctm, color) => {
    try {
      const b = path.getBounds(stroke, ctm);
      if (!b || !b.every(Number.isFinite)) return;
      const w = b[2] - b[0],
        h = b[3] - b[1];
      if (w * h > W * Hh * 0.5 || (w > W * 0.9 && h > Hh * 0.5)) return;
      if (!stroke && color && color.length && color.every((c) => c >= 0.98) && color.length !== 4) return;
      out.push(b);
    } catch {
      /* Ignore paths whose bounding box cannot be computed */
    }
  };
  try {
    runPage(
      page,
      new pdf.CanvasSink({
        paintShape: ({ path, transform: ctm, components: color }) => add(path, null, ctm, color),
        outlineShape: ({ path, pen: stroke, transform: ctm }) => add(path, stroke, ctm),
      }),
    );
  } catch {
    /* If this cannot run, treat the page as having no lines */
  }
  return out;
}
const STD14 = /^(Helvetica|Times-|Times$|Courier|Symbol$|ZapfDingbats$)/;
function planFollowing(page, a, original, plan, payload) {
  let fixedLayout = false;
  page.getObject().lookup("Annots").eachEntry((x) => {
    if (x.lookup("Subtype").nameValue() === "Widget") fixedLayout = true;
  });
  const prepared = new Map();
  let owned = null;
  const movable = (q) => {
    if (prepared.has(q)) return !!prepared.get(q);
    let ok = null;
    try {
      // The paragraph box contains glyphs that belong to no paragraph (the second pass of Word's fake bold, glyphs removed as
      // duplicates by structured text): deleting the original text only removes the matched copy, and moving it would leave a
      // shadow behind, so such blocks are left in place
      owned ||= new Set(a.paragraphs.flatMap((x) => x._chars.map((c) => c._glyph).filter(Boolean)));
      const r = q.rect;
      const ghost = (a.fonts._glyphs?.drawn || []).some(
        (g) => !owned.has(g) && g.matrix && g.matrix[4] >= r[0] - 0.5 && g.matrix[4] <= r[2] + 0.5 && g.matrix[5] >= r[1] - 0.5 && g.matrix[5] <= r[3] + 0.5,
      );
      if (ghost) throw new Error("ghost");
      const { _chars, _layoutId, _sourceIds, ...model } = q;
      // Vertical (vertical-rl) projection goes through shaping (HarfBuzz and bundled fonts); deleting and rewriting would put
      // the unchanged characters into another font, so it can only be moved in place (original text and fonts untouched). When
      // moving in place is not possible, edit() does not push
      if (q.writingMode === "vertical-rl" && !q.angle) {
        if (!_layoutId && q._chars.every((c) => c._synthetic || c._glyph)) ok = { inPlaceOnly: true };
        throw new Error("vertical");
      }
      const qp = { ...model, page: payload.page, ids: [q.id], nativeLayout: true, runs: q.runs };
      const qplan = makeProjection(a, qp);
      const src = q.glyphs || [];
      const same =
        !qplan.complex &&
        qplan.length === src.length &&
        qplan.every((g, i) => {
          const o = src[i];
          if (g.hardBreak || !(g.c || "").trim()) return true;
          if (!Number.isFinite(g.x) || Math.abs(g.x - o.x) > 0.05 || Math.abs(g.y - o.y) > 0.05) return false;
          const req = a.fonts.get(g.style.fontId) || a.fonts.get(g.style.font);
          if (!g.font || !req || req.identityKey !== g.font.identityKey) return false;
          // Embedded fonts are reused as they are; of the fonts that are not embedded, only those whose substitute is a standard 14
          // font are allowed (Times New Roman -> Times; edits are written with the same substitute anyway, so the widths match).
          // A different substitute (an unembedded CJK font -> Noto) would change how the unchanged text looks, so such paragraphs are not pushed
          return a.fonts._type3?.has(g.font.identityKey) || (g.font.program && (!g.font.substitute || STD14.test(g.font.substitute)) && !unembeddable.has(g.font));
        });
      if (same)
        ok = {
          plan: qplan,
          actual: {
            ...qp,
            flowing: q.flowing,
            segments: qplan.segments || q.segments,
            positions: qplan.filter((g) => !g.hardBreak).map((g) => ({ x: g.x, y: g.y, width: g.width })),
          },
        };
    } catch (e) {
      if (e?.message !== "vertical") ok = null;
    }
    prepared.set(q, ok);
    return !!ok;
  };
  let vectors = null;
  const lines = () => (vectors ||= vectorRects(page, a));
  const { moves, reason } = planPush(a, original, plan, payload, { fixedLayout, movable, vectors: lines });
  const out = moves.map((m) => ({ ...m, ...prepared.get(m.q) }));
  out.reason = reason;
  return out;
}
/** All pushed paragraphs are original text (not a Form written by the engine, no synthesized glyphs) -> sourceId -> [dx, dy]; otherwise null. */
function sourceShifts(page, pushes) {
  // With push-tight each paragraph moves by a different amount, which narrows the gap between neighbouring pushed paragraphs.
  // When they are deleted and rewritten, each paragraph is its own Form and they stay separate when the file is reopened;
  // a Ts move in place has no Form boundary, analyze only looks at geometry, and two paragraphs with a narrowed gap merge
  // into one (for example an author name and the affiliation line below it). In that case do not move in place; fall back
  // to deleting and rewriting.
  if (compressesGaps(pushes)) return null;
  const owners = textOwners(page),
    out = new Map();
  for (const m of pushes) {
    if (m.q._layoutId) return null;
    for (const c of m.q._chars) {
      if (c._synthetic) continue;
      if (!c._glyph || owners.has(c._owner)) return null;
      out.set(c._glyph.sourceId, [m.tx, m.ty]);
    }
  }
  return out.size ? out : null;
}
/** Whether the gap between two vertically neighbouring pushed paragraphs (overlapping across the push direction) would shrink */
function compressesGaps(pushes) {
  const axis = (m) => Math.hypot(m.tx, m.ty) > 1e-6;
  const v = pushes.find(axis);
  if (!v) return false;
  const len = Math.hypot(v.tx, v.ty),
    ux = v.tx / len,
    uy = v.ty / len;
  // Extent of the paragraph box along the push direction (along) and across it (across)
  const span = (r, ax, ay) => {
    const xs = [r[0] * ax + r[1] * ay, r[2] * ax + r[1] * ay, r[0] * ax + r[3] * ay, r[2] * ax + r[3] * ay];
    return [Math.min(...xs), Math.max(...xs)];
  };
  const boxes = pushes.map((m) => ({ m, along: span(m.q.rect, ux, uy), across: span(m.q.rect, -uy, ux), d: m.tx * ux + m.ty * uy }));
  for (const a of boxes)
    for (const b of boxes) {
      if (a === b || b.along[0] < a.along[1] - 0.5) continue; // b is below a
      if (Math.min(a.across[1], b.across[1]) - Math.max(a.across[0], b.across[0]) <= 1) continue;
      if (b.d < a.d - 0.3) return true;
    }
  return false;
}
/** Link areas follow the text: links over text in the edited paragraph move with the new layout; links on pushed paragraphs move with them. */
function followLinks(d, index, a, original, plan, payload, pushes) {
  const links = a.model.links || [];
  if (!links.length) return;
  const inside = (l, r) => {
    const cx = (l.rect[0] + l.rect[2]) / 2,
      cy = (l.rect[1] + l.rect[3]) / 2;
    return cx >= r[0] - 1 && cx <= r[2] + 1 && cy >= r[1] - 1 && cy <= r[3] + 1;
  };
  const oldText = original.text,
    newText = payload.runs.map((r) => r.text).join("");
  for (const l of links) {
    let rect = null;
    const m = pushes.find((m) => inside(l, m.q.rect));
    if (m) rect = [l.rect[0] + m.tx, l.rect[1] + m.ty, l.rect[2] + m.tx, l.rect[3] + m.ty];
    else if (inside(l, original.rect) && !original.complexLayout && Math.abs(original.angle || 0) < 0.5 && !payload.angle)
      rect = mapLinkRect(l, original, plan, payload, oldText, newText);
    if (!rect || rect.every((n, i) => Math.abs(n - l.rect[i]) < 0.05) || rect[2] - rect[0] < 1 || rect[3] - rect[1] < 1) continue;
    try {
      changeLink(d, index, { type: "update", id: l.id, rect });
    } catch {
      /* The link has changed: do not move it */
    }
  }
}
/** Replaces every match, or with `only = { page, index }` just the index-th
 * match (0-based, reading order) on that page (one-by-one replacement). */
export function replaceAll(d, search, replacement, matchCase = false, only = null) {
  if (!search) throw new Error("The search text is empty");
  let count = 0;
  for (let i = only ? only.page : 0; i < (only ? only.page + 1 : d.pageCount()); i++) {
    let seen = 0;
    const a = analyze(d, i, false);
    const changed = [];
    for (const p of a.paragraphs) {
      // Match in the runs' own text (UTF-16 offsets line up with the units
      // below). Case-insensitive matching uses a Unicode regex instead of
      // lower-casing the text: lower-casing can change the length (İ → i̇)
      // and would shift every later match onto the wrong characters.
      const source = p.runs.map((r) => r.text).join("");
      const pattern = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), matchCase ? "gu" : "giu");
      let matches = [];
      for (const m of source.matchAll(pattern)) if (m[0].length) matches.push([m.index, m[0].length]);
      if (only) {
        const k = only.index - seen;
        seen += matches.length;
        matches = k >= 0 && k < matches.length ? [matches[k]] : [];
      }
      if (!matches.length) continue;
      const units = p.runs.flatMap((r) =>
        r.text.split("").map((c) => ({ c, style: r.style, group: r.group })),
      );
      for (const [n, length] of matches.reverse())
        units.splice(
          n,
          length,
          ...replacement.split("").map((c) => ({
            c,
            style: units[n]?.style || p.runs[0].style,
            group: units[n]?.group,
          })),
        );
      const runs = [];
      for (const c of units) appendRun(runs, c.c, c.style, c.group);
      changed.push({ ...p, runs });
      count += matches.length;
    }
    // Same path as replaceTextMatches (documents with a structure tree are attached back to the original structure element)
    if (changed.length) rewriteParagraphs(d, i, a, changed);
  }
  return { bytes: save(d), count };
}
/* ------------------------------------------------------------------ */
/* Conditional replace, write after verification, new text box: built on replaceAll / edit. */
/* ------------------------------------------------------------------ */
const escapeLiteral = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Search mode: literal; whole word = the characters before and after are not letters, digits or underscores (Unicode). */
function literalPattern(search, matchCase, wholeWord) {
  const body = escapeLiteral(search);
  return new RegExp(
    wholeWord ? `(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])` : body,
    matchCase ? "gu" : "giu",
  );
}
/** Rewrite one paragraph's runs with the given [offset, length] matches
 * replaced (same unit-splice as replaceAll, so styles stay per character). */
function spliceRuns(p, matches, replacement) {
  const units = p.runs.flatMap((r) =>
    r.text.split("").map((c) => ({ c, style: r.style, group: r.group })),
  );
  for (const [n, length] of [...matches].reverse())
    units.splice(
      n,
      length,
      ...replacement.split("").map((c) => ({
        c,
        style: units[n]?.style || p.runs[0].style,
        group: units[n]?.group,
      })),
    );
  const runs = [];
  for (const c of units) appendRun(runs, c.c, c.style, c.group);
  return runs;
}
/** Write changed paragraphs of one page (same steps as replaceAll). */
function rewriteParagraphs(d, index, a, changed) {
  const plans = new Map(
    changed.map((p) => [p.id, makeProjection(a, { ...p, ids: [p.id] })]),
  );
  const clips = new Map(), regular = [];
  for (const p of changed) {
    if (hasClip(p)) encodeClip(d, index, a, p, p, plans.get(p.id), clips);
    else regular.push(p);
  }
  const page = d.page(index);
  const ctx = captureTags(page, regular);
  removeParagraphs(page, changed, null, clips.size ? clips : null);
  const results = regular.map((p, i) => {
    const plan = plans.get(p.id);
    return writeParagraph(
      d,
      index,
      {
        ...p,
        segments: plan.segments || p.segments,
        positions: plan
          .filter((g) => !g.hardBreak)
          .map((g) => ({ x: g.x, y: g.y, width: g.width })),
        ...(ctx.tags[i] ? { _tag: ctx.tags[i] } : {}),
      },
      a.fonts,
      plan,
    );
  });
  restoreTags(d, index, ctx, results);
}
/** Documents with a structure tree: before deleting text (as in edit(), with one page split), record each paragraph's
 *  structure element (and, for a single paragraph, its drawing order). If the page split fails, only tags are attached
 *  (text whose original element is unknown goes into a new P at the end of the page). No structure tree -> empty. */
function captureTags(page, paragraphs) {
  const d = page._doc;
  if (d.getTrailer().lookup("Root", "StructTreeRoot").isAbsent()) return { tagged: false, tags: [], orders: null };
  let orders = null;
  try {
    orders = captureTextOrders(page, paragraphs.map((p) => [p]));
  } catch {
    orders = null;
  }
  const tags = paragraphs.map((p, i) => textTagTarget(page, orders?.[i]?.tagSources || [], orders?.[i]?.unitRefs || [], p.text));
  // Putting each paragraph back in its original drawing order needs another page split, so it is only done for a single
  // paragraph (rewrites of several paragraphs are appended at the end of the page as before; reading order follows the structure tree)
  return { tagged: true, tags, orders: orders && paragraphs.length === 1 ? orders : null };
}
/** After the write: restore the original drawing order (a new Form with its own tags is not wrapped in the old MCID again),
 *  check the structure tree, and remove elements that were emptied. */
function restoreTags(d, index, ctx, results) {
  if (!ctx.tagged) return;
  if (ctx.orders) {
    results.forEach((r, i) => {
      if (r?.tagged) ctx.orders[i].tagSources = [];
    });
    const pg = d.page(index);
    for (let i = ctx.orders.length - 1; i >= 0; i--) if (results[i]) restoreTextOrder(pg, ctx.orders[i], results[i].nativeId);
  }
  reconcileStructure(d);
  pruneEmptied(d, ctx.tags);
}
/**
 * replaceTextMatches: replaces a literal per paragraph like replaceAll, and also supports whole words, a page range
 * (0-based, inclusive), a replacement limit (in reading order), an expected count (on mismatch nothing changes),
 * a check-only mode (dryRun) and match positions.
 * Bytes are returned only when something was actually replaced (no bytes = the document is unchanged, and
 * runOperation does not commit).
 * Positions: page is 0-based, block = paragraph number (before replacement), rect = paragraph box (pt, page space:
 * top-left origin, y downward), pageWidth/Height.
 */
export function replaceTextMatches(d, search, replacement, opts = {}) {
  if (!search) throw new Error("The search text is empty");
  const n = d.pageCount();
  const from = Math.max(0, opts.from ?? 0),
    to = Math.min(n - 1, opts.to ?? n - 1);
  const max = Number.isFinite(opts.max) && opts.max >= 0 ? opts.max : Infinity;
  const context = opts.context ?? 40,
    maxLocations = opts.maxLocations ?? 100;
  const scan = (apply) => {
    let total = 0,
      count = 0;
    const locations = [],
      changedPages = [],
      emptyPages = [],
      overflow = [],
      widenedBlocks = [],
      grownBlocks = [],
      justifiedBlocks = [];
    for (let i = from; i <= to; i++) {
      const a = analyze(d, i, false);
      if (!a.paragraphs.length) emptyPages.push(i);
      const changed = [];
      for (const p of a.paragraphs) {
        const source = p.runs.map((r) => r.text).join("");
        const all = [];
        for (const m of source.matchAll(literalPattern(search, !!opts.matchCase, !!opts.wholeWord)))
          if (m[0].length) all.push([m.index, m[0].length]);
        total += all.length;
        const take = all.slice(0, Math.max(0, Math.min(all.length, max - count)));
        if (!take.length) continue;
        count += take.length;
        for (const [at, len] of take)
          if (locations.length < maxLocations)
            locations.push({
              page: i,
              block: p.id,
              rect: p.rect,
              pageWidth: a.model.width,
              pageHeight: a.model.height,
              match: source.slice(at, at + len),
              before: source.slice(Math.max(0, at - context), at),
              after: source.slice(at + len, at + len + context),
            });
        // Like editTextSpan, predict the layout first: a single left-aligned line widens to the right; if it still does not fit
        // it is an overflow (without allowReflow nothing is written at all)
        const runs = spliceRuns(p, take, replacement);
        const f = fitRuns(a, p, { ...p, ids: [p.id] }, runs);
        if (f.widened) widenedBlocks.push({ page: i, block: p.id });
        if (f.grew) grownBlocks.push({ page: i, block: p.id, lines: f.grew.lines });
        if (!f.fit.ok)
          overflow.push({ page: i, block: p.id, rect: p.rect, pageWidth: a.model.width, pageHeight: a.model.height, linesBefore: f.before.lines, linesAfter: f.fit.e.lines });
        if (Number.isFinite(f.use.justified)) justifiedBlocks.push({ page: i, block: p.id });
        if (apply) changed.push({ ...p, runs, width: f.use.width, x: f.use.x ?? p.x, align: f.use.align ?? p.align, ...(f.use.reflow ? { reflow: true } : {}), ...(Number.isFinite(f.use.justified) ? { justified: f.use.justified } : {}) });
      }
      if (changed.length) {
        rewriteParagraphs(d, i, a, changed);
        changedPages.push(i + 1);
      }
    }
    return { total, count, locations, changedPages, emptyPages, overflow, widened: widenedBlocks, grown: grownBlocks, justified: justifiedBlocks };
  };
  if (opts.dryRun || opts.expected != null) {
    const found = scan(false);
    const wouldReplace = found.count;
    if (opts.dryRun || wouldReplace !== opts.expected)
      return { ...found, count: 0, wouldReplace, dryRun: !!opts.dryRun, mismatch: !opts.dryRun };
  }
  if (opts.refuseOverflow) {
    const found = scan(false);
    if (found.overflow.length) return { ...found, count: 0, wouldReplace: found.count, layoutOverflow: true, changedPages: [] };
  }
  const done = scan(true);
  if (!done.count) return { ...done, changedPages: [] };
  reconcileStructure(d);
  return { ...done, bytes: save(d) };
}
/** setParagraphChecked: checks the paragraph's original text before writing (if the document changed while the request was queued, nothing is written, so the wrong paragraph is not edited). */
export function setParagraphChecked(d, payload, expectText) {
  const a = analyze(d, payload.page, false);
  const p = a.paragraphs.find((q) => q.id === payload.ids?.[0]);
  const text = p ? p.runs.map((r) => r.text).join("") : null;
  if (text !== expectText)
    throw new Error("ENGINE_STALE: the paragraph changed before the write; nothing was written");
  // A justified paragraph stays justified after the edit (when its width, position and alignment were not changed)
  const use = payload.nativeLayout ? withJustify(a, p, payload) : payload;
  return { ...edit(d, use, a), changedPages: [payload.page + 1], ...(use !== payload ? { justified: true } : {}) };
}
/** insertTextBlock: a new text box (an edit with empty ids, the same path as a new paragraph). */
export function insertTextBlock(d, payload) {
  if (payload.ids?.length) throw new Error("insertTextBlock only writes new paragraphs");
  return { ...edit(d, { ...payload, ids: [] }), changedPages: [payload.page + 1] };
}
/* ------------------------------------------------------------------ */
/* Partial edits inside a paragraph (editTextSpan).           */
/* ------------------------------------------------------------------ */
/** Layout summary: line count (by baseline), leftmost and rightmost extent, lowest baseline (paragraph coordinates, pt) */
/** Left and right extent of each line (paragraph coordinates), used to infer centre and right alignment */
function lineEdges(plan) {
  const rows = new Map();
  for (const g of plan || []) {
    if (g.hardBreak || !Number.isFinite(g.x) || !Number.isFinite(g.y) || !(g.c || "").trim()) continue;
    const k = Math.round(g.y * 2);
    const r = rows.get(k) || { l: Infinity, r: -Infinity };
    r.l = Math.min(r.l, g.x);
    r.r = Math.max(r.r, g.x + (g.width || 0));
    rows.set(k, r);
  }
  return [...rows.values()];
}
/** Whether the paragraph is justified (the engine's analysis records it as left): >= 3 lines, every line except the last
 *  has the same right edge (+-0.6 pt), lines from the second on share the left edge, and that right edge is the rightmost
 *  point of the paragraph. A two-line paragraph is judged by whether its column (same left and right edges) has such a
 *  paragraph. Returns the aligned right edge (paragraph coordinates) or null.
 *  When the paragraph has manual line breaks (hard breaks, several sub-paragraphs), the line before a hard break (the last
 *  line of a sub-paragraph) may be short and the line after it (the first line of a sub-paragraph) may be indented (but not
 *  further left than the other lines); the remaining full lines (at least 2) must share the right edge. */
function justifiedRows(glyphs) {
  const byKey = new Map();
  let prev = null,
    startNext = false;
  for (const g of glyphs || []) {
    if (g.hardBreak) {
      if (prev) prev.end = true;
      startNext = true;
      continue;
    }
    if (!Number.isFinite(g.x) || !Number.isFinite(g.y)) continue;
    const k = Math.round(g.y * 2);
    let r = byKey.get(k);
    if (!r) byKey.set(k, (r = { y: g.y, l: Infinity, r: -Infinity, start: false, end: false }));
    if (startNext && (g.c || "").trim()) {
      r.start = true;
      startNext = false;
    }
    prev = r;
    if (!(g.c || "").trim()) continue;
    r.l = Math.min(r.l, g.x);
    r.r = Math.max(r.r, g.x + (g.width || 0));
  }
  const rows = [...byKey.values()].filter((r) => Number.isFinite(r.l)).sort((u, v) => u.y - v.y);
  if (rows.length < 3) return null;
  rows[0].start = true;
  const last = rows[rows.length - 1];
  const full = rows.filter((r) => r !== last && !r.end),
    inner = rows.filter((r) => r !== last && !r.start);
  if (full.length < 2) return null;
  const rs = full.map((r) => r.r),
    ls = inner.map((r) => r.l);
  const spread = (v) => (v.length ? Math.max(...v) - Math.min(...v) : 0);
  const R = Math.max(...rs);
  if (spread(rs) > 0.6 || spread(ls) > 0.6 || Math.max(...rows.map((r) => r.r)) > R + 0.6) return null;
  // The first line (and the first line of each sub-paragraph) may be indented, but not further left than the other lines
  if (ls.length && rows.some((r) => r.start && r.l < Math.min(...ls) - 0.6)) return null;
  return R;
}
function justifyTarget(a, p) {
  if (!p || p.complexLayout || p.segments?.length || p.angle || p.writingMode?.startsWith?.("vertical")) return null;
  if (p.align === "justify") {
    const right = justifiedRows(p.glyphs);
    return Number.isFinite(right) ? right : p.width;
  }
  if (p.align && p.align !== "left") return null;
  const own = justifiedRows(p.glyphs);
  if (own !== null) return own;
  const rows = lineEdges(p.glyphs);
  if (rows.length !== 2 || Math.abs(rows[0].r - p.width) > 0.6) return null;
  const right = p.x + rows[0].r;
  const sibling = a.paragraphs.some((q) => q.id !== p.id && Math.abs(q.x - p.x) < 1.5 && !q.angle && Number.isFinite(justifiedRows(q.glyphs)) && Math.abs(q.x + justifiedRows(q.glyphs) - right) < 0.8);
  return sibling ? rows[0].r : null;
}
/** Adds justified (the right edge) to the payload, only when the width, alignment and position were not changed (otherwise lay out as changed). */
function withJustify(a, p, payload) {
  if (payload.reflow || Number.isFinite(payload.justified)) return payload;
  if (["width", "x"].some((k) => typeof payload[k] === "number" && Math.abs(payload[k] - p[k]) > 0.001) || (payload.align || "left") !== (p.align || "left")) return payload;
  const R = justifyTarget(a, p);
  return R === null ? payload : { ...payload, justified: R };
}
/** The paragraph's alignment at analysis time. Elements [0] and [2] of lines[i].rect / rect are the start and end along the line (paragraph coordinates). */
function paragraphAlign(g, lines, rect, size) {
  if (
    g.lines.length > 1 &&
    ((lines.some((l) => Math.abs(l.rect[0] - rect[0]) > size * 2) &&
      lines.every((l) => Math.abs((l.rect[0] + l.rect[2] - rect[0] - rect[2]) / 2) < size)) ||
      // Narrow centred blocks such as an author list (left edges differ by less than 2 em): left edges clearly ragged, but line
      // centres match closely (<= 0.15 em)
      (lines.some((l) => Math.abs(l.rect[0] - rect[0]) > size * 0.8) &&
        lines.every((l) => Math.abs((l.rect[0] + l.rect[2] - rect[0] - rect[2]) / 2) < size * 0.15)))
  )
    return "center";
  return rightAligned(lines, size) ? "right" : "left";
}
/** A right-aligned block (common for right-to-left scripts such as Arabic): >= 2 lines, right edges aligned (<= 0.3 em),
 * left edges ragged (leftmost and rightmost left edges differ by more than 2 em), and no two lines share a left edge
 * (<= 0.3 em). Ordinary paragraphs that are justified or have a first-line indent always have some lines with aligned left
 * edges, so they are not taken as right-aligned.
 * Analysis used to report left for everything (only inferAlign at edit time inferred right), and the paragraph quality
 * scan took the ragged left edges for "lines sticking out of the column". */
function rightAligned(lines, size) {
  if (lines.length < 2) return false;
  const ls = lines.map((l) => l.rect[0]),
    rs = lines.map((l) => l.rect[2]);
  if (Math.max(...rs) - Math.min(...rs) > size * 0.3) return false;
  if (Math.max(...ls) - Math.min(...ls) <= size * 2) return false;
  for (let i = 0; i < ls.length; i++)
    for (let j = i + 1; j < ls.length; j++) if (Math.abs(ls[i] - ls[j]) <= size * 0.3) return false;
  return true;
}
/**
 * The align the engine records per paragraph is often left for centred or right-aligned blocks (not inferred during analysis).
 * Several lines: line centres aligned (+-1 pt) and left edges ragged (> 3 pt) -> center; right edges aligned and left edges ragged -> right.
 * One line: centre on the page's centre line (+-1.5% of the page width) and left edge not shared with another paragraph -> center.
 * Everything else is kept as is.
 */
function inferAlign(a, p, payload, plan) {
  const given = payload.align || "left";
  if (given !== "left") return given;
  const rows = lineEdges(plan);
  if (rows.length >= 2) {
    const ls = rows.map((r) => r.l),
      rs = rows.map((r) => r.r),
      cs = rows.map((r) => (r.l + r.r) / 2);
    const spread = (v) => Math.max(...v) - Math.min(...v);
    if (spread(ls) > 3 && spread(cs) <= 1) return "center";
    if (spread(ls) > 3 && spread(rs) <= 1) return "right";
    return given;
  }
  if (rows.length === 1) {
    const W = a.model.width;
    const mid = payload.x + (rows[0].l + rows[0].r) / 2;
    const sharesLeft = a.paragraphs.some((q) => q.id !== p.id && Math.abs(q.rect[0] - p.rect[0]) < 3);
    if (Math.abs(mid - W / 2) < Math.max(3, W * 0.015) && !sharesLeft && p.rect[0] > 72) return "center";
  }
  return given;
}
function spanExtent(plan) {
  const ys = new Set();
  let right = 0,
    left = Infinity,
    bottom = 0,
    n = 0;
  for (const g of plan || []) {
    if (g.hardBreak || !Number.isFinite(g.x) || !Number.isFinite(g.y)) continue;
    n++;
    ys.add(Math.round(g.y * 2));
    // Trailing spaces do not count toward the right edge (a space left at the end of a wrapped line would make a multi-line
    // paragraph "extend past its original right edge")
    if (!(g.c || "").trim() && (g.c || "") !== "") continue;
    right = Math.max(right, g.x + (g.width || 0));
    left = Math.min(left, g.x);
    bottom = Math.max(bottom, g.y);
  }
  return { lines: ys.size, right, left: Number.isFinite(left) ? left : 0, bottom, glyphs: n };
}
/** How far the space to the left and right of the paragraph stays free over the paragraph's line height (without touching
 * other paragraphs or crossing the 36 pt side margins or the original edges), in display space pt */
function spanBounds(a, p) {
  let right = Math.max(p.rect[2], p.x + p.width, a.model.width - 36),
    left = Math.min(p.rect[0], p.x, 36);
  for (const q of a.paragraphs) {
    if (q.id === p.id || !(q.rect[1] < p.rect[3] - 0.5 && q.rect[3] > p.rect[1] + 0.5)) continue;
    if (q.rect[0] >= p.rect[2] - 0.5) right = Math.min(right, q.rect[0] - 4);
    if (q.rect[2] <= p.rect[0] + 0.5) left = Math.max(left, q.rect[2] + 4);
  }
  return { left, right };
}
/** For a rotated single line (an arXiv identifier running up the page margin, a rotated axis label), how much room is left
 *  along the line before the page edge or text in the way.
 *  It used to get only 1.3 times the original width; anything longer wrapped into two lines and the second overlapped the body text. */
function rotatedRoom(a, p, payload) {
  const t = (payload.angle * Math.PI) / 180,
    u = [Math.cos(t), Math.sin(t)],
    v = [-u[1], u[0]];
  const ox = payload.x,
    oy = payload.y,
    h = Math.max(p.height || 0, p.lineHeight || 0, 1);
  const W = a.model.width,
    Hh = a.model.height,
    m = 12;
  // To the page edge: how far the origin can move along u and stay on the page (keeping 12 pt)
  let limit = Infinity;
  if (Math.abs(u[0]) > 1e-6) limit = Math.min(limit, ((u[0] > 0 ? W - m : m) - ox) / u[0]);
  if (Math.abs(u[1]) > 1e-6) limit = Math.min(limit, ((u[1] > 0 ? Hh - m : m) - oy) / u[1]);
  for (const q of a.paragraphs) {
    if (q.id === p.id) continue;
    const r = q.rect,
      cs = [[r[0], r[1]], [r[2], r[1]], [r[0], r[3]], [r[2], r[3]]].map(([x, y]) => [(x - ox) * u[0] + (y - oy) * u[1], (x - ox) * v[0] + (y - oy) * v[1]]);
    const u0 = Math.min(...cs.map((c) => c[0])),
      v0 = Math.min(...cs.map((c) => c[1])),
      v1 = Math.max(...cs.map((c) => c[1]));
    if (v1 <= 0.5 || v0 >= h - 0.5 || u0 < payload.width - 0.5) continue;
    limit = Math.min(limit, u0 - 4);
  }
  return Number.isFinite(limit) ? Math.max(0, limit) : 0;
}
/** Free space in pt below the paragraph, down to the next block of text (a paragraph that overlaps horizontally) or the 36 pt bottom margin */
function spaceBelow(a, p, x0, x1, gap) {
  let limit = Math.max(p.rect[3], a.model.height - 36);
  for (const q of a.paragraphs)
    if (q.id !== p.id && q.rect[1] >= p.rect[3] - 0.5 && q.rect[0] < x1 - 0.5 && q.rect[2] > x0 + 0.5) limit = Math.min(limit, q.rect[1] - gap);
  return Math.max(0, limit - p.rect[3]);
}
/**
 * Layout prediction (shared by editTextSpan and replaceTextMatches). payload = write parameters of the original
 * paragraph, runs = the new text.
 * More lines, or extending past the original right edge or lowest baseline = does not fit; then try in order:
 *  1. single line, left aligned, not rotated -> widen to the right into free space;
 *  2. single centred line -> widen symmetrically (around the original centre); single right-aligned line -> widen to the left;
 *  3. multi-line paragraph -> wrap again within the original width; extra lines may only grow into the free space below
 *     (without touching the text below or crossing the bottom margin), otherwise it does not fit.
 * fit.ok = it fits (including 2 and 3); widened / grew tell which was used.
 */
function fitRuns(a, p, payload, runs) {
  payload = withJustify(a, p, { ...payload, autoFit: false });
  const justified = Number.isFinite(payload.justified);
  const beforePlan = makeProjection(a, { ...payload, runs: p.runs });
  const before = spanExtent(beforePlan);
  const tol = 0.75;
  const check = (pl, width) => {
    const e = spanExtent(pl);
    return {
      e,
      ok: e.lines <= Math.max(1, before.lines) && e.bottom <= before.bottom + tol && e.right <= Math.max(width, before.right) + tol,
    };
  };
  // 1. As is (keep the original line starts; if it fits, the layout does not change)
  let use = { ...payload, runs };
  let fit = check(makeProjection(a, use), payload.width);
  let widened = false,
    grew = null;
  if (fit.ok) return { use, fit, widened, grew, before };
  const plain = !p.complexLayout && !p.segments?.length && !payload.angle && !p.writingMode?.startsWith?.("vertical");
  // Change the layout only when it does not fit: centred and right-aligned blocks (the engine often records them as left,
  // see inferAlign) are laid out again as a whole by their alignment
  let base = payload;
  const inferred = plain && !justified ? inferAlign(a, p, payload, beforePlan) : payload.align || "left";
  if (inferred !== (payload.align || "left")) {
    const rows = lineEdges(beforePlan);
    const l = Math.min(...rows.map((r) => r.l)),
      r = Math.max(...rows.map((r) => r.r));
    base = rows.length === 1 && Number.isFinite(l) ? { ...payload, align: inferred, x: payload.x + l, width: r - l } : { ...payload, align: inferred };
  }
  if (base.align === "center" || base.align === "right") base = { ...base, reflow: true };
  if (base !== payload) {
    const u2 = { ...base, runs };
    const f2 = check(makeProjection(a, u2), base.width);
    use = u2;
    fit = f2;
    if (f2.ok) return { use, fit, widened, grew, before };
  }
  const align = base.align || "left";
  const { left, right } = plain ? spanBounds(a, p) : { left: 0, right: 0 };
  const tryWide = (wide) => {
    const f = check(makeProjection(a, wide), wide.width);
    if (f.ok) {
      use = wide;
      fit = f;
      widened = true;
    }
    return f.ok;
  };
  // 2. Single line: widen into free space (left aligned -> right, centred -> both sides, right aligned -> left)
  if (before.lines <= 1 && plain) {
    let wide = null;
    if (align === "left" || align === "justify") {
      const room = Math.max(base.width, right - base.x);
      if (room > base.width + 0.5) wide = { ...use, width: room };
    } else if (align === "center") {
      const c = base.x + base.width / 2;
      const half = Math.min(c - left, right - c);
      if (half * 2 > base.width + 0.5) wide = { ...use, x: c - half, width: half * 2 };
    } else if (align === "right") {
      const r = base.x + base.width;
      if (r - left > base.width + 0.5) wide = { ...use, x: left, width: r - left };
    }
    if (wide && tryWide(wide)) return { use, fit, widened, grew, before };
  }
  // 2b. Rotated single line (an arXiv mark in the page margin and the like): free space cannot be found in display space, so
  // give only a small margin (4%), enough for an edit of the same length
  if (before.lines <= 1 && !plain && payload.angle && !p.complexLayout && !p.segments?.length && tryWide({ ...use, width: base.width * 1.04 }))
    return { use, fit, widened, grew, before };
  // 3. Multiple lines: the block width was measured from the longest line, so a slightly wider character pushes a word to the
  //    next line. First give a little room in the free space on the right (<= 6% of the width, <= 1.5 em):
  //    first add only "the bit that overflows" (line starts stay, e.g. a justified CJK paragraph where a replacement glyph
  //    is slightly wider), and give the full margin only if that is not enough.
  //    Centred: symmetric on both sides; right aligned: to the left.
  // Justified paragraphs are not widened (the filled right edge is the column width): if they do not fit they grow down (4)
  if (before.lines >= 2 && plain && !justified) {
    const em = (runs.find((r) => r.style?.size)?.style.size || base.lineHeight || 12) * 1.5;
    const x0 = base.x,
      x1 = base.x + base.width;
    const avail = align === "center" ? 2 * Math.min(x0 - left, right - x1) : align === "right" ? x0 - left : right - x1;
    const slack = Math.min(avail, base.width * 0.06, em);
    const over = fit.e.lines <= before.lines && fit.e.bottom <= before.bottom + tol ? fit.e.right - Math.max(base.width, before.right) + 0.5 : Infinity;
    const wideBy = (s) => (align === "center" ? { ...use, x: x0 - s / 2, width: base.width + s } : align === "right" ? { ...use, x: x0 - s, width: base.width + s } : { ...use, width: base.width + s });
    if (over > 0 && over < slack && tryWide(wideBy(over))) return { use, fit, widened, grew, before };
    if (slack > 0.5 && tryWide(wideBy(slack))) return { use, fit, widened, grew, before };
  }
  // 4. Multiple lines: width unchanged, more lines allowed; the extra height must fit in the free space below
  if (!fit.ok && before.lines >= 2 && plain) {
    const e = fit.e;
    const lh = base.lineHeight || (before.lines > 1 ? before.bottom / Math.max(1, before.lines - 1) : 12);
    const extra = Math.max(0, e.bottom - before.bottom);
    const below = spaceBelow(a, p, Math.min(p.rect[0], base.x), Math.max(p.rect[2], base.x + base.width), Math.max(2, lh * 0.25));
    if (e.right <= Math.max(base.width, before.right) + tol && extra <= below + tol) {
      fit = { e, ok: true };
      grew = { lines: e.lines - before.lines, extra, room: below };
    }
  }
  return { use, fit, widened, grew, before };
}
/**
 * editTextSpan: changes only one span of a paragraph ([start, start+length) becomes replacement), keeping styles character
 * by character (the same joining as replaceAll); position, width, line spacing and alignment come from the original
 * paragraph (payload as in setParagraphChecked).
 * The layout is predicted before writing: more lines, or extending past the original right edge or lowest baseline = does
 * not fit. A single left-aligned line first tries to widen to the right into free space (without touching other paragraphs).
 * If it does not fit and allowReflow is not given -> nothing is written and { overflow: true } is returned. dryRun -> only
 * the prediction is returned. The paragraph's original text is checked before writing (ENGINE_STALE).
 */
export function editTextSpan(d, payload, opts) {
  const a = analyze(d, payload.page, false);
  const p = a.paragraphs.find((q) => q.id === payload.ids?.[0]);
  const text = p ? p.runs.map((r) => r.text).join("") : null;
  if (text !== opts.expectText) throw new Error("ENGINE_STALE: the paragraph changed before the write; nothing was written");
  const start = opts.start,
    length = opts.length;
  if (!(Number.isInteger(start) && Number.isInteger(length) && start >= 0 && length >= 0 && start + length <= text.length))
    throw new Error("ENGINE_RANGE: the position is outside the paragraph");
  const runs = spliceRuns(p, [[start, length]], opts.replacement ?? "");
  const nextText = runs.map((r) => r.text).join("");
  if (!nextText.trim()) throw new Error("ENGINE_EMPTY: the edit would leave the paragraph empty");
  const { use, fit, widened, grew, before } = fitRuns(a, p, payload, runs);
  const ux = use.x ?? p.x;
  const predicted = {
    text: nextText,
    fits: fit.ok,
    linesBefore: before.lines,
    linesAfter: fit.e.lines,
    widthBefore: payload.width,
    widthAfter: use.width,
    widened,
    ...(grew ? { grew } : {}),
    ...(Number.isFinite(use.justified) ? { justified: true } : {}),
    // The new box (pt, display space, without rotation): paragraph origin + layout extent (when a centred or right-aligned
    // block widens, its left edge moves too)
    rect: [
      widened ? Math.min(p.rect[0], ux + fit.e.left) : p.rect[0],
      p.rect[1],
      Math.max(ux + fit.e.right, p.rect[0] + 1),
      p.rect[3] + Math.max(0, fit.e.bottom - before.bottom),
    ],
  };
  if (opts.dryRun || (!fit.ok && !opts.allowReflow)) return { predicted, overflow: !fit.ok, changedPages: [] };
  const done = edit(d, use, a);
  return { ...done, predicted, overflow: !fit.ok, changedPages: [payload.page + 1] };
}
/* ------------------------------------------------------------------ */
/* Editing table cells in a block with uneven line spacing: only the lines of these cells are laid out again; no other line changes. */
/* ------------------------------------------------------------------ */
const WRAP_AFTER = /[\s\-\u2e80-\uffef]/;
const CELL_CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/;
/** Tokens: a run of non-space, non-CJK characters = one word; each CJK character is its own word; whitespace is not aligned */
function cellTokens(chars) {
  const out = [];
  let cur = null;
  chars.forEach((c, i) => {
    if (/\s/.test(c)) {
      cur = null;
      return;
    }
    if (cur && !CELL_CJK.test(c) && !cur.cjk) {
      cur.e = i + 1;
      cur.t += c;
      return;
    }
    cur = { s: i, e: i + 1, t: c, cjk: CELL_CJK.test(c) };
    out.push(cur);
  });
  return out;
}
/**
 * The new text inherits the original cell's styles character by character (no longer the first character's style for the
 * whole cell). Words are aligned (LCS):
 * unchanged words copy their original styles character by character; replaced words between two aligned points take, in
 * order, the styles of the original words they replace (per character; beyond the end, the last character of the original
 * word); purely inserted words, whitespace and line breaks take the style of the previous character (at the start, the next
 * one). old = [{ c, style, group }] (the characters of the original cell in reading order, with spaces added between lines).
 */
export function inheritCellStyles(old, text, fallback) {
  const nc = Array.from(text);
  const res = nc.map((c) => ({ c, style: null, group: undefined }));
  const oc = old.map((u) => u.c);
  const A = cellTokens(oc),
    B = cellTokens(nc);
  const n = A.length,
    m = B.length;
  const pairs = [];
  if (n && m && n * m <= 250_000) {
    const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i].t === B[j].t ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    for (let i = 0, j = 0; i < n && j < m; ) {
      if (A[i].t === B[j].t) {
        pairs.push([i, j]);
        i++;
        j++;
      } else if (L[i + 1][j] >= L[i][j + 1]) i++;
      else j++;
    }
  }
  const take = (bt, at) => {
    for (let x = bt.s; x < bt.e; x++) {
      const u = old[at.s + Math.min(x - bt.s, at.e - at.s - 1)];
      res[x].style = u.style;
      res[x].group = u.group;
    }
  };
  let pi = 0,
    pj = 0;
  for (const [i, j] of [...pairs, [n, m]]) {
    const gapA = A.slice(pi, i),
      gapB = B.slice(pj, j);
    if (gapA.length) gapB.forEach((bt, k) => take(bt, gapA[Math.min(k, gapA.length - 1)]));
    if (i < n && j < m) take(B[j], A[i]);
    pi = i + 1;
    pj = j + 1;
  }
  // Unmatched (whitespace, line breaks, pure insertions): the previous character's style; at the start -> the next character;
  // if neither exists -> the first character of the original cell, or fallback
  let prev = null;
  for (const r of res) {
    if (r.style) prev = r;
    else if (prev) {
      r.style = prev.style;
      r.group = prev.group;
    }
  }
  const firstStyled = res.find((r) => r.style);
  for (const r of res) {
    if (r.style) break;
    r.style = firstStyled?.style ?? old.find((u) => (u.c || "").trim())?.style ?? fallback;
    r.group = firstStyled?.group;
  }
  return res;
}
/**
 * opts: { expectText, cells: [{ rows: [baselines of this cell's lines (display space pt, lines matched within +-0.6 in the
 *         paragraph)], text: new text (\n = line break),
 *         box: [x0, top, x1, bottom] the cell (display space pt), align: left|right|center }], dryRun? }
 * (The older single-cell form { rows, text, box, align } is still accepted.) Several cells of one block can be changed at once.
 * The new text inherits the original cell's styles character by character (inheritCellStyles), wraps within the cell width
 * (keeping the original padding) and is laid out downward from the baseline of the cell's first line (line spacing = the
 * cell's original line spacing; with a single line, the smallest line spacing in the paragraph or 1.2 times the glyph height).
 * If any cell does not fit (the last line leaves the bottom of the cell or touches another line, or one word is wider than
 * the cell) -> { overflow: true, lines, maxLines, cells }, and nothing in the block is written.
 */
export function editCellLines(d, payload, opts) {
  const a = analyze(d, payload.page, false);
  const p = a.paragraphs.find((q) => q.id === payload.ids?.[0]);
  const text = p ? p.runs.map((r) => r.text).join("") : null;
  if (text !== opts.expectText) throw new Error("ENGINE_STALE: the paragraph changed before the write; nothing was written");
  if (p.complexLayout || p.segments?.length || Math.abs(p.angle || 0) > 0.5) throw new Error("ENGINE_LAYOUT: the paragraph layout cannot be rewritten cell by cell");
  const glyphs = p.glyphs || [];
  // Visual lines (by baseline), keeping the original glyph order
  const rows = [];
  for (const g of glyphs) {
    if (g.hardBreak || !Number.isFinite(g.y) || !Number.isFinite(g.x)) continue;
    const y = p.y + g.y;
    let r = rows.find((q) => Math.abs(q.y - y) < 0.6);
    if (!r) rows.push((r = { y, glyphs: [] }));
    r.glyphs.push(g);
  }
  rows.sort((u, v) => u.y - v.y);
  const specs = Array.isArray(opts.cells) ? opts.cells : [{ rows: opts.rows, text: opts.text, box: opts.box, align: opts.align }];
  if (!specs.length) throw new Error("ENGINE_RANGE: no cells to change");
  const cellOf = (r) => specs.findIndex((sp) => (sp.rows || []).some((y) => Math.abs(y - r.y) < 0.6));
  const ink = (r) => r.glyphs.filter((g) => (g.c || "").trim());
  const diffs = (v) => v.slice(1).map((y, i) => y - v[i]).filter((x) => x > 0.5);
  const cells = specs.map((sp, k) => {
    const cellRows = rows.filter((r) => cellOf(r) === k);
    if (!cellRows.length) throw new Error("ENGINE_STALE: the text lines of this cell were not found");
    const first = cellRows.flatMap(ink)[0] || cellRows[0].glyphs[0];
    const style = { ...first.style };
    const size = Number(style.size) || 10;
    // Line spacing
    const own = diffs(cellRows.map((r) => r.y));
    const all = diffs(rows.map((r) => r.y)).filter((x) => x < size * 1.6);
    const pitch = own.length ? Math.min(...own) : all.length ? Math.min(...all) : size * 1.2;
    // Horizontal extent: keep the cell's original padding
    const [bx0, , bx1, bottom] = sp.box;
    const lx = Math.min(...cellRows.flatMap(ink).map((g) => p.x + g.x));
    const rx = Math.max(...cellRows.flatMap(ink).map((g) => p.x + g.x + (g.width || 0)));
    const align = sp.align || "left";
    // The aligned side keeps its original position; the other side keeps the same padding as before (at most 6 pt)
    const clampIn = (v) => Math.max(1, Math.min(6, Number.isFinite(v) ? v : 3));
    let left = bx0 + clampIn(lx - bx0),
      right = bx1 - clampIn(bx1 - rx);
    if (align === "left" && Number.isFinite(lx)) left = Math.min(lx, right - 1);
    if (align === "right" && Number.isFinite(rx)) right = Math.max(rx, left + 1);
    if (align === "center" && Number.isFinite(lx)) {
      const c = (lx + rx) / 2,
        half = Math.max(1, Math.min(c - bx0, bx1 - c) - clampIn(Math.min(lx - bx0, bx1 - rx)));
      left = c - half;
      right = c + half;
    }
    // Characters of the original cell (a space between lines) -> the new text inherits their styles character by character
    const old = [];
    cellRows.forEach((r, ri) => {
      if (ri && old.length) old.push({ c: " ", style: old[old.length - 1].style, group: old[old.length - 1].group });
      for (const g of r.glyphs) for (const c of Array.from(g.c || "")) old.push({ c, style: g.style, group: g.group });
    });
    const newText = String(sp.text ?? "").replace(/\r\n?/g, "\n");
    return { k, cellRows, style, size, pitch, bottom, align, left, right, avail: Math.max(1, right - left), newText, styled: inheritCellStyles(old, newText, style) };
  });
  // Units: other lines unchanged (glyphs and original positions), the new text in the cell positions; hard breaks between lines
  const units = [];
  const placed = new Set();
  for (const r of rows) {
    const k = cellOf(r);
    if (k >= 0) {
      if (placed.has(k)) continue;
      placed.add(k);
      const cell = cells[k];
      if (!cell.newText.trim()) continue;
      if (units.length) units.push({ c: "\n", style: units[units.length - 1].style, group: units[units.length - 1].group, hard: true });
      for (const s of cell.styled) units.push(s.c === "\n" ? { c: s.c, style: s.style, group: s.group, hard: true, fresh: k } : { c: s.c, style: s.style, group: s.group, fresh: k });
      continue;
    }
    if (units.length) units.push({ c: "\n", style: units[units.length - 1].style, group: units[units.length - 1].group, hard: true });
    for (const g of r.glyphs) {
      // One glyph for several characters (ligatures such as fi): split into single characters that share the original width equally
      const cs = Array.from(g.c || "");
      if (cs.length <= 1) units.push({ c: g.c, style: g.style, group: g.group, old: g });
      else cs.forEach((c, i) => units.push({ c, style: g.style, group: g.group, old: { x: g.x + (i * (g.width || 0)) / cs.length, y: g.y, width: (g.width || 0) / cs.length } }));
    }
  }
  // Remove leading empty lines
  while (units.length && units[0].hard) units.shift();
  if (!units.some((u) => (u.c || "").trim())) throw new Error("ENGINE_EMPTY: the edit would leave the paragraph empty");
  const runs = [];
  for (const u of units) appendRun(runs, u.c, u.style, u.group);
  const plan = makeProjection(a, { ...payload, runs, reflow: true });
  if (plan.length !== units.length) throw new Error("ENGINE_LAYOUT: the layout data is out of sync with the text");
  const adv = (i) => (plan[i].hardBreak ? 0 : Number.isFinite(plan[i].advance) ? plan[i].advance : plan[i].width || 0);
  const visibleW = (l) => {
    let t = l.length;
    while (t > 0 && units[l[t - 1]].c === " ") t--;
    const s = l.length && units[l[0]].c === " " ? 1 : 0;
    return l.slice(s, t).reduce((acc, k) => acc + adv(k), 0);
  };
  // The new text of each cell wraps within that cell's width
  const results = cells.map((cell) => {
    const fresh = [];
    units.forEach((u, i) => u.fresh === cell.k && fresh.push(i));
    const lines = [];
    let line = [],
      width = 0,
      lastBreak = -1,
      tooWide = false;
    const flush = () => {
      lines.push(line);
      line = [];
      width = 0;
      lastBreak = -1;
    };
    for (const i of fresh) {
      if (units[i].hard) {
        flush();
        continue;
      }
      const w = adv(i);
      if (line.length && units[i].c !== " " && width + w > cell.avail + 0.05) {
        if (lastBreak >= 0 && lastBreak < line.length - 1) {
          const tail = line.splice(lastBreak + 1);
          flush();
          line = tail;
          width = tail.reduce((s, k) => s + adv(k), 0);
        } else if (lastBreak === line.length - 1) flush();
        else {
          tooWide = true;
          flush();
        }
      }
      line.push(i);
      width += w;
      if (WRAP_AFTER.test(units[i].c)) lastBreak = line.length - 1;
    }
    if (line.length || (fresh.length && !lines.length)) flush();
    if (lines.some((l) => visibleW(l) > cell.avail + 0.5)) tooWide = true;
    const n = cell.newText.trim() ? lines.length : 0;
    const y0 = cell.cellRows[0].y;
    const lastY = y0 + Math.max(0, n - 1) * cell.pitch;
    const nextOther = rows.filter((r) => cellOf(r) !== cell.k && r.y > y0 + 0.5).map((r) => r.y)[0];
    const floor = Math.min(cell.bottom - cell.size * 0.2, Number.isFinite(nextOther) ? nextOther - cell.size * 0.85 : Infinity);
    const maxLines = Math.max(1, Math.floor((floor - y0) / cell.pitch + 1e-6) + 1);
    const fits = !tooWide && (n <= 1 || lastY <= floor + 0.01);
    return { cell, lines, y0, out: { lines: n, maxLines, fits, pitch: cell.pitch, width: cell.avail } };
  });
  const bad = results.find((r) => !r.out.fits);
  const result = { ...(bad ?? results[0]).out, fits: !bad, cells: results.map((r) => r.out) };
  if (opts.dryRun || bad) return { ...result, overflow: !!bad, changedPages: [] };
  // Positions: other lines unchanged; the new text placed in each cell by its alignment
  units.forEach((u, i) => {
    if (u.old) {
      plan[i].x = u.old.x;
      plan[i].y = u.old.y;
      plan[i].width = u.old.width;
    }
  });
  for (const { cell, lines, y0 } of results)
    lines.forEach((l, k) => {
      const lw = visibleW(l);
      let x = cell.align === "right" ? cell.right - lw : cell.align === "center" ? (cell.left + cell.right - lw) / 2 : cell.left;
      const y = y0 + k * cell.pitch - p.y;
      let skip = l.length && units[l[0]].c === " ";
      for (const i of l) {
        const w = skip ? 0 : adv(i);
        skip = false;
        plan[i].x = x - p.x;
        plan[i].y = y;
        plan[i].width = w;
        x += w;
      }
    });
  // Hard break: placed after the previous character
  for (let i = 0; i < units.length; i++)
    if (plan[i].hardBreak) {
      const prev = plan[i - 1];
      plan[i].x = prev ? prev.x + (prev.width || 0) : 0;
      plan[i].y = prev ? prev.y : 0;
      plan[i].width = 0;
    }
  if (hasClip(p)) {
    const clips = new Map();
    encodeClip(d, payload.page, a, p, { ...p, runs }, plan, clips);
    const page = d.page(payload.page);
    removeParagraphs(page, [p], null, clips);
    return { ...result, overflow: false, bytes: save(d), changedPages: [payload.page + 1] };
  }
  const page = d.page(payload.page);
  const ctx = captureTags(page, [p]);
  removeParagraphs(page, [p]);
  const written = writeParagraph(
    d,
    payload.page,
    {
      ...p,
      runs,
      positions: plan.filter((g) => !g.hardBreak).map((g) => ({ x: g.x, y: g.y, width: g.width })),
      ...(ctx.tags[0] ? { _tag: ctx.tags[0] } : {}),
    },
    a.fonts,
    plan,
  );
  restoreTags(d, payload.page, ctx, [written]);
  reconcileStructure(d);
  return { ...result, overflow: false, bytes: save(d), changedPages: [payload.page + 1] };
}
// importPage copies page content only. Copy annotation and
// widget dictionaries explicitly; remap their page and intra-annotation links.
function importPages(d, source, indices, at, duplicate) {
  const map = d.importer(),
    pageMap = new Map(),
    pairs = [];
  if (duplicate)
    for (let i = 0; i < source.pageCount(); i++)
      pageMap.set(source.pageRef(i).objectNumber(), d.pageRef(i));
  const start = at < 0 ? d.pageCount() : at;
  for (let i = 0; i < indices.length; i++) {
    const src = source.pageRef(indices[i]);
    map.importPage({ source: source, index: indices[i], at: start + i });
    const dst = d.pageRef(start + i);
    pageMap.set(src.objectNumber(), dst);
    pairs.push([src, dst]);
  }
  const root = d.getTrailer().lookup("Root");
  // A named destination (string or name) does not exist in the target document: resolve it to an explicit destination in the
  // source document first, then map the page
  const sourceNames = duplicate ? null : source.readNameTree("Dests");
  const resolveNamed = (value) => {
    if (duplicate || !(value.holdsString() || value.holdsName())) return value;
    const key = value.holdsString() ? value.stringValue() : value.nameValue();
    let named = sourceNames[key];
    if (!named) named = source.getTrailer().lookup("Root", "Dests", key);
    if (!named || named.isAbsent()) return value;
    return named.holdsDictionary() ? named.lookup("D") : named;
  };
  const destValue = (raw) => {
    const value = resolveNamed(raw);
    if (value.holdsList() && value.length) {
      const target = value.lookup(0);
      const targetPage = target.isReference()
        ? pageMap.get(target.objectNumber())
        : target.holdsNumber()
          ? pageMap.get(source.pageRef(target.numberValue()).objectNumber())
          : null;
      if (targetPage) {
        const a = d.newArray();
        a.appendItem(targetPage);
        for (let j = 1; j < value.length; j++)
          a.appendItem(map.importValue({ value: value.lookup(j) }));
        return a;
      }
    }
    return map.importValue({ value: value });
  };
  for (const [src, dst] of pairs) {
    if (!src.lookup("WrivyEditLayouts").isAbsent())
      dst.assign("WrivyEditLayouts", map.importValue({ value: src.lookup("WrivyEditLayouts") }));
    const annots = src.lookup("Annots");
    if (!annots.holdsList()) continue;
    const refs = new Map(),
      records = [];
    annots.eachEntry((a) => {
      const out = d.newDictionary(),
        ref = d.addObject(out);
      refs.set(a.objectNumber() || a.identityKey, ref);
      records.push([a, out, ref]);
    });
    const array = d.newArray();
    for (const [a, out, ref] of records) {
      const widget = a.lookup("Subtype").nameValue() === "Widget";
      a.eachEntry((v, k) => {
        if (["P", "Parent", "Popup", "IRT"].includes(k)) return;
        if (k === "Dest") {
          out.assign(k, destValue(v));
          return;
        }
        if (k === "A" && v.lookup("S").nameValue() === "GoTo") {
          const action = d.newDictionary();
          v.eachEntry((vv, kk) =>
            action.assign(kk, kk === "D" ? destValue(vv) : map.importValue({ value: vv })),
          );
          out.assign(k, action);
          return;
        }
        out.assign(k, map.importValue({ value: v }));
      });
      out.assign("P", dst);
      for (const k of ["Parent", "Popup", "IRT"]) {
        if (widget && k === "Parent") continue;
        const related = a.lookup(k);
        const mapped = refs.get(related.objectNumber() || related.identityKey);
        if (mapped) out.assign(k, mapped);
      }
      if (widget) {
        for (const k of ["FT", "Ff", "V", "DV", "DA", "Q", "Opt", "MaxLen"]) {
          const v = a.inherited(k);
          if (!v.isAbsent()) out.assign(k, map.importValue({ value: v }));
        }
        const name = a.inherited("T").stringValue() || "field";
        out.assign(
          "T",
          d.newString(name + "_p" + (start + 1) + "_" + ref.objectNumber()),
        );
        let af = root.lookup("AcroForm");
        if (af.isAbsent()) {
          af = d.newDictionary();
          root.assign("AcroForm", af);
        }
        let fields = af.lookup("Fields");
        if (!fields.holdsList()) {
          fields = d.newArray();
          af.assign("Fields", fields);
        }
        fields.appendItem(ref);
        // Embedded appearance resources travel with AP. Supply source defaults for
        // creating a new appearance when the user later changes the field value.
        const saf = source.getTrailer().lookup("Root", "AcroForm");
        if (!saf.isAbsent()) {
          if (af.lookup("DR").isAbsent() && !saf.lookup("DR").isAbsent())
            af.assign("DR", map.importValue({ value: saf.lookup("DR") }));
          if (out.lookup("DA").isAbsent() && !saf.lookup("DA").isAbsent())
            out.assign("DA", map.importValue({ value: saf.lookup("DA") }));
        }
      }
      array.appendItem(ref);
    }
    dst.assign("Annots", array);
  }
  // When merging or replacing, append the source document's bookmarks after the target's bookmarks (pointing to the new pages;
  // bookmarks to pages that were not merged are dropped)
  if (!duplicate) importOutline(d, source, destValue, pageMap, map);
}
function importOutline(d, source, destValue, pageMap, map) {
  const src = source.getTrailer().lookup("Root", "Outlines");
  if (src.isAbsent() || src.lookup("First").isAbsent()) return;
  const mappedDest = (item) => {
    let dest = item.lookup("Dest");
    if (dest.isAbsent()) {
      const a = item.lookup("A");
      if (a.isAbsent()) return { dest: null };
      if (a.lookup("S").nameValue() !== "GoTo") return { action: map.importValue({ value: a }) };
      dest = a.lookup("D");
    }
    const out = destValue(dest);
    if (!out.holdsList() || !out.length) return { drop: true };
    const t = out.lookup(0);
    if (!t.isReference() || ![...pageMap.values()].some((p) => p.objectNumber() === t.objectNumber())) return { drop: true };
    return { dest: out };
  };
  const copy = (parent, first) => {
    const made = [];
    let item = first,
      guard = 0;
    while (!item.isAbsent() && guard++ < 100000) {
      const m = mappedDest(item);
      const node = d.newDictionary();
      const ref = d.addObject(node);
      const kids = copy(ref, item.lookup("First"));
      if (!m.drop || kids.length) {
        node.assign("Title", map.importValue({ value: item.lookup("Title") }));
        if (m.dest) node.assign("Dest", m.dest);
        if (m.action) node.assign("A", m.action);
        for (const k of ["C", "F"]) if (!item.lookup(k).isAbsent()) node.assign(k, map.importValue({ value: item.lookup(k) }));
        node.assign("Parent", parent);
        if (kids.length) {
          node.assign("First", kids[0]);
          node.assign("Last", kids[kids.length - 1]);
          node.assign("Count", item.lookup("Count").numberValue() < 0 ? -kids.length : kids.length);
        }
        made.push(ref);
      }
      item = item.lookup("Next");
    }
    made.forEach((r, i) => {
      if (i > 0) r.assign("Prev", made[i - 1]);
      if (i + 1 < made.length) r.assign("Next", made[i + 1]);
    });
    return made;
  };
  const root = d.getTrailer().lookup("Root");
  let outlines = root.lookup("Outlines");
  if (outlines.isAbsent()) {
    outlines = d.addObject({ Type: "Outlines" });
    root.assign("Outlines", outlines);
  }
  const items = copy(outlines, src.lookup("First"));
  if (!items.length) return;
  const last = outlines.lookup("Last");
  if (last.isAbsent()) outlines.assign("First", items[0]);
  else {
    last.assign("Next", items[0]);
    items[0].assign("Prev", last);
  }
  outlines.assign("Last", items[items.length - 1]);
  outlines.assign("Count", Math.max(0, outlines.lookup("Count").numberValue() || 0) + items.length);
}
export function pageOperation(d, op) {
  switch (op.type) {
    case "delete": {
      const pages = [...new Set(op.pages)].sort((a, b) => b - a);
      if (pages.length >= d.pageCount()) throw new Error("A PDF must keep at least one page");
      const gone = pages.map((n) => d.pageRef(n));
      for (const n of pages) d.deletePage(n);
      d.pruneDanglingDestinations(gone);
      break;
    }
    case "rotate":
      for (const n of op.pages) {
        const p = d.pageRef(n);
        p.assign(
          "Rotate",
          (((p.inherited("Rotate").numberValue() + op.degrees) % 360) + 360) %
            360,
        );
      }
      break;
    case "reorder":
      d.reorderPages(op.pages);
      break;
    case "blank":
      d.insertPage(
        op.at,
        d.addPage([0, 0, op.width || 595.28, op.height || 841.89], 0, {}, ""),
      );
      break;
    case "duplicate": {
      const copy = open(save(d), d._password);
      try {
        importPages(d, copy, op.pages, op.at, true);
      } finally {
        copy.close();
      }
      break;
    }
    case "merge": {
      const other = open(op.bytes, op.password);
      try {
        importPages(
          d,
          other,
          Array.from({ length: other.pageCount() }, (_, i) => i),
          op.at,
          false,
        );
      } finally {
        other.close();
      }
      break;
    }
    case "replace": {
      // Replace the target pages with every page of another PDF: graft the
      // new pages in front of the first target, then drop the old ones.
      const other = open(op.bytes, op.password);
      try {
        const pages = [...new Set(op.pages)].sort((a, b) => a - b),
          count = other.pageCount();
        importPages(
          d,
          other,
          Array.from({ length: count }, (_, i) => i),
          pages[0],
          false,
        );
        const gone = pages.map((n) => d.pageRef(n + count));
        for (const n of pages.reverse()) d.deletePage(n + count);
        d.pruneDanglingDestinations(gone);
      } finally {
        other.close();
      }
      break;
    }
    case "crop":
      for (const n of op.pages) {
        const p = d.page(n);
        p.setBox("CropBox", op.rect);
      }
      break;
    case "metadata":
      for (const [k, v] of Object.entries(op.values))
        d.setDocInfo(k, v);
      break;
    case "flatten":
      // Fields that have a value but no appearance (NeedAppearances, or filled by other software) get an appearance first, or the
      // value would be lost when flattening; CJK values (which the single-byte DA font cannot draw) are redrawn too (with an
      // embedded Noto Sans SC subset)
      formAppearances(d, { mode: "missing" });
      formAppearances(d, { mode: "wide" });
      d.flattenAppearances(true, true);
      break;
    case "flattenForms":
      // Flatten form fields only; annotations stay
      formAppearances(d, { mode: "missing" });
      formAppearances(d, { mode: "wide" });
      d.flattenAppearances(false, true);
      break;
    case "compress":
      break;
    case "optimize": {
      // Optimize / compress (downsample and recompress images, subset fonts, remove duplicates, object streams): rewrites the
      // whole file, so signatures become invalid
      if (isSigned(d) && !op.allowBreakSignatures)
        throw new Error("SIGNED: the document is digitally signed; optimizing rewrites the whole file and invalidates the signatures");
      const before = d.bytes?.length ?? 0;
      const o = op.options || {};
      const { report } = optimizeDocument(d, o);
      const bytes = save(d, { mergeStreams: o.removeUnused !== false, packObjects: o.objectStreams !== false }, o.subsetFonts !== false, true);
      // If it did not get smaller, keep the original file (no pointless full rewrite)
      // Not smaller: return no bytes (nothing is committed or pushed onto the undo stack; the document stays as it was)
      const noGain = !!d.bytes && bytes.length >= before;
      return { ...(noGain ? {} : { bytes }), pages: d.pageCount(), report: { ...report, before, after: noGain ? before : bytes.length, no_gain: noGain } };
    }
    default:
      throw new Error("Unknown page operation");
  }
  return { bytes: save(d), pages: d.pageCount() };
}
/** Redraws form field appearances (see form-appearance.mjs). mode: "wide" | "missing" | "all" */
export function formAppearances(d, opts = {}) {
  if (!sharedFonts.has("fallback") && fallbackData)
    sharedFonts.set("fallback", new pdf.Typeface("Noto Sans SC", fallbackData));
  const font = sharedFonts.get("fallback");
  if (!font) return { changed: 0, fields: [] };
  return refreshFormAppearances(d, font, opts);
}
/** Fixes form appearances before saving (called by the engine: fields whose DA font cannot draw the value, such as CJK values, get an appearance with an embedded font). Returned unchanged when nothing changed. */
export function fixFormAppearances(d, opts = {}) {
  const r = formAppearances(d, opts);
  if (!r.changed) return { bytes: null, ...r };
  return { bytes: save(d), ...r, forms: undefined };
}
export function extract(d, pages) {
  d.reorderPages(pages);
  return { bytes: save(d, {}, true, true) };
}
/** Watermarks and page numbers (two kinds: watermarks, and page numbers with headers and footers):
 *  - opts.kind = "watermark" (middle of the page; opacity and tile can be set) or "header" (header or footer, aligned
 *    left/center/right); without kind it is inferred from position (center = watermark).
 *  - The paragraph Form written carries /WrivyStamp (watermark | header); stampInfo lists by it and opts.remove = [kinds...]
 *    removes by it. Content added by early versions has no such mark and is not recognized.
 *  - Opacity and tiling are written where the page content draws this Form (gs plus several cm); the Form itself stays an
 *    ordinary editable paragraph. */
export function stamp(d, opts) {
  if (Array.isArray(opts.remove)) return removeStamps(d, opts.pages, opts.remove);
  if (opts.image) return imageWatermark(d, opts);
  const kind = opts.kind === "watermark" || opts.kind === "header" ? opts.kind : opts.position === "center" ? "watermark" : "header";
  // Adding a watermark again replaces the existing watermark on these pages (text or image), instead of stacking them.
  // Headers and footers are not handled this way: headers and page-number footers are the same kind, and adding them in two steps is normal.
  if (kind === "watermark") stripStamps(d, opts.pages, ["watermark"]);
  for (const i of opts.pages) {
    const page = d.page(i),
      b = page.getBounds();
    const text = opts.text
      .replaceAll("{page}", String(i + 1))
      .replaceAll("{pages}", String(d.pageCount()));
    const size = opts.size || 12;
    const margin = 36;
    // The watermark paragraph rotates around the box's top-left corner (x, y). Previously the top edge of the box was placed on
    // the page's centre line and rotated 45 degrees around the top-left corner, so the text was shifted toward the top left
    // (about 50 / 165 pt at 54 pt on A4) and did not land where expected (the centre of the page).
    // Now the box origin is worked back so that the text centre (half the box width, about 0.35 font size above the baseline)
    // lands exactly on the page centre after rotation.
    const center = kind === "watermark" && opts.x == null && opts.y == null;
    let ox = opts.x ?? margin,
      oy = opts.y ?? (opts.position === "header" ? 24 : opts.position === "center" || kind === "watermark" ? b[3] / 2 : b[3] - 36);
    if (center) {
      const t = (-(opts.angle || 0) * Math.PI) / 180,
        u = [Math.cos(t), Math.sin(t)],
        v = [-u[1], u[0]],
        cx = (b[2] - b[0] - 2 * margin) / 2,
        cy = size * 0.65;
      ox = (b[0] + b[2]) / 2 - cx * u[0] - cy * v[0];
      oy = (b[1] + b[3]) / 2 - cx * u[1] - cy * v[1];
    }
    writeParagraph(d, i, {
      runs: [
        {
          text,
          style: {
            font: "Helvetica",
            size,
            color: opts.color || "#888888",
            bold: false,
            italic: false,
          },
        },
      ],
      x: ox,
      y: oy,
      width: b[2] - 2 * margin,
      // opts.angle is positive counter-clockwise as usual (45 degrees = bottom left to top right); a paragraph's angle is positive
      // clockwise in the y-down model space
      angle: -(opts.angle || 0),
      lineHeight: size * 1.2,
      baseline: size,
      align: opts.align || "center",
      // In documents with a structure tree, page numbers and watermarks are Artifacts (PDF/UA: not body text)
      ...(d.getTrailer().lookup("Root", "StructTreeRoot").isAbsent() ? {} : { _tag: { artifact: true } }),
    });
    markStamp(d, i, kind, {
      opacity: kind === "watermark" ? opts.opacity : undefined,
      tile: kind === "watermark" && !!opts.tile,
      width: b[2] - b[0],
      height: b[3] - b[1],
    });
  }
  return { bytes: save(d) };
}
/** Image watermark: opts.image (PNG or JPEG bytes) placed in the middle of the page, width = page width x opts.scale (0.05-1),
 *  rotated counter-clockwise by opts.angle; opacity and tiling as for text watermarks (markStamp). It carries the same
 *  /WrivyStamp watermark mark and is an Artifact in documents with a structure tree. */
function imageWatermark(d, opts) {
  stripStamps(d, opts.pages, ["watermark"]); // As with text watermarks, replace the existing one
  const im = new pdf.BitmapSource(opts.image instanceof Uint8Array ? opts.image : new Uint8Array(opts.image));
  const iw = im.getWidth(),
    ih = im.getHeight();
  if (!(iw > 0 && ih > 0)) throw new Error("Cannot read this image");
  const ref = d.embedImage(im);
  const tagged = !d.getTrailer().lookup("Root", "StructTreeRoot").isAbsent();
  const scale = Math.max(0.05, Math.min(1, Number(opts.scale) || 0.5));
  const a = ((Number(opts.angle) || 0) * Math.PI) / 180,
    cos = Math.cos(a),
    sin = Math.sin(a);
  for (const i of opts.pages) {
    const p = d.page(i);
    const b = p.getBounds(),
      pw = b[2] - b[0],
      ph = b[3] - b[1],
      inv = pdf.Affine.inverse(p.getTransform());
    let w = pw * scale,
      h = (w * ih) / iw;
    if (h > ph * scale) {
      h = ph * scale;
      w = (h * iw) / ih;
    }
    // model space is y-down: a counter-clockwise turn on screen is [cos −sin sin cos]
    let content =
      `q ${inv.map(fmt).join(" ")} cm 1 0 0 1 ${fmt(b[0] + pw / 2)} ${fmt(b[1] + ph / 2)} cm ` +
      `${fmt(cos)} ${fmt(-sin)} ${fmt(sin)} ${fmt(cos)} 0 0 cm ${fmt(w)} 0 0 ${fmt(-h)} ${fmt(-w / 2)} ${fmt(h / 2)} cm /Im Do Q`;
    if (tagged) content = `/Artifact BMC\n${content}\nEMC`;
    const f = d.addStream(content, {
      Type: "XObject",
      Subtype: "Form",
      BBox: p.getObject().inherited("MediaBox"),
      Resources: { XObject: { Im: ref } },
    });
    appendForm(d, p, f);
    markStamp(d, i, "watermark", { opacity: opts.opacity, tile: !!opts.tile, ...pageWH(d, i) });
  }
  return { bytes: save(d) };
}
function pageWH(d, i) {
  const p = d.page(i),
    b = p.getBounds();
  return { width: b[2] - b[0], height: b[3] - b[1] };
}
const stampKey = (s) => /\/([^\s/]+)\s+Do\b/.exec(s)?.[1];
/** The place just added by appendForm (the last part of Contents, `\nQ\nq /Key Do Q\n`): marks the Form and adds opacity or tiling when needed */
function markStamp(d, index, kind, { opacity, tile, width, height }) {
  const page = d.page(index);
  const obj = page.getObject(),
    cs = obj.lookup("Contents");
  if (!cs.holdsList() || !cs.length) return;
  const last = cs.lookup(cs.length - 1);
  const b = last.decodedBytes(),
    text = b.stringValue();
  const key = stampKey(text);
  if (!key) return;
  const res = obj.inherited("Resources"),
    form = res.lookup("XObject").lookup(key);
  if (!form.hasStream()) return;
  form.assign("WrivyStamp", kind);
  const alpha = Number.isFinite(opacity) ? Math.max(0.05, Math.min(1, opacity)) : 1;
  if (alpha >= 0.999 && !tile) return;
  let gs = "";
  if (alpha < 0.999) {
    const nres = d.newDictionary();
    res.eachEntry((v, k) => nres.assign(k, v));
    const eg = d.newDictionary();
    res.lookup("ExtGState").eachEntry((v, k) => eg.assign(k, v));
    let name = "WrivyStamp",
      n = 0;
    while (!eg.lookup(name).isAbsent()) name = "WrivyStamp" + ++n;
    eg.assign(name, { Type: "ExtGState", CA: alpha, ca: alpha });
    nres.assign("ExtGState", eg);
    obj.assign("Resources", nres);
    // the whole paragraph composited once at `alpha` (glyph overlaps do not darken)
    form.assign("Group", { Type: "Group", S: "Transparency" });
    gs = `/${name} gs `;
  }
  const offsets = [[0, 0]];
  if (tile) {
    const sx = width / 2,
      sy = height / 4;
    offsets.length = 0;
    for (let r = -2; r <= 2; r++)
      for (let c = -1; c <= 1; c++) offsets.push([c * sx + (r % 2 ? sx / 2 : 0), r * sy]);
    // the centred copy first: text extraction (pdf.js text layer) keeps it in reading order
    offsets.sort((p, q) => Math.hypot(...p) - Math.hypot(...q));
  }
  const draws = offsets
    .map(([dx, dy]) => `q ${gs}${dx || dy ? `1 0 0 1 ${fmt(dx)} ${fmt(dy)} cm ` : ""}/${key} Do Q`)
    .join("\n");
  last.replaceDecoded(new TextEncoder().encode(text.replace(new RegExp(`q /${key} Do Q`), draws)));
  d._version = (d._version || 0) + 1;
}
/** Pages (1-based) that have watermarks or headers/footers added by the engine: { watermark: [...], header: [...] } */
export function stampInfo(d) {
  const out = { watermark: [], header: [] };
  for (let i = 0; i < d.pageCount(); i++) {
    const page = d.page(i);
    const seen = new Set();
    page.getObject().inherited("Resources").lookup("XObject").eachEntry((x) => {
      const k = x.hasStream() ? x.lookup("WrivyStamp") : null;
      const kind = k?.holdsName() ? k.nameValue() : "";
      if (out[kind] && !seen.has(kind)) {
        seen.add(kind);
        out[kind].push(i + 1);
      }
    });
  }
  return out;
}
function removeStamps(d, pages, kinds) {
  const removed = stripStamps(d, pages, kinds);
  if (!removed) throw new Error("The selected pages have no removable watermark or header/footer");
  return { bytes: save(d), removed };
}
/** Preview background: how this page looks with some kinds of engine-added marks removed (changed only in the copy opened
 *  this time, not saved). Adding a watermark again replaces the old one, so the preview should show only the new one. */
export function renderWithoutStamps(d, index, kinds, scale = 1) {
  stripStamps(d, [index], kinds);
  return render(d, index, scale);
}
/** Removes from pages the Forms that carry /WrivyStamp (one of kinds) and the places that draw them; returns how many were removed. Does not save. */
function stripStamps(d, pages, kinds) {
  let removed = 0;
  for (const i of pages) {
    const page = d.page(i);
    const obj = page.getObject(),
      res = obj.inherited("Resources"),
      xs = res.lookup("XObject"),
      keys = [];
    xs.eachEntry((x, k) => {
      const m = x.hasStream() ? x.lookup("WrivyStamp") : null;
      if (m?.holdsName() && kinds.includes(m.nameValue())) keys.push(k);
    });
    if (!keys.length) continue;
    const cs = obj.lookup("Contents");
    const streams = cs.holdsList() ? Array.from({ length: cs.length }, (_, j) => cs.lookup(j)) : [cs];
    for (const st of streams) {
      if (!st.hasStream()) continue;
      const b = st.decodedBytes(),
        text = b.stringValue();
      let next = text;
      for (const k of keys)
        next = next.replace(new RegExp(`q (?:/[^\\s/]+ gs )?(?:[-\\d.]+ [-\\d.]+ [-\\d.]+ [-\\d.]+ [-\\d.]+ [-\\d.]+ cm )?/${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} Do Q\\n?`, "g"), "");
      if (next !== text) st.replaceDecoded(new TextEncoder().encode(next));
    }
    const nres = d.newDictionary();
    res.eachEntry((v, k) => nres.assign(k, v));
    const nxs = d.newDictionary();
    xs.eachEntry((v, k) => !keys.includes(k) && nxs.assign(k, v));
    nres.assign("XObject", nxs);
    obj.assign("Resources", nres);
    removed += keys.length;
    d._version = (d._version || 0) + 1;
  }
  return removed;
}
/** Opaque, flat-colour rectangle painted over the page (model space, y down).
 * Used to retire the pixels of a scanned text line that is replaced by real
 * text: `cover = { rect: [x0, y0, x1, y1], color: "#rrggbb" }`. Appended as
 * its own form so it stays an ordinary, selectable/deletable vector object. */
/** In the draft background, annotations with the `wrivy-` /NM prefix are faded by APP_ANNOT_DIM (/CA multiplied by 0.4);
 *  form fields (Widgets) and annotations already in the file are drawn as they are. `apply` = false only counts them;
 *  true changes /CA (only in the copy used for the draft background). */
const APP_ANNOT_DIM = 0.4;
/** The appearance stream becomes "transparency group x 0.4": a new Form with `q /WrivyDim gs <inverse matrix> cm /WrivyOrig Do Q`
 *  and a /Group transparency group on the original appearance, so CA / ca set inside the appearance are also multiplied
 *  by 0.4 (renderers ignore /CA on the annotation dictionary). */
function dimAppearance(d, a) {
  const ap = a.lookup("AP");
  if (!ap.holdsDictionary()) return;
  const wrap = (orig) => {
    if (!orig.hasStream()) return null;
    const bbox = orig.lookup("BBox");
    if (!bbox.holdsList()) return null;
    const m = orig.lookup("Matrix");
    const mat = m.holdsList() && m.length === 6 ? [0, 1, 2, 3, 4, 5].map((i) => m.lookup(i).numberValue()) : [1, 0, 0, 1, 0, 0];
    if (!mat.every(Number.isFinite)) return null;
    const inv = pdf.Affine.inverse(mat);
    if (!inv.every(Number.isFinite)) return null;
    orig.assign("Group", { Type: "Group", S: "Transparency" });
    return d.addStream(`q /WrivyDim gs ${inv.map(fmt).join(" ")} cm /WrivyOrig Do Q`, {
      Type: "XObject",
      Subtype: "Form",
      BBox: bbox,
      Matrix: mat,
      Resources: {
        ExtGState: { WrivyDim: { Type: "ExtGState", CA: APP_ANNOT_DIM, ca: APP_ANNOT_DIM } },
        XObject: { WrivyOrig: orig },
      },
    });
  };
  const n = ap.lookup("N");
  if (n.hasStream()) {
    const w = wrap(n);
    if (w) ap.assign("N", w);
  } else if (n.holdsDictionary()) {
    const keys = [];
    n.eachEntry((v, k) => keys.push(k));
    for (const k of keys) {
      const w = wrap(n.lookup(k));
      if (w) n.assign(k, w);
    }
  }
}
export function appAnnotsOnPage(d, index, apply = false) {
  const p = d.page(index);
  let n = 0;
  const annots = p.getObject().lookup("Annots");
  if (!annots.holdsList()) return 0;
  for (let i = 0; i < annots.length; i++) {
    const a = annots.lookup(i);
    if (!a.holdsDictionary() || a.lookup("Subtype").nameValue() === "Widget") continue;
    const nm = a.lookup("NM");
    let id = "";
    try {
      id = nm.holdsString() ? nm.stringValue() : "";
    } catch {}
    if (!id.startsWith("wrivy-")) continue;
    n++;
    if (apply) dimAppearance(d, a);
  }
  if (apply && n) d._version = (d._version || 0) + 1;
  return n;
}
export function paintCover(d, index, cover) {
  const rect = cover?.rect;
  if (
    !Array.isArray(rect) ||
    rect.length !== 4 ||
    !rect.every(Number.isFinite) ||
    rect[2] <= rect[0] ||
    rect[3] <= rect[1]
  )
    throw new Error("Invalid cover area");
  const hex = /^#?([0-9a-f]{6})$/i.exec(String(cover.color || "#ffffff"));
  const n = hex ? parseInt(hex[1], 16) : 0xffffff,
    rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => fmt(v / 255));
  const p = d.page(index);
  const inv = pdf.Affine.inverse(p.getTransform()),
    [x, y, x2, y2] = rect;
  const content = `q ${inv.map(fmt).join(" ")} cm ${rgb.join(" ")} rg ${fmt(x)} ${fmt(y)} ${fmt(x2 - x)} ${fmt(y2 - y)} re f Q`;
  const f = d.addStream(content, {
    Type: "XObject",
    Subtype: "Form",
    BBox: p.getObject().inherited("MediaBox"),
    Resources: {},
  });
  appendForm(d, p, f);
}
export function addImage(d, index, data, rect) {
  const p = d.page(index),
    im = new pdf.BitmapSource(data),
    ref = d.embedImage(im),
    inv = pdf.Affine.inverse(p.getTransform());
  const [x, y, x2, y2] = rect;
  const content = `q ${inv.map(fmt).join(" ")} cm ${fmt(x2 - x)} 0 0 ${fmt(y - y2)} ${fmt(x)} ${fmt(y2)} cm /Im Do Q`;
  const f = d.addStream(content, {
    Type: "XObject",
    Subtype: "Form",
    BBox: p.getObject().inherited("MediaBox"),
    Resources: { XObject: { Im: ref } },
  });
  appendForm(d, p, f);
  return { bytes: save(d) };
}
export function editLink(d, index, operation) {
  changeLink(d, index, operation);
  reconcileStructure(d);
  return { bytes: save(d) };
}
/** `rect` can be one rectangle or several rectangles on the same page (several marks applied at once). */
// Incremental saves preserve the original bytes of a signed PDF. Never
// report a permanent redaction or silently invalidate an existing signature.
function requireRedactable(d) {
  if (isSigned(d))
    throw new Error("SIGNED: this PDF is digitally signed and an incremental save keeps the original content. Redact an unsigned copy instead.");
}
export function redact(d, index, rect) {
  requireRedactable(d);
  const p = d.page(index),
    rects = Array.isArray(rect[0]) ? rect : [rect];
  for (const r of rects) {
    const a = p.createAnnotation("Redact");
    a.setRect(r);
    a.commitRedaction({ paths: "touching" });
  }
  pruneRedactedLayouts(p, collectGlyphs(p));
  return { bytes: save(d) };
}
export function text(d) {
  let out = "";
  for (let i = 0; i < d.pageCount(); i++) {
    const p = d.page(i),
      s = p.extractText();
    out += `--- ${i + 1} ---\n${s.plainText()}\n`;
  }
  return { text: out };
}

export function imageObjects(page) {
  const list = [];
  let masks = 0,
    tiles = 0;
  const record = ({ image, transform: ctm }) =>
    !masks &&
    !tiles &&
    list.push({
      id: list.length,
      rect: pdf.Bounds.mapped([0, 0, 1, 1], ctm),
      matrix: ctm.slice(),
      width: image.getWidth(),
      height: image.getHeight(),
    });
  const dev = new pdf.CanvasSink({
    openMask: () => masks++,
    sealMask: () => masks--,
    openPattern: () => {
      tiles++;
      return 0;
    },
    sealPattern: () => tiles--,
    paintBitmap: record,
    paintStencil: record,
  });
  page.paintContent(dev, ID);
  dev.close();
  return list;
}
export function orderImage(d, index, imageId, operation) {
  const page = d.page(index);
  let scope = "page";
  imageId = reorderImage(page, imageId, operation.direction);
  scope = page.lastOrderScope || "page";
  reconcileStructure(d);
  return { bytes: save(d), imageId, scope };
}
export function editImage(d, index, imageId, operation) {
  const page = d.page(index),
    bounds = page.getBounds(),
    images = imageObjects(page),
    target = images[imageId];
  if (!target) {
    throw new Error("The image object does not exist; reload the page");
  }
  let matrix;
  try {
    matrix = transformedImageMatrix(target.matrix, target.rect, operation);
    if (rewriteImageContent(page, images, imageId, operation, matrix)) {
      return { bytes: save(d), imageId, sourceRewrite: true };
    }
  } catch (error) {
    throw error;
  }
  if (
    !d.getTrailer().lookup("Root", "OCProperties").isAbsent() ||
    !d.getTrailer().lookup("Root", "StructTreeRoot").isAbsent()
  ) {
    throw new Error(
      "Cannot locate the content stream occurrence of the selected image; edit its container object instead (layers and tags were not changed)",
    );
  }
  const sourceGlyphs = collectGlyphs(page);
  const buf = new pdf.ByteStore(),
    writer = new pdf.PageComposer(buf, { deflateStreams: true }),
    output = writer.beginPage(bounds);
  let i = 0;
  const replacement = operation.bytes ? new pdf.BitmapSource(operation.bytes) : null;
  const forward = {};
  for (const key of [
    "paintShape",
    "outlineShape",
    "limitToShape",
    "limitToOutline",
    "paintGlyphs",
    "outlineGlyphs",
    "limitToGlyphs",
    "limitToGlyphOutline",
    "hiddenGlyphs",
    "paintGradient",
    "limitToStencil",
    "restoreClip",
    "openMask",
    "sealMask",
    "openComposite",
    "sealComposite",
    "openPattern",
    "sealPattern",
    "openLayer",
    "sealLayer",
  ])
    forward[key] = (...args) => output[key](...args);
  function imageCall(kind, paint) {
    if (retained.isMarker(paint.image) || i++ !== imageId) return output[kind](paint);
    if (operation.type === "delete") return;
    const updated = { ...paint, image: replacement || paint.image, transform: matrix };
    if (replacement) output.paintBitmap(updated);
    else output[kind](updated);
  }
  forward.paintBitmap = (paint) => imageCall("paintBitmap", paint);
  forward.paintStencil = (paint) => imageCall("paintStencil", paint);
  const device = new pdf.CanvasSink(forward),
    retained = pinOwnedFormsForRewrite(page);
  try {
    page.paintContent(device, ID);
  } finally {
    retained.restoreResources();
  }
  device.close();
  output.close();
  writer.endPage();
  writer.close();
  const temp = new pdf.PdfFile(buf);
  let bytes;
  try {
    const p = temp.page(0),
      obj = p.getObject(),
      map = d.importer();
    preserveWrittenUnicode(sourceGlyphs, p);
    let stream = "";
    const cs = obj.lookup("Contents");
    const add = (s) => {
      const b = s.decodedBytes();
      stream += b.stringValue() + "\n";
    };
    if (cs.holdsList()) cs.eachEntry(add);
    else add(cs);
    const form = d.addStream(stream, {
      Type: "XObject",
      Subtype: "Form",
      BBox: map.importValue({ value: obj.inherited("MediaBox") }),
      Resources: retained.restoreMarkers(
        map.importValue({ value: obj.inherited("Resources") }),
      ),
      Matrix: pdf.Affine.compose(
        p.getTransform(),
        pdf.Affine.inverse(page.getTransform()),
      ),
    });
    // Replace content streams, not annotations/widgets or page-tree metadata.
    page.getObject().assign("Contents", d.addStream("", {}));
    page.getObject().assign("Resources", d.newDictionary());
    appendForm(d, page, form);
    const sb = d.serialize({ cleanup: "prune", deflateStreams: true });
    bytes = sb.asUint8Array().slice();
  } finally {
    temp.close();
  }
  const canonical = open(bytes, d._password || "");
  try {
    return { bytes: save(canonical, {}, false) };
  } finally {
    canonical.close();
  }
}
export function protect(d, opts) {
  if (
    !opts.remove &&
    (!opts.password || new TextEncoder().encode(opts.password).length > 127)
  )
    throw new Error("The password must be 1 to 127 UTF-8 bytes");
  const settings = {
    cleanup: "compact",
    deflateStreams: true,
    encryption: opts.remove ? "none" : "aes-256",
  };
  if (!opts.remove) {
    settings.userPassword = opts.password;
    settings.ownerPassword = opts.ownerPassword || opts.password;
    settings.permissions = -1;
  }
  const b = d.serialize(settings);
  const bytes = b.asUint8Array().slice();
  return { bytes };
}
export function ocrDocument(source, pages) {
  const d = new pdf.PdfFile();
  try {
    for (const [i, p] of pages.entries()) {
      d.insertPage(-1, d.addPage([0, 0, p.width, p.height], 0, {}, ""));
      for (const para of p.paragraphs) {
        // Layout of the scan (OcrPanel → ocrGeometry.seedForParagraph):
        // font, weight, CJK glyph pitch as tracking, alignment.
        const size = Math.max(3, para.size),
          style = {
            font: para.font === "Times-Roman" ? "Times-Roman" : "Helvetica",
            size,
            color: "#000000",
            bold: !!para.bold,
            italic: false,
          },
          cjk = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/,
          runs = [];
        for (const ch of para.text) {
          const tracked = para.tracking && cjk.test(ch);
          const last = runs[runs.length - 1];
          if (last && (last.tracked === tracked || ch === "\n" || ch === " ")) last.text += ch;
          else runs.push({ text: ch, tracked });
        }
        if (!runs.length) runs.push({ text: "", tracked: false });
        writeParagraph(d, i, {
          runs: runs.map((r) => ({
            text: r.text,
            style: r.tracked ? { ...style, tracking: para.tracking } : style,
          })),
          x: para.x,
          y: para.y,
          width: Math.max(para.width, size),
          angle: 0,
          lineHeight: para.lineHeight || size * 1.3,
          baseline: size,
          align: ["left", "center", "right", "justify"].includes(para.align) ? para.align : "left",
        });
      }
    }
    d.setDocInfo("Title", "OCR text layer copy");
    return { bytes: save(d) };
  } finally {
    d.close();
  }
}

/** Graft appearance-complete annotation dictionaries, preserving source crypto. */
export function applyAnnotations(
  d,
  { carrier, mapping = [], removeOrigins = [], layers = [] },
) {
  const kill = new Set(
    removeOrigins
      .map((id) => /^(\d+)R(?:\d*)$/.exec(id)?.[1])
      .filter(Boolean)
      .map(Number),
  );
  if (kill.size)
    for (let i = 0; i < d.pageCount(); i++) {
      const obj = d.pageRef(i),
        annots = obj.lookup("Annots");
      if (!annots.holdsList()) continue;
      annots.eachEntry((a) => {
        if (kill.has(a.objectNumber())) {
          const popup = a.lookup("Popup");
          if (popup.isReference()) kill.add(popup.objectNumber());
        }
      });
      // Replies and review states (/IRT pointing to the deleted annotation, possibly several levels deep) are deleted with it.
      // An edited annotation rewrites its whole discussion thread, and keeping the old ones would leave orphaned replies or
      // duplicate threads
      for (let grew = true; grew; ) {
        grew = false;
        annots.eachEntry((a) => {
          const irt = a.lookup("IRT");
          if (!kill.has(a.objectNumber()) && irt.isReference() && kill.has(irt.objectNumber())) {
            kill.add(a.objectNumber());
            const popup = a.lookup("Popup");
            if (popup.isReference()) kill.add(popup.objectNumber());
            grew = true;
          }
        });
      }
      const keep = d.newArray();
      annots.eachEntry((a) => {
        if (!kill.has(a.objectNumber())) keep.appendItem(a);
      });
      obj.assign("Annots", keep);
    }
  if (carrier) {
    const source = open(carrier),
      map = d.importer(),
      groups = markupGroups(d),
      used = new Map();
    try {
      for (const pair of mapping) {
        const dest = d.pageRef(pair.to),
          src = source.pageRef(pair.from),
          old = dest.lookup("Annots"),
          all = d.newArray();
        if (old.holdsList()) old.eachEntry((a) => all.appendItem(a));
        // Annotation number in the carrier -> annotation in the new document (the /IRT of replies and states points back to the
        // same new object instead of grafting another copy)
        const placed = new Map();
        src.lookup("Annots").eachEntry((a) => {
          const dict = d.newDictionary();
          a.eachEntry((value, key) => {
            if (key === "IRT" && value.isReference() && placed.has(value.objectNumber())) dict.assign(key, placed.get(value.objectNumber()));
            else if (key === "OC") {
              // Markup layers: one OCG per markup layer, shared with the file's own
              const mid = value.lookup("WrivyId").stringValue(),
                name = value.lookup("Name").stringValue();
              let ref = groups.byId.get(mid) || groups.byName.get(name);
              if (!ref) {
                ref = map.importValue({ value: value });
                groups.byId.set(mid, ref);
                groups.byName.set(name, ref);
              }
              used.set(mid, ref);
              dict.assign(key, ref);
            } else if (key !== "P") dict.assign(key, map.importValue({ value: value }));
          });
          dict.assign("P", dest);
          const added = d.addObject(dict);
          if (a.isReference()) placed.set(a.objectNumber(), added);
          all.appendItem(added);
        });
        dest.assign("Annots", all);
      }
      // ancestors of a used layer are listed too (their nesting shows)
      const byLayer = new Map(layers.map((l) => [l.id, l]));
      for (const mid of [...used.keys()]) {
        let p = byLayer.get(mid)?.parent;
        while (p && !used.has(p)) {
          const l = byLayer.get(p);
          if (!l) break;
          let ref = groups.byId.get(p) || groups.byName.get(l.name);
          if (!ref) {
            ref = d.addObject(d._toPDFObject({ Type: "OCG", Name: d.newString(l.name), WrivyMarkup: true, WrivyId: d.newString(p) }));
          }
          used.set(p, ref);
          p = l.parent;
        }
      }
      registerMarkupGroups(d, used, layers);
    } finally {
      source.close();
    }
  } else if (layers.length) {
    // nothing new to graft: still carry renames / visibility / nesting onto
    // the markup layers the file already has
    const groups = markupGroups(d),
      refs = new Map();
    for (const l of layers) {
      const ref = groups.byId.get(l.id) || groups.byName.get(l.name);
      if (ref) refs.set(l.id, ref);
    }
    registerMarkupGroups(d, refs, layers);
  }
  return { bytes: save(d, {}, false) };
}

/** Fallback font subsets the engine embedded earlier (ABCDEF+NotoSansSC, ABCDEF+Helvetica-Bold, ABCDEF+Times-Roman, ...;
 * subsets keep glyph ids) -> the shared full fallback font. On the next edit old and new text share one font, and a save
 * embeds only one subset (instead of one more for every edit). Only a subset with the same glyph count as the full font
 * counts as the same font. */
const BASE14_FAMILY = /^(Helvetica|Times|Courier)(-(Roman|Bold|Italic|Oblique|BoldItalic|BoldOblique))?$/;
function fallbackTwin(font) {
  if (!font || font.t3 || !font.embedded || !font.program?.sfnt || font.program.cff) return null;
  const name = font.pdf?.descendant?.lookup("BaseFont").nameValue() || font.pdf?.dict?.lookup("BaseFont").nameValue() || "";
  const m = /^[A-Z]{6}\+(.+)$/.exec(name);
  if (!m) return null;
  let key = null;
  if (/^NotoSansSC/.test(m[1]) && fallbackData) {
    key = "fallback";
    if (!sharedFonts.has(key)) sharedFonts.set(key, new pdf.Typeface("Noto Sans SC", fallbackData));
  } else if (BASE14_FAMILY.test(m[1]) && m[1] !== "Times") {
    key = m[1];
    if (!sharedFonts.has(key)) sharedFonts.set(key, new pdf.Typeface(key));
  }
  const twin = key && sharedFonts.get(key);
  if (!twin?.program?.sfnt || twin.program.cff || twin === font) return null;
  return twin.program.numGlyphs === font.program.numGlyphs ? twin : null;
}
function resolveGlyphs(runs, fonts) {
  importedFonts.forEach((f, n) => fonts.set(n, f));
  const chars = [],
    input = runs.flatMap((run) =>
      [...run.text.replace(/\r\n?/g, "\n")].map((c) => ({
        c,
        group: run.group,
        style: run.style,
      })),
    );
  let breaks = 0;
  for (let i = 0; i < input.length; i++) {
    const { c, style, group } = input[i];
    if (c === "\n") {
      chars.push({ c, style, group, hardBreak: true });
      breaks++;
      continue;
    }
    const original = fonts.get(style.fontId) || fonts.get(style.font);
    // Variation selectors, joiners and other invisible format characters
    // draw nothing: keep them in the text (ToUnicode) without a glyph,
    // instead of failing the edit for a "missing" glyph.
    if (ignorable(c) && !(original?.glyphForCodePoint(c) > 0)) {
      const prev = chars.at(-1);
      chars.push({
        c,
        group,
        style,
        font: prev?.font || fontFor({ ...style, font: "Helvetica", fontId: undefined }, "a", fonts, sharedFonts),
        gid: -1,
        advance: 0,
        transform: prev?.transform || [style.horizontalScale || 1, 0, 0, 1],
        paint: prev?.paint || { fill: style.color, alpha: 1, stroke: null, strokeWidth: 0 },
        breaks,
      });
      breaks = 0;
      continue;
    }
    const fontId =
      style.fontId || fonts._glyphs?.byPointer.get(original?.identityKey);
    const cluster = fonts._glyphs?.clusters
      .get(fontId + "|" + c)
      ?.find((g) =>
        [...g.unicode].every(
          (ch, j) =>
            input[i + j]?.c === ch &&
            JSON.stringify(input[i + j].style) === JSON.stringify(style),
        ),
      );
    const drawn = cluster || fonts._glyphs?.byCharacter.get(fontId + "|" + c);
    const usable =
      original &&
      !unembeddable.has(original) &&
      (!original.isBold() || style.bold) &&
      (!original.isItalic() || style.italic);
    let font =
      usable && drawn ? original : fontFor(style, c, fonts, sharedFonts);
    let gid =
      font === original && drawn ? drawn.gid : font.glyphForCodePoint(c);
    const viaOriginal = font === original;
    const twin = (viaOriginal || !drawn) && usable ? fallbackTwin(original) : null;
    if (twin && viaOriginal && gid > 0 && twin.glyphForCodePoint(c) === gid) font = twin;
    else if (twin && !viaOriginal && font === twin) gid = twin.glyphForCodePoint(c);
    const shear = style.italic && !font.isItalic() ? 0.2 : 0;
    const transform = [style.horizontalScale || 1, 0, -shear, 1];
    const paint = {
      fill: style.color,
      alpha: 1,
      stroke: style.bold && !font.isBold() ? style.color : null,
      strokeWidth: style.size * 0.022,
    };
    chars.push({
      c,
      group,
      unicode: viaOriginal ? cluster?.unicode : undefined,
      style,
      font,
      gid,
      advance:
        font.glyphAdvance(gid) * style.size * (style.horizontalScale || 1) +
        (style.tracking || 0),
      transform,
      paint,
      breaks,
    });
    breaks = 0;
    if (cluster && viaOriginal)
      for (const rest of [...cluster.unicode].slice(1)) {
        chars.push({
          c: rest,
          group,
          style,
          font,
          gid: -1,
          advance: 0,
          transform,
          paint,
          breaks: 0,
        });
        i++;
      }
  }
  return chars;
}
function originalGroup(a, payload) {
  return payload.ids?.length > 1
    ? combineParagraphs(
        payload.ids
          .map((id) => a.paragraphs.find((p) => p.id === id))
          .filter(Boolean),
      )
    : a.paragraphs.find((p) => payload.ids?.includes(p.id));
}
export function combine(d, index, ids, scale = 1.5) {
  const a = analyze(d, index, false);
  const paragraph = combineParagraphs(
    ids.map((id) => a.paragraphs.find((p) => p.id === id)).filter(Boolean),
  );
  return {
    paragraph: {
      ...paragraph,
      glyphs: paragraph.glyphs.map(({ font, ...g }) => g),
    },
    original: render(d, index, scale),
  };
}
/**
 * Invisible paragraphs (OCR text layer, every glyph at alpha 0) keep new text invisible after an edit. How new characters
 * are drawn is inherited from a character of the original paragraph with "the same character / the same style". In OCR
 * lines placed word by word, each word has its own horizontal scale and font size, so characters in a new word that do not
 * occur on the original line found no template with the same style and were drawn in black (visible).
 */
function keepInvisible(p, glyphs) {
  const src = (p?.glyphs || []).filter((g) => !g.hardBreak && !g.synthetic && g.c?.trim());
  if (!src.length || !src.every((g) => g.paint && g.paint.alpha === 0 && !(g.paint.stroke && (g.paint.strokeAlpha ?? 1) > 0))) return glyphs;
  for (const g of glyphs || [])
    if (!g.hardBreak && !(g.paint && g.paint.alpha === 0 && !(g.paint.stroke && (g.paint.strokeAlpha ?? 1) > 0)))
      g.paint = { fill: g.style?.color || "#000000", alpha: 0, stroke: null, strokeWidth: 0, strokeAlpha: 0 };
  return glyphs;
}
const ARABIC_JOINING = /[\u0620-\u064a\u066e-\u06d3\u06d5\u06fa-\u06ff\u0750-\u077f\u08a0-\u08ff\ufb50-\ufdff\ufe70-\ufefc]/;
/**
 * Alignment for re-shaping an existing PDF paragraph. The analysis records
 * "left" for most blocks (it only infers center), and the shaped layout has no
 * justify (it would put every line on the left edge). For a right-to-left
 * paragraph (Arabic, Hebrew: first strong character RTL) the original line
 * positions decide:
 *  - right edges flush (right-aligned, or justified with a short last line) or a
 *    single line → "start" (each bidi paragraph from its start side: right);
 *  - centres aligned with ragged edges → "center";
 *  - left edges flush with ragged right edges → keep "left".
 * "justify" → "start" for any direction (LTR: left, as before; RTL: the last
 * line sits on the right). Left-to-right paragraphs, centred / right paragraphs
 * and created text boxes (complexLayout, alignment chosen by the user) keep
 * their alignment.
 */
/* ---- Arabic paragraphs keep the style of each run after an edit ---------
 * The shaped path used to lay the whole paragraph out in Noto Naskh Regular
 * from the runs' bare styles: embedded fonts, bold lines and letter / word
 * spacing were lost. keepRunStyles works per character:
 *  - styles: each character takes the look of the original glyph it comes from
 *    (typed characters: the original glyph before them): bold when its font is
 *    a bold face (flag or name, e.g. "NewBasrahBold") or it was drawn as fake
 *    bold ("2 Tr" fill + stroke → fauxBold + the original stroke width), and
 *    the character spacing (Tc) / word spacing (Tw) measured on its original
 *    line (right-to-left aware; the analysis' own estimate assumes LTR order);
 *  - fixed glyphs (options.fixed of layoutShaped), per word:
 *    · an unchanged word keeps its original glyphs, font and positions
 *      (any embedded font: presentation-form or letter ToUnicode);
 *    · another word whose original font is presentation-form keyed (older
 *      PDFs: one glyph per positional form) and has every contextual form it
 *      needs (from the glyphs drawn on the page, the font-reuse path of
 *      resolveGlyphs) is drawn in that font;
 *    · otherwise it is shaped in the bundled face (bold face for bold runs,
 *      synthetic stroke for fake bold) with the run's spacing.
 */
let joiningForms = null;
/** letter → { isolated, final, initial, medial } code points of its
 * presentation forms (U+FB50–FDFF, U+FE80–FEFC; consecutive per letter). */
function joiningTable() {
  if (joiningForms) return joiningForms;
  const byLetter = new Map();
  for (const [lo, hi] of [
    [0xfb50, 0xfdff],
    [0xfe80, 0xfefc],
  ])
    for (let cp = lo; cp <= hi; cp++) {
      const d = presentationForm(cp);
      if (!d || d.length !== 1 || !/[\u0620-\u06ff]/.test(d)) continue;
      if (!byLetter.has(d)) byLetter.set(d, []);
      byLetter.get(d).push(cp);
    }
  joiningForms = new Map();
  for (const [letter, cps] of byLetter) {
    if (![1, 2, 4].includes(cps.length) || cps.some((c, i) => i && c !== cps[0] + i)) continue;
    const [isolated, final, initial, medial] = cps;
    joiningForms.set(letter, { isolated, final, initial, medial });
  }
  return joiningForms;
}
const letterOf = (ch) => {
  const d = presentationForm(ch.codePointAt(0));
  return d === null ? ch : d || ch;
};
/** Presentation-form candidates for each character of an Arabic word, in
 * context: [[form, base letter (isolated only)] | [ligature]]; null when a
 * character is neither a joining letter, a presentation form nor tatweel. */
export function contextualForms(word) {
  const table = joiningTable(),
    chars = [...word],
    letters = chars.map(letterOf);
  const joinsNext = (s) => s === "\u0640" || table.get(s.at(-1))?.initial !== undefined,
    joinsPrev = (s) => s === "\u0640" || table.has(s[0]);
  const out = [];
  for (let k = 0; k < chars.length; k++) {
    const l = letters[k];
    if (l === "\u0640") {
      out.push([chars[k]]);
      continue;
    }
    if (l.length > 1) {
      // a ligature (lam-alef …): only its own glyph
      if (![...l].every((c) => table.has(c))) return null;
      out.push([chars[k]]);
      continue;
    }
    const f = table.get(l);
    if (!f) return null;
    const jp = k > 0 && joinsNext(letters[k - 1]) && joinsPrev(l),
      jn = k < chars.length - 1 && joinsNext(l) && joinsPrev(letters[k + 1]);
    const cp = jp && jn ? f.medial : jp ? f.final : jn ? f.initial : f.isolated;
    if (cp === undefined) return null;
    // older PDFs often give the isolated form as the plain letter
    out.push(jp || jn ? [String.fromCodePoint(cp)] : [String.fromCodePoint(cp), l]);
  }
  return out;
}
const PRESENTATION = /[\ufb50-\ufdff\ufe70-\ufefc]/;
/** fontId → the font's drawn glyphs are keyed by presentation forms */
function presentationKeyed(fonts) {
  const g = fonts._glyphs;
  if (!g) return new Set();
  if (!g._presentation) {
    g._presentation = new Set();
    for (const d of g.drawn || []) if (PRESENTATION.test(d.c || "")) g._presentation.add(d.fontId);
  }
  return g._presentation;
}
/** An original font the complex writer can embed again. */
function reusableFont(fonts, font) {
  return (
    !!font &&
    typeof font.glyphForCodePoint === "function" &&
    !fonts._type3?.has(font.identityKey) &&
    !unembeddable.has(font) &&
    !!font.program &&
    !font.substitute
  );
}
const medianOf = (v) => {
  const s = [...v].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
};
/** Per original line: character spacing (by font + size) and word spacing,
 * measured from glyph positions in logical order, right to left. */
function rtlSpacing(a, p) {
  const glyphs = p?.glyphs || [],
    rowOf = (g) => Math.round(g.y * 2),
    advance = (g) => {
      const font = a.fonts.get(g.style?.fontId);
      if (!font || !(g.gid >= 0)) return null;
      return font.glyphAdvance(g.gid) * g.style.size * Math.hypot(g.transform?.[0] ?? 1, g.transform?.[1] ?? 0);
    };
  const track = new Map(),
    words = new Map(),
    rtlRows = new Set();
  const usable = (g) => g && !g.hardBreak && !g.synthetic && Number.isFinite(g.x) && Number.isFinite(g.y);
  for (let i = 0; i + 1 < glyphs.length; i++) {
    const g = glyphs[i],
      n = glyphs[i + 1];
    if (!usable(g) || !usable(n) || rowOf(g) !== rowOf(n)) continue;
    if (!g.c.trim() || !n.c.trim()) continue;
    if (!ARABIC_JOINING.test(g.c) || !ARABIC_JOINING.test(n.c)) continue;
    if (g.style.fontId !== n.style.fontId || Math.abs(g.style.size - n.style.size) > 0.01) continue;
    const adv = advance(n);
    if (adv === null || !(g.x > n.x)) continue;
    rtlRows.add(rowOf(g));
    const k = rowOf(g) + "|" + g.style.fontId + "|" + g.style.size;
    if (!track.has(k)) track.set(k, []);
    track.get(k).push(g.x - (n.x + adv));
  }
  const tracking = new Map();
  for (const [k, v] of track) {
    const t = v.length >= 2 ? medianOf(v) : 0;
    tracking.set(k, Math.abs(t) > 0.02 && Math.abs(t) < glyphs.find(Boolean)?.style?.size ? t : 0);
  }
  const trackingAt = (g) => tracking.get(rowOf(g) + "|" + g.style.fontId + "|" + g.style.size) || 0;
  for (let i = 1; i + 1 < glyphs.length; i++) {
    const sp = glyphs[i],
      prev = glyphs[i - 1],
      next = glyphs[i + 1];
    if (!usable(sp) || !usable(prev) || !usable(next) || sp.c.trim()) continue;
    if (rowOf(prev) !== rowOf(next) || rowOf(sp) !== rowOf(prev) || !rtlRows.has(rowOf(prev))) continue;
    if (!prev.c.trim() || !next.c.trim() || !(prev.x > next.x)) continue;
    const adv = advance(next),
      own = advance(sp);
    if (adv === null || own === null) continue;
    const t = trackingAt(next);
    const k = rowOf(prev);
    if (!words.has(k)) words.set(k, []);
    words.get(k).push(prev.x - (next.x + adv) - own - 2 * t);
  }
  const wordSpacing = new Map();
  for (const [k, v] of words) {
    const w = medianOf(v);
    wordSpacing.set(k, Math.abs(w) > 0.05 ? w : 0);
  }
  return {
    rtl: (g) => rtlRows.has(rowOf(g)),
    tracking: trackingAt,
    wordSpacing: (g) => wordSpacing.get(rowOf(g)) || 0,
  };
}
const STYLE_KEYS = ["fontId", "font", "size", "color", "bold", "italic", "horizontalScale"];
const sameBaseStyle = (x, y) => !!x && !!y && STYLE_KEYS.every((k) => (x[k] ?? null) === (y[k] ?? null));
export function keepRunStyles(a, p, payload, text) {
  // a new text box has no original look to keep
  if (!p || /\r/.test(text)) return null;
  const fonts = a.fonts,
    source = !p.complexLayout && p.glyphs?.length && p.glyphs.length === p.text?.length ? p.glyphs : null,
    old = source ? p.text : "";
  // new index → original index (-1: typed), from a word-level diff, so words
  // after an insertion still find their original glyphs
  const map = source ? alignText(old, text) : null;
  const direct = (i) => (map ? map[i] : -1);
  // a typed character looks like the original one before it (or after it)
  const anchor = (i) => {
    if (!map) return -1;
    for (let k = i; k >= 0; k--) if (map[k] >= 0) return map[k];
    for (let k = i + 1; k < text.length; k++) if (map[k] >= 0) return map[k];
    return -1;
  };
  const spacing = source ? rtlSpacing(a, p) : null;
  const styles = [];
  for (const run of payload.runs)
    for (let k = 0; k < run.text.length; k++) {
      const base = run.style,
        i = styles.length,
        o = anchor(i),
        at = o >= 0 ? source[o] : null,
        style = { ...base };
      // a space stands for the letters next to it on its line (its own font
      // / paint may differ: a separate space font, no stroke)
      const near = (j) => source?.[j] && source[j].c.trim() && Math.round(source[j].y * 2) === Math.round(at.y * 2) && source[j];
      const g = at && !at.c.trim() ? near(o - 1) || near(o + 1) || at : at;
      if (boldStyle(base)) style.bold = true;
      if (g && sameBaseStyle(at.style, base)) {
        const font = fonts.get(g.style.fontId);
        if (g.paint?.stroke && g.paint.fill && (g.paint.alpha ?? 1) > 0 && !isBoldFace(font, g.style.font)) {
          style.bold = true;
          style.fauxBold = true;
          if (g.paint.strokeWidth > 0) style.strokeWidth = g.paint.strokeWidth;
        }
        if (spacing.rtl(g)) {
          const ch = run.text[k];
          if (/\s/.test(ch) || ARABIC_JOINING.test(ch)) {
            const t = spacing.tracking(g);
            if (t) style.tracking = t;
            else delete style.tracking;
          }
          if (/\s/.test(ch)) {
            const w = spacing.wordSpacing(g);
            if (w) style.wordSpacing = w;
          }
        }
      }
      styles.push(style);
    }
  const runs = [];
  for (let i = 0; i < text.length; i++) {
    const lastRun = runs.at(-1);
    if (lastRun && JSON.stringify(lastRun.style) === JSON.stringify(styles[i])) lastRun.text += text[i];
    else runs.push({ ...payload.runs[0], text: text[i], style: styles[i] });
  }
  // fixed glyphs per word
  const fixed = new Array(text.length);
  const keyed = presentationKeyed(fonts);
  let id = 0;
  for (const m of text.matchAll(/\S+/g)) {
    const s = m.index,
      e = s + m[0].length;
    if (!ARABIC_JOINING.test(m[0])) continue;
    const word = copiedWord(a, source, old, text, s, e, direct, styles) || formWord(a, keyed, text, s, e, styles);
    if (!word) continue;
    word.id = id++;
    for (let i = s; i < e; i++) fixed[i] = word;
  }
  return { runs, fixed: id ? fixed : undefined };
}
/** Index map new text → old text (-1 = not in the old text): longest common
 * subsequence of words and spaces (\S+ / \s+), matched tokens map char by char. */
export function alignText(old, text) {
  const tok = (t) => [...t.matchAll(/\S+|\s+/g)].map((m) => ({ s: m.index, t: m[0] }));
  const A = tok(old),
    B = tok(text),
    n = A.length,
    m = B.length,
    map = new Int32Array(text.length).fill(-1);
  if (n * m > 4e6) return map;
  const L = new Uint16Array((n + 1) * (m + 1)),
    at = (i, j) => i * (m + 1) + j;
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      L[at(i, j)] = A[i].t === B[j].t ? L[at(i + 1, j + 1)] + 1 : Math.max(L[at(i + 1, j)], L[at(i, j + 1)]);
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (A[i].t === B[j].t) {
      for (let k = 0; k < B[j].t.length; k++) map[B[j].s + k] = A[i].s + k;
      i++;
      j++;
    } else if (L[at(i + 1, j)] >= L[at(i, j + 1)]) i++;
    else j++;
  }
  return map;
}
/** an unchanged word: its original glyphs at their original relative places */
function copiedWord(a, source, old, text, s, e, direct, styles) {
  if (!source) return null;
  const os = direct(s),
    oe = direct(e - 1) + 1;
  if (os < 0 || oe - os !== e - s || old.slice(os, oe) !== text.slice(s, e)) return null;
  for (let i = s; i < e; i++) if (direct(i) !== os + i - s) return null;
  if ((os > 0 && !/\s/.test(old[os - 1])) || (oe < old.length && !/\s/.test(old[oe]))) return null;
  const glyphs = source.slice(os, oe);
  const fontId = glyphs[0].style?.fontId,
    font = a.fonts.get(fontId),
    row = Math.round(glyphs[0].y * 2);
  if (!reusableFont(a.fonts, font)) return null;
  for (const [k, g] of glyphs.entries())
    if (
      g.hardBreak ||
      g.synthetic ||
      !(g.gid >= 0) ||
      !Number.isFinite(g.x) ||
      g.style?.fontId !== fontId ||
      Math.round(g.y * 2) !== row ||
      !sameBaseStyle(g.style, { ...styles[s + k], bold: g.style.bold })
    )
      return null;
  const y = glyphs[0].y;
  // advance = distance to the next glyph on the right (character spacing
  // included), so the advances add up to the word's width for line breaking
  const xs = glyphs.map((g) => g.x).sort((p, q) => p - q);
  return {
    font,
    fontName: font.getName(),
    clusters: glyphs.map((g, k) => {
      const next = xs.find((x) => x > g.x + 0.001);
      return {
        at: s + k,
        end: s + k + 1,
        x: g.x,
        advance: next === undefined ? g.width || 0 : next - g.x,
        draw: [{ gid: g.gid, x: g.x, y: g.y - y, paint: g.paint, transform: g.transform }],
      };
    }),
  };
}
/** another word, in its original presentation-form font when that font has
 * every contextual form (glyphs drawn on the page first, like resolveGlyphs) */
function formWord(a, keyed, text, s, e, styles) {
  const fonts = a.fonts,
    style = styles[s];
  for (let i = s; i < e; i++) if (JSON.stringify(styles[i]) !== JSON.stringify(style)) return null;
  const forms = contextualForms(text.slice(s, e));
  if (!forms) return null;
  // the run's font; a frame written by an earlier edit names it by its old
  // subset tag ("ABCDEF+Name"): any drawn font of the same name then
  const bare = (n) => (n || "").replace(/^[A-Z]{6}\+/, "");
  const candidates = [fonts.get(style.fontId), fonts.get(style.font)];
  if (style.font && !style.fontId)
    for (const [id, f] of fonts) if (/^page:/.test(id) && bare(f.getName?.()) === bare(style.font)) candidates.push(f);
  let font = null,
    gids = null;
  for (const f of new Set(candidates.filter(Boolean))) {
    if (!reusableFont(fonts, f)) continue;
    const fontId = fonts._glyphs?.byPointer.get(f.identityKey) || style.fontId;
    if (!fontId || !keyed.has(fontId)) continue;
    const got = [];
    for (const options of forms) {
      let gid = -1;
      for (const ch of options) {
        const drawn = fonts._glyphs?.byCharacter.get(fontId + "|" + ch);
        if (drawn && drawn.gid >= 0) gid = drawn.gid;
        else if (drawsGlyph(f, ch)) gid = f.glyphForCodePoint(ch);
        if (gid >= 0) break;
      }
      if (!(gid >= 0)) break;
      got.push(gid);
    }
    if (got.length === forms.length) {
      font = f;
      gids = got;
      break;
    }
  }
  if (!font) return null;
  const h = style.horizontalScale || 1,
    shear = style.italic && !font.isItalic() ? 0.2 : 0,
    stroke = style.fauxBold || (style.bold && !isBoldFace(font, style.font));
  const paint = {
    fill: style.color,
    alpha: 1,
    stroke: stroke ? style.color : null,
    strokeWidth: style.strokeWidth || style.size * 0.022,
  };
  // right to left: the last letter is drawn first (leftmost)
  const clusters = [];
  let x = 0;
  for (let k = gids.length - 1; k >= 0; k--) {
    const advance = font.glyphAdvance(gids[k]) * style.size * h + (style.tracking || 0);
    clusters.push({
      at: s + k,
      end: s + k + 1,
      x,
      advance,
      draw: [{ gid: gids[k], x, y: 0, paint, transform: [h, 0, -shear, 1] }],
    });
    x += advance;
  }
  return { font, fontName: font.getName(), clusters };
}
export function shapedAlign(p, payload, text) {
  const given = payload.align || "left";
  if (payload.writingMode && payload.writingMode !== "horizontal-tb") return given;
  if (given === "justify") return "start";
  if (given !== "left" || !p || p.complexLayout || (p.align || "left") !== "left") return given;
  const first = paragraphDirections(text, payload.direction)[0];
  if (!first || !(first.level & 1)) return given;
  const rows = lineEdges(p.glyphs);
  if (rows.length <= 1) return "start";
  const size = p.runs?.find((r) => r.style?.size)?.style.size || p.lineHeight || 12;
  const tol = Math.max(1, size * 0.15);
  const spread = (v) => Math.max(...v) - Math.min(...v);
  const ls = rows.map((r) => r.l),
    rs = rows.map((r) => r.r),
    cs = rows.map((r) => (r.l + r.r) / 2);
  if (spread(rs) <= tol) return "start";
  if (spread(ls) <= tol) return given;
  if (spread(cs) <= tol) return "center";
  return "start";
}
function makeProjection(a, payload) {
  let plan = makeProjectionInner(a, payload);
  if (payload.fitLines >= 1) plan = condenseToLines(a, payload, plan);
  return keepInvisible(originalGroup(a, payload), plan);
}
/** The line below a paragraph recognized in a scan is an image and cannot be pushed away. When an edit needs more lines than
 *  the original `payload.fitLines`, no extra line is wrapped; instead the glyph width is narrowed proportionally
 *  (horizontalScale, with CJK spacing scaled the same way):
 *  1. With hard breaks (recognized line ends): narrow only the lines that are wider than the original line, others unchanged;
 *  2. Still does not fit (or a soft-wrapped paragraph): one ratio for the whole paragraph, found by bisection so it just fits;
 *  If it still does not fit at CONDENSE_MIN, wrap as usual (better than squeezed text). Preview and write use the same function. */
const CONDENSE_MIN = 0.72;
function condenseToLines(a, payload, plan) {
  const n = payload.fitLines;
  if (spanExtent(plan).lines <= n || !(payload.width > 0)) return plan;
  const scaleStyle = (s, k) =>
    k >= 0.999
      ? s
      : {
          ...s,
          horizontalScale: Math.floor((s.horizontalScale || 1) * k * 1000) / 1000,
          ...(s.tracking ? { tracking: s.tracking * k } : {}),
        };
  // per hard line scale factors → runs split at the line ends
  const scaled = (perLine) => {
    const runs = [];
    let line = 0;
    for (const r of payload.runs) {
      const parts = r.text.split("\n");
      parts.forEach((t, j) => {
        if (j > 0) {
          runs.push({ ...r, text: "\n" });
          line++;
        }
        if (t) runs.push({ ...r, text: t, style: scaleStyle(r.style, perLine(line)) });
      });
    }
    return makeProjectionInner(a, { ...payload, runs });
  };
  const fits = (pl) => spanExtent(pl).lines <= n;
  const text = payload.runs.map((r) => r.text).join("");
  if (text.includes("\n")) {
    const chars = resolveGlyphs(payload.runs, a.fonts);
    const widths = [0];
    let tail = 0;
    for (const g of chars) {
      if (g.hardBreak) {
        widths[widths.length - 1] -= tail;
        widths.push(0);
        tail = 0;
        continue;
      }
      const w = g.advance || 0;
      widths[widths.length - 1] += w;
      tail = (g.c || "").trim() ? 0 : tail + w;
    }
    widths[widths.length - 1] -= tail;
    const ks = widths.map((w) => (w > payload.width + 0.05 ? (payload.width / w) * 0.995 : 1));
    if (ks.some((k) => k < 1) && ks.every((k) => k >= CONDENSE_MIN)) {
      const pl = scaled((i) => ks[i] ?? 1);
      if (fits(pl)) return pl;
    }
  }
  const low = scaled(() => CONDENSE_MIN);
  if (!fits(low)) return plan;
  let lo = CONDENSE_MIN,
    hi = 1,
    best = low;
  for (let i = 0; i < 7; i++) {
    const mid = (lo + hi) / 2,
      pl = scaled(() => mid);
    if (fits(pl)) {
      lo = mid;
      best = pl;
    } else hi = mid;
  }
  return best;
}
function makeProjectionInner(a, payload) {
  const p = originalGroup(a, payload),
    source = p?.glyphs || [];
  const nextText = payload.runs.map((r) => r.text).join("");
  let changedText = nextText;
  if (p && !p.complexLayout) {
    let first = 0,
      last = nextText.length,
      oldLast = p.text.length;
    while (first < last && first < oldLast && nextText[first] === p.text[first])
      first++;
    while (
      last > first &&
      oldLast > first &&
      nextText[last - 1] === p.text[oldLast - 1]
    ) {
      last--;
      oldLast--;
    }
    changedText =
      first === last && first === oldLast
        ? ""
        : nextText.slice(
            Math.max(0, first - 4),
            Math.min(nextText.length, last + 4),
          );
  }
  // Arabic letters join: one changed letter changes the forms of its
  // neighbours, and an old subset often has only the presentation-form glyphs
  // it used. Any change to a paragraph with Arabic reshapes it whole.
  if (
    p?.complexLayout ||
    requiresShaping(changedText, payload) ||
    (changedText && ARABIC_JOINING.test(nextText))
  ) {
    const align = shapedAlign(p, payload, nextText);
    // Arabic: keep each run's own look (original font where it can draw the
    // word, bold, character / word spacing) instead of one regular face
    const kept = ARABIC_JOINING.test(nextText) ? keepRunStyles(a, p, payload, nextText) : null;
    const laid = layoutShaped(kept ? kept.runs : payload.runs, {
      ...p,
      ...payload,
      align,
      fixed: kept?.fixed,
    });
    // an inferred RTL alignment is written into the new paragraph (frame
    // metadata), so a reopened file keeps it: "start" of an RTL paragraph = right
    if ((payload.align || "left") === "left" && align !== "left") laid.shapedAlign = align === "start" ? "right" : align;
    return laid;
  }
  const chars = resolveGlyphs(payload.runs, a.fonts);
  if (p?.segments?.length) assignGroups(source, chars);
  const oldByStyle = new Map(),
    templates = new Map();
  for (const g of source || [])
    if (!g.hardBreak && !g.synthetic) {
      if (!oldByStyle.has(g.group + "|" + g.style.fontId + "|" + g.c))
        oldByStyle.set(g.group + "|" + g.style.fontId + "|" + g.c, g);
      const key = [
        g.group,
        g.style.fontId,
        g.style.size,
        g.style.bold,
        g.style.italic,
        g.style.horizontalScale || 1,
      ].join("|");
      if (!templates.has(key)) templates.set(key, g);
    }
  for (const g of chars) {
    if (g.hardBreak) continue;
    const old =
      oldByStyle.get(g.group + "|" + g.style.fontId + "|" + g.c) ||
      templates.get(
        [
          g.group,
          g.style.fontId,
          g.style.size,
          g.style.bold,
          g.style.italic,
          g.style.horizontalScale || 1,
        ].join("|"),
      );
    if (
      old &&
      (old.style.horizontalScale || 1) === (g.style.horizontalScale || 1) &&
      old.style.bold === g.style.bold &&
      old.style.italic === g.style.italic
    ) {
      g.transform = old.transform;
      g.groupTransform = true;
      if (old.paint)
        g.paint = updatePaint(old.paint, old.style.color, g.style.color);
      g.advance =
        g.gid < 0
          ? 0
          : g.font.glyphAdvance(g.gid) *
              g.style.size *
              Math.hypot(g.transform[0], g.transform[1]) +
            (g.style.tracking || 0);
    }
  }
  // Keep each unchanged source glyph, including Unicode aliases and alternate GIDs.
  const same = (g, o) =>
    g &&
    o &&
    g.c === o.c &&
    g.gid < 0 === o.gid < 0 &&
    (g.unicode || g.c) === (o.unicode || o.c) &&
    [
      "fontId",
      "font",
      "size",
      "bold",
      "italic",
      "tracking",
      "horizontalScale",
    ].every((k) => (g.style[k] ?? null) === (o.style[k] ?? null));
  const inherit = (g, o) => {
    if (g.hardBreak) return;
    g.gid = o.gid ?? g.gid;
    g.transform = o.transform;
    g.groupTransform = true;
    if (o.paint) g.paint = updatePaint(o.paint, o.style.color, g.style.color);
    g.advance =
      g.gid < 0
        ? 0
        : g.font.glyphAdvance(g.gid) *
            g.style.size *
            Math.hypot(g.transform[0], g.transform[1]) +
          (g.style.tracking || 0);
  };
  let front = 0;
  while (
    front < chars.length &&
    front < (source?.length || 0) &&
    same(chars[front], source[front])
  ) {
    inherit(chars[front], source[front]);
    front++;
  }
  let end = chars.length - 1,
    oldEnd = (source?.length || 0) - 1;
  while (end >= front && oldEnd >= front && same(chars[end], source[oldEnd])) {
    inherit(chars[end], source[oldEnd]);
    end--;
    oldEnd--;
  }
  if (p?.segments?.length) {
    const resized = Math.abs(payload.width - p.width) > 0.001,
      ratio = payload.width / p.width;
    return flowGroup(source, chars, {
      ...payload,
      groupResized: resized,
      segments: resized
        ? p.segments.map((s) => ({
            ...s,
            x: s.x * ratio,
            width: Math.max(1, s.width * ratio),
          }))
        : p.segments,
    });
  }
  const sameParagraph =
    p &&
    payload.ids?.length === 1 &&
    ["width", "lineHeight", "align"].every(
      (k) =>
        (typeof payload[k] === "number" &&
          typeof p[k] === "number" &&
          Math.abs(payload[k] - p[k]) < 0.001) ||
        payload[k] === p[k],
    );
  // Justified paragraphs (the caller passes payload.justified = the aligned right edge) are wrapped again at natural glyph
  // widths from the line with the first change, then every line (except the last and those before a hard break) is
  // stretched to the right edge with word spacing and CJK spacing; lines before the change stay exactly as they were.
  if (sameParagraph && Number.isFinite(payload.justified) && !payload.reflow)
    return flowGlyphs(source, chars, { ...payload, align: "justify", justifyWidth: payload.justified });
  // Default edit (callers that choose their own layout pass autoFit:false to skip this), laid out like the original paragraph:
  //  - justified paragraphs: wrap again from the changed line and stretch to the original right edge (previously they were
  //    re-laid left aligned at natural width, and extra lines overlapped the next paragraph);
  //  - centred multi-line blocks (titles, author lists): each line stays the original line, and changed lines are centred again
  //    on the original centre (previously re-laid across lines, losing line breaks, CJK/Latin spacing and superscripts);
  //  - single lines (labels, table headers, page headers): if it fits, widen into free space instead of wrapping into two
  //    lines over the text below.
  const auto =
    sameParagraph &&
    !payload.reflow &&
    payload.autoFit !== false &&
    !Number.isFinite(payload.justified) &&
    !p.complexLayout &&
    !p.segments?.length &&
    !p.writingMode?.startsWith?.("vertical");
  if (auto && p.lineCount > 1 && !payload.angle) {
    // Analysis often records justified paragraphs as center (all line centres are the same): detect justification by the right edges first
    const R = autoJustified(a, p);
    if (R !== null) return flowGlyphs(source, chars, { ...payload, align: "justify", justifyWidth: R, shrinkSpaces: true });
  }
  if (auto && p.lineCount > 1 && p.align === "center") {
    // Changed lines may grow into the free space on the left and right (around the original centre); only beyond that are they
    // wrapped again as centred text
    let limit = payload.width;
    if (!payload.angle) {
      const { left, right } = spanBounds(a, p),
        c = p.x + payload.width / 2;
      limit = Math.max(limit, 2 * Math.min(c - left, right - c));
    }
    return keepRowsCentered(source, chars, payload, limit);
  }
  if (auto && p.lineCount === 1 && !chars.some((g) => g.hardBreak)) {
    const natural = chars.reduce((s, g) => s + (g.advance || 0), 0);
    if (natural > payload.width + 0.05) {
      let room;
      if (payload.angle) room = Math.max(payload.width * 1.3, rotatedRoom(a, p, payload));
      else {
        const { left, right } = spanBounds(a, p);
        const align = payload.align || "left";
        room =
          align === "center"
            ? 2 * Math.min(p.x + payload.width / 2 - left, right - p.x - payload.width / 2)
            : align === "right"
              ? p.x + payload.width - left
              : right - p.x;
      }
      // No room for another line below (wrapping would overlap the text below): the space on the right up to the page edge may be used
      if (
        !payload.angle &&
        natural > room + 0.05 &&
        (payload.align || "left") === "left" &&
        spaceBelow(a, p, p.x, p.x + payload.width, 1) < (payload.lineHeight || p.lineHeight || 12)
      )
        room = Math.max(room, a.model.width - 2 - p.x);
      if (natural <= room + 0.05) return flowGlyphs(source, chars, { ...payload, noWrap: true });
    }
  }
  // payload.reflow (editing a centred or right-aligned block) = lay out the whole paragraph again by its alignment instead of
  // keeping the original line starts
  if (sameParagraph && p.flowing && !payload.reflow) return flowAnchoredGlyphs(source, chars, { ...payload, continuous: true });
  const laid = flowGlyphs(sameParagraph ? source : [], chars, payload);
  // Multi-line blocks that are not continuous text (a numbered column with one item per line, a column of code comments):
  // wrapping them again would join the following lines into one that runs into other text on the right.
  // Instead, wrap only the changed line (before the text in its way on the right); other lines stay and move down in order
  if (auto && p.lineCount > 1 && !payload.angle && (payload.align || "left") === "left" && changedText)
    return keepRowsIfWider(a, p, source, chars, payload, laid, front, end, oldEnd) || laid;
  return laid;
}
/** The paragraph grew wider and ran into something on the right: when wrapping again overlaps more other text than before,
 *  switch to "wrap only the changed lines, before the original width or the text in the way on the right".
 *  If that does not fit either (still overlapping), keep the original layout. Returns null = no change. */
function keepRowsIfWider(a, p, source, chars, payload, laid, front, end, oldEnd) {
  const others = [];
  for (const q of a.paragraphs)
    if (q.id !== p.id)
      for (const c of q._chars || [])
        if ((c.c || "").trim() && c.quad && Math.max(c.quad[1], c.quad[5]) > p.rect[1] - 2 && Math.min(c.quad[1], c.quad[5]) < p.rect[3] + 2) {
          const xs = [c.quad[0], c.quad[2], c.quad[4], c.quad[6]],
            ys = [c.quad[1], c.quad[3], c.quad[5], c.quad[7]];
          others.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
        }
  if (!others.length) return null;
  const box = (g) => {
    const z = g.style?.size || 10;
    // Shrink by a small margin before comparing (neighbouring glyphs that only touch do not count as overlapping)
    return [p.x + g.x + (g.width || g.advance || 0) * 0.15, p.y + g.y - z * 0.6, p.x + g.x + (g.width || g.advance || 0) * 0.85, p.y + g.y - z * 0.1];
  };
  const hits = (gs, maxY = Infinity) => {
    let n = 0;
    for (const g of gs) {
      if (g.y > maxY || g.hardBreak || !Number.isFinite(g.x) || !Number.isFinite(g.y) || !(g.c || "").trim()) continue;
      const b = box(g);
      if (others.some((o) => o[0] < b[2] && o[2] > b[0] && o[1] < b[3] && o[3] > b[1])) n++;
    }
    return n;
  };
  // Only within the height of the original paragraph box (further down is handled by "push down / tighten line spacing")
  const bottom = p.rect[3] - p.y + 0.5;
  if (hits(laid, bottom) <= hits(source, bottom)) return null;
  // The original lines (split by baseline)
  const rows = [];
  source.forEach((g, i) => {
    if (g.hardBreak || !Number.isFinite(g.y)) return;
    let r = rows.at(-1);
    if (!r || Math.abs(r.y - g.y) > 0.6) rows.push((r = { y: g.y, i0: i, i1: i, l: Infinity, r: -Infinity }));
    r.i1 = i;
    if ((g.c || "").trim()) {
      r.l = Math.min(r.l, g.x);
      r.r = Math.max(r.r, g.x + (g.width || 0));
    }
  });
  if (rows.length < 2 || source.some((g) => g.hardBreak)) return null;
  const rowOf = (i) => rows.findIndex((r) => i >= r.i0 && i <= r.i1);
  const k0 = rowOf(Math.min(front, source.length - 1)),
    k1 = rowOf(Math.max(Math.min(oldEnd, source.length - 1), Math.min(front, source.length - 1)));
  if (k0 < 0 || k1 < k0) return null;
  const R0 = rows[k0],
    R1 = rows[k1];
  const z = Math.max(...chars.slice(front, end + 1).map((g) => g.style?.size || 0), R0 && source[R0.i0]?.style?.size || 0, 1);
  // Line spacing = median of the baseline differences of neighbouring lines (glyphs slightly offset within one line are not a line)
  const steps = rows.slice(1).map((r, i) => r.y - rows[i].y).filter((v) => v > z * 0.5).sort((u, v) => u - v);
  const pitch = steps.length ? steps[steps.length >> 1] : payload.lineHeight || p.lineHeight;
  // Text in the way on the right of a changed line (after the original line's right edge, within the same line height)
  let right = payload.width;
  const rowRight = Math.max(...rows.slice(k0, k1 + 1).map((r) => r.r));
  for (const o of others) {
    const top = p.y + R0.y - z * 0.8,
      bottom = p.y + R1.y + z * 0.2;
    if (o[1] < bottom && o[3] > top && o[0] >= p.x + rowRight - 0.5) right = Math.min(right, o[0] - p.x - 2);
  }
  const startX = Number.isFinite(R0.l) ? R0.l : 0;
  if (right - startX < z * 2) return null;
  // Before the changed lines: unchanged; the changed lines: wrapped from the original line start, before right;
  // lines after them: unchanged, moved down
  const keep = (g, o, dy = 0) => ({ ...g, gid: o.gid ?? g.gid, x: o.x, y: o.y + dy, width: o.width, transform: o.transform, paint: updatePaint(o.paint, o.style.color, g.style.color) || g.paint });
  const tailStart = R1.i1 + 1, // source index
    shift = chars.length - source.length;
  if (R0.i0 > front || tailStart + shift <= end) return null;
  const out = chars.slice(0, R0.i0).map((g, i) => keep(g, source[i]));
  const mid = flowGlyphs([], chars.slice(R0.i0, tailStart + shift), {
    ...payload,
    align: "left",
    justifyWidth: undefined,
    noWrap: false,
    width: right - startX,
    lineHeight: pitch,
    baseline: R0.y,
  }).map((g) => ({ ...g, x: g.x + startX }));
  out.push(...mid);
  const lastY = Math.max(...mid.filter((g) => Number.isFinite(g.y)).map((g) => g.y), R0.y);
  const dy = lastY - R1.y;
  for (let i = tailStart; i < source.length; i++) out.push(keep(chars[i + shift], source[i], dy));
  if (out.length !== chars.length) return null;
  return hits(out, bottom) < hits(laid, bottom) ? out : null;
}
/** Detecting justification for a default edit: the paragraph may start with one short line (a merged run-in heading such
 *  as "Abstract"). A paragraph that analysis recorded as center (all justified lines share the same centre) only counts
 *  when its last line is to the left; a few centred lines that happen to have the same width do not. */
function autoJustified(a, p) {
  const gs = p.glyphs || [];
  let R = justifiedRows(gs);
  if (R === null) {
    const y0 = gs.find((g) => Number.isFinite(g.y) && !g.hardBreak)?.y;
    const rest = gs.filter((g) => !Number.isFinite(g.y) || Math.abs(g.y - y0) > 0.6);
    if (rest.length && rest.length < gs.length) R = justifiedRows(rest);
  }
  if (R === null) return p.align === "center" ? null : justifyTarget(a, p);
  if (p.align === "center") {
    const rows = [...lineEdges(gs)].filter((r) => Number.isFinite(r.l));
    const ys = new Map();
    for (const g of gs) if (Number.isFinite(g.y) && (g.c || "").trim()) ys.set(Math.round(g.y * 2), g.y);
    const order = [...ys.keys()].sort((u, v) => u - v);
    const byKey = new Map();
    for (const g of gs)
      if (Number.isFinite(g.y) && (g.c || "").trim()) {
        const k = Math.round(g.y * 2);
        const r = byKey.get(k) || { l: Infinity, r: -Infinity };
        r.l = Math.min(r.l, g.x);
        r.r = Math.max(r.r, g.x + (g.width || 0));
        byKey.set(k, r);
      }
    const last = byKey.get(order.at(-1)),
      inner = order.slice(1, -1).map((k) => byKey.get(k));
    if (!last || !inner.length || !rows.length) return null;
    const left = Math.min(...inner.map((r) => r.l));
    if (Math.abs(last.l - left) > 1 && Math.abs(last.r - R) > 1) return null;
  }
  return R;
}
/** Editing a centred multi-line block: each line stays on its original line (new characters belong to the original line
 *  they are on), and changed lines are centred again on their original centre. */
function keepRowsCentered(source, chars, payload, limit = payload.width) {
  const laid = flowAnchoredGlyphs(source, chars, { ...payload, width: 1e6, continuous: false });
  const rowsOf = (list) => {
    const rows = [];
    for (const g of list) {
      if (!g || g.hardBreak || !Number.isFinite(g.x) || !Number.isFinite(g.y)) continue;
      let r = rows.find((r) => Math.abs(r.y - g.y) < Math.max(2, (g.style?.size || 10) * 0.65));
      if (!r) rows.push((r = { y: g.y, l: Infinity, r: -Infinity, items: [] }));
      r.items.push(g);
      if ((g.c || "").trim()) {
        r.l = Math.min(r.l, g.x);
        r.r = Math.max(r.r, g.x + (g.width || 0));
      }
    }
    return rows;
  };
  const oldRows = rowsOf(source);
  const newRows = rowsOf(laid);
  // A changed line is wider than the block: wrap again as centred text from this line on (so no line reaches past the text area)
  if (newRows.some((r) => r.r - r.l > limit + 1)) return flowGlyphs(source, chars, { ...payload, align: "center" });
  for (const row of newRows) {
    const o = oldRows.find((r) => Math.abs(r.y - row.y) < 1);
    if (!o || !Number.isFinite(o.l) || !Number.isFinite(row.l)) continue;
    if (Math.abs(o.l - row.l) < 0.01 && Math.abs(o.r - row.r) < 0.01) continue;
    const shift = (o.l + o.r) / 2 - (row.l + row.r) / 2;
    for (const g of row.items) g.x += shift;
  }
  return laid;
}
export function project(d, payload, analysis) {
  const a = analysis || analyze(d, payload.page, false),
    glyphs = makeProjection(a, payload),
    drawn = drawingGlyphs(glyphs);
  const png = renderGlyphs(drawn, payload, a.model, payload.scale || 1.5);
  // The on-screen region at screen resolution, from the same layout as the
  // base bitmap so both can be swapped in together.
  const detail = payload.detail
    ? optionalRegion(() =>
        renderGlyphRegion(drawn, payload, a.model, payload.detail),
      )
    : undefined;
  const substitutions = substitutionsOf(a, glyphs);
  const original = originalGroup(a, payload);
  return {
    glyphs: glyphs.map(({ font, ...g }) => g),
    png,
    detail,
    substitutions,
    unchanged: unchangedGroup(original, payload, glyphs),
    segments: glyphs.segments || original?.segments,
  };
}
/** Fonts a layout used instead of the ones its text asked for. */
function substitutionsOf(a, glyphs) {
  const substitutions = [];
  for (const g of glyphs) {
    if (!g.font || !g.c.trim()) continue;
    const requested = a.fonts.get(g.style.fontId) || a.fonts.get(g.style.font);
    if (requested && requested.identityKey === g.font.identityKey) continue;
    if (g.style.font === g.font.getName()) continue;
    let sub = substitutions.find(
      (s) => s.font === g.style.font && s.used === g.font.getName(),
    );
    if (!sub) {
      sub = { font: g.style.font, used: g.font.getName(), characters: "" };
      substitutions.push(sub);
    }
    if (!sub.characters.includes(g.c)) sub.characters += g.c;
  }
  return substitutions;
}
/** The font substitutions an edit with `payload` would make (layout only). */
export function projectionSubstitutions(d, payload, analysis) {
  const a = analysis || analyze(d, payload.page, false);
  return substitutionsOf(a, makeProjection(a, payload));
}

/** The layout of a projection without any raster: what an inline editor
 * needs to open at once (caret, selection), before its bitmaps exist. */
export function projectGlyphs(d, payload, analysis) {
  const a = analysis || analyze(d, payload.page, false),
    glyphs = makeProjection(a, payload);
  return {
    glyphs: glyphs.map(({ font, ...g }) => g),
    segments: glyphs.segments,
  };
}

/** Only the on-screen region of a projection (zoom / scroll without edits). */
export function projectDetail(d, payload, analysis, region) {
  const a = analysis || analyze(d, payload.page, false);
  return renderGlyphRegion(
    drawingGlyphs(makeProjection(a, payload)),
    payload,
    a.model,
    region,
  );
}

export function layers(d) {
  return layerModel(d);
}
export function editLayers(d, operation) {
  const layerId = changeLayers(d, operation);
  return {
    bytes: save(d),
    layerId,
    changedPages: Array.from({ length: d.pageCount() }, (_, i) => i + 1),
  };
}
// Reading and writing the PDF outline (/Outlines) and generating it from headings; the logic is in outline.mjs
export function outline(d) {
  return readOutline(d);
}
export function editOutline(d, tree) {
  const model = writeOutline(d, tree);
  return { bytes: save(d), changedPages: [], outline: model };
}
export function headingOutline(d, opts = {}) {
  return outlineHeadings(d, opts);
}
export function structure(d) {
  return structureModel(d);
}
export function editStructure(d, operation) {
  changeStructure(d, operation);
  return { bytes: save(d), changedPages: [] };
}

export function objects(d, index, path = [], options = {}) {
  const page = d.page(index);
  return objectModel(page, path, options);
}
/** Per-object transparent sprites for the 3D reorder view (read-only). */
export function objectSprites(d, index, path = [], ids = null, options = {}) {
  const page = d.page(index);
  return spritesOf(page, path, ids, { ...options, page: index });
}
export function editObject(d, index, path, objectId, operation) {
  const page = d.page(index);
  let result = { index: objectId };
  const operations =
    operation.type === "batch" ? operation.operations : [operation];
  if (!Array.isArray(operations) || operations.length > 50)
    throw new Error("Invalid object operation batch");
  for (const [i, op] of operations.entries())
    result = changeObject(page, path, result.index, op, operation.readback && i === operations.length - 1);
  reconcileStructure(d);
  return { bytes: save(d), ...result, changedPages: [index + 1] };
}

function subsetNewForms(d, forms) {
  if (!forms.length) return;
  const restores = forms.map((f) => holdReusedFonts(d, f));
  const temp = new pdf.PdfFile(),
    map = temp.importer();
  let canonical;
  try {
    const xs = temp.newDictionary();
    let contents = "";
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    forms.forEach((form, i) => {
      xs.assign("F" + i, map.importValue({ value: form }));
      contents += `q /F${i} Do Q\n`;
      const b = form.lookup("BBox").toNative();
      box[0] = Math.min(box[0], b[0]);
      box[1] = Math.min(box[1], b[1]);
      box[2] = Math.max(box[2], b[2]);
      box[3] = Math.max(box[3], b[3]);
    });
    temp.insertPage(-1, temp.addPage(box, 0, { XObject: xs }, contents));
    temp.subsetEmbeddedFonts();
    const buffer = temp.serialize({ cleanup: "prune", deflateStreams: true });
    canonical = open(buffer.asUint8Array().slice());
    const imported = d.importer();
    forms.forEach((form, i) =>
      form.assign(
        "Resources",
        imported.importValue({ value: canonical
            .pageRef(0)
            .lookup("Resources", "XObject", "F" + i, "Resources") }),
      ),
    );
  } finally {
    forms.forEach((f, i) => restores[i](f));
    canonical?.close();
    temp.close();
  }
}
const flowHelpers = {
  analyze,
  removeParagraphs,
  writeParagraph,
  render,
  renderGlyphs,
  subsetNewForms,
  rasterize,
  runPage,
  drawGlyphs,
  optionalRegion,
};
export function textFlows(d) {
  return flowModels(d);
}
export function prepareFlowDraft(d, payload) {
  return createFlowContext(d, payload, flowHelpers);
}
export function previewFlowDraft(d, context, payload) {
  return previewFlow(d, context, payload, flowHelpers);
}
export function previewFlowDetail(d, payload, region) {
  return previewFlowRegion(d, payload, region, flowHelpers);
}
export function editTextFlow(d, payload) {
  const result = writeFlow(d, payload, flowHelpers);
  return { ...result, bytes: save(d) };
}
export function removeTextFlow(d, id) {
  deleteFlow(d, id);
  return { bytes: save(d) };
}
export function geometry(d, index) {
  const p = d.page(index);
  const b = p.getBounds();
  return { width: b[2] - b[0], height: b[3] - b[1] };
}

// Preparation can use immutable analysis from an identical, normalized source
// revision rather than parsing/analyzing the same page a second time.
export function prepareAnalyzed(d, index, ids, analysis, scale = 1.5) {
  removeAnalyzed(d, index, ids, analysis);
  return render(d, index, scale);
}
/** The draft background: the page without the edited paragraphs. */
export function removeAnalyzed(d, index, ids, analysis) {
  const page = d.page(index);
  removeParagraphs(
    page,
    analysis.paragraphs.filter((p) => ids.includes(p.id)),
  );
}

export function previewObject(
  d,
  index,
  path,
  objectId,
  operations,
  scale = 1,
  detail = null,
  detailOnly = false,
) {
  const page = d.page(index);
  let result = { index: objectId };
  for (const operation of operations)
    result = changeObject(page, path, result.index, operation);
  return {
    ...(detailOnly ? {} : { png: render(d, index, scale) }),
    ...(detail
      ? {
          detail: detailOnly
            ? renderPageRegion(d, index, detail)
            : optionalRegion(() => renderPageRegion(d, index, detail)),
        }
      : {}),
    ...geometry(d, index),
  };
}

/* ---- text boxes, multi-page redaction, link operations ---- */
import { findTextBoxes as findTextBoxesIn, pageSizes as pageSizesIn, redactRegionsOn, linkOperationsOn, listLinks as listLinksIn, cleanDocumentText } from "./redact-text.mjs";
/** Read-only: matches of `query` with their exact glyph boxes (display pt). */
export function findTextBoxes(d, query, opts) {
  return findTextBoxesIn(d, query, opts);
}
export function pageSizes(d, indices) {
  return { pages: pageSizesIn(d, indices) };
}
/** True redaction of several pages in one write (see redact-text.mjs). */
export function redactRegions(d, perPage, opts) {
  requireRedactable(d);
  const r = redactRegionsOn(d, perPage, opts);
  // opts.clean = [{find,...}] -> the same strings in outline titles, document info and XMP are also replaced with [redacted]
  const cleaned = opts?.clean?.length ? cleanDocumentText(d, opts.clean) : null;
  if (cleaned && !perPage.some((p) => p.rects?.length) && !cleaned.outline && !cleaned.info.length && !cleaned.xmp && !cleaned.annotations && !cleaned.form_fields) return { ...r, cleaned, changedPages: [] };
  return { ...r, ...(cleaned ? { cleaned } : {}), bytes: save(d) };
}
/** Read only: whether outline titles, document info or XMP contain these strings (a check without changes before cleaning document text) */
export function documentTextHits(d, finds) {
  return cleanDocumentText(d, finds, { dryRun: true });
}
export function listLinks(d, indices) {
  return listLinksIn(d, indices);
}
/** Several link create / update / delete operations in one write. */
export function editLinks(d, ops) {
  linkOperationsOn(d, ops);
  reconcileStructure(d);
  return { bytes: save(d) };
}

/* ------------------------------------------------------------------ */
/* Adds an invisible OCR text layer on the original page.     */
/* ------------------------------------------------------------------ */
function ocrMeasure(text, style) {
  const chars = resolveGlyphs([{ text, style }], new Map());
  return chars.reduce((a, c) => a + (c.hardBreak ? 0 : c.advance || 0), 0);
}
/**
 * Places text word by word using the OCR word rectangles (so highlights and selections land on the words, also in English
 * serif scans).
 * words = [{ text, rect }] (display space pt); each word (with the space after it) is scaled horizontally to its own box,
 * and the glyphs are placed with explicit positions at the start of the box.
 * Words get slightly different font sizes (0.001 pt apart) so that pdf.js makes each word its own text item: the text layer
 * scales each item as a whole and positions the characters inside an item with the browser font's widths, so on a serif
 * scan a whole line would drift by half a letter to a full letter. Lines with only CJK text (no Latin letters or digits)
 * do not use this: scaling the whole line evenly is already accurate.
 * If the words do not add up to the line's text (truncated, out of order) -> null, and the whole line is scaled instead.
 */
function ocrWordPlan(text, words, g) {
  if (!Array.isArray(words) || !words.length || !/[A-Za-z0-9]/.test(text)) return null;
  const ws = [];
  for (const wd of words) {
    const t = String(wd?.text || "").replace(/\s+/g, "");
    const r = wd?.rect;
    if (!t || !Array.isArray(r) || r.length !== 4 || !r.every(Number.isFinite)) return null;
    ws.push({ t, x0: Math.max(g.x0, Math.min(r[0], r[2])), x1: Math.min(g.x1, Math.max(r[0], r[2])) });
  }
  // Words are found in order in the line text; whitespace between two words -> the word gets a trailing space
  let at = 0;
  const seps = [];
  for (const [k, wd] of ws.entries()) {
    const i = text.indexOf(wd.t, at);
    if (i < 0 || (k === 0 && text.slice(0, i).trim()) || (k > 0 && text.slice(at, i).trim())) return null;
    if (k > 0) seps.push(/\s/.test(text.slice(at, i)));
    at = i + wd.t.length;
  }
  if (text.slice(at).trim()) return null;
  for (let k = 1; k < ws.length; k++) if (ws[k].x0 < ws[k - 1].x0 - 0.5) return null;
  const runs = [],
    starts = [];
  ws.forEach((wd, k) => {
    const last = k === ws.length - 1;
    const sp = !last && seps[k];
    const t = wd.t + (sp ? " " : "");
    let end = last ? wd.x1 : ws[k + 1].x0;
    if (!(end > wd.x0 + 0.2)) end = Math.max(wd.x1, wd.x0 + 0.2);
    const box = end - wd.x0;
    // The 0.001 pt size difference only makes pdf.js split the items; it is not visible
    let size = g.size + (k % 2) * 0.001;
    const natural = ocrMeasure(t, { font: g.font, size, color: "#000000", bold: false, italic: false });
    let hs = natural > 0 ? box / natural : 1;
    if (hs < 0.35) {
      size = Math.max(1, size * (hs / 0.35)) + (k % 2) * 0.001;
      hs = 0.35;
    }
    hs = Math.min(3, hs);
    const style = { font: g.font, size, color: "#000000", bold: false, italic: false };
    if (Math.abs(hs - 1) > 0.005) style.horizontalScale = hs;
    runs.push({ text: t, style });
    starts.push(wd.x0 - g.x0);
  });
  // Explicit positions: every visible character (like the positions in writeParagraph)
  const chars = resolveGlyphs(runs, new Map());
  const positions = [];
  let ci = 0;
  runs.forEach((run, k) => {
    let x = starts[k];
    for (let j = 0; j < [...run.text].length; j++, ci++) {
      const ch = chars[ci];
      if (!ch || ch.c === "\n") return;
      const adv = ch.advance || 0;
      positions.push({ x, y: g.baseline, width: adv });
      x += adv;
    }
  });
  if (positions.length !== chars.filter((c) => c.c !== "\n").length) return null;
  return { runs, positions };
}
/**
 * pages = [{ page: 0-based, lines: [{ text, rect: [x0,y0,x1,y1] display space pt (top-left origin) }] }].
 * Each line is written as one text paragraph (as in writeParagraph: a form XObject plus a layout record, so it can later be
 * searched, selected and partly edited like body text), in render mode 3 (invisible), with the bundled Noto Sans SC
 * (OFL 1.1, subset on save; covers CJK and Latin), falling back to Helvetica (Liberation Sans, OFL) when it is missing.
 * The font size follows the line height and is then scaled horizontally to the width, so the selection box lines up with the
 * text in the image; lines with words (OCR word rectangles) and Latin letters or digits are placed word by word (ocrWordPlan).
 * Lines that already have visible or invisible text (overlapping existing text) are skipped.
 * Returns { added, skipped, changedPages, bytes }; if no line was added, no bytes are returned (runOperation does not commit).
 */
export function addInvisibleText(d, pages, opts = {}) {
  let added = 0,
    skipped = 0;
  const changedPages = [];
  for (const pg of pages || []) {
    const index = pg.page;
    if (!(index >= 0 && index < d.pageCount())) throw new Error("ENGINE_RANGE: page index out of range");
    // Existing text (a real text layer or an OCR layer added before): overlapping lines are not written again, so the same line does not appear twice
    let existing = [];
    if (opts.skipExisting !== false) {
      try {
        existing = analyze(d, index, false).paragraphs.map((q) => q.rect);
      } catch {
        existing = [];
      }
    }
    let n = 0;
    for (const ln of pg.lines || []) {
      const text = String(ln?.text || "").replace(/\s+/g, " ").trim();
      const r = ln.rect;
      if (!text || !Array.isArray(r) || r.length !== 4 || !r.every(Number.isFinite)) {
        skipped++;
        continue;
      }
      const x0 = Math.min(r[0], r[2]),
        x1 = Math.max(r[0], r[2]),
        y0 = Math.min(r[1], r[3]),
        y1 = Math.max(r[1], r[3]);
      const w = x1 - x0,
        h = y1 - y0;
      if (w < 1 || h < 1) {
        skipped++;
        continue;
      }
      const hit = existing.some((q) => {
        const iw = Math.min(q[2], x1) - Math.max(q[0], x0),
          ih = Math.min(q[3], y1) - Math.max(q[1], y0);
        return iw > 0 && ih > 0 && iw * ih > 0.5 * w * h;
      });
      if (hit) {
        skipped++;
        continue;
      }
      const font = fallbackData ? "Noto Sans SC" : "Helvetica";
      const size = Math.max(2, Math.min(h * 0.86, 200));
      const baseline = Math.min(h, (h + size * 0.72) / 2);
      // The separators between lines are not written into the PDF (pdf.js ignores trailing space glyphs): readers add hasEOL by position
      const plan = ocrWordPlan(text, ln.words, { x0, x1, y0, y1, size, font, baseline });
      if (plan) {
        writeParagraph(d, index, { runs: plan.runs, positions: plan.positions, x: x0, y: y0, width: w + size * 2, angle: 0, lineHeight: h, baseline, align: "left", invisible: true });
      } else {
        let lsize = size;
        const style = { font, size: lsize, color: "#000000", bold: false, italic: false };
        // Fit the width with horizontal scaling (the same effect as Tz, stretching glyphs and advances together), not character
        // spacing: character spacing makes pdf.js insert spaces between characters, so whole words cannot be found
        const natural = ocrMeasure(text, style);
        let hs = natural > 0 ? w / natural : 1;
        if (hs < 0.5) {
          lsize = Math.max(1, lsize * (hs / 0.5));
          style.size = lsize;
          hs = 0.5;
        }
        hs = Math.min(2, hs);
        if (Math.abs(hs - 1) > 0.01) style.horizontalScale = hs;
        writeParagraph(d, index, {
          runs: [{ text, style }],
          x: x0,
          y: y0,
          // One line is written as one line: leave some width to spare so it does not wrap
          width: w + lsize * 2,
          angle: 0,
          lineHeight: h,
          baseline: Math.min(h, (h + lsize * 0.72) / 2),
          align: "left",
          invisible: true,
        });
      }
      added++;
      n++;
    }
    if (n) changedPages.push(index + 1);
  }
  if (!added) return { added, skipped, changedPages: [] };
  reconcileStructure(d);
  return { added, skipped, changedPages, bytes: save(d) };
}

// ---------------------------------------------------------------------------
// Optimization estimate / digital signatures / PDF/A-2b / incremental updates

/** Optimization estimate: runs the optimization on this (temporarily opened) document and returns only sizes and the report, no bytes. */
export function optimizePreview(d, options = {}) {
  const signed = isSigned(d);
  const before = d.bytes?.length ?? 0;
  const { report } = optimizeDocument(d, options);
  const bytes = save(d, { mergeStreams: options.removeUnused !== false, packObjects: options.objectStreams !== false }, options.subsetFonts !== false, true);
  const noGain = bytes.length >= before;
  return { report: { ...report, before, after: noGain ? before : bytes.length, no_gain: noGain }, signed };
}
/** Lists digital signatures (read only): integrity, signature value, certificate chain, whether the document changed after signing */
export function listSignatures(d) {
  return listSignaturesIn(d, d.bytes);
}
/** Whether the document has digital signatures (is signed) */
export function signedState(d) {
  return { signed: isSigned(d) };
}
/** Exports a PDF/A-2b copy (full rewrite, not encrypted). opts.now: ISO time (deterministic). */
export function exportPdfA(d, opts = {}) {
  const before = d.bytes?.length ?? 0;
  const report = preparePdfA(d, {
    now: opts.now,
    producer: opts.producer,
    signed: isSigned(d),
    formAppearances: (doc) => formAppearances(doc, { mode: "missing" }),
  });
  const bytes = save(d, { encryption: "none" }, true, true);
  return { bytes, report: { ...report, conformance: "PDF/A-2b", conformant_by_construction: report.errors.length === 0, before, after: bytes.length } };
}
/** Incremental update: d = new bytes from a full rewrite (for example pdf-lib output after writing annotations), args[0] = original bytes.
 *  When the original bytes carry digital signatures, the difference is written as an incremental update after the original
 *  bytes (signatures stay intact); otherwise { bytes: null } is returned. */
export function incrementalOver(d, baseBytes) {
  const base = open(baseBytes instanceof Uint8Array ? baseBytes : new Uint8Array(baseBytes), d._password || "");
  try {
    if (!isSigned(base)) return { bytes: null };
    const out = incrementalFrom(base, d);
    if (!out) return { bytes: null, reason: "encrypted" };
    return { bytes: out === base.bytes ? out.slice() : out };
  } finally {
    base.close();
  }
}

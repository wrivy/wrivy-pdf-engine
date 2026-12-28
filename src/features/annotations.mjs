// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Annotation model: list, add and remove markup annotations (highlight,
// underline, strike-out, ink, rectangle, ellipse, line, note, free text).
// Coordinates are display-space points (top-left origin, y down, rotation
// applied). Every annotation written here carries an appearance stream, so
// it looks the same in every viewer.
import { PdfEngineError, invalid } from "../errors.mjs";
import { checkRect, isRect } from "../internal/shared.mjs";

const TYPES = {
  Highlight: "highlight",
  Underline: "underline",
  StrikeOut: "strikeout",
  Squiggly: "squiggly",
  Ink: "ink",
  Square: "rectangle",
  Circle: "ellipse",
  Line: "line",
  Text: "note",
  FreeText: "freeText",
  Stamp: "stamp",
  Polygon: "polygon",
  PolyLine: "polyline",
  Caret: "caret",
  FileAttachment: "fileAttachment",
  Sound: "sound",
  Redact: "redact",
};
export const WRITABLE = ["highlight", "underline", "strikeout", "squiggly", "ink", "rectangle", "ellipse", "line", "note", "freeText"];
const SUBTYPE = Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [v, k]));

const f3 = (v) => {
  const r = Math.round((Number.isFinite(v) ? v : 0) * 1000) / 1000;
  return Object.is(r, -0) ? "0" : String(r);
};
export function parseColor(c, what = "color") {
  if (c == null) return null;
  if (typeof c !== "string" || !/^#[0-9a-fA-F]{6}$/.test(c)) throw invalid(`${what} must be a #RRGGBB string.`);
  return [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255);
}
export function hexColor(arr) {
  if (!Array.isArray(arr) || !arr.length) return undefined;
  let rgb = arr;
  if (arr.length === 1) rgb = [arr[0], arr[0], arr[0]];
  else if (arr.length === 4) rgb = [0, 1, 2].map((i) => 1 - Math.min(1, arr[i] + arr[3]));
  return (
    "#" +
    rgb
      .slice(0, 3)
      .map((v) =>
        Math.round(Math.max(0, Math.min(1, v)) * 255)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
/** PDF date "D:YYYYMMDDHHmmSSOHH'mm" → ISO 8601 (or the raw string). */
export function isoDate(s) {
  if (typeof s !== "string" || !s) return s || undefined;
  const m = /^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?([Zz+-])?(\d{2})?'?(\d{2})?'?/.exec(s);
  if (!m) return s;
  const [, y, mo = "01", d = "01", h = "00", mi = "00", se = "00", z, zh, zm] = m;
  const tz = !z || z === "Z" || z === "z" ? "Z" : `${z}${zh ?? "00"}:${zm ?? "00"}`;
  const iso = `${y}-${mo}-${d}T${h}:${mi}:${se}${tz}`;
  return Number.isNaN(Date.parse(iso)) ? s : iso;
}
export function pdfDate(value) {
  const t = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(t.getTime())) return typeof value === "string" ? value : "";
  const p = (n) => String(n).padStart(2, "0");
  return `D:${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}${p(t.getUTCHours())}${p(t.getUTCMinutes())}${p(t.getUTCSeconds())}Z`;
}

function annotsOf(page) {
  const a = page.getObject().lookup("Annots");
  return a.holdsList() ? a : null;
}
/** Stable id: /NM when present, else "#<index in /Annots>". */
function idOf(obj, index) {
  const nm = obj.lookup("NM");
  return nm.holdsString() && nm.stringValue() ? nm.stringValue() : `#${index}`;
}

export function listAnnotations(K, d, pages) {
  const out = [];
  for (const index of pages) {
    const page = d.page(index);
    const annots = annotsOf(page);
    if (!annots) continue;
    for (let i = 0; i < annots.length; i++) {
      const obj = annots.lookup(i);
      if (!obj.holdsDictionary()) continue;
      const subtype = obj.lookup("Subtype").nameValue();
      if (!subtype || subtype === "Widget" || subtype === "Popup" || subtype === "Link") continue;
      const wrapped = page.getAnnotations().find((a) => sameRef(a.getObject(), obj));
      if (!wrapped) continue;
      const m = obj.lookup("M");
      const item = {
        page: index,
        id: idOf(obj, i),
        type: TYPES[subtype] ?? subtype.charAt(0).toLowerCase() + subtype.slice(1),
        subtype,
        rect: wrapped.getRect(),
      };
      const color = hexColor(wrapped.getColor());
      if (color) item.color = color;
      const contents = wrapped.getContents();
      if (contents) item.contents = contents;
      const author = wrapped.getAuthor();
      if (author) item.author = author;
      if (m.holdsString()) item.modified = isoDate(m.stringValue());
      const opacity = wrapped.getOpacity();
      if (opacity < 1) item.opacity = opacity;
      if (subtype === "FreeText" || subtype === "Text") item.text = contents;
      out.push(item);
    }
  }
  return out;
}

function sameRef(a, b) {
  if (a.isReference() && b.isReference()) return a.objectNumber() === b.objectNumber();
  return a.dereference() === b.dereference();
}

/** Display point → PDF user space. */
function mapper(K, page) {
  const m = K.pdf.Affine.inverse(page.getTransform());
  return ([x, y]) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
}
const bboxOf = (pts, pad = 0) => {
  const xs = pts.map((p) => p[0]),
    ys = pts.map((p) => p[1]);
  return [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad];
};
const unionRect = (rects) => [
  Math.min(...rects.map((r) => Math.min(r[0], r[2]))),
  Math.min(...rects.map((r) => Math.min(r[1], r[3]))),
  Math.max(...rects.map((r) => Math.max(r[0], r[2]))),
  Math.max(...rects.map((r) => Math.max(r[1], r[3]))),
];
const norm = (r) => [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
const point = (p, what) => {
  if (!Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite)) throw invalid(`${what} must be [x, y] with finite numbers.`);
  return p;
};
const rgbOps = (c, stroke) => `${c.map(f3).join(" ")} ${stroke ? "RG" : "rg"}`;

function setAppearance(d, obj, pdfBox, content, resources) {
  const stream = d.addStream(new TextEncoder().encode(content), {
    Type: "XObject",
    Subtype: "Form",
    BBox: pdfBox.map((v) => d.newReal(v)),
    Matrix: [1, 0, 0, 1, 0, 0],
    ...(resources ? { Resources: resources } : {}),
  });
  obj.assign("AP", { N: stream });
}

/**
 * Adds one annotation. Returns its id.
 * @param {any} K kernel
 * @param {any} d opened document
 * @param {number} index 0-based page
 * @param {any} input AnnotationInput
 * @param {Uint8Array} fallbackFont bytes of the bundled Unicode font (free text)
 */
export function addAnnotation(K, d, index, input, fallbackFont) {
  if (!input || typeof input !== "object") throw invalid("annotation must be an object.");
  if (!WRITABLE.includes(input.type)) throw invalid(`Unknown annotation type "${input.type}".`);
  const subtype = SUBTYPE[input.type];
  const page = d.page(index);
  const toPdf = mapper(K, page);
  const color = parseColor(input.color) ?? DEFAULT_COLOR[input.type];
  const width = input.width ?? 1;
  if (!Number.isFinite(width) || width < 0) throw invalid("width must be a non-negative number.");
  const annot = page.createAnnotation(subtype);
  const obj = annot.getObject();
  const id = crypto.randomUUID();
  obj.assign("NM", d.newString(id));
  obj.assign("M", d.newString(pdfDate(new Date())));
  if (input.author) obj.assign("T", d.newString(String(input.author)));
  if (input.contents != null && input.type !== "freeText" && input.type !== "note")
    annot.setContents(String(input.contents));
  if (input.opacity != null) {
    if (!(input.opacity >= 0 && input.opacity <= 1)) throw invalid("opacity must be between 0 and 1.");
    annot.setOpacity(input.opacity);
  }
  const opacity = input.opacity != null && input.opacity < 1 ? input.opacity : 1;
  const gs = (extra = {}) => ({ ExtGState: { G0: { Type: "ExtGState", CA: d.newReal(opacity), ca: d.newReal(opacity), ...extra } } });
  switch (input.type) {
    case "highlight":
    case "underline":
    case "strikeout":
    case "squiggly": {
      const rects = Array.isArray(input.quads) ? input.quads : null;
      if (!rects?.length || !rects.every(isRect)) throw invalid("quads must be a non-empty array of [x0, y0, x1, y1] rectangles.");
      const quads = rects.map((r) => {
        const [x0, y0, x1, y1] = norm(r);
        return [x0, y0, x1, y0, x0, y1, x1, y1];
      });
      annot.setQuadPoints(quads);
      annot.setRect(unionRect(rects));
      annot.setColor(color);
      const parts = ["q", "/G0 gs"];
      const pdfPts = [];
      for (const r of rects) {
        const [x0, y0, x1, y1] = norm(r);
        const h = y1 - y0;
        if (input.type === "highlight") {
          const pts = [toPdf([x0, y0]), toPdf([x1, y0]), toPdf([x1, y1]), toPdf([x0, y1])];
          pdfPts.push(...pts);
          parts.push(rgbOps(color, false), `${f3(pts[0][0])} ${f3(pts[0][1])} m`, ...pts.slice(1).map((p) => `${f3(p[0])} ${f3(p[1])} l`), "h f");
        } else {
          const lw = Math.max(0.5, h * 0.07);
          const y = input.type === "strikeout" ? (y0 + y1) / 2 : y1 - lw;
          const a = toPdf([x0, y]),
            b = toPdf([x1, y]);
          pdfPts.push(toPdf([x0, y0]), toPdf([x1, y1]));
          parts.push(rgbOps(color, true), `${f3(lw)} w`, `${f3(a[0])} ${f3(a[1])} m ${f3(b[0])} ${f3(b[1])} l S`);
        }
      }
      parts.push("Q");
      const box = bboxOf(pdfPts, 1);
      setAppearance(d, obj, box, parts.join("\n"), gs(input.type === "highlight" ? { BM: "Multiply" } : {}));
      break;
    }
    case "ink": {
      const strokes = input.strokes;
      if (!Array.isArray(strokes) || !strokes.length || !strokes.every((s) => Array.isArray(s) && s.length >= 1))
        throw invalid("strokes must be a non-empty array of point lists.");
      const pdfStrokes = strokes.map((s) => s.map((p) => toPdf(point(p, "stroke point"))));
      obj.assign(
        "InkList",
        pdfStrokes.map((s) => s.flatMap((p) => [d.newReal(p[0]), d.newReal(p[1])])),
      );
      annot.setColor(color);
      annot.setBorderWidth(width);
      const all = strokes.flat();
      annot.setRect(bboxOf(all, width / 2 + 1));
      const parts = ["q", "/G0 gs", rgbOps(color, true), `${f3(width)} w 1 J 1 j`];
      for (const s of pdfStrokes) {
        parts.push(`${f3(s[0][0])} ${f3(s[0][1])} m`);
        for (const p of s.length > 1 ? s.slice(1) : [s[0]]) parts.push(`${f3(p[0])} ${f3(p[1])} l`);
        parts.push("S");
      }
      parts.push("Q");
      setAppearance(d, obj, bboxOf(pdfStrokes.flat(), width / 2 + 1), parts.join("\n"), gs());
      break;
    }
    case "rectangle":
    case "ellipse": {
      annot.setRect(norm(checkRect(input.rect, "rect")));
      if (color) annot.setColor(color);
      else obj.removeEntry("C");
      const fill = parseColor(input.fill, "fill");
      if (fill) annot.setInteriorColor(fill);
      annot.setBorderWidth(width);
      annot.update();
      break;
    }
    case "line": {
      const a = toPdf(point(input.from, "from")),
        b = toPdf(point(input.to, "to"));
      obj.assign("L", [a[0], a[1], b[0], b[1]].map((v) => d.newReal(v)));
      annot.setColor(color);
      annot.setBorderWidth(width);
      annot.setRect(bboxOf([input.from, input.to], width / 2 + 1));
      const box = bboxOf([a, b], width / 2 + 1);
      setAppearance(d, obj, box, ["q", "/G0 gs", rgbOps(color, true), `${f3(width)} w 1 J`, `${f3(a[0])} ${f3(a[1])} m ${f3(b[0])} ${f3(b[1])} l S`, "Q"].join("\n"), gs());
      break;
    }
    case "note": {
      const [x, y] = point(input.at, "at");
      if (typeof input.contents !== "string") throw invalid("A note needs contents (a string).");
      annot.setContents(input.contents);
      annot.setColor(color);
      annot.setRect([x, y, x + 20, y + 20]);
      annot.update();
      break;
    }
    case "freeText": {
      const r = norm(checkRect(input.rect, "rect"));
      if (typeof input.text !== "string") throw invalid("A free-text annotation needs text (a string).");
      const size = input.size ?? 12;
      if (!(size > 0 && size < 1000)) throw invalid("size must be a positive number.");
      annot.setRect(r);
      annot.setContents(input.text);
      obj.removeEntry("C");
      obj.assign("DA", d.newString(`/Helv ${f3(size)} Tf ${color.map(f3).join(" ")} rg`));
      const font = new K.pdf.Typeface("Noto Sans SC", fallbackFont);
      const sh = new K.FA.Shaper(font);
      const w = r[2] - r[0],
        h = r[3] - r[1];
      const lines = K.FA.wrap(sh, input.text, size, Math.max(1, w - 4));
      const lead = size * 1.2;
      const parts = ["q", "/G0 gs", "BT", `/F0 ${f3(size)} Tf`, rgbOps(color, false)];
      // text laid out in the annotation's own box (display orientation)
      const base = toPdf([r[0], r[3]]);
      const rot = (page.getObject().inherited("Rotate").numberValue() % 360 + 360) % 360;
      const M = K.pdf.Affine.inverse(page.getTransform());
      // unit vectors of display x / y in PDF space
      const ux = [M[0], M[1]],
        uy = [-M[2], -M[3]];
      void rot;
      lines.forEach((line, i) => {
        const ox = 2,
          oy = h - 2 - size * 0.88 - i * lead;
        if (oy < -size) return;
        const px = base[0] + ux[0] * ox + uy[0] * oy,
          py = base[1] + ux[1] * ox + uy[1] * oy;
        parts.push(`${f3(ux[0])} ${f3(ux[1])} ${f3(uy[0])} ${f3(uy[1])} ${f3(px)} ${f3(py)} Tm <${sh.hex(line)}> Tj`);
      });
      parts.push("ET", "Q");
      const fontRef = K.FA.embedSubset(d, font, sh.used ?? new Map([[0, " "]]));
      const pdfBox = bboxOf([toPdf([r[0], r[1]]), toPdf([r[2], r[3]])]);
      const res = gs();
      res.Font = { F0: fontRef };
      setAppearance(d, obj, pdfBox, parts.join("\n"), res);
      break;
    }
    default:
      throw invalid(`Unknown annotation type "${input.type}".`);
  }
  return id;
}
const DEFAULT_COLOR = {
  highlight: [1, 0.92, 0.23],
  underline: [0, 0.4, 1],
  strikeout: [0.9, 0.1, 0.1],
  squiggly: [0.9, 0.1, 0.9],
  ink: [0.9, 0.1, 0.1],
  rectangle: [0.9, 0.1, 0.1],
  ellipse: [0.9, 0.1, 0.1],
  line: [0.9, 0.1, 0.1],
  note: [1, 0.85, 0.2],
  freeText: [0, 0, 0],
};

/** Removes annotations by reference. Throws NOT_FOUND for an unknown id. */
export function removeAnnotations(d, refs) {
  const byPage = new Map();
  for (const ref of refs) {
    if (!ref || !Number.isInteger(ref.page) || typeof ref.id !== "string") throw invalid("Each reference must be { page, id }.");
    if (!byPage.has(ref.page)) byPage.set(ref.page, []);
    byPage.get(ref.page).push(ref.id);
  }
  let removed = 0;
  for (const [index, ids] of byPage) {
    const page = d.page(index);
    const annots = annotsOf(page);
    const targets = [];
    for (const id of ids) {
      let found = null;
      if (annots)
        for (let i = 0; i < annots.length; i++) {
          const obj = annots.lookup(i);
          if (!obj.holdsDictionary()) continue;
          const st = obj.lookup("Subtype").nameValue();
          if (st === "Widget" || st === "Popup" || st === "Link") continue;
          if (idOf(obj, i) === id) {
            found = annots.lookup(i);
            break;
          }
        }
      if (!found) throw new PdfEngineError("NOT_FOUND", `Annotation "${id}" was not found on page ${index}.`, { page: index });
      targets.push(found);
    }
    for (const t of targets) {
      page.deleteAnnotation(t);
      removed++;
    }
  }
  return removed;
}

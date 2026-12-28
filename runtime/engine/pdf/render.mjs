// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
//
// Rasterization with PDFium (BSD-3-Clause; WebAssembly build from
// @embedpdf/pdfium, MIT). Pages are handed to PDFium as minimal single-page
// PDFs holding the page's objects (or as the original file while the document
// is unmodified); drawings recorded through sinks are written as PDF
// content first.
import { PixelSurface } from "./surface.mjs";
import { CanvasSink } from "./canvas-sink.mjs";
import { PdfFile, onDocumentClose } from "./file.mjs";
import { PdfValue, writeObject } from "./values.mjs";
import { ByteWriter } from "./util.mjs";
import { ByteStore } from "./bytes.mjs";
import { Affine, transformRect } from "./geometry.mjs";
import { ColorModel } from "./colorspace.mjs";
import { PageView } from "./page.mjs";
import { ContentStreamWriter } from "./content-writer.mjs";
import { setImageDecoder } from "./bitmap.mjs";
import { resolvePdfFont } from "./font/pdffont.mjs";
import { base14Name } from "./font/font.mjs";

let P = null; // wrapped PDFium functions
let wasmMod = null; // Emscripten module
const isNode = typeof process !== "undefined" && !!process.versions?.node;

async function loadPDFium() {
  const glue = new URL("../pdfium/pdfium.mjs", import.meta.url);
  const wasm = new URL("../pdfium/pdfium.wasm", import.meta.url);
  let mod, wasmBinary;
  if (isNode) {
    const fs = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    mod = await import(glue.href);
    wasmBinary = fs.readFileSync(fileURLToPath(wasm));
  } else {
    mod = await import(glue.href);
    const { cachedFetch } = await import("../cached-fetch.mjs");
    const response = await cachedFetch(wasm.href);
    if (!response.ok) throw new Error("renderer module failed to load");
    wasmBinary = await response.arrayBuffer();
  }
  P = await mod.init({ wasmBinary });
  wasmMod = P.pdfium;
  P.PDFiumExt_Init();
}

export const rendererReady = loadPDFium();
await rendererReady;

let allocationFailure = (n) => new Error(`renderer out of memory (${n} bytes)`);
/** Choose the error thrown when the renderer's heap cannot satisfy a request. */
export function setAllocationFailure(make) {
  allocationFailure = make;
}
const malloc = (n) => {
  const p = wasmMod.wasmExports.malloc(n);
  if (!p && n > 0) throw allocationFailure(n);
  return p;
};
const free = (p) => p && wasmMod.wasmExports.free(p);

/** Heap size of the renderer (for memory budgeting). */
export const rendererHeapBytes = () => wasmMod?.HEAPU8?.length || 0;

// ---------------------------------------------------------------------------
// PDFium documents

class PdfiumDocument {
  constructor(bytes, password = "") {
    this.ptr = malloc(bytes.length);
    wasmMod.HEAPU8.set(bytes, this.ptr);
    this.doc = P.FPDF_LoadMemDocument64(this.ptr, bytes.length, password || "");
    if (!this.doc) {
      const err = P.FPDF_GetLastError();
      free(this.ptr);
      this.ptr = 0;
      throw new Error(`renderer cannot open document (error ${err})`);
    }
    this.pages = new Map();
  }
  page(index) {
    let p = this.pages.get(index);
    if (!p) {
      p = P.FPDF_LoadPage(this.doc, index);
      if (!p) throw new Error("renderer cannot load page");
      this.pages.set(index, p);
    }
    return p;
  }
  close() {
    for (const p of this.pages.values()) P.FPDF_ClosePage(p);
    this.pages.clear();
    if (this.doc) P.FPDF_CloseDocument(this.doc);
    free(this.ptr);
    this.doc = 0;
    this.ptr = 0;
  }
}

// Rendering sources per document: the original file while unmodified, else
// single-page PDFs cached per page and document version. Their memory lives
// in the renderer's heap, so it is given back explicitly: when the document
// is closed, when the store is emptied, and (should a document simply be
// dropped) once it is garbage collected.
const sources = new WeakMap();
const liveSources = new Set();
const MAX_CACHED_PAGES = 6;
const collected = new FinalizationRegistry((s) => closeSource(s));

function sourceFor(doc) {
  let s = sources.get(doc);
  if (!s) {
    sources.set(doc, (s = { original: null, pages: new Map() }));
    liveSources.add(s);
    collected.register(doc, s, s);
  }
  return s;
}

function closeSource(s) {
  s.original?.close();
  s.original = null;
  for (const e of s.pages.values()) e.pdoc.close();
  s.pages.clear();
  liveSources.delete(s);
}

/** Drop the renderer's copies of a document. */
export function releaseRendering(doc) {
  const s = sources.get(doc);
  if (!s) return;
  collected.unregister(s);
  closeSource(s);
  sources.delete(doc);
}

/** Drop the renderer's copies of every document; they are rebuilt on demand. */
onDocumentClose((doc) => releaseRendering(doc));

export function releaseAllRendering() {
  for (const s of [...liveSources]) {
    s.original?.close();
    s.original = null;
    for (const e of s.pages.values()) e.pdoc.close();
    s.pages.clear();
  }
}

function pageSource(page) {
  const doc = page._doc;
  const s = sourceFor(doc);
  const version = doc._version || 0;
  if (version === 0 && doc.bytes && !doc.repaired && !usesSubstitutedFonts(doc, page.getObject())) {
    try {
      if (!s.original) s.original = new PdfiumDocument(doc.bytes, doc._password || "");
      return { pdoc: s.original, index: page.index };
    } catch {
      /* fall back to a page copy */
    }
  }
  const key = page.ref.isReference() ? "n" + page.ref.objectNumber() : "i" + page.index;
  const hit = s.pages.get(key);
  if (hit && hit.version === version) return { pdoc: hit.pdoc, index: 0 };
  if (hit) {
    hit.pdoc.close();
    s.pages.delete(key);
  }
  const pdoc = new PdfiumDocument(pagePDF(doc, page.getObject()));
  s.pages.set(key, { pdoc, version });
  while (s.pages.size > MAX_CACHED_PAGES) {
    const [k, e] = s.pages.entries().next().value;
    e.pdoc.close();
    s.pages.delete(k);
  }
  return { pdoc, index: 0 };
}

// ---------------------------------------------------------------------------
// Minimal single-page PDF of a page and the objects it needs

const SKIP_PAGE = new Set(["Parent", "B", "Thumb", "PieceInfo", "Metadata"]);
const SKIP_ANNOT = new Set(["P", "Parent", "Dest", "A", "AA", "PA", "Popup", "IRT"]);

export function pagePDF(doc, page) {
  const out = new ByteWriter(1 << 16);
  out.ascii("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n");
  const numbers = new Map();
  const queue = [];
  let next = 4;
  const refNum = (o) => {
    if (o._doc && o._doc !== doc) return null;
    const num = o.objectNumber();
    let n = numbers.get(num);
    if (!n) {
      n = next++;
      numbers.set(num, n);
      queue.push(o);
    }
    return n;
  };
  const offsets = [];
  // Objects made up for the renderer (substitute font programs).
  const synthetic = [];
  const addSynthetic = (dict, bytes) => {
    const n = next++;
    synthetic.push({ n, dict, bytes });
    const r = new PdfValue("ref", -3, doc);
    r._out = n;
    return r;
  };
  const refOut = (o) => o._out ?? (o.v === -2 ? 2 : refNum(o));
  const dict = new Map();
  page.eachEntry((v, k) => {
    if (!SKIP_PAGE.has(k)) dict.set(k, v);
  });
  for (const key of ["Resources", "MediaBox", "CropBox", "Rotate"])
    if (!dict.has(key)) {
      const v = page.inherited(key);
      if (!v.isAbsent()) dict.set(key, v);
    }
  if (!dict.has("MediaBox")) dict.set("MediaBox", doc._toPDFObject([0, 0, 612, 792]));
  const annots = page.lookup("Annots");
  if (annots.holdsList()) {
    const list = [];
    for (let i = 0; i < annots.length; i++) {
      const a = annots.lookup(i);
      if (!a.holdsDictionary()) continue;
      const ad = new Map();
      a.eachEntry((v, k) => {
        if (!SKIP_ANNOT.has(k)) ad.set(k, v);
      });
      list.push(new PdfValue("dict", ad, doc));
    }
    dict.set("Annots", new PdfValue("array", list, doc));
  } else dict.delete("Annots");
  dict.set("Type", new PdfValue("name", "Page", doc));
  dict.set("Parent", new PdfValue("ref", -2, doc));
  offsets[1] = out.len;
  out.ascii("1 0 obj\n<</Type/Catalog/Pages 2 0 R");
  const optionalContent = doc.getCatalog().lookup("OCProperties");
  if (optionalContent.holdsDictionary()) {
    out.ascii("/OCProperties ");
    writeObject(out, optionalContent, true, 0, {ref: refOut});
  }
  out.ascii(">>\nendobj\n");
  offsets[2] = out.len;
  out.ascii("2 0 obj\n<</Type/Pages/Count 1/Kids[3 0 R]>>\nendobj\n");
  offsets[3] = out.len;
  out.ascii("3 0 obj\n");
  writeObject(out, new PdfValue("dict", dict, doc), true, 0, { ref: refOut });
  out.ascii("\nendobj\n");
  while (queue.length) {
    const o = queue.shift();
    const num = numbers.get(o.objectNumber());
    let value;
    try {
      value = o.dereference();
    } catch {
      value = PdfValue.Null;
    }
    const substituted = !o.hasStream() && substituteFont(doc, o, value, addSynthetic);
    if (substituted) value = substituted;
    offsets[num] = out.len;
    out.ascii(`${num} 0 obj\n`);
    if (o.hasStream()) {
      const enc = doc._encodedStream(o.objectNumber());
      const d = new Map(value.v);
      const bytes = enc ? enc.bytes : new Uint8Array(0);
      if (!enc || !enc.raw) {
        d.delete("Filter");
        d.delete("DecodeParms");
      }
      d.set("Length", new PdfValue("int", bytes.length, doc));
      writeObject(out, new PdfValue("dict", d, doc), true, 0, { ref: refNum });
      out.ascii("\nstream\n");
      out.bytes(bytes);
      out.ascii("\nendstream");
    } else writeObject(out, value, true, 0, { ref: refOut });
    out.ascii("\nendobj\n");
    while (synthetic.length) {
      const { n, dict: d, bytes } = synthetic.shift();
      offsets[n] = out.len;
      out.ascii(`${n} 0 obj\n`);
      const sd = doc._toPDFObject({ ...d, Length: bytes.length });
      writeObject(out, sd, true, 0, { ref: refOut });
      out.ascii("\nstream\n");
      out.bytes(bytes);
      out.ascii("\nendstream\nendobj\n");
    }
  }
  const xref = out.len;
  out.ascii(`xref\n0 ${next}\n0000000000 65535 f\r\n`);
  for (let i = 1; i < next; i++) out.ascii(`${String(offsets[i] || 0).padStart(10, "0")} 00000 n\r\n`);
  out.ascii(`trailer\n<</Size ${next}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`);
  return out.buf.subarray(0, out.len);
}

// ---------------------------------------------------------------------------
// Fonts a page names but does not embed are drawn by the engine with its own
// substitute programs (the standard 14 stand-ins); the renderer is given the
// same programs so that such text looks the same before and after it is
// edited (when edited text is embedded from those programs).

const FONT_FILES = ["FontFile", "FontFile2", "FontFile3"];

function substitutable(doc, ref, dict) {
  if (dict.t !== "dict" || dict.lookup("Type").nameValue() !== "Font") return null;
  const subtype = dict.lookup("Subtype").nameValue();
  if (subtype !== "Type1" && subtype !== "TrueType" && subtype !== "MMType1") return null;
  const desc = dict.lookup("FontDescriptor");
  if (desc.holdsDictionary() && FONT_FILES.some((k) => !desc.lookup(k).isAbsent())) return null;
  if (!base14Name(dict.lookup("BaseFont").nameValue())) return null;
  let font;
  try {
    font = resolvePdfFont(doc, ref);
  } catch {
    return null;
  }
  const program = font?.program;
  if (!font?.substitute || !font.pdf?.codeToGid || !program?.sfnt || program.cff || !program.bytes) return null;
  return font;
}

/** The font dictionary to hand the renderer instead of `dict`, or null. */
function substituteFont(doc, ref, dict, addSynthetic) {
  const font = substitutable(doc, ref, dict);
  if (!font) return null;
  const { codeToGid, widths } = font.pdf;
  const map = new Uint8Array(512);
  for (let c = 0; c < 256; c++) {
    map[c * 2] = codeToGid[c] >> 8;
    map[c * 2 + 1] = codeToGid[c] & 255;
  }
  const enc = new TextEncoder();
  const cmap = enc.encode(
    "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n" +
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> def\n" +
      "/CMapName /WrivySimpleCodes def /CMapType 1 def\n" +
      "1 begincodespacerange <00> <FF> endcodespacerange\n" +
      "1 begincidrange <00> <FF> 0 endcidrange\n" +
      "endcmap CMapName currentdict /CMap defineresource pop end end",
  );
  const name = dict.lookup("BaseFont");
  const desc = dict.lookup("FontDescriptor");
  const asc = font.ascender ?? 0.9;
  const dsc = font.descender ?? -0.2;
  const descriptor = {
    Type: "FontDescriptor",
    FontName: name,
    Flags: 32,
    FontBBox: [-1000, -1000, 2000, 2000],
    ItalicAngle: font.isItalic?.() ? -12 : 0,
    Ascent: Math.round(asc * 1000),
    Descent: Math.round(dsc * 1000),
    CapHeight: 700,
    StemV: font.isBold?.() ? 140 : 80,
    FontFile2: addSynthetic({ Length1: font.program.bytes.length }, font.program.bytes),
  };
  if (desc.holdsDictionary())
    for (const k of ["FontBBox", "ItalicAngle", "Ascent", "Descent", "CapHeight", "StemV"]) {
      const v = desc.lookup(k);
      if (!v.isAbsent()) descriptor[k] = v;
    }
  return doc._toPDFObject({
    Type: "Font",
    Subtype: "Type0",
    BaseFont: name,
    Encoding: addSynthetic({ Type: "CMap", CMapName: "WrivySimpleCodes", CIDSystemInfo: { Registry: "(Adobe)", Ordering: "(Identity)", Supplement: 0 } }, cmap),
    DescendantFonts: [
      {
        Type: "Font",
        Subtype: "CIDFontType2",
        BaseFont: name,
        CIDSystemInfo: { Registry: "(Adobe)", Ordering: "(Identity)", Supplement: 0 },
        FontDescriptor: descriptor,
        DW: 0,
        W: [0, Array.from(widths, (w) => Math.round(w * 1e6) / 1000)],
        CIDToGIDMap: addSynthetic({}, map),
      },
    ],
  });
}

function usesSubstitutedFonts(doc, page) {
  const cache = substCache(doc);
  const key = page.isReference() ? page.objectNumber() : page.dereference();
  if (cache.has(key)) return cache.get(key);
  const seen = new Set();
  let found = false;
  const scan = (res, depth) => {
    if (found || depth > 12 || !res.holdsDictionary()) return;
    res.lookup("Font").eachEntry((f) => {
      if (found) return;
      const k = f.isReference() ? f.objectNumber() : f.dereference();
      if (seen.has(k)) return;
      seen.add(k);
      const d = f.dereference();
      if (substitutable(doc, f, d)) found = true;
      else if (d.t === "dict" && d.lookup("Subtype").nameValue() === "Type3") scan(f.lookup("Resources"), depth + 1);
    });
    res.lookup("XObject").eachEntry((x) => {
      if (found || !x.hasStream()) return;
      const k = x.isReference() ? x.objectNumber() : x.dereference();
      if (seen.has(k)) return;
      seen.add(k);
      if (x.lookup("Subtype").nameValue() === "Form") scan(x.lookup("Resources"), depth + 1);
    });
    res.lookup("Pattern").eachEntry((pt) => !found && scan(pt.lookup("Resources"), depth + 1));
  };
  try {
    scan(page.inherited("Resources"), 0);
    const annots = page.lookup("Annots");
    if (annots.holdsList())
      for (let i = 0; i < annots.length && !found; i++) {
        const n = annots.lookup(i).lookup("AP", "N");
        if (n.hasStream()) scan(n.lookup("Resources"), 1);
        else if (n.holdsDictionary()) n.eachEntry((s) => s.hasStream() && scan(s.lookup("Resources"), 1));
      }
  } catch {
    found = true;
  }
  cache.set(key, found);
  return found;
}

const substCaches = new WeakMap();
function substCache(doc) {
  let c = substCaches.get(doc);
  if (!c) substCaches.set(doc, (c = new Map()));
  return c;
}

// ---------------------------------------------------------------------------
// Rendering into surfaces

const FPDF_ANNOT = 0x01,
  FPDF_REVERSE_BYTE_ORDER = 0x10;

function renderOps(ops, pix) {
  const w = pix.getWidth(),
    h = pix.getHeight();
  if (!w || !h || !ops.length) return;
  const px = pix.getX(),
    py = pix.getY();
  const T = RENDER_TILE,
    m = RENDER_MARGIN,
    stride = (T + 2 * m) * 4;
  const pages = [];
  const matPtr = malloc(40),
    bufPtr = malloc(stride * (T + 2 * m));
  try {
    let ex = -Infinity,
      ey = -Infinity;
    for (const op of ops) {
      let pdoc,
        index,
        temp = null;
      if (op.kind === "page") ({ pdoc, index } = op.source());
      else {
        temp = pdoc = new PdfiumDocument(op.bytes);
        index = 0;
      }
      const entry = { op, page: null, temp };
      pages.push(entry);
      const page = (entry.page = pdoc.page(index));
      if (Math.abs(op.matrix[0] * op.matrix[3] - op.matrix[1] * op.matrix[2]) < 1e-12) continue;
      const box = transformRect([0, 0, P.FPDF_GetPageWidthF(page), P.FPDF_GetPageHeightF(page)], op.matrix);
      ex = Math.max(ex, Math.ceil(box[2]));
      ey = Math.max(ey, Math.ceil(box[3]));
    }
    const tx0 = Math.floor(px / T),
      ty0 = Math.floor(py / T),
      tx1 = Math.floor((px + w - 1) / T),
      ty1 = Math.floor((py + h - 1) / T);
    for (let ty = ty0; ty <= ty1; ty++)
      for (let tx = tx0; tx <= tx1; tx++) {
        const X = tx * T,
          Y = ty * T;
        const ix0 = Math.max(px, X) - X,
          iy0 = Math.max(py, Y) - Y,
          ix1 = Math.min(px + w, X + T) - X,
          iy1 = Math.min(py + h, Y + T) - Y;
        const bw = Math.max(ix1, Math.min(T, ex - X)) + 2 * m,
          bh = Math.max(iy1, Math.min(T, ey - Y)) + 2 * m;
        const bitmap = P.FPDFBitmap_CreateEx(bw, bh, 4, bufPtr, stride);
        if (!bitmap) throw new Error("renderer cannot allocate a bitmap");
        try {
          const area = {
            pix,
            ox: X - m,
            oy: Y - m,
            x0: ix0 + m,
            y0: iy0 + m,
            x1: ix1 + m,
            y1: iy1 + m,
          };
          seed(area, bufPtr, stride, bh);
          for (const { op, page } of pages) {
            const mat = Affine.compose(op.matrix, [1, 0, 0, 1, m - X, m - Y]);
            if (Math.abs(mat[0] * mat[3] - mat[1] * mat[2]) < 1e-12) continue;
            new Float32Array(wasmMod.HEAPU8.buffer, matPtr, 10).set([
              mat[0],
              mat[1],
              mat[2],
              mat[3],
              mat[4],
              mat[5],
              0,
              0,
              bw,
              bh,
            ]);
            P.FPDF_RenderPageBitmapWithMatrix(
              bitmap,
              page,
              matPtr,
              matPtr + 24,
              (op.annots ? FPDF_ANNOT : 0) | FPDF_REVERSE_BYTE_ORDER,
            );
          }
          harvest(area, bufPtr, stride);
        } finally {
          P.FPDFBitmap_Destroy(bitmap);
        }
      }
  } finally {
    for (const { temp } of pages) temp?.close();
    free(matPtr);
    free(bufPtr);
  }
}

const RENDER_MARGIN = 32,
  RENDER_TILE = 512;

function seed(area, ptr, stride, bh) {
  const { pix, ox, oy, x0, y0, x1, y1 } = area;
  const n = pix.getNumberOfComponents(),
    alpha = pix.getAlpha(),
    src = pix.pixelBytes(),
    w = pix.getWidth(),
    px = pix.getX(),
    py = pix.getY();
  const all = new Uint8Array(wasmMod.HEAPU8.buffer, ptr, stride * bh);
  all.fill(0);
  const cn = pix.getColorSpace()?.n || 0;
  for (let by = y0; by < y1; by++) {
    let j = ((oy + by - py) * w + (ox + x0 - px)) * n,
      o = by * stride + x0 * 4;
    for (let bx = x0; bx < x1; bx++, j += n, o += 4) {
      const a = alpha ? src[j + n - 1] : 255;
      let r, g, b;
      if (cn === 1) r = g = b = src[j];
      else if (cn === 4) {
        const k = src[j + 3];
        r = 255 - Math.min(255, src[j] + k);
        g = 255 - Math.min(255, src[j + 1] + k);
        b = 255 - Math.min(255, src[j + 2] + k);
      } else if (cn === 3) {
        r = src[j];
        g = src[j + 1];
        b = src[j + 2];
      } else r = g = b = 0;
      if (alpha && a && a < 255) {
        r = Math.min(255, Math.round((r * 255) / a));
        g = Math.min(255, Math.round((g * 255) / a));
        b = Math.min(255, Math.round((b * 255) / a));
      }
      all[o] = r;
      all[o + 1] = g;
      all[o + 2] = b;
      all[o + 3] = a;
    }
  }
}

function harvest(area, ptr, stride) {
  const { pix, ox, oy, x0, y0, x1, y1 } = area;
  const n = pix.getNumberOfComponents(),
    alpha = pix.getAlpha(),
    out = pix.pixelBytes(),
    w = pix.getWidth(),
    px = pix.getX(),
    py = pix.getY();
  const src = new Uint8Array(wasmMod.HEAPU8.buffer, ptr, stride * y1);
  const cn = pix.getColorSpace()?.n || 0;
  for (let by = y0; by < y1; by++) {
    let j = ((oy + by - py) * w + (ox + x0 - px)) * n,
      o = by * stride + x0 * 4;
    if (cn === 3 && !alpha) {
      for (let bx = x0; bx < x1; bx++, j += 3, o += 4) {
        out[j] = src[o];
        out[j + 1] = src[o + 1];
        out[j + 2] = src[o + 2];
      }
      continue;
    }
    for (let bx = x0; bx < x1; bx++, j += n, o += 4) {
      const a = src[o + 3];
      let r = src[o],
        g = src[o + 1],
        b = src[o + 2];
      if (alpha && a < 255) {
        r = Math.round((r * a) / 255);
        g = Math.round((g * a) / 255);
        b = Math.round((b * a) / 255);
      }
      if (cn === 1) out[j] = Math.round(0.3 * r + 0.59 * g + 0.11 * b);
      else if (cn === 3) {
        out[j] = r;
        out[j + 1] = g;
        out[j + 2] = b;
      } else if (cn === 4) {
        const k = 255 - Math.max(r, g, b);
        out[j] = 255 - r - k;
        out[j + 1] = 255 - g - k;
        out[j + 2] = 255 - b - k;
        out[j + 3] = k;
      }
      if (alpha) out[j + n - 1] = a;
    }
  }
}

// ---------------------------------------------------------------------------
// RasterPainter: pages render natively, other drawing is recorded as PDF

export class RasterPainter extends CanvasSink {
  constructor(pixmap, { transform: matrix = Affine.unit } = {}) {
    super({});
    this._handlesType3 = true;
    this.matrix = matrix;
    this.pixmap = pixmap;
    this.ops = [];
    this.rec = null;
  }
  drawPage(page, ctm, annots) {
    this.flushRecording();
    this.ops.push({ kind: "page", source: () => pageSource(page), matrix: Affine.compose(ctm, this.matrix), annots });
  }
  recorder() {
    if (!this.rec) {
      const doc = new PdfFile();
      this.rec = { doc, dev: new ContentStreamWriter(doc) };
    }
    return this.rec.dev;
  }
  flushRecording() {
    const rec = this.rec;
    if (!rec) return;
    this.rec = null;
    const content = rec.dev.finish();
    if (!content.trim()) return;
    const area = transformRect(this.pixmap.getBounds(), Affine.inverse(this.matrix));
    const x0 = Math.floor(area[0]) - 1,
      y0 = Math.floor(area[1]) - 1,
      x1 = Math.ceil(area[2]) + 1,
      y1 = Math.ceil(area[3]) + 1;
    const doc = rec.doc;
    const contents = doc.addStream(`1 0 0 -1 0 0 cm\n${content}`, doc._toPDFObject({}));
    const page = doc.addObject(
      doc._toPDFObject({ Type: "Page", MediaBox: [x0, -y1, x1, -y0], Resources: rec.dev.resources, Contents: contents }),
    );
    doc.insertPage(-1, page);
    const bytes = doc.serialize().asUint8Array().slice();
    this.ops.push({ kind: "pdf", bytes, matrix: Affine.compose([1, 0, 0, 1, x0, y0], this.matrix) });
  }
  paintShape(...a) {
    this.recorder().paintShape(...a);
  }
  outlineShape(...a) {
    this.recorder().outlineShape(...a);
  }
  limitToShape(...a) {
    this.recorder().limitToShape(...a);
  }
  limitToOutline(...a) {
    this.recorder().limitToOutline(...a);
  }
  paintGlyphs(...a) {
    this.recorder().paintGlyphs(...a);
  }
  outlineGlyphs(...a) {
    this.recorder().outlineGlyphs(...a);
  }
  limitToGlyphs(...a) {
    this.recorder().limitToGlyphs(...a);
  }
  limitToGlyphOutline(...a) {
    this.recorder().limitToGlyphOutline(...a);
  }
  hiddenGlyphs() {}
  paintGradient(...a) {
    this.recorder().paintGradient(...a);
  }
  paintBitmap(...a) {
    this.recorder().paintBitmap(...a);
  }
  paintStencil(...a) {
    this.recorder().paintStencil(...a);
  }
  limitToStencil(...a) {
    this.recorder().limitToStencil(...a);
  }
  restoreClip() {
    this.recorder().restoreClip();
  }
  openMask(...a) {
    this.recorder().openMask(...a);
  }
  sealMask() {
    this.recorder().sealMask();
  }
  openComposite(...a) {
    this.recorder().openComposite(...a);
  }
  sealComposite() {
    this.recorder().sealComposite();
  }
  openPattern(...a) {
    return this.recorder().openPattern(...a);
  }
  sealPattern() {
    this.recorder().sealPattern();
  }
  openLayer() {}
  sealLayer() {}
  close() {
    if (this.closed) return;
    this.closed = true;
    this.flushRecording();
    const ops = this.ops;
    this.ops = [];
    renderOps(ops, this.pixmap);
  }
}

// Pages painted into a RasterPainter render natively through PDFium.
const basePaintContent = PageView.prototype.paintContent;
const basePaintPage = PageView.prototype.paintPage;
PageView.prototype.paintContent = function (sink, matrix = Affine.unit) {
  if (sink instanceof RasterPainter) return sink.drawPage(this, matrix, false);
  return basePaintContent.call(this, sink, matrix);
};
PageView.prototype.paintPage = function (sink, matrix = Affine.unit) {
  if (sink instanceof RasterPainter) return sink.drawPage(this, matrix, true);
  return basePaintPage.call(this, sink, matrix);
};

/** Enclosing integer pixel box of a rectangle, tolerant to IEEE-754 rounding noise. */
export function roundRect(r) {
  const eps = 1e-6;
  return [Math.floor(r[0] + eps), Math.floor(r[1] + eps), Math.ceil(r[2] - eps), Math.ceil(r[3] - eps)];
}

/** Rasterize into the enclosing pixel bounds of the transformed page. */
PageView.prototype.render = function ({ scale = 1, transform: matrix = Affine.stretch(scale, scale), channels: colorspace = ColorModel.rgb, alpha = false, annotations = true } = {}) {
  const pix = new PixelSurface(colorspace, roundRect(transformRect(this.getBounds(), matrix)), alpha);
  if (alpha) pix.clear();
  else pix.clear(255);
  const dev = new RasterPainter(pix, { transform: Affine.unit });
  dev.drawPage(this, matrix, annotations);
  dev.close();
  return pix;
};

// ---------------------------------------------------------------------------
// PageComposer: pages composed through a ContentStreamWriter

export class PageComposer {
  constructor(buffer, options = {}) {
    this.buffer = buffer;
    this.options = options;
    this.doc = new PdfFile();
    this.current = null;
  }
  beginPage(mediabox) {
    const dev = new ContentStreamWriter(this.doc);
    this.current = { dev, mediabox };
    return dev;
  }
  endPage() {
    const cur = this.current;
    if (!cur) return;
    this.current = null;
    const content = cur.dev.finish();
    const [x0, y0, x1, y1] = cur.mediabox;
    const doc = this.doc;
    const contents = doc.addStream(`1 0 0 -1 ${-x0} ${y1 - y0 + y0} cm\n${content}`, doc._toPDFObject({}));
    const page = doc.addObject(
      doc._toPDFObject({ Type: "Page", MediaBox: [0, 0, x1 - x0, y1 - y0], Resources: cur.dev.resources, Contents: contents }),
    );
    doc.insertPage(-1, page);
  }
  close() {
    if (this.current) this.endPage();
    const bytes = this.doc.serialize(this.options).asUint8Array();
    if (this.buffer instanceof ByteStore) this.buffer.appendBytes(bytes);
  }
}

// ---------------------------------------------------------------------------
// Codec-encoded image samples (DCT, JPX, JBIG2, CCITT) decoded by PDFium

setImageDecoder((image) => {
  const doc = new PdfFile();
  const dev = new ContentStreamWriter(doc);
  const w = image.getWidth(),
    h = image.getHeight();
  dev.paintBitmap({ image, transform: [w, 0, 0, h, 0, 0], opacity: 1 });
  const content = dev.finish();
  const contents = doc.addStream(`1 0 0 -1 0 ${h} cm\n${content}`, doc._toPDFObject({}));
  const page = doc.addObject(doc._toPDFObject({ Type: "Page", MediaBox: [0, 0, w, h], Resources: dev.resources, Contents: contents }));
  doc.insertPage(-1, page);
  const bytes = doc.serialize().asUint8Array().slice();
  const gray = image.isMask || image.colorspace?.type === "Gray";
  const pix = new PixelSurface(gray ? ColorModel.gray : ColorModel.rgb, [0, 0, w, h], !!image.mask);
  if (image.mask) pix.clear();
  else pix.clear(255);
  renderOps([{ kind: "pdf", bytes, matrix: Affine.unit }], pix);
  return pix;
});

export const clearRenderCache = releaseAllRendering;

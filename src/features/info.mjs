// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Document information, fonts, images and PDF/A checks read from the object
// layer.
import { PdfEngineError, invalid } from "../errors.mjs";
import { isoDate, pdfDate } from "./annotations.mjs";

const INFO = {
  title: "Title",
  author: "Author",
  subject: "Subject",
  keywords: "Keywords",
  creator: "Creator",
  producer: "Producer",
  creationDate: "CreationDate",
  modificationDate: "ModDate",
};

export function getMetadata(d) {
  const out = {};
  for (const [key, pdfKey] of Object.entries(INFO)) {
    let v = "";
    try {
      v = d.getDocInfo(pdfKey) ?? "";
    } catch {}
    out[key] = key.endsWith("Date") ? (isoDate(v) ?? "") : v;
  }
  return out;
}

/** Public metadata keys → kernel "metadata" values (Info dictionary keys). */
export function metadataValues(values) {
  if (!values || typeof values !== "object" || Array.isArray(values)) throw invalid("values must be an object.");
  const out = {};
  for (const [k, v] of Object.entries(values)) {
    if (typeof v !== "string") throw invalid(`Metadata value "${k}" must be a string.`);
    const pdfKey = INFO[k] ?? k;
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(pdfKey)) throw invalid(`"${k}" is not a valid metadata key.`);
    out[pdfKey] = pdfKey === "CreationDate" || pdfKey === "ModDate" ? (v ? pdfDate(v) : "") : v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fonts

const keyOf = (v) => (v.isReference() ? `r${v.objectNumber()}` : null);

function describeFont(f) {
  const subtype = f.lookup("Subtype").nameValue();
  let name = f.lookup("BaseFont").nameValue() || f.lookup("Name").nameValue() || "";
  let fd = f.lookup("FontDescriptor");
  let type = subtype;
  if (subtype === "Type0") {
    const desc = f.lookup("DescendantFonts").lookup(0);
    if (desc.holdsDictionary()) {
      fd = desc.lookup("FontDescriptor");
      type = `Type0/${desc.lookup("Subtype").nameValue()}`;
    }
  }
  let embedded = subtype === "Type3";
  if (fd.holdsDictionary())
    embedded = ["FontFile", "FontFile2", "FontFile3"].some((k) => fd.lookup(k).hasStream()) || embedded;
  const subset = /^[A-Z]{6}\+/.test(name);
  if (subtype === "Type3" && !name) name = "(Type 3)";
  return { name, type, embedded, subset };
}

export function listFonts(d, pages) {
  const fonts = new Map();
  const visitRes = (res, page, depth, seen) => {
    if (depth > 24 || !res.holdsDictionary()) return;
    res.lookup("Font").eachEntry((f) => {
      if (!f.holdsDictionary()) return;
      const key = keyOf(f) ?? `p${page}:${fonts.size}`;
      let entry = fonts.get(key);
      if (!entry) fonts.set(key, (entry = { ...describeFont(f), pages: new Set() }));
      entry.pages.add(page);
    });
    res.lookup("XObject").eachEntry((x) => {
      if (!x.hasStream() || x.lookup("Subtype").nameValue() !== "Form") return;
      const k = keyOf(x);
      if (k && seen.has(k)) return;
      if (k) seen.add(k);
      visitRes(x.lookup("Resources"), page, depth + 1, seen);
    });
  };
  for (const i of pages) {
    const ref = d.pageRef(i);
    visitRes(ref.inherited("Resources"), i, 0, new Set());
    const annots = ref.lookup("Annots");
    if (annots.holdsList())
      for (let k = 0; k < annots.length; k++) {
        const n = annots.lookup(k).lookup("AP", "N");
        if (n.hasStream()) visitRes(n.lookup("Resources"), i, 1, new Set());
      }
  }
  return [...fonts.values()]
    .map((f) => ({ ...f, pages: [...f.pages].sort((a, b) => a - b) }))
    .sort((a, b) => a.pages[0] - b.pages[0] || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// Images

/** Images painted on a page in paint order (the ids editImage takes). */
function paintedImages(K, page) {
  const list = [];
  let masks = 0,
    tiles = 0;
  const record = ({ image, transform }) => {
    if (masks || tiles) return;
    list.push({ image, transform: transform.slice() });
  };
  const dev = new K.pdf.CanvasSink({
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
  page.paintContent(dev, [1, 0, 0, 1, 0, 0]);
  dev.close();
  return list;
}

export function listImages(K, d, index) {
  const page = d.page(index);
  return K.E.imageObjects(page).map((im) => ({
    id: im.id,
    rect: im.rect,
    matrix: im.matrix,
    width: im.width,
    height: im.height,
  }));
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47];
export function extractImage(K, d, index, imageId, format = "png") {
  if (format !== "png" && format !== "original") throw invalid('format must be "png" or "original".');
  const page = d.page(index);
  const list = paintedImages(K, page);
  const hit = list[imageId];
  if (!Number.isInteger(imageId) || !hit) throw new PdfEngineError("NOT_FOUND", `Image ${imageId} does not exist on page ${index}.`, { page: index });
  const image = hit.image;
  if (format === "original") {
    if (image.kind === "pdf") {
      const filter = image.obj.lookup("Filter");
      const names = filter.holdsName() ? [filter.nameValue()] : filter.holdsList() ? Array.from({ length: filter.length }, (_, i) => filter.lookup(i).nameValue()) : [];
      const last = names[names.length - 1];
      if (names.length === 1 && (last === "DCTDecode" || last === "JPXDecode") && image.obj.lookup("SMask").isAbsent())
        return image.obj.encodedBytes().asUint8Array().slice();
    } else if (image.kind === "file") return image.bytes.slice();
  }
  const pix = image.decodeRaster();
  const png = pix.asPNG().slice();
  if (!PNG_SIG.every((v, i) => png[i] === v)) throw new Error("png");
  return png;
}

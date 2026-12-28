// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import { replaceTaggedAnnotation } from "./structure-tree.mjs";
import * as pdf from "./pdf/index.mjs";

// Link annotations are separate from page paint order. Never run an imported
// action: expose its rectangle/description and only author safe URI or GoTo.
export function linkObjects(page) {
  const d = page._doc,
    transform = page.getTransform(),
    out = [];
  let pageNumbers, destinations;
  function resolve(dest, depth = 0) {
    if (depth > 16 || dest.isAbsent()) return undefined;
    if (dest.holdsDictionary()) return resolve(dest.lookup("D"), depth + 1);
    if (dest.holdsName() || dest.holdsString()) {
      const name = dest.holdsName() ? dest.nameValue() : dest.stringValue();
      destinations ||= d.readNameTree("Dests");
      return resolve(
        destinations[name] || d.getTrailer().lookup("Root", "Dests", name),
        depth + 1,
      );
    }
    if (!dest.holdsList()) return undefined;
    const first = dest.lookup(0);
    if (first.isReference()) {
      if (!pageNumbers) {
        pageNumbers = new Map();
        for (let n = 0; n < d.pageCount(); n++) {
          const ref = d.pageRef(n);
          pageNumbers.set(ref.objectNumber(), n + 1);
        }
      }
      return pageNumbers.get(first.objectNumber());
    }
    const n = first.numberValue();
    return first.holdsNumber() &&
      Number.isInteger(n) &&
      n >= 0 &&
      n < d.pageCount()
      ? n + 1
      : undefined;
  }
  page
    .getObject()
    .lookup("Annots")
    .eachEntry((a, id) => {
      if (a.lookup("Subtype").nameValue() !== "Link") return;
      const r = a.lookup("Rect").toNative();
      if (!Array.isArray(r) || r.length !== 4 || !r.every(Number.isFinite))
        return;
      const rect = pdf.Bounds.mapped(r, transform),
        action = a.lookup("A"),
        uri = action.lookup("URI").stringValue();
      const targetPage =
        action.lookup("S").nameValue() === "GoTo"
          ? resolve(action.lookup("D"))
          : resolve(a.lookup("Dest"));
      out.push({
        id: Number(id),
        rect,
        uri,
        targetPage,
        kind:
          action.lookup("S").nameValue() === "URI"
            ? "url"
            : targetPage
              ? "page"
              : "other",
        label:
          a.lookup("Contents").stringValue() ||
          uri ||
          (targetPage ? `Page ${targetPage}` : "Unresolved link action"),
      });
    });
  return out;
}

export function safeURI(value) {
  if (typeof value !== "string" || /[\x00-\x20\x7f]/.test(value.trim()))
    throw new Error("The link address must not be empty or contain whitespace or control characters");
  const uri = value.trim();
  let url;
  try {
    url = new URL(uri);
  } catch {
    throw new Error("Enter a complete link, for example https://example.com");
  }
  if (!["https:", "http:", "mailto:", "tel:"].includes(url.protocol))
    throw new Error("Only http, https, mailto and tel links are allowed");
  if ((url.protocol === "mailto:" || url.protocol === "tel:") && !url.pathname)
    throw new Error("The e-mail address or phone number must not be empty");
  return uri;
}

export function changeLink(d, index, operation) {
  if (!Number.isInteger(index) || index < 0 || index >= d.pageCount())
    throw new Error("The page does not exist");
  if (!["create", "update", "delete"].includes(operation.type))
    throw new Error("Unknown link operation");
  const page = d.page(index);
  const obj = page.getObject(),
    old = obj.lookup("Annots");
  const creating = operation.type === "create",
    id = operation.id;
  const source = creating ? null : old.lookup(id);
  if (
    !creating &&
    (!Number.isInteger(id) || source.lookup("Subtype").nameValue() !== "Link")
  )
    throw new Error("The link changed; select it again");
  const annots = d.newArray();
  if (operation.type === "delete") {
    old.eachEntry((v, i) => {
      if (Number(i) !== id) annots.appendItem(v);
    });
    obj.assign("Annots", annots);
    return;
  }
  const a = d.newDictionary();
  source?.eachEntry((v, k) => a.assign(k, v));
  a.assign("Type", "Annot");
  a.assign("Subtype", "Link");
  a.assign("P", d.pageRef(index));
  if (creating) {
    a.assign("Border", [0, 0, 0]);
    a.assign("F", 4);
  }
  if (operation.rect || creating) {
    const r = operation.rect;
    if (
      !Array.isArray(r) ||
      r.length !== 4 ||
      !r.every(Number.isFinite) ||
      r[2] - r[0] < 1 ||
      r[3] - r[1] < 1
    )
      throw new Error("A link area must be at least 1 pt wide and high");
    const pdfRect = pdf.Bounds.mapped(r, pdf.Affine.inverse(page.getTransform()));
    const oldRect = a.lookup("Rect").toNative();
    a.assign("Rect", pdfRect);
    // Merely editing the target must not flatten an existing multi-line link.
    if (
      !Array.isArray(oldRect) ||
      pdfRect.some((n, i) => Math.abs(n - oldRect[i]) > 0.001)
    )
      a.removeEntry("QuadPoints");
  }
  if (operation.target || creating) {
    const t = operation.target;
    let dest;
    if (t?.kind === "url")
      dest = { S: "URI", URI: d.newString(safeURI(t.uri)) };
    else if (
      t?.kind === "page" &&
      Number.isInteger(t.page) &&
      t.page >= 1 &&
      t.page <= d.pageCount()
    )
      dest = { S: "GoTo", D: [d.pageRef(t.page - 1), "Fit"] };
    else throw new Error("Choose a valid page number or link address");
    a.removeEntry("Dest");
    a.removeEntry("AA");
    a.assign("A", dest);
  }
  if (operation.label !== undefined)
    a.assign("Contents", d.newString(String(operation.label)));
  const replacement = d.addObject(a);
  if (!creating) replaceTaggedAnnotation(d, source, replacement);
  old.eachEntry((v, i) =>
    annots.appendItem(Number(i) === id && !creating ? replacement : v),
  );
  if (creating) annots.appendItem(replacement);
  obj.assign("Annots", annots);
}

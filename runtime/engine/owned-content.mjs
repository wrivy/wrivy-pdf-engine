// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import { TagRelocator } from "./structure-tree.mjs";
import * as pdf from "./pdf/index.mjs";
import { collectGlyphs } from "./glyph-model.mjs";
import { layouts, point } from "./layout.mjs";
// Editing removes the selected text object, not everything intersecting its
// geometry. Native text lives in independently owned Form XObjects. Protect
// all other native Forms while the engine filters original (unowned) text streams.
// Placeholders exist only within this synchronous transaction; untouched Forms
// are restored by a private token even when the engine renames their resource keys.
const cleanDict = (d, object) => {
  const dict = d.newDictionary();
  object.eachEntry((v, k) => {
    if (!["Length", "Filter", "DecodeParms"].includes(k)) dict.assign(k, v);
  });
  return dict;
};
function copyForm(d, form, resources) {
  const dict = cleanDict(d, form),
    bytes = form.decodedBytes();
  dict.assign("Resources", resources);
  return d.addStream(bytes, dict);
}
function mapResources(d, res, visit, ancestors = new Set()) {
  if (res.isAbsent()) return res;
  const xs = res.lookup("XObject"),
    out = d.newDictionary();
  let changed = false;
  xs.eachEntry((form, name) => {
    const isForm = form.lookup("Subtype").nameValue() === "Form";
    const key = form.isReference() ? form.objectNumber() : form.identityKey;
    if (isForm && ancestors.has(key)) {
      out.assign(name, form);
      return;
    }
    const replacement = visit(form);
    if (replacement) {
      out.assign(name, replacement);
      changed = true;
      return;
    }
    if (!isForm) {
      out.assign(name, form);
      return;
    }
    const nested = form.lookup("Resources");
    const next = mapResources(d, nested, visit, new Set([...ancestors, key]));
    if (next !== nested) {
      out.assign(name, copyForm(d, form, next));
      changed = true;
    } else out.assign(name, form);
  });
  if (!changed) return res;
  const next = d.newDictionary();
  res.eachEntry((v, k) => next.assign(k, v));
  next.assign("XObject", out);
  return next;
}
export function textOwners(page) {
  const ids = new Set();
  mapResources(
    page._doc,
    page.getObject().inherited("Resources"),
    (form) => {
      const id = form.lookup("WrivyTextId").stringValue();
      if (id) ids.add(id);
      return null;
    },
  );
  return ids;
}
export function removeOwnedText(page, selected, removeOriginal) {
  const d = page._doc,
    obj = page.getObject(),
    retained = new Map();
  const resources = mapResources(d, obj.inherited("Resources"), (form) => {
    const owner =
      form.lookup("WrivyTextId").stringValue() || form.lookup("WrivyUnderlineId").stringValue();
    if (!owner) return null;
    if (selected.has(owner))
      return d.addStream("", {
        Type: "XObject",
        Subtype: "Form",
        BBox: [0, 0, 1, 1],
      });
    const token = crypto.randomUUID(),
      dict = cleanDict(d, form);
    retained.set(token, form);
    dict.removeEntry("Resources");
    dict.assign("WrivyRetainedText", d.newString(token));
    return d.addStream("", dict);
  });
  obj.assign("Resources", resources);
  try {
    removeOriginal();
  } finally {
    const restored = mapResources(
      d,
      obj.inherited("Resources"),
      (form) => retained.get(form.lookup("WrivyRetainedText").stringValue()) || null,
    );
    obj.assign("Resources", restored);
  }
}

/** Upgrade old editor-created Forms before the ownership marker existed.
 * Only a native-encoding Form whose complete drawn-glyph footprint matches
 * saved edit geometry is adopted. Original PDF content is never relabelled
 * from a bounding rectangle. No second copy of text is stored in metadata. */
export function adoptLegacyOwners(page) {
  const records = layouts(page);
  if (!records.length || !records.some((l) => l.glyphs.some((g) => !g.owner)))
    return;
  const d = page._doc,
    obj = page.getObject(),
    res = obj.inherited("Resources"),
    xs = res.lookup("XObject");
  const candidates = [];
  xs.eachEntry((form, key) => {
    if (
      form.lookup("Subtype").nameValue() !== "Form" ||
      form.lookup("WrivyTextId").stringValue()
    )
      return;
    const seen = new Set();
    const hasNative = (candidate) => {
      const n = candidate.objectNumber() || candidate.identityKey;
      if (seen.has(n)) return false;
      seen.add(n);
      let native = false;
      candidate.lookup("Resources", "Font").eachEntry((f) => {
        if (f.lookup("Encoding", "CMapName").nameValue() === "NativeEncoding")
          native = true;
      });
      candidate.lookup("Resources", "XObject").eachEntry((child) => {
        if (child.lookup("Subtype").nameValue() === "Form" && hasNative(child))
          native = true;
      });
      return native;
    };
    if (hasNative(form)) candidates.push({ form, key });
  });
  if (!candidates.length) return;
  const tr = page.getTransform(),
    entries = records.flatMap((l) =>
      l.glyphs
        .filter((g) => !g.owner)
        .map((g) => ({ g, o: point(tr, g.origin) })),
    );
  const oldContents = obj.lookup("Contents"),
    newXs = d.newDictionary();
  xs.eachEntry((v, k) => newXs.assign(k, v));
  let changed = false;
  const tags = new TagRelocator(page);
  try {
    for (const { form, key } of candidates) {
      const escaped = key.replace(
        /[^a-zA-Z0-9]/g,
        (c) => "#" + c.charCodeAt(0).toString(16).padStart(2, "0"),
      );
      obj.assign("Contents", d.addStream(`q /${escaped} Do Q`, {}));
      const native = collectGlyphs(page),
        drawn = [],
        matched = [],
        used = new Set();
      const st = page.extractText({ literalLigatures: true });
      st.visit({
        character({ value: c, anchor: origin, face: font }) {
          const glyph = native.find(c, origin, font);
          drawn.push({
            origin,
            gid: glyph?.gid,
            font: font.getName(),
            space: !c.trim(),
          });
        },
      });
      for (const glyph of drawn) {
        const item = entries.find(
          (e) =>
            !e.g.owner &&
            !used.has(e.g) &&
            (!e.g.font ||
              e.g.font.replace(/^[A-Z]{6}\+/, "") ===
                glyph.font.replace(/^[A-Z]{6}\+/, "")) &&
            (e.g.space === undefined || e.g.space === glyph.space) &&
            Math.hypot(e.o[0] - glyph.origin[0], e.o[1] - glyph.origin[1]) <
              0.08,
        );
        if (!item) break;
        used.add(item.g);
        matched.push([item.g, glyph]);
      }
      if (!drawn.length || matched.length !== drawn.length) continue;
      const owner = crypto.randomUUID(),
        dict = cleanDict(d, form),
        b = form.decodedBytes();
      dict.assign("WrivyTextId", d.newString(owner));
      const replacement = d.addStream(b, dict);
      tags.register(form, replacement);
      newXs.assign(key, replacement);
      for (const [g, glyph] of matched) {
        g.owner = owner;
        g.gid = glyph.gid;
        g.font = glyph.font;
      }
      changed = true;
    }
  } finally {
    obj.assign("Contents", oldContents);
  }
  if (changed) {
    const next = d.newDictionary();
    res.eachEntry((v, k) => next.assign(k, v));
    next.assign("XObject", newXs);
    obj.assign("Resources", next);
    obj.assign("WrivyEditLayouts", d.addStream(JSON.stringify(records), {}));
    tags.commit();
  }
}

/** Keep native text Forms through a device-based IMAGE rewrite, including their
 * exact position in the drawing order. Unique temporary image references travel
 * through the PDF writer and are replaced with the original vector Forms before
 * saving. No marker image or rasterized text reaches the saved PDF. */
export function pinOwnedFormsForRewrite(page) {
  adoptLegacyOwners(page);
  const d = page._doc,
    obj = page.getObject(),
    original = obj.inherited("Resources"),
    markers = new Map();
  const signature = (image) => {
    if (
      image.getWidth() !== 3 ||
      image.getHeight() !== 2 ||
      image.getNumberOfComponents() !== 3
    )
      return null;
    const pix = image.decodeRaster();
    return Array.from(pix.pixelBytes()).join(",");
  };
  const temporary = mapResources(d, original, (form) => {
    if (
      !form.lookup("WrivyTextId").stringValue() &&
      !form.lookup("WrivyUnderlineId").stringValue()
    )
      return null;
    const pix = new pdf.PixelSurface(pdf.ColorModel.rgb, [0, 0, 3, 2], false);
    pix.pixelBytes().set(crypto.getRandomValues(new Uint8Array(18)));
    const image = new pdf.BitmapSource(pix),
      key = signature(image),
      ref = d.embedImage(image);
    const b = form.lookup("BBox").toNative(),
      matrix = [b[2] - b[0], 0, 0, b[3] - b[1], b[0], b[1]];
    markers.set(key, { form, matrix });
    const dict = cleanDict(d, form);
    dict.assign("Resources", d.newDictionary());
    dict.lookup("Resources").assign("XObject", d.newDictionary());
    dict.lookup("Resources", "XObject").assign("RetainedNative", ref);
    return d.addStream(`q ${matrix.join(" ")} cm /RetainedNative Do Q`, dict);
  });
  obj.assign("Resources", temporary);
  return {
    isMarker(image) {
      return markers.has(signature(image));
    },
    restoreResources() {
      obj.assign("Resources", original);
    },
    restoreMarkers(resources) {
      return mapResources(d, resources, (ref) => {
        if (
          ref.lookup("Subtype").nameValue() !== "Image" ||
          ref.lookup("Width").numberValue() !== 3 ||
          ref.lookup("Height").numberValue() !== 2
        )
          return null;
        const image = d.readImage(ref);
        let record;
        record = markers.get(signature(image));
        if (!record) return null;
        const dict = cleanDict(d, record.form),
          bytes = record.form.decodedBytes();
        // The marker's placement (including the original Form Matrix) is now
        // in the new Do operator. Cancel only the marker's unit-image matrix.
        dict.assign("Matrix", d.newArray());
        for (const n of pdf.Affine.inverse(record.matrix))
          dict.lookup("Matrix").appendItem(n);
        return d.addStream(bytes, dict);
      });
    },
  };
}

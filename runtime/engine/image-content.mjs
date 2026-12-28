// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import { TagRelocator, reconcileStructure } from "./structure-tree.mjs";
import { usedXObjects } from "./content-resources.mjs";
import * as pdf from "./pdf/index.mjs";
import { binary, bytes, operators } from "./content-tokens.mjs";
const ID = [1, 0, 0, 1, 0, 0],
  FLIP = [1, 0, 0, -1, 0, 1];
const copy = (d, obj) => {
  const o = d.newDictionary();
  obj.eachEntry((v, k) => o.assign(k, v));
  return o;
};
const read = (o) => {
  const b = o.decodedBytes();
  return binary(b.asUint8Array());
};
const fmt = (n) => Number(n.toFixed(8));
const name = (s) =>
  "/" +
  s.replace(
    /[^a-zA-Z0-9]/g,
    (c) => "#" + c.charCodeAt(0).toString(16).padStart(2, "0"),
  );

/** Copy-on-write one image invocation, including reused/nested Forms. No page
 * device rewrite, font re-encoding, image resampling or new overlay. A strict
 * display-matrix check prevents structural indices from selecting the wrong
 * image in PDFs with hidden OCGs, patterns or exotic mask constructions. Those
 * files return false and use the existing device-based compatibility path. */
export function rewriteImageContent(page, images, imageId, operation, matrix) {
  const d = page._doc,
    obj = page.getObject(),
    all = [];
  let rootText = "";
  const contents = obj.lookup("Contents");
  if (contents.holdsList())
    contents.eachEntry((o) => {
      rootText += read(o) + "\n";
    });
  else if (contents.hasStream()) rootText = read(contents);
  function compile(text, resources, initial, ancestors = new Set()) {
    const node = { text, resources, children: [], images: [] };
    let ctm = initial.slice();
    const stack = [];
    for (const op of operators(text, d, resources, true)) {
      if (op.op === "q") stack.push(ctm.slice());
      else if (op.op === "Q") ctm = stack.pop() || initial.slice();
      else if (op.op === "cm")
        ctm = pdf.Affine.compose(
          op.args.map((a) => a.value),
          ctm,
        );
      else if (op.op === "BI") {
        const record = {
          node,
          op,
          ctm: ctm.slice(),
          matrix: pdf.Affine.compose(FLIP, ctm),
        };
        node.images.push(record);
        all.push(record);
      } else if (op.op === "Do") {
        const form = resources.lookup("XObject", op.args[0]?.value);
        if (form.lookup("WrivyImageEdit").boolValue()) {
          // A form without /Matrix uses the identity matrix. Files written
          // by earlier versions carry the marker on such forms: splitting a page into
          // object units moved the Matrix to the unit's wrapper form.
          const m = form.lookup("Matrix").toNative(),
            local = Array.isArray(m) && m.length === 6 ? m : ID.slice();
          const record = {
            node,
            op,
            ctm: ctm.slice(),
            baseText: read(form),
            baseResources: form.lookup("Resources"),
            local,
            matrix: pdf.Affine.compose(FLIP, pdf.Affine.compose(local, ctm)),
          };
          node.images.push(record);
          all.push(record);
        } else if (form.lookup("Subtype").nameValue() === "Image") {
          const record = {
            node,
            op,
            ctm: ctm.slice(),
            matrix: pdf.Affine.compose(FLIP, ctm),
          };
          node.images.push(record);
          all.push(record);
        } else if (form.lookup("Subtype").nameValue() === "Form") {
          const key = form.isReference() ? form.objectNumber() : form.identityKey;
          if (ancestors.has(key) || ancestors.size > 128) return null;
          const own = form.lookup("Resources"),
            m = form.lookup("Matrix").toNative();
          const child = compile(
            read(form),
            own.isAbsent() ? resources : own,
            pdf.Affine.compose(Array.isArray(m) ? m : ID, ctm),
            new Set([...ancestors, key]),
          );
          if (!child) return null;
          node.children.push({ op, form, child });
        }
      }
    }
    return node;
  }
  const root = compile(
    rootText,
    obj.inherited("Resources"),
    page.getTransform(),
  );
  if (!root) return false;
  let visible = all;
  if (
    all.length !== images.length ||
    all.some((r, i) =>
      r.matrix.some((n, j) => Math.abs(n - images[i]?.matrix[j]) > 0.05),
    )
  ) {
    visible = traceVisibleImages(page, root, all);
  }
  if (
    !visible ||
    visible.length !== images.length ||
    visible.some(
      (r, i) =>
        !r || r.matrix.some((n, j) => Math.abs(n - images[i].matrix[j]) > 0.05),
    )
  )
    return false;
  const selected = visible[imageId];
  if (!selected) return false;
  const delta = pdf.Affine.compose(
    pdf.Affine.inverse(images[imageId].matrix),
    matrix,
  );
  let replacement;
  if (operation.type === "replace") {
    if (!operation.bytes?.length)
      throw new Error("The image must be a valid PNG or JPEG file");
    const image = new pdf.BitmapSource(operation.bytes);
    replacement = d.embedImage(image);
  }
  const tags = new TagRelocator(page),
    replacements = new Map();
  function rewrite(node) {
    const edits = [],
      res = copy(d, node.resources),
      xs = copy(d, res.lookup("XObject"));
    const add = (form) => {
      let i = 0;
      while (!xs.lookup("WrivyImage" + i).isAbsent()) i++;
      const key = "WrivyImage" + i;
      xs.assign(key, form);
      return name(key) + " Do";
    };
    for (const { op, form, child } of node.children) {
      const next = rewrite(child);
      if (!next) continue;
      const dict = copy(d, form);
      for (const k of ["Length", "Filter", "DecodeParms", "StructParents"])
        dict.removeEntry(k);
      dict.assign("Resources", next.res);
      for (const field of ["WrivyClipOffset", "WrivyClipTailEnd"])
        if (dict.lookup(field).holdsNumber())
          dict.assign(field, next.shift(dict.lookup(field).numberValue()));
      const group = dict.lookup("WrivyGroupRef");
      if (replacements.has(group.objectNumber()))
        dict.assign("WrivyGroupRef", replacements.get(group.objectNumber()));
      const rewritten = d.addStream(bytes(next.text), dict);
      tags.register(form, rewritten);
      replacements.set(form.objectNumber(), rewritten);
      edits.push({ ...op, text: add(rewritten) });
    }
    if (node === selected.node) {
      const op = selected.op;
      let text = "";
      if (operation.type !== "delete") {
        let local = pdf.Affine.compose(
          selected.local || ID,
          pdf.Affine.compose(
            pdf.Affine.compose(selected.ctm, delta),
            pdf.Affine.inverse(selected.ctm),
          ),
        );
        // Replace, rather than nest, our transform. Inverse operations must not
        // accumulate float32 cm round-off and change raster interpolation.
        if (local.every((n, i) => Math.abs(n - ID[i]) < 0.00001))
          local = ID.slice();
        local = local.map(fmt);
        const baseRes = copy(d, selected.baseResources || node.resources);
        let baseText = selected.baseText || node.text.slice(op.start, op.end);
        if (replacement) {
          const baseXs = copy(d, baseRes.lookup("XObject"));
          let key = "Replacement";
          while (!baseXs.lookup(key).isAbsent()) key += "X";
          baseXs.assign(key, replacement);
          baseRes.assign("XObject", baseXs);
          baseText = name(key) + " Do";
        }
        text = add(
          d.addStream(bytes(baseText), {
            Type: "XObject",
            Subtype: "Form",
            BBox: [0, 0, 1, 1],
            Matrix: local,
            WrivyImageEdit: true,
            Resources: usedXObjects(d, baseText, baseRes),
          }),
        );
      }
      edits.push({ ...op, text });
    }
    if (!edits.length) return null;
    res.assign("XObject", xs);
    let text = "",
      at = 0;
    for (const e of edits.sort((a, b) => a.start - b.start)) {
      text += node.text.slice(at, e.start) + e.text;
      at = e.end;
    }
    text += node.text.slice(at);
    return {
      text,
      res: usedXObjects(d, text, res),
      shift: (offset) =>
        offset +
        edits
          .filter((e) => e.end <= offset)
          .reduce((n, e) => n + e.text.length - (e.end - e.start), 0),
    };
  }
  const result = rewrite(root);
  if (!result) return false;
  obj.assign("Resources", result.res);
  obj.assign("Contents", d.addStream(bytes(result.text), {}));
  tags.commit();
  reconcileStructure(d);
  return true;
}

/** Resolve source occurrence identity through the actual interpreter, including
 * hidden OCGs. Temporary trace layers never reach the saved page. */
function traceVisibleImages(page, root, all) {
  const d = page._doc,
    obj = page.getObject(),
    originalContents = obj.lookup("Contents"),
    originalResources = obj.lookup("Resources"),
    prefix = "WrivyImageTrace:" + crypto.randomUUID() + ":";
  const indices = new Map(all.map((r, i) => [r, i]));
  let unique = 0;
  function build(node) {
    const res = copy(d, node.resources),
      xs = copy(d, res.lookup("XObject")),
      properties = copy(d, res.lookup("Properties")),
      edits = [];
    res.assign("XObject", xs);
    res.assign("Properties", properties);
    for (const r of node.images) {
      let key;
      do {
        key = "WrivyTraceImage" + unique++;
      } while (!properties.lookup(key).isAbsent());
      properties.assign(
        key,
        d.addObject({
          Type: "OCG",
          Name: d.newString(prefix + indices.get(r)),
        }),
      );
      edits.push({
        ...r.op,
        text:
          `/OC /${key} BDC ` + node.text.slice(r.op.start, r.op.end) + " EMC",
      });
    }
    for (const { op, form, child } of node.children) {
      const traced = build(child),
        fields = copy(d, form);
      for (const k of ["Length", "Filter", "DecodeParms"]) fields.removeEntry(k);
      fields.assign("Resources", traced.res);
      let key;
      do {
        key = "WrivyTraceForm" + unique++;
      } while (!xs.lookup(key).isAbsent());
      xs.assign(key, d.addStream(bytes(traced.text), fields));
      edits.push({ ...op, text: `/${key} Do` });
    }
    let text = "",
      at = 0;
    for (const e of edits.sort((a, b) => a.start - b.start)) {
      text += node.text.slice(at, e.start) + e.text;
      at = e.end;
    }
    return { text: text + node.text.slice(at), res };
  }
  const traced = build(root),
    stack = [],
    visible = [];
  let masks = 0,
    tiles = 0;
  const image = () => {
    if (masks || tiles) return;
    const marker = stack.findLast((s) => s.startsWith(prefix));
    visible.push(marker ? all[Number(marker.slice(prefix.length))] : null);
  };
  const dev = new pdf.CanvasSink({
    openLayer: ({ name: s }) => stack.push(s),
    sealLayer: () => stack.pop(),
    openMask: () => masks++,
    sealMask: () => masks--,
    openPattern: () => {
      tiles++;
      return 0;
    },
    sealPattern: () => tiles--,
    paintBitmap: image,
    paintStencil: image,
  });
  try {
    obj.assign("Resources", traced.res);
    obj.assign("Contents", d.addStream(bytes(traced.text), {}));
    page.paintContent(dev, ID);
    dev.close();
    return visible;
  } finally {
    obj.assign("Contents", originalContents);
    if (originalResources.isAbsent()) obj.removeEntry("Resources");
    else obj.assign("Resources", originalResources);
  }
}

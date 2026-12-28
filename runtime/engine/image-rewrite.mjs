// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import * as pdf from "./pdf/index.mjs";
import { collectGlyphs } from "./glyph-model.mjs";

// The PDF device can choose the font cmap's Unicode for a GID instead of the
// source PDF's ToUnicode (e.g. '-' becomes a soft hyphen). Restore unambiguous
// source mappings in the writer's Identity-encoded fonts; text is not reflowed.
export function preserveWrittenUnicode(source, page) {
  const written = collectGlyphs(page),
    fixes = new Map();
  let changed = false;
  const name = (font) => font.getName().replace(/^[A-Z]{6}\+/, "");
  for (const g of written.drawn) {
    const candidates = source.drawn.filter(
      (s) =>
        s.gid === g.gid &&
        name(source.fonts.get(s.fontId)) ===
          name(written.fonts.get(g.fontId)) &&
        Math.hypot(s.matrix[4] - g.matrix[4], s.matrix[5] - g.matrix[5]) < 0.08,
    );
    const texts = new Set(candidates.map((s) => s.unicode || s.c));
    if (texts.size !== 1) continue;
    const text = [...texts][0];
    if (text !== (g.unicode || g.c)) changed = true;
    const ptr = written.fonts.get(g.fontId).identityKey;
    if (!fixes.has(ptr)) fixes.set(ptr, new Map());
    const values = fixes.get(ptr);
    if (values.has(g.gid) && values.get(g.gid) !== text)
      values.set(g.gid, null);
    else values.set(g.gid, text);
  }
  if (!changed) return;
  const d = page._doc,
    obj = page.getObject(),
    oldContents = obj.lookup("Contents"),
    oldResources = obj.inherited("Resources"),
    fonts = [],
    seen = new Set();
  function visit(res) {
    if (res.isAbsent()) return;
    res.lookup("Font").eachEntry((f) => {
      const key = f.objectNumber() || f.identityKey;
      if (!seen.has(key)) {
        seen.add(key);
        fonts.push(f);
      }
    });
    res.lookup("XObject").eachEntry((f) => {
      const key = f.objectNumber() || f.identityKey;
      if (f.lookup("Subtype").nameValue() === "Form" && !seen.has(key)) {
        seen.add(key);
        visit(f.lookup("Resources"));
      }
    });
  }
  visit(oldResources);
  try {
    for (const f of fonts) {
      if (!["Identity-H", "Identity-V"].includes(f.lookup("Encoding").nameValue()))
        continue;
      const res = d.newDictionary(),
        fd = d.newDictionary();
      fd.assign("F0", f);
      res.assign("Font", fd);
      obj.assign("Resources", res);
      obj.assign("Contents", d.addStream("BT /F0 10 Tf <0001> Tj ET", {}));
      let ptr;
      const dev = new pdf.CanvasSink({
        paintGlyphs({ glyphs: t }) {
          t.walk({
            showGlyph(font) {
              ptr = font.identityKey;
            },
          });
        },
      });
      page.paintContent(dev, pdf.Affine.unit);
      dev.close();
      const corrections = fixes.get(ptr);
      if (!corrections) continue;
      const old = f.lookup("ToUnicode"),
        mapping = new Map();
      if (old.hasStream()) {
        const b = old.decodedBytes();
        let cmap;
        cmap = b.stringValue();
        for (const section of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
          for (const m of section[1].matchAll(
            /<([0-9a-f]+)>\s*<([0-9a-f]+)>/gi,
          ))
            mapping.set(parseInt(m[1], 16), m[2]);
        for (const section of cmap.matchAll(
          /beginbfrange([\s\S]*?)endbfrange/g,
        ))
          for (const m of section[1].matchAll(
            /<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*<([0-9a-f]+)>/gi,
          )) {
            const start = parseInt(m[1], 16),
              end = parseInt(m[2], 16),
              first = BigInt("0x" + m[3]);
            for (let n = start; n <= end; n++)
              mapping.set(
                n,
                (first + BigInt(n - start))
                  .toString(16)
                  .padStart(m[3].length, "0"),
              );
          }
      }
      for (const [gid, text] of corrections)
        if (text !== null)
          mapping.set(
            gid,
            text
              .split("")
              .map((c) => c.charCodeAt(0).toString(16).padStart(4, "0"))
              .join(""),
          );
      let cmap =
        "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /PreservedSourceUnicode def /CMapType 2 def\n1 begincodespacerange <0000> <FFFF> endcodespacerange\n";
      const entries = [...mapping];
      for (let i = 0; i < entries.length; i += 100) {
        const chunk = entries.slice(i, i + 100);
        cmap +=
          chunk.length +
          " beginbfchar\n" +
          chunk
            .map(
              ([code, text]) =>
                `<${code.toString(16).padStart(4, "0")}> <${text}>`,
            )
            .join("\n") +
          "\nendbfchar\n";
      }
      cmap += "endcmap CMapName currentdict /CMap defineresource pop end end";
      f.assign("ToUnicode", d.addStream(cmap, {}));
    }
  } finally {
    obj.assign("Contents", oldContents);
    obj.assign("Resources", oldResources);
  }
}

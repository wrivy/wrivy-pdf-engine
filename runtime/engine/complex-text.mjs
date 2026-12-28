// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import * as pdf from "./pdf/index.mjs";
import { binary, bytes, operators } from "./content-tokens.mjs";
const ID = [1, 0, 0, 1, 0, 0],
  fmt = (n) => Number(n.toFixed(6));
const copy = (d, o) => {
  const r = d.newDictionary();
  o.eachEntry((v, k) => r.assign(k, v));
  return r;
};
const read = (o) => {
  const b = o.decodedBytes();
  return binary(b.asUint8Array());
};
const point = (m, x, y) => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
];
export function writeComplexParagraph(
  d,
  index,
  edit,
  plan,
  { encodedFont, subsetParagraphForm, appendForm },
) {
  const page = d.page(index),
    obj = page.getObject(),
    inverse = pdf.Affine.inverse(page.getTransform());
  const resources = d.newDictionary(),
    fonts = d.newDictionary(),
    properties = d.newDictionary(),
    encodings = new Map();
  resources.assign("Font", fonts);
  resources.assign("Properties", properties);
  const owner = crypto.randomUUID(),
    ownerProperty = d.addObject({
      Type: "OCG",
      Name: d.newString("WrivyComplexOwner:" + owner),
    });
  properties.assign("Owner", ownerProperty);
  const a = ((edit.angle || 0) * Math.PI) / 180,
    u = [Math.cos(a), Math.sin(a)],
    v = [-u[1], u[0]];
  let stream = `q ${inverse.map(fmt).join(" ")} cm /OC /Owner BDC\n`;
  const cells = [];
  for (const cell of plan) {
    const {
      c,
      style,
      x,
      y,
      width,
      advance,
      line,
      hardBreak,
      direction,
      vertical,
    } = cell;
    if (hardBreak) {
      cells.push({ newline: true, style, x, y, line });
      continue;
    }
    const name = "Actual" + cells.length;
    properties.assign(name, { ActualText: d.newString(c) });
    cells.push({
      property: name,
      style: { ...style, font: cell.fontName || style.font, fontId: undefined },
      x,
      y,
      width,
      advance,
      line,
      direction,
      vertical,
    });
    stream += `/Span /${name} BDC\n`;
    const drawings = cell.drawGlyphs || [cell],
      characters = [...c];
    for (const [glyphIndex, glyph] of drawings.entries()) {
      const unicode =
        (glyphIndex === drawings.length - 1
          ? characters.slice(glyphIndex).join("")
          : characters[glyphIndex]) || "\ufeff";
      const font = glyph.font,
        key = font.identityKey;
      let encoding = encodings.get(key);
      if (!encoding) {
        encoding = { name: "F" + encodings.size, font, chars: new Map() };
        encodings.set(key, encoding);
      }
      const codeKey = glyph.gid + ":" + unicode;
      if (!encoding.chars.has(codeKey))
        encoding.chars.set(codeKey, {
          gid: glyph.gid,
          code: encoding.chars.size + 1,
          unicode,
        });
      const code = encoding.chars.get(codeKey).code;
      if (code > 65535)
        throw new Error("Too many glyphs for one font (PDF CMap limit); split the text flow");
      const t = glyph.transform || [1, 0, 0, 1],
        size = style.size;
      const tx = edit.x + u[0] * glyph.x + v[0] * glyph.y,
        ty = edit.y + u[1] * glyph.x + v[1] * glyph.y;
      const matrix = [
        u[0] * t[0] + v[0] * t[1],
        u[1] * t[0] + v[1] * t[1],
        -u[0] * t[2] - v[0] * t[3],
        -u[1] * t[2] - v[1] * t[3],
        tx,
        ty,
      ];
      const color = [1, 3, 5]
        .map((i) => parseInt(style.color.slice(i, i + 2), 16) / 255)
        .map(fmt)
        .join(" ");
      const mode = glyph.renderMode ?? (style.bold && !font.isBold() ? 2 : 0);
      // the original stroke width of a fake-bold ("2 Tr") run, else synthetic
      const stroke = glyph.paint?.stroke && glyph.paint.strokeWidth > 0 ? glyph.paint.strokeWidth : size * 0.022;
      stream += `BT /${encoding.name} ${fmt(size)} Tf ${mode} Tr ${fmt(stroke)} w ${color} rg ${color} RG ${matrix.map(fmt).join(" ")} Tm <${code.toString(16).padStart(4, "0")}> Tj ET\n`;
    }
    const decoration = drawings[0]?.underline;
    if (decoration) {
      const [x0, y0, x1, y1] = decoration,
        color = [1, 3, 5]
          .map((i) => parseInt(style.color.slice(i, i + 2), 16) / 255)
          .map(fmt)
          .join(" ");
      const coords = [
        edit.x + u[0] * x0 + v[0] * y0,
        edit.y + u[1] * x0 + v[1] * y0,
        edit.x + u[0] * x1 + v[0] * y1,
        edit.y + u[1] * x1 + v[1] * y1,
      ].map(fmt);
      stream += `/Artifact BMC ${color} RG ${fmt(Math.max(0.5, style.size / 20))} w ${coords[0]} ${coords[1]} m ${coords[2]} ${coords[3]} l S EMC\n`;
    }
    stream += "EMC\n";
  }
  stream += "EMC Q\n";
  for (const e of encodings.values())
    fonts.assign(e.name, encodedFont(d, e.font, e.chars));
  const frame = {
    x: edit.x,
    y: edit.y,
    width: edit.width,
    height:
      edit.frameHeight ||
      Math.max(
        edit.lineHeight,
        ...plan.map((g) => (g.y || 0) + g.style.size * 0.3),
      ),
    frameHeight: edit.frameHeight,
    angle: edit.angle || 0,
    baseline: edit.baseline,
    lineHeight: edit.lineHeight,
    align: edit.align,
    direction: edit.direction || "auto",
    writingMode: edit.writingMode || "horizontal-tb",
    textOrientation: edit.textOrientation || "mixed",
    language: edit.language || "",
  };
  const metadata = { version: 1, frame, inverse, cells, flowId: edit.flowId };
  let form = d.addStream(bytes(stream), {
    Type: "XObject",
    Subtype: "Form",
    BBox: obj.inherited("MediaBox"),
    Resources: resources,
    WrivyTextId: d.newString(owner),
    WrivyComplexLayout: d.addStream(JSON.stringify(metadata), {}),
  });
  // Always subset this new font scope once. No whole-document traversal is
  // needed when saving a working revision or an entire multi-page flow.
  if (!d._deferNewFontSubset) form = subsetParagraphForm(d, page, form);
  appendForm(d, page, form);
  return {
    nativeId: owner,
    form,
    lineCount: plan.lineCount,
    height: frame.height,
    fonts: [...encodings.values()].map((e) => e.font.getName()),
    overflow: plan.overflow || false,
    complex: true,
  };
}
/** Locate complex text by Form identity and invocation CTM, not a geometric
 * redaction rectangle. Logical Unicode is read from STANDARD ActualText in the
 * source stream's properties; private metadata stores geometry/styles only. */
export function complexParagraphs(page, nativeGlyphs) {
  const d = page._doc,
    obj = page.getObject(),
    paragraphs = [];
  function walk(source, res, ctm, seen = new Set()) {
    const stack = [];
    ctm = ctm.slice();
    for (const op of operators(source, d, res, true)) {
      if (op.op === "q") stack.push(ctm.slice());
      else if (op.op === "Q") ctm = stack.pop() || ctm;
      else if (op.op === "cm")
        ctm = pdf.Affine.compose(
          op.args.map((a) => a.value),
          ctm,
        );
      else if (op.op === "Do") {
        const form = res.lookup("XObject", op.args[0]?.value);
        if (form.lookup("Subtype").nameValue() !== "Form") continue;
        const key = form.objectNumber() || form.identityKey;
        if (seen.has(key)) continue;
        const m = form.lookup("Matrix").toNative(),
          matrix = pdf.Affine.compose(Array.isArray(m) ? m : ID, ctm),
          metadata = form.lookup("WrivyComplexLayout");
        const own = form.lookup("Resources").isAbsent()
          ? res
          : form.lookup("Resources");
        if (metadata.hasStream()) {
          let data;
          const b = metadata.decodedBytes();
          data = JSON.parse(b.stringValue());
          if (data.version !== 1 || !Array.isArray(data.cells)) continue;
          const owner = form.lookup("WrivyTextId").stringValue(),
            frame = data.frame,
            t = pdf.Affine.compose(data.inverse, matrix),
            angle = (frame.angle * Math.PI) / 180,
            u = [Math.cos(angle), Math.sin(angle)],
            v = [-u[1], u[0]];
          const origin = point(t, frame.x, frame.y),
            axis = point(t, frame.x + u[0], frame.y + u[1]),
            sx = Math.hypot(axis[0] - origin[0], axis[1] - origin[1]),
            sy = Math.abs(t[0] * t[3] - t[1] * t[2]) / sx,
            rotation = Math.atan2(axis[1] - origin[1], axis[0] - origin[0]),
            nu = [Math.cos(rotation), Math.sin(rotation)],
            nv = [-nu[1], nu[0]];
          const glyphs = [],
            runs = [],
            chars = [];
          for (const cell of data.cells) {
            const c = cell.newline
              ? "\n"
              : own.lookup("Properties", cell.property, "ActualText").stringValue();
            const style = {
              ...cell.style,
              size: cell.style.size * sy,
              horizontalScale: ((cell.style.horizontalScale || 1) * sx) / sy,
            };
            const world = point(
                t,
                frame.x + u[0] * cell.x + v[0] * cell.y,
                frame.y + u[1] * cell.x + v[1] * cell.y,
              ),
              delta = [world[0] - origin[0], world[1] - origin[1]],
              x = delta[0] * nu[0] + delta[1] * nu[1],
              y = delta[0] * nv[0] + delta[1] * nv[1];
            const glyph = {
              c,
              style,
              x,
              y,
              width: (cell.width || 0) * sx,
              hardBreak: !!cell.newline,
              direction: cell.direction,
              vertical: cell.vertical,
              owner,
            };
            glyphs.push(glyph);
            const last = runs.at(-1);
            if (last && JSON.stringify(last.style) === JSON.stringify(style))
              last.text += c;
            else runs.push({ text: c, style });
            for (const char of c)
              if (char !== "\n")
                chars.push({ c: char, style, origin: world, _owner: owner });
          }
          const corners = [
            [0, 0],
            [frame.width, 0],
            [frame.width, frame.height],
            [0, frame.height],
          ].map(([x, y]) =>
            point(
              t,
              frame.x + u[0] * x + v[0] * y,
              frame.y + u[1] * x + v[1] * y,
            ),
          );
          // Vertical text: frame only records the original width, so columns added by the edit
          // (growing to the left) lie outside it. Include the glyphs of every column in the outer
          // box, or the next edit plans the push from the old box (the part on the left is taken
          // as "not in the way").
          for (const cell of data.cells) {
            if (cell.newline || !cell.vertical) continue;
            const s = cell.style?.size || 0,
              h = cell.width || s;
            for (const [x, y] of [[cell.x, cell.y - h], [cell.x + s, cell.y - h], [cell.x, cell.y], [cell.x + s, cell.y]])
              corners.push(point(t, frame.x + u[0] * x + v[0] * y, frame.y + u[1] * x + v[1] * y));
          }
          const rect = [
            Math.min(...corners.map((p) => p[0])),
            Math.min(...corners.map((p) => p[1])),
            Math.max(...corners.map((p) => p[0])),
            Math.max(...corners.map((p) => p[1])),
          ];
          paragraphs.push({
            ...frame,
            id: 0,
            _sourceIds: nativeGlyphs.drawn
              .filter((g) => g.complexOwner === owner)
              .map((g) => g.sourceId),
            complexLayout: true,
            _complexOwner: owner,
            flowId: data.flowId,
            text: runs.map((r) => r.text).join(""),
            runs,
            glyphs,
            _chars: chars,
            x: origin[0],
            y: origin[1],
            width: frame.width * sx,
            height: frame.height * sy,
            frameHeight:
              frame.frameHeight === undefined
                ? undefined
                : frame.frameHeight * sy,
            lineHeight: frame.lineHeight * sy,
            baseline: frame.baseline * sy,
            angle: (rotation * 180) / Math.PI,
            rect,
            lineCount: Math.max(1, ...data.cells.map((c) => (c.line || 0) + 1)),
          });
        } else walk(read(form), own, matrix, new Set([...seen, key]));
      }
    }
  }
  const cs = obj.lookup("Contents"),
    source = cs.holdsList()
      ? Array.from({ length: cs.length }, (_, i) => read(cs.lookup(i))).join("\n")
      : cs.hasStream()
        ? read(cs)
        : "";
  walk(source, obj.inherited("Resources"), page.getTransform());
  return paragraphs;
}
export function suppressComplexText(page) {
  const d = page._doc,
    obj = page.getObject(),
    original = obj.lookup("Resources");
  function resources(res, seen = new Set()) {
    const xs = copy(d, res.lookup("XObject"));
    let changed = false;
    xs.eachEntry((f, name) => {
      if (f.lookup("Subtype").nameValue() !== "Form") return;
      const k = f.objectNumber() || f.identityKey;
      if (seen.has(k)) return;
      if (f.lookup("WrivyComplexLayout").hasStream()) {
        xs.assign(
          name,
          d.addStream("", {
            Type: "XObject",
            Subtype: "Form",
            BBox: f.lookup("BBox"),
          }),
        );
        changed = true;
        return;
      }
      const own = f.lookup("Resources");
      if (own.isAbsent()) return;
      const nested = resources(own, new Set([...seen, k]));
      if (nested !== own) {
        const fields = copy(d, f);
        for (const key of ["Length", "Filter", "DecodeParms"])
          fields.removeEntry(key);
        fields.assign("Resources", nested);
        xs.assign(name, d.addStream(bytes(read(f)), fields));
        changed = true;
      }
    });
    if (!changed) return res;
    const next = copy(d, res);
    next.assign("XObject", xs);
    return next;
  }
  obj.assign("Resources", resources(obj.inherited("Resources")));
  return () => {
    if (original.isAbsent()) obj.removeEntry("Resources");
    else obj.assign("Resources", original);
  };
}

// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import * as pdf from "./pdf/index.mjs";
import { collectGlyphs } from "./glyph-model.mjs";
import { binary, bytes, hexString, operators } from "./content-tokens.mjs";
const copy = (d, obj) => {
  const r = d.newDictionary();
  obj.eachEntry((v, k) => r.assign(k, v));
  return r;
};
const read = (obj) => {
  const b = obj.decodedBytes();
  return binary(b.asUint8Array());
};
const write = (d, s, dict) => {
  const out = copy(d, dict);
  for (const k of ["Length", "Filter", "DecodeParms"]) out.removeEntry(k);
  return d.addStream(bytes(s), out);
};
function codeReader(font) {
  if (font.lookup("Subtype").nameValue() !== "Type0") return (s) => [...s];
  const encoding = font.lookup("Encoding"),
    ranges = [];
  let name = encoding.nameValue();
  const visited = new Set();
  function cmap(obj) {
    if (obj.isAbsent()) return;
    const key = obj.isReference() ? obj.objectNumber() : obj.identityKey;
    if (visited.has(key)) return;
    visited.add(key);
    if (obj.holdsName()) {
      name = obj.nameValue();
      return;
    }
    if (!obj.hasStream()) return;
    const s = read(obj);
    for (const block of s.matchAll(
      /begincodespacerange([\s\S]*?)endcodespacerange/g,
    ))
      for (const pair of block[1].matchAll(
        /<([\da-f\s]+)>\s*<([\da-f\s]+)>/gi,
      )) {
        const a = pair[1].replace(/\s/g, ""),
          b = pair[2].replace(/\s/g, "");
        ranges.push([a.length / 2, parseInt(a, 16), parseInt(b, 16)]);
      }
    cmap(obj.lookup("UseCMap"));
    name ||= /\/([^\s/]+)\s+usecmap/.exec(s)?.[1] || "";
  }
  cmap(encoding);
  return (s) => {
    const codes = [];
    for (let p = 0; p < s.length;) {
      let len;
      if (ranges.length) {
        let n = 0;
        for (let size = 1; size <= 4 && p + size <= s.length; size++) {
          n = n * 256 + s.charCodeAt(p + size - 1);
          if (ranges.some(([l, a, b]) => l === size && n >= a && n <= b)) {
            len = size;
            break;
          }
        }
      }
      if (!len) {
        const c = s.charCodeAt(p),
          n = s.charCodeAt(p + 1);
        if (/UTF16/i.test(name)) len = c >= 0xd8 && c <= 0xdb ? 4 : 2;
        else if (/UTF8/i.test(name))
          len = c < 128 ? 1 : c < 224 ? 2 : c < 240 ? 3 : 4;
        else if (/RKSJ/i.test(name))
          len = (c >= 0x81 && c <= 0x9f) || (c >= 0xe0 && c <= 0xfc) ? 2 : 1;
        else if (/GBK2K|GB18030/i.test(name))
          len = c < 128 ? 1 : n >= 0x30 && n <= 0x39 ? 4 : 2;
        else if (/EUC/i.test(name)) len = c < 128 ? 1 : c === 0x8f ? 3 : 2;
        else if (/B5|ETen|GBK|GBpc|GB-|KSCpc/i.test(name))
          len = c < 128 ? 1 : 2;
        else len = 2;
      }
      codes.push(s.slice(p, p + len));
      p += len;
    }
    return codes;
  };
}
/** Thrown when original text (a paragraph being pushed down) cannot be moved in place; the caller falls back to "delete and rewrite". */
export class ShiftUnsupported extends Error {}
const replace = (s, edits) => {
  let out = "",
    p = 0;
  for (const e of edits.sort((a, b) => a.start - b.start)) {
    out += s.slice(p, e.start) + e.text;
    p = e.end;
  }
  return out + s.slice(p);
};
/** Remove only selected source character codes, never text intersecting a quad.
 * A temporary, non-persisted trace measures real PDF advances (Widths/W/W2,
 * Tc/Tw/Tz included). TJ offsets replace removed codes so later glyphs retain
 * their exact origins. Original fonts, paths, images and unedited strings are
 * not rewritten. Reused Forms are copied only along the selected invocation.
 */
export function removeSourceText(page, selected, shifts = null, clipPrograms = null) {
  // shifts: Map(sourceId -> [dx, dy]): these glyphs are not deleted; the whole string is moved in place with Ts (text rise),
  // and the original content stream, font references and drawing order stay as they are (paragraphs pushed down when
  // another paragraph is edited)
  if (!selected.size && !shifts?.size) return;
  const d = page._doc,
    obj = page.getObject(),
    originalContents = obj.lookup("Contents"),
    directResources = obj.lookup("Resources"),
    resources = obj.inherited("Resources");
  const original = collectGlyphs(page),
    tag = "WrivyTrace:" + crypto.randomUUID() + ":";
  const probeFont = copy(d, d.embedSingleByteFont(new pdf.Typeface("Helvetica")));
  probeFont.assign("FirstChar", 77);
  probeFont.assign("LastChar", 77);
  probeFont.assign("Widths", [1000]);
  const probeLayer = d.addObject({
    Type: "OCG",
    Name: d.newString(tag + "probe"),
  });
  const strings = [],
    readers = new Map();
  let resourceIndex = 0;
  function compile(s, res, state, ancestors = new Set(), inMarked = false) {
    const traceRes = copy(d, res),
      finalRes = copy(d, res);
    for (const k of ["Font", "Properties", "XObject"])
      traceRes.assign(k, copy(d, res.lookup(k)));
    finalRes.assign("XObject", copy(d, res.lookup("XObject")));
    const unique = (k) => {
      let n;
      do {
        n = "WrivySrc" + resourceIndex++;
      } while (res.lookup(k, n).isAbsent() === false);
      return n;
    };
    const pn = unique("Font"),
      pl = unique("Properties");
    traceRes.lookup("Font").assign(pn, probeFont);
    traceRes.lookup("Properties").assign(pl, probeLayer);
    const probe = `/OC /${pl} BDC q /${pn} 1 Tf 0 Tc 0 Tw 100 Tz 0 Ts 0 Tr (M) Tj [1000] TJ Q EMC\n`;
    const edits = [],
      operations = [],
      children = [];
    let stack = [],
      bt = null, // The text object currently open (BT...ET): when the in-place move is not along the text y axis, a cm is added before and after the whole object
      marks = 0; // Number of open marked-content levels (a Form drawn inside marked content -> the copy cannot be wrapped in an Artifact again, PDF/UA 7.1-2)
    state = { ...state };
    for (const op of operators(s, d, res)) {
      const a = op.args;
      if (op.op === "BT") bt = { open: op, close: null, ops: [] };
      else if (op.op === "ET") {
        if (bt) {
          bt.close = op;
          if (bt.hasClip) bt.endState = { ...state };
        }
        bt = null;
      } else if (op.op === "BDC" || op.op === "BMC") marks++;
      else if (op.op === "EMC") marks = Math.max(0, marks - 1);
      else if (op.op === "q") stack.push({ ...state });
      else if (op.op === "Q") state = stack.pop() || state;
      else if (op.op === "Tr") state.mode = a[0]?.value;
      else if (op.op === "Tf") {
        state.font = res.lookup("Font", a[0]?.value);
        state.size = a[1]?.value;
      } else if (op.op === "Tz") state.scale = a[0]?.value / 100;
      else if (op.op === "Ts") state.rise = a[0]?.value || 0;
      else if (op.op === "gs") {
        const font = res.lookup("ExtGState", a[0]?.value, "Font");
        if (font.holdsList()) {
          state.font = font.lookup(0);
          state.size = font.lookup(1).numberValue();
        }
      } else if (op.op === "Do") {
        const form = res.lookup("XObject", a[0]?.value),
          key = form.isReference() ? form.objectNumber() : form.identityKey;
        if (form.lookup("Subtype").nameValue() !== "Form" || ancestors.has(key))
          continue;
        const own = form.lookup("Resources"),
          marked = inMarked || marks > 0,
          child = compile(
            read(form),
            own.isAbsent() ? res : own,
            state,
            new Set([...ancestors, key]),
            marked,
          );
        const name = unique("XObject"),
          dict = copy(d, form);
        dict.assign("Resources", child.traceRes);
        traceRes.lookup("XObject").assign(name, write(d, child.trace, dict));
        edits.push({ ...op, text: `/${name} Do` });
        children.push({ op, name, form, child, marked });
      } else if (["Tj", "TJ", "'", '"'].includes(op.op)) {
        const operand = a.at(-1),
          parts = operand?.type === "array" ? operand.value : [operand];
        if (!state.font || state.font.isAbsent()) continue;
        const key = state.font.isReference()
          ? state.font.objectNumber()
          : state.font.identityKey;
        if (!readers.has(key)) readers.set(key, codeReader(state.font));
        const entries = [],
          content = [];
        for (const part of parts) {
          if (part?.type !== "string") {
            content.push(`[${s.slice(part.start, part.end)}] TJ\n`);
            entries.push({ part });
            continue;
          }
          const record = {
            id: strings.length,
            part,
            codes: readers
              .get(key)(part.value)
              .map((value) => ({ value, selected: false })),
            points: [],
            ...state,
          };
          strings.push(record);
          entries.push({ part, record });
          const layer = unique("Properties");
          traceRes
            .lookup("Properties")
            .assign(
              layer,
              d.addObject({ Type: "OCG", Name: d.newString(tag + record.id) }),
            );
          content.push(
            `/OC /${layer} BDC\n${probe}` +
              record.codes
                .map((c) => hexString(c.value) + " Tj\n" + probe)
                .join("") +
              "EMC\n",
          );
        }
        const prefix =
          op.op === "'"
            ? "T*\n"
            : op.op === '"'
              ? `${a[0].value} Tw ${a[1].value} Tc T*\n`
              : "";
        edits.push({ ...op, text: prefix + content.join("") });
        const operation = { op, entries, prefix, bt };
        operations.push(operation);
        bt?.ops.push(operation);
        if (bt && state.mode >= 4) bt.hasClip = true;
      }
    }
    return {
      s,
      trace: replace(s, edits),
      traceRes,
      finalRes,
      operations,
      children,
    };
  }
  const streams = originalContents.holdsList()
    ? Array.from({ length: originalContents.length }, (_, i) =>
        originalContents.lookup(i),
      )
    : [originalContents];
  const root = compile(
    streams
      .filter((s) => s.hasStream())
      .map(read)
      .join("\n"),
    resources,
    { size: 1, scale: 1, rise: 0 },
  );
  const layers = [];
  let traced;
  try {
    obj.assign("Resources", root.traceRes);
    obj.assign("Contents", write(d, root.trace, d.newDictionary()));
    traced = collectGlyphs(page, "", {
      openLayer({ name: n }) {
        layers.push(n);
      },
      sealLayer() {
        layers.pop();
      },
      source() {
        const name = layers.findLast(
          (n) => n.startsWith(tag) && n !== tag + "probe",
        );
        const record = name && strings[Number(name.slice(tag.length))];
        return record?.codes[record.points.length - 1];
      },
      text(text, ctm) {
        if (layers.at(-1) !== tag + "probe") return false;
        const name = layers.findLast(
            (n) => n.startsWith(tag) && n !== tag + "probe",
          ),
          record = name && strings[Number(name.slice(tag.length))];
        text.walk({
          showGlyph(font, trm, gid) {
            if (gid >= 0 && record) {
              record.points.push(pdf.Affine.compose(trm, ctm));
              record.ctm = ctm;
            }
          },
        });
        return true;
      },
    });
  } finally {
    obj.assign("Contents", originalContents);
    if (directResources.isAbsent()) obj.removeEntry("Resources");
    else obj.assign("Resources", directResources);
  }
  // Check the trace against the original device sequence, not spatial lookup:
  // coincident glyphs and repeated Form invocations have distinct source IDs.
  if (original.drawn.length !== traced.drawn.length)
    throw new Error("Source trace glyph count mismatch");
  for (let i = 0; i < original.drawn.length; i++) {
    const a = original.drawn[i],
      b = traced.drawn[i];
    if (
      a.gid !== b.gid ||
      a.c !== b.c ||
      a.fontId !== b.fontId ||
      a.matrix.some((v, j) => Math.abs(v - b.matrix[j]) > 0.015)
    )
      throw new Error(`Source trace identity mismatch at ${i}`);
    if (selected.has(i)) {
      if (!b.sourceTags?.some(Boolean))
        throw new Error(`Missing source identity at ${i}`);
      for (const source of b.sourceTags) if (source) source.selected = true;
    }
    for (const source of b.sourceTags || []) if (source) {
      source.seen = true;
      if (clipPrograms) source.index = i;
    }
    if (shifts?.has(i)) {
      if (!b.sourceTags?.some(Boolean)) throw new ShiftUnsupported(`Missing source identity at ${i}`);
      for (const source of b.sourceTags) if (source) source.shift = shifts.get(i);
    }
  }
  // In documents with a structure tree, a Form copied while deleting text that had no marked content at all (watermarks or
  // stamps added by some PDF tools) -> the whole copy is wrapped as an Artifact.
  // Other pages still share the original Form (unchanged), which is kept as it is; the copy used to stay "untagged", and
  // PDF/UA checkers counted the shared object, which they used to count once, twice.
  const tagged = !d.getTrailer().lookup("Root", "StructTreeRoot").isAbsent();
  const MARK_RE = /(?:^|[\s\]>)])(?:BDC|BMC|MP|DP)\b/;
  // When a Form drawn inside the Form has tagged content (its own StructParents or marked content), the outer copy cannot be
  // wrapped as an Artifact either (for example an untagged outer transparency group with a form appearance carrying an MCID
  // inside -> PDF/UA 7.1-2 "tagged content inside an Artifact")
  const nestedTagged = (form, seen = new Set()) => {
    const xo = form.lookup("Resources", "XObject");
    if (!xo.holdsDictionary()) return false;
    let hit = false;
    xo.eachEntry((v) => {
      if (hit || v.lookup("Subtype").nameValue() !== "Form") return;
      const k = v.isReference() ? v.objectNumber() : null;
      if (k !== null) {
        if (seen.has(k)) return;
        seen.add(k);
      }
      let src = "";
      try {
        src = read(v);
      } catch {
        /* Streams that cannot be read are treated as untagged */
      }
      // Only content that is really tagged counts (StructParents / MCID): an inner /Artifact BMC and the like does not (common inside watermarks)
      if (!v.lookup("StructParents").isAbsent() || /\/MCID\b/.test(src) || nestedTagged(v, seen)) hit = true;
    });
    return hit;
  };
  const artifactCopy = (form, s) =>
    tagged && form.lookup("StructParents").isAbsent() && !MARK_RE.test(s) && !nestedTagged(form) ? "/Artifact BMC\n" + s + "\nEMC\n" : s;
  // A Tr 7 mask is applied at ET to the original following drawing operations.
  // Replace its glyphs inside that same BT; a new Form on top loses the fill.
  const inserted = new Map(), emitted = new Set();
  function rewriteClip(node, bt, edits, num) {
    const records = bt.ops.flatMap((o) => o.entries.map((e) => e.record).filter(Boolean));
    const clips = records.filter((r) => r.mode >= 4);
    if (!clips.some((r) => r.codes.some((c) => c.selected))) return;
    const programs = new Set();
    if (clipPrograms)
      for (const r of clips) for (const c of r.codes) {
        const program = clipPrograms.get(c.index);
        if (program?.glyphs.length) programs.add(program);
      }
    if (!programs.size) {
      // Removing the last glyph would expose the entire image/gradient.
      if (!clips.some((r) => r.codes.some((c) => c.seen && !c.selected)))
        edits.push({ ...bt.close, text: "ET\n0 0 0 0 re W n" });
      return;
    }
    const fonts = copy(d, node.finalRes.lookup("Font"));
    node.finalRes.assign("Font", fonts);
    const bind = (font) => {
      let key;
      do key = "WrivyClip" + resourceIndex++; while (!fonts.lookup(key).isAbsent());
      fonts.assign(key, font);
      return key;
    };
    const inv = pdf.Affine.inverse(clips.find((r) => r.ctm).ctm);
    const added = [];
    let text = "0 Ts 100 Tz 7 Tr\n";
    for (const program of programs) {
      if (emitted.has(program)) throw new Error("Edit text in different clipping regions separately");
      emitted.add(program);
      const aliases = new Map();
      for (const g of program.glyphs) {
        if (!aliases.has(g.key)) aliases.set(g.key, bind(program.fonts.lookup(g.key)));
        const tm = pdf.Affine.compose(g.matrix, inv).map(num).join(" ");
        text += `/${aliases.get(g.key)} ${num(g.size)} Tf ${tm} Tm <${g.codeHex}> Tj\n`;
        added.push(g);
      }
    }
    const last = records.flatMap((r) => r.codes).findLast((c) => c.index !== undefined);
    inserted.set(last.index, added);
    const s = bt.endState;
    text += `/${bind(s.font)} ${num(s.size)} Tf ${num(s.rise)} Ts ${num(s.scale * 100)} Tz ${s.mode} Tr ET`;
    edits.push({ ...bt.close, text });
  }
  function finish(node) {
    const edits = [];
    for (const { op, name, form, child, marked } of node.children) {
      const result = finish(child);
      if (!result.changed) continue;
      const dict = copy(d, form);
      dict.assign("Resources", result.res);
      node.finalRes.lookup("XObject").assign(name, write(d, marked ? result.s : artifactCopy(form, result.s), dict));
      edits.push({ ...op, text: `/${name} Do` });
    }
    // The shift is not along the text y axis (a vertical column has to move left or right, which Ts cannot do): add a
    // translating cm before and after the whole BT...ET.
    // A text object cannot contain q / Q / cm, so the CTM does not change inside it, and an inverse cm after ET restores it;
    // every glyph in the object must have the same shift.
    const wrapped = new Map();
    for (const { entries, bt } of node.operations) {
      const codes = entries.flatMap((e) => e.record?.codes || []),
        moved = codes.find((c) => c.shift);
      if (!moved) continue;
      const r = entries.find((e) => e.record?.points.length)?.record,
        m = r?.points[0];
      if (!m) throw new ShiftUnsupported("no text position");
      const [dx, dy] = moved.shift,
        ww = m[2] * m[2] + m[3] * m[3],
        k = ww > 1e-12 ? (dx * m[2] + dy * m[3]) / ww : NaN;
      if (Number.isFinite(k) && Math.hypot(dx - k * m[2], dy - k * m[3]) <= 0.01) continue;
      if (!bt?.close || !r.ctm) throw new ShiftUnsupported("shift is not along the text y axis");
      const prev = wrapped.get(bt);
      if (prev && (prev.shift[0] !== dx || prev.shift[1] !== dy)) throw new ShiftUnsupported("text object moved by two offsets");
      wrapped.set(bt, { shift: moved.shift, ctm: r.ctm });
    }
    const num = (v) => Number(v.toFixed(6)).toString();
    for (const o of node.operations)
      if (o.bt?.hasClip && o.bt.close && o.bt.ops[0] === o)
        rewriteClip(node, o.bt, edits, num);
    for (const [bt, { shift, ctm }] of wrapped) {
      const [dx, dy] = shift;
      for (const o of bt.ops)
        for (const c of o.entries.flatMap((e) => e.record?.codes || []))
          if (c.selected || (c.seen && (!c.shift || c.shift[0] !== dx || c.shift[1] !== dy)))
            throw new ShiftUnsupported("partly moved text object");
      // (dx, dy) in display space = local translation (tx, ty) x the linear part of the CTM
      const det = ctm[0] * ctm[3] - ctm[1] * ctm[2];
      if (!(Math.abs(det) > 1e-12)) throw new ShiftUnsupported("degenerate CTM");
      const tx = (dx * ctm[3] - dy * ctm[2]) / det,
        ty = (dy * ctm[0] - dx * ctm[1]) / det;
      edits.push({ ...bt.open, text: `1 0 0 1 ${num(tx)} ${num(ty)} cm\nBT` });
      edits.push({ ...bt.close, text: `ET\n1 0 0 1 ${num(-tx)} ${num(-ty)} cm` });
    }
    for (const { op, entries, prefix, bt } of node.operations) {
      if (bt && wrapped.has(bt)) continue;
      const codes = entries.flatMap((e) => e.record?.codes || []),
        moved = codes.find((c) => c.shift);
      if (moved) {
        // The whole text operator moves together: if the string contains glyphs to delete, or the drawn glyphs do not share one shift, it cannot be done
        const [dx, dy] = moved.shift;
        if (codes.some((c) => c.selected || (c.seen && (!c.shift || c.shift[0] !== dx || c.shift[1] !== dy))))
          throw new ShiftUnsupported("partly moved text operation");
        const r = entries.find((e) => e.record?.points.length)?.record,
          m = r?.points[0];
        if (!m) throw new ShiftUnsupported("no text position");
        // Probe font size 1, Tz 100, Ts 0: m = Tm x CTM, and one unit of Ts moves along (m[2], m[3])
        const ww = m[2] * m[2] + m[3] * m[3];
        if (!(ww > 1e-12)) throw new ShiftUnsupported("degenerate text matrix");
        const k = (dx * m[2] + dy * m[3]) / ww;
        if (!Number.isFinite(k) || Math.hypot(dx - k * m[2], dy - k * m[3]) > 0.01)
          throw new ShiftUnsupported("shift is not along the text y axis");
        const rise = r.rise || 0,
          num = (v) => Number(v.toFixed(6)).toString();
        edits.push({ ...op, text: `${num(rise + k)} Ts\n${node.s.slice(op.start, op.end)}\n${num(rise)} Ts` });
        continue;
      }
      if (!entries.some((e) => e.record?.codes.some((c) => c.selected)))
        continue;
      const out = [];
      for (const { part, record: r } of entries) {
        if (!r || !r.codes.some((c) => c.selected)) {
          out.push(node.s.slice(part.start, part.end));
          continue;
        }
        let retained = "";
        for (let i = 0; i < r.codes.length; i++) {
          const c = r.codes[i];
          if (!c.selected) {
            retained += c.value;
            continue;
          }
          if (retained) {
            out.push(hexString(retained));
            retained = "";
          }
          const before = r.points[i],
            after = r.points[i + 1],
            inv = pdf.Affine.inverse(before);
          const x =
            (after[4] - before[4]) * inv[0] + (after[5] - before[5]) * inv[2];
          const y =
            (after[4] - before[4]) * inv[1] + (after[5] - before[5]) * inv[3];
          const vertical =
            /V$/.test(r.font.lookup("Encoding").nameValue()) ||
            r.font.lookup("Encoding", "WMode").numberValue() === 1 ||
            Math.abs(y) > Math.abs(x);
          const amount =
            (-(vertical ? y : x) * 1000) / (r.size * (vertical ? 1 : r.scale));
          if (Number.isFinite(amount))
            out.push(Number(amount.toFixed(7)).toString());
          else {
            // Tc can advance even a zero-size font. Apply that displacement at
            // unit text size, then restore the state without resetting Tm/Tlm.
            const alias = "WrivyAdvance" + resourceIndex++;
            const fonts = copy(d, node.finalRes.lookup("Font"));
            fonts.assign(alias, r.font);
            node.finalRes.assign("Font", fonts);
            const unit = -(vertical ? y : x) * 1000;
            out.push(
              `] TJ q /${alias} 1 Tf 100 Tz [${Number(unit.toFixed(7))}] TJ Q [`,
            );
          }
        }
        if (retained) out.push(hexString(retained));
      }
      edits.push({ ...op, text: prefix + "[" + out.join(" ") + "] TJ" });
    }
    return {
      s: replace(node.s, edits),
      res: node.finalRes,
      changed: edits.length > 0,
    };
  }
  const result = finish(root);
  if (result.changed) {
    try {
      obj.assign("Contents", write(d, result.s, d.newDictionary()));
      obj.assign("Resources", result.res);
      const remaining = collectGlyphs(page),
        expected = [],
        offsets = [];
      original.drawn.forEach((g, i) => {
        if (!traced.drawn[i].sourceTags?.some((s) => s?.selected)) {
          expected.push(g);
          offsets.push(shifts?.get(i) || null);
        }
        for (const glyph of inserted.get(i) || []) {
          expected.push({ replacement: glyph });
          offsets.push(null);
        }
      });
      if (remaining.drawn.length !== expected.length)
        throw new Error("Source edit glyph count mismatch");
      for (let i = 0; i < expected.length; i++) {
        const a = expected[i],
          b = remaining.drawn[i];
        if (a.replacement) {
          if (!b.clip || b.c !== a.replacement.c)
            throw new Error("The clipped text could not be written back unchanged");
          continue;
        }
        if (
          a.gid !== b.gid ||
          a.c !== b.c ||
          original.fonts.get(a.fontId).getName() !==
            remaining.fonts.get(b.fontId).getName() ||
          a.matrix.some((v, j) => Math.abs(v + (j >= 4 && offsets[i] ? offsets[i][j - 4] : 0) - b.matrix[j]) > 0.015)
        )
          throw new Error(`Source edit changed an unselected glyph at ${i}`);
      }
    } catch (error) {
      obj.assign("Contents", originalContents);
      if (directResources.isAbsent()) obj.removeEntry("Resources");
      else obj.assign("Resources", directResources);
      if (shifts?.size && !(error instanceof ShiftUnsupported)) throw new ShiftUnsupported(error.message);
      throw error;
    }
  }
}

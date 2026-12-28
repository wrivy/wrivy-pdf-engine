// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Edit structure stores geometry and formatting ONLY, never a second copy of
// document text. Native glyphs remain the sole text source. PDF-space positions
// let the structure survive crop/rotation and page grafting.
import * as pdf from "./pdf/index.mjs";
export const point = (m, p) => [
  m[0] * p[0] + m[2] * p[1] + m[4],
  m[1] * p[0] + m[3] * p[1] + m[5],
];
const validPoint = (p) =>
  Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const validLayout = (l) =>
  l &&
  typeof l.id === "string" &&
  validPoint(l.anchor) &&
  validPoint(l.axis) &&
  Math.hypot(l.axis[0] - l.anchor[0], l.axis[1] - l.anchor[1]) > 1e-8 &&
  Number.isFinite(l.width) &&
  l.width > 0 &&
  Number.isFinite(l.lineHeight) &&
  l.lineHeight > 0 &&
  Number.isFinite(l.baseline) &&
  ["left", "right", "center", "justify"].includes(l.align) &&
  Array.isArray(l.glyphs) &&
  l.glyphs.every(
    (g) =>
      g &&
      validPoint(g.origin) &&
      g.style &&
      Number.isFinite(g.style.size) &&
      g.style.size > 0 &&
      Number.isInteger(g.breaks) &&
      g.breaks >= 0 &&
      g.breaks <= 10000,
  );
export function layouts(page) {
  const obj = page.getObject().lookup("WrivyEditLayouts");
  if (!obj.hasStream()) return [];
  let b;
  try {
    b = obj.decodedBytes();
    const list = JSON.parse(b.stringValue());
    return Array.isArray(list) ? list.filter(validLayout) : [];
  } catch {
    return [];
  }
}
function store(page, list) {
  const obj = page.getObject();
  if (!list.length) obj.removeEntry("WrivyEditLayouts");
  else obj.assign("WrivyEditLayouts", page._doc.addStream(JSON.stringify(list), {}));
}
export function rememberLayout(page, edit, glyphs, id) {
  if (!glyphs.length) return;
  const inv = pdf.Affine.inverse(page.getTransform()),
    a = (edit.angle * Math.PI) / 180;
  const record = {
    id,
    anchor: point(inv, [edit.x, edit.y]),
    axis: point(inv, [edit.x + Math.cos(a), edit.y + Math.sin(a)]),
    width: edit.width,
    frameHeight: edit.frameHeight,
    segments: edit.segments,
    flowing: !!edit.flowing,
    baseline:
      (glyphs[0].origin[1] - edit.y) * Math.cos(a) -
      (glyphs[0].origin[0] - edit.x) * Math.sin(a) -
      (glyphs[0].breaks || 0) * edit.lineHeight,
    lineHeight: edit.lineHeight,
    align: edit.align,
    glyphs: glyphs.map((g) => ({ ...g, origin: point(inv, g.origin) })),
  };
  store(page, [...layouts(page), record]);
}
export function forgetLayouts(page, paragraphs) {
  const ids = new Set(paragraphs.map((p) => p._layoutId).filter(Boolean));
  if (!ids.size) return;
  store(
    page,
    layouts(page).filter((l) => !ids.has(l.id)),
  );
  // Underlines authored by this editor are independent vector Forms. Replace
  // only this page's resource references, never mutate shared source Forms.
  const d = page._doc,
    obj = page.getObject(),
    old = obj.inherited("Resources"),
    xs = old.lookup("XObject"),
    res = d.newDictionary(),
    next = d.newDictionary();
  old.eachEntry((v, k) => res.assign(k, v));
  xs.eachEntry((v, k) => {
    if (ids.has(v.lookup("WrivyUnderlineId").stringValue()))
      next.assign(
        k,
        d.addStream("", {
          Type: "XObject",
          Subtype: "Form",
          BBox: [0, 0, 1, 1],
        }),
      );
    else next.assign(k, v);
  });
  res.assign("XObject", next);
  obj.assign("Resources", res);
}
export function restoreLayouts(page, lines) {
  const all = lines.flatMap((l) => l.chars),
    used = new Set(),
    result = [];
  const tr = page.getTransform();
  const index = new Map();
  const key = (p) => `${Math.round(p[0] * 10)},${Math.round(p[1] * 10)}`;
  for (const ch of all) {
    const k = key(ch.origin);
    if (!index.has(k)) index.set(k, []);
    index.get(k).push(ch);
  }
  for (const layout of layouts(page).reverse()) {
    if (!layout.glyphs?.length || !layout.anchor || !layout.axis) continue;
    const matched = [];
    for (const item of layout.glyphs) {
      const o = point(tr, item.origin);
      const candidates =
        index.get(key(o)) ||
        all.filter(
          (c) => Math.hypot(c.origin[0] - o[0], c.origin[1] - o[1]) < 0.08,
        );
      const eligible = candidates.filter(
        (c) =>
          !used.has(c) &&
          !matched.some((m) => m.ch === c) &&
          !!c.c.trim() !== !!item.space,
      );
      // At an intersection, coordinates alone are not an identity. Prefer
      // the recorded font/glyph geometry, including coincident text origins.
      const fontName = (n) => (n || "").replace(/^[A-Z]{6}\+/, "");
      const score = (c) =>
        (item.font && fontName(item.font) === fontName(c.style.font) ? 8 : 0) +
        (item.gid !== undefined && item.gid === c._glyph?.gid ? 16 : 0) +
        (Math.abs(c.style.size - item.style.size) < 0.05 ? 4 : 0);
      eligible.sort((a, b) => score(b) - score(a));
      const ch = eligible[0];
      if (ch) matched.push({ ch, item });
    }
    if (!matched.length) continue;
    const anchor = point(tr, layout.anchor),
      axis = point(tr, layout.axis),
      angle = Math.atan2(axis[1] - anchor[1], axis[0] - anchor[0]),
      scale = Math.hypot(axis[0] - anchor[0], axis[1] - anchor[1]);
    const u = [Math.cos(angle), Math.sin(angle)],
      v = [-u[1], u[0]],
      runs = [],
      chars = [];
    let rect = [Infinity, Infinity, -Infinity, -Infinity],
      height = 0;
    const baselines = new Set();
    const add = (text, style, group) => {
      const last = runs.at(-1);
      if (
        last &&
        last.group === group &&
        JSON.stringify(last.style) === JSON.stringify(style)
      )
        last.text += text;
      else runs.push({ text, style: { ...style }, group });
    };
    for (const { ch, item } of matched) {
      used.add(ch);
      const style = {
        ...ch.style,
        ...item.style,
        size: item.style.size * scale,
      };
      ch.style = style;
      ch._owner = item.owner;
      chars.push(ch);
      if (item.breaks)
        add(
          "\n".repeat(item.breaks),
          style,
          item.group !== runs.at(-1)?.group ? -1 : item.group,
        );
      if (
        Number.isInteger(item.spaces) &&
        item.spaces > 0 &&
        item.spaces < 10000
      )
        add(" ".repeat(item.spaces), runs.at(-1)?.style || style, item.group);
      add(ch.c, style, item.group);
      for (let i = 0; i < 8; i += 2) {
        rect[0] = Math.min(rect[0], ch.quad[i]);
        rect[1] = Math.min(rect[1], ch.quad[i + 1]);
        rect[2] = Math.max(rect[2], ch.quad[i]);
        rect[3] = Math.max(rect[3], ch.quad[i + 1]);
        height = Math.max(
          height,
          (ch.quad[i] - anchor[0]) * v[0] + (ch.quad[i + 1] - anchor[1]) * v[1],
        );
      }
      baselines.add(
        Math.round((ch.origin[0] * v[0] + ch.origin[1] * v[1]) * 10),
      );
    }
    result.push({
      _layoutId: layout.id,
      text: runs.map((r) => r.text).join(""),
      runs,
      rect,
      x: anchor[0],
      y: anchor[1],
      width: layout.width * scale,
      frameHeight:
        Number.isFinite(layout.frameHeight) && layout.frameHeight > 0
          ? layout.frameHeight * scale
          : undefined,
      flowing: !!layout.flowing,
      segments: validSegments(layout.segments)
        ? layout.segments.map((s) => ({
            ...s,
            x: s.x * scale,
            y: s.y * scale,
            width: s.width * scale,
            height: s.height * scale,
            lineHeight: s.lineHeight * scale,
            flowLeading:
              s.flowLeading === undefined ? undefined : s.flowLeading * scale,
            baseline: s.baseline * scale,
          }))
        : undefined,
      height,
      angle: (angle * 180) / Math.PI,
      lineHeight: layout.lineHeight * scale,
      baseline: layout.baseline * scale,
      align: layout.align,
      lineCount: baselines.size,
      _chars: chars,
    });
  }
  return {
    paragraphs: result,
    lines: lines
      .map((l) => ({ ...l, chars: l.chars.filter((c) => !used.has(c)) }))
      .filter((l) => l.chars.some((c) => c.c.trim())),
  };
}

function validSegments(list) {
  return (
    Array.isArray(list) &&
    new Set(list.map((s) => s?.id)).size === list.length &&
    list.length > 0 &&
    list.every(
      (s) =>
        s &&
        Number.isInteger(s.id) &&
        s.id >= 0 &&
        ["x", "y", "width", "height", "angle", "baseline", "lineHeight"].every(
          (k) => Number.isFinite(s[k]),
        ) &&
        s.width > 0 &&
        s.lineHeight > 0 &&
        ["left", "center", "right", "justify"].includes(s.align),
    )
  );
}
/** Grouping without rewriting page contents: drawing order, clipping and the
 * original font resources are untouched. Only geometry ownership is changed. */
export function combineLayouts(page, paragraphs, edit, glyphs) {
  const ids = new Set(paragraphs.map((p) => p._layoutId).filter(Boolean)),
    id = crypto.randomUUID();
  store(
    page,
    layouts(page).filter((l) => !ids.has(l.id)),
  );
  const d = page._doc,
    obj = page.getObject(),
    old = obj.inherited("Resources"),
    res = d.newDictionary(),
    next = d.newDictionary();
  let changed = false;
  old.eachEntry((v, k) => res.assign(k, v));
  old.lookup("XObject").eachEntry((v, k) => {
    if (ids.has(v.lookup("WrivyUnderlineId").stringValue())) {
      const dict = d.newDictionary();
      v.eachEntry((value, key) => {
        if (!["Length", "Filter", "DecodeParms"].includes(key))
          dict.assign(key, value);
      });
      dict.assign("WrivyUnderlineId", d.newString(id));
      const b = v.decodedBytes();
      next.assign(k, d.addStream(b, dict));
      changed = true;
    } else next.assign(k, v);
  });
  if (changed) {
    res.assign("XObject", next);
    obj.assign("Resources", res);
  }
  rememberLayout(page, edit, glyphs, id);
}

/** Actual redaction must also remove identities of erased glyphs. Keeping GIDs
 * of deleted text in edit metadata would retain recoverable information. */
export function pruneRedactedLayouts(page, native) {
  const list = layouts(page);
  if (!list.length) return;
  const remaining = [],
    st = page.extractText({ literalLigatures: true });
  st.visit({
    character({ value: c, anchor: origin, face: font }) {
      remaining.push({
        origin,
        font: font.getName().replace(/^[A-Z]{6}\+/, ""),
        gid: native.find(c, origin, font)?.gid,
      });
    },
  });
  const transform = page.getTransform(),
    used = new Set();
  const kept = [];
  for (const layout of list.reverse()) {
    const glyphs = layout.glyphs.filter((g) => {
      const o = point(transform, g.origin),
        f = g.font?.replace(/^[A-Z]{6}\+/, "");
      const match = remaining.find(
        (ch) =>
          !used.has(ch) &&
          Math.hypot(ch.origin[0] - o[0], ch.origin[1] - o[1]) < 0.08 &&
          (!f || f === ch.font) &&
          (g.gid === undefined || g.gid === ch.gid),
      );
      if (!match) return false;
      used.add(match);
      return true;
    });
    if (glyphs.length) kept.push({ ...layout, glyphs });
  }
  store(page, kept.reverse());
}

/** Keep authored frame geometry aligned with an external object transform.
 * Mixed-owner or mirrored frames are re-inferred from their native glyphs rather
 * than allowing stale coordinates to adopt a different overlapping paragraph. */
export function transformOwnedLayouts(page, owners, matrix = null) {
  if (!owners.size) return;
  const list = [];
  for (const record of layouts(page)) {
    if (!record.glyphs.some((g) => owners.has(g.owner))) {
      list.push(record);
      continue;
    }
    if (
      !matrix ||
      !record.glyphs.every((g) => owners.has(g.owner)) ||
      matrix[0] * matrix[3] - matrix[1] * matrix[2] <= 0
    )
      continue;
    const oldAxis = Math.hypot(
      record.axis[0] - record.anchor[0],
      record.axis[1] - record.anchor[1],
    );
    const anchor = point(matrix, record.anchor),
      axis = point(matrix, record.axis),
      sx = Math.hypot(axis[0] - anchor[0], axis[1] - anchor[1]) / oldAxis;
    const sy = Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]) / sx,
      ratio = sy / sx;
    list.push({
      ...record,
      anchor,
      axis,
      frameHeight:
        record.frameHeight === undefined
          ? undefined
          : record.frameHeight * ratio,
      lineHeight: record.lineHeight * ratio,
      baseline: record.baseline * ratio,
      segments: record.segments?.map((s) => ({
        ...s,
        y: s.y * ratio,
        height: s.height * ratio,
        lineHeight: s.lineHeight * ratio,
        baseline: s.baseline * ratio,
      })),
      glyphs: record.glyphs.map((g) => ({
        ...g,
        origin: point(matrix, g.origin),
        style: {
          ...g.style,
          size: g.style.size * ratio,
          horizontalScale: (g.style.horizontalScale || 1) / ratio,
        },
      })),
    });
  }
  store(page, list);
}

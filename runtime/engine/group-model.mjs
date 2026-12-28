// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import { flowTopology } from "./flow-topology.mjs";
import { flowAnchoredGlyphs } from "./anchored-flow.mjs";
import { flowGlyphs } from "./glyph-model.mjs";
const rad = (a) => (a * Math.PI) / 180;
function turn(t, angle) {
  const c = Math.cos(rad(angle)),
    s = Math.sin(rad(angle));
  return [
    c * t[0] - s * t[1],
    s * t[0] + c * t[1],
    c * t[2] - s * t[3],
    s * t[2] + c * t[3],
  ];
}
export function toFrame(g, frame, inverse = false) {
  const c = Math.cos(rad(frame.angle)),
    s = Math.sin(rad(frame.angle));
  const x = g.x ?? 0,
    y = g.y ?? 0;
  return {
    ...g,
    x: inverse
      ? c * (x - frame.x) + s * (y - frame.y)
      : frame.x + c * x - s * y,
    y: inverse
      ? -s * (x - frame.x) + c * (y - frame.y)
      : frame.y + s * x + c * y,
    transform: turn(
      g.transform || [1, 0, 0, 1],
      inverse ? -frame.angle : frame.angle,
    ),
  };
}
/** A group is a coordinate container. It does not concatenate layout boxes. */
export function combineParagraphs(parts) {
  const x = Math.min(...parts.map((p) => p.rect[0])),
    y = Math.min(...parts.map((p) => p.rect[1])),
    right = Math.max(...parts.map((p) => p.rect[2])),
    bottom = Math.max(...parts.map((p) => p.rect[3]));
  const segments = [],
    glyphs = [],
    runs = [];
  for (const [i, p] of parts.entries()) {
    if (i) {
      const style = p.runs[0].style;
      glyphs.push({
        c: "\n",
        style,
        group: -1,
        hardBreak: true,
        x: 0,
        y: p.y - y,
        width: 0,
      });
      runs.push({ text: "\n", style, group: -1 });
    }
    const frame = { x: p.x - x, y: p.y - y, angle: p.angle };
    const children = p.segments?.length
      ? p.segments
      : [
          {
            id: 0,
            x: 0,
            y: 0,
            angle: 0,
            width: p.width,
            height: p.height,
            lineHeight: p.lineHeight,
            baseline: p.baseline,
            align: p.align,
            flowing: !!p.flowing,
          },
        ];
    const ids = new Map();
    for (const child of children) {
      const id = segments.length,
        origin = toFrame(child, frame);
      ids.set(child.id, id);
      segments.push({
        ...child,
        id,
        x: origin.x,
        y: origin.y,
        angle: child.angle + frame.angle,
        flow: child.flow === undefined ? undefined : ids.get(child.flow),
      });
    }
    const group = (id) =>
      id === -1 ? -1 : (ids.get(id ?? 0) ?? segments.length - 1);
    for (const g of p.glyphs)
      glyphs.push({ ...toFrame(g, frame), group: group(g.group) });
    for (const r of p.runs) runs.push({ ...r, group: group(r.group) });
  }
  return {
    id: -1,
    text: runs.map((r) => r.text).join(""),
    runs,
    glyphs,
    segments,
    x,
    y,
    width: right - x,
    height: bottom - y,
    rect: [x, y, right, bottom],
    angle: 0,
    baseline: glyphs.find((g) => !g.hardBreak)?.y || parts[0].baseline,
    lineHeight: parts[0].lineHeight,
    align: parts[0].align,
    lineCount: parts.reduce((n, p) => n + p.lineCount, 0),
  };
}
/** Runs carry leaf identity through the browser. Untagged API input is mapped
 * using the unchanged prefix/suffix; a replacement belongs to the edited leaf. */
export function assignGroups(source, chars) {
  for (const g of chars)
    if (g.group === -1 && !g.hardBreak) g.group = undefined;
  let first = 0;
  while (
    first < source.length &&
    first < chars.length &&
    source[first].c === chars[first].c
  ) {
    if (chars[first].group === undefined)
      chars[first].group = source[first].group;
    first++;
  }
  let a = source.length - 1,
    b = chars.length - 1;
  while (a >= first && b >= first && source[a].c === chars[b].c) {
    if (chars[b].group === undefined) chars[b].group = source[a].group;
    a--;
    b--;
  }
  let group = source[first]?.group;
  if (group === undefined || group === -1) group = source[first - 1]?.group;
  if (group === undefined || group === -1)
    group = source.find((g) => g.group >= 0)?.group ?? 0;
  for (let i = first; i <= b; i++)
    if (chars[i].group === undefined) chars[i].group = group;
}
export function flowGroup(source, chars, p) {
  assignGroups(source, chars);
  const planned = new Map(),
    leaves = [];
  for (const node of flowTopology(p.segments, source, chars)) {
    const segment = node.frame;
    const old = source
      .filter((g) => node.members.includes(g.group))
      .map((g) => toFrame(g, segment, true));
    const selected = chars.filter((g) => node.members.includes(g.group)),
      local = selected.map((g) =>
        g.groupTransform ? toFrame(g, segment, true) : g,
      );
    const params = {
      ...segment,
      lineHeight: p.groupLineHeight ?? segment.lineHeight,
      align: p.groupAlign ?? segment.align,
      // Legacy/manual groups may have flowing=false even for left-aligned
      // soft-wrapped text. A real deletion is a request to close the gap,
      // not to pin each surviving glyph to its former physical row.
      continuous: segment.continuous || local.length < old.length,
      reflowFrom: node.joinBefore.length
        ? old.findIndex((g) => node.joinBefore.includes(g.group))
        : undefined,
    };
    const layout =
      p.groupResized ||
      p.groupLineHeight !== undefined ||
      p.groupAlign !== undefined
        ? flowGlyphs([], local, params)
        : flowAnchoredGlyphs(old, local, params);
    const extent = (gs) => {
      const ink = gs.filter((g) => !g.hardBreak);
      return {
        left: Math.min(0, ...ink.map((g) => g.x)),
        right: Math.max(segment.width, ...ink.map((g) => g.x + g.width)),
        top: Math.min(...ink.map((g) => g.y - g.style.size * 0.85), 0),
        bottom: Math.max(
          ...ink.map((g) => g.y + g.style.size * 0.3),
          segment.height,
        ),
      };
    };
    const before = extent(old),
      after = extent(layout),
      a = rad(segment.angle),
      c = Math.cos(a),
      s = Math.sin(a);
    const beforeBaseline = Math.max(
      ...old.filter((g) => !g.hardBreak).map((g) => g.y),
      segment.baseline,
    );
    const afterBaseline = Math.max(
      ...layout.filter((g) => !g.hardBreak).map((g) => g.y),
      segment.baseline,
    );
    leaves.push({
      node,
      flowing: params.continuous || p.groupAlign !== undefined,
      delta: afterBaseline - beforeBaseline,
      segment,
      selected,
      layout,
      before,
      after,
      c,
      s,
      left: c * segment.x + s * segment.y + before.left,
      right: c * segment.x + s * segment.y + before.right,
      top: -s * segment.x + c * segment.y + before.top,
      bottom: -s * segment.x + c * segment.y + before.bottom,
      growth: Math.max(0, after.bottom - before.bottom),
      shift: 0,
    });
  }
  // Overflow may extend a child into the next selected child. Resolve only new
  // collisions in the same text direction/column; preserve intentional overlaps.
  const ordered = [...leaves].sort((a, b) => a.top - b.top);
  for (let i = 0; i < ordered.length; i++) {
    const cur = ordered[i];
    const preceding = leaves.find((l) => l.node.id === cur.node.after);
    if (preceding) cur.shift = preceding.shift + preceding.delta;
    for (const prev of ordered.slice(0, i)) {
      if (
        preceding ||
        Math.abs(prev.segment.angle - cur.segment.angle) > 0.001 ||
        prev.shift + prev.growth < 0.001
      )
        continue;
      const overlap =
          Math.min(prev.right, cur.right) - Math.max(prev.left, cur.left),
        gap = cur.top - prev.bottom;
      if (
        gap < -0.25 ||
        overlap < Math.min(prev.right - prev.left, cur.right - cur.left) * 0.35
      )
        continue;
      cur.shift = Math.max(
        cur.shift,
        prev.bottom +
          prev.shift +
          prev.growth +
          Math.min(Math.max(0, gap), cur.segment.lineHeight * 0.3) -
          cur.top,
      );
    }
    cur.frame = {
      ...cur.segment,
      x: cur.segment.x - cur.s * cur.shift,
      y: cur.segment.y + cur.c * cur.shift,
      height: cur.segment.height + cur.growth,
    };
    cur.layout.forEach((g, i) =>
      planned.set(cur.selected[i], toFrame(g, cur.frame)),
    );
  }
  const breaks = source.filter((g) => g.group === -1 && g.hardBreak);
  let bi = 0;
  const result = chars.map((g, i) => {
    if (planned.has(g)) return planned.get(g);
    const anchor = g.group === -1 && g.hardBreak ? breaks[bi++] : source[i];
    const next = chars.slice(i + 1).find((c) => planned.has(c) && !c.hardBreak),
      now = next && planned.get(next),
      old = next && source.find((o) => o.group === next.group && !o.hardBreak);
    return {
      ...g,
      x: (anchor?.x || 0) + (now && old ? now.x - old.x : 0),
      y: (anchor?.y || 0) + (now && old ? now.y - old.y : 0),
      width: 0,
    };
  });
  result.segments = p.segments.map((segment) => {
    const l = leaves.find((l) => l.node.members.includes(segment.id));
    return {
      ...segment,
      flowing: !!(segment.flowing || l.flowing),
      flow: l.node.members.length > 1 ? l.node.id : segment.flow,
      flowLeading:
        l.node.members.length > 1 ? l.frame.lineHeight : segment.flowLeading,
      x: segment.x - l.s * l.shift,
      y: segment.y + l.c * l.shift,
      height: segment.height + (l.node.members.length === 1 ? l.delta : 0),
    };
  });
  return result;
}
export function unchangedGroup(original, payload, plan) {
  if (
    !original?.segments?.length ||
    payload.groupAlign !== undefined ||
    payload.groupLineHeight !== undefined
  )
    return false;
  if (
    ["x", "y", "angle", "width"].some(
      (k) => Math.abs(original[k] - payload[k]) > 0.0001,
    ) ||
    plan.length !== original.glyphs.length
  )
    return false;
  return plan.every((g, i) => {
    const o = original.glyphs[i];
    return (
      g.c === o.c &&
      g.group === o.group &&
      Math.abs(g.x - o.x) < 0.0001 &&
      Math.abs(g.y - o.y) < 0.0001 &&
      [
        "font",
        "fontId",
        "size",
        "color",
        "bold",
        "italic",
        "tracking",
        "horizontalScale",
      ].every((k) => (g.style[k] ?? null) === (o.style[k] ?? null)) &&
      !!g.style.underline === !!o.style.underline
    );
  });
}
export function originalRecords(group) {
  const records = [];
  let breaks = 0,
    spaces = 0;
  for (const g of group.glyphs) {
    if (g.hardBreak) {
      breaks++;
      continue;
    }
    if ((g.synthetic || g.gid === undefined) && !g.c.trim()) {
      spaces++;
      continue;
    }
    const origin = toFrame(g, group);
    records.push({
      owner: g.owner,
      font: g.style.font,
      gid: g.gid,
      origin: [origin.x, origin.y],
      style: {
        size: g.style.size,
        bold: !!g.style.bold,
        italic: !!g.style.italic,
        underline: !!g.style.underline,
      },
      group: g.group,
      breaks,
      spaces,
      space: !g.c.trim(),
    });
    breaks = 0;
    spaces = 0;
  }
  return records;
}

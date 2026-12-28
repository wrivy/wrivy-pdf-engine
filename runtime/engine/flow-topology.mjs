// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)];
};
/** Infer text-flow neighbours, separately from geometry grouping. Same column,
 * direction, type size and regular baseline distance are required. Paragraph
 * boundaries remain boundaries, but their vertical position follows the flow. */
export function flowTopology(segments, source, chars = source) {
  const data = segments.map((segment) => {
    const a = (segment.angle * Math.PI) / 180,
      c = Math.cos(a),
      s = Math.sin(a),
      glyphs = source.filter((g) => g.group === segment.id && !g.hardBreak),
      ys = glyphs.map((g) => -s * g.x + c * g.y);
    const rows = [...new Set(ys.map((y) => Math.round(y * 10) / 10))].sort(
      (a, b) => a - b,
    );
    return {
      segment,
      c,
      s,
      glyphs,
      first: Math.min(...ys),
      last: Math.max(...ys),
      left: c * segment.x + s * segment.y,
      right: c * segment.x + s * segment.y + segment.width,
      size: median(glyphs.map((g) => g.style.size)) || segment.lineHeight * 0.8,
      rows: rows.length,
      text: glyphs.map((g) => g.c).join(""),
    };
  });
  const ordered = [...data].sort((a, b) => a.first - b.first),
    previous = new Map(),
    soft = new Map(),
    savedFlows = new Map();
  for (const d of ordered)
    if (Number.isInteger(d.segment.flow)) {
      if (savedFlows.has(d.segment.flow))
        soft.set(d.segment.id, savedFlows.get(d.segment.flow));
      else savedFlows.set(d.segment.flow, d.segment.id);
    }
  for (let i = 0; i < ordered.length; i++) {
    const next = ordered[i];
    if (!next.glyphs.length) continue;
    for (let j = i - 1; j >= 0; j--) {
      const prev = ordered[j],
        leading = Math.max(prev.segment.lineHeight, next.segment.lineHeight),
        gap = next.first - prev.last;
      if (
        Math.abs(prev.segment.angle - next.segment.angle) > 0.01 ||
        Math.abs(prev.size - next.size) > next.size * 0.17 ||
        Math.abs(prev.left - next.left) > next.size * 2.2 ||
        gap < next.size * 0.7 ||
        gap > Math.max(leading * 1.4, next.size * 2.15)
      )
        continue;
      previous.set(next.segment.id, prev.segment.id);
      const forced =
        next.segment.flow !== undefined &&
        next.segment.flow === prev.segment.flow;
      const continuation =
        prev.rows === 1 &&
        next.rows === 1 &&
        !/[.!?\u3002\uFF01\uFF1F\uFF1A:]\s*$/.test(prev.text) &&
        next.left - prev.left < next.size * 0.65 &&
        prev.segment.width >= next.segment.width * 0.8;
      if (!soft.has(next.segment.id) && (forced || continuation))
        soft.set(next.segment.id, prev.segment.id);
      break;
    }
  }
  // A merge inserts logical separators, but each run keeps its leaf identity.
  // If the user deletes such a separator, separate layout bins must be joined
  // as well. Removing a newline without changing this topology leaves the
  // following paragraph visually stuck at its old origin.
  const separated = new Set(),
    joined = new Set();
  let pending = false;
  for (const g of chars) {
    if (g.group === -1 && g.hardBreak) pending = true;
    else if (!g.hardBreak && g.group >= 0) {
      if (pending) separated.add(g.group);
      pending = false;
    }
  }
  let before;
  pending = false;
  for (const g of source) {
    if (g.group === -1 && g.hardBreak) {
      pending = true;
      continue;
    }
    if (g.hardBreak || g.group < 0) continue;
    if (pending && before !== undefined && !separated.has(g.group)) {
      const a = data.find((d) => d.segment.id === before),
        b = data.find((d) => d.segment.id === g.group);
      // Keep separately oriented / unrelated columns independent. Same-column
      // joins preserve mixed fonts and sizes; they are not limited to prose
      // heuristics such as punctuation, line fill ratio or equal font size.
      if (
        a &&
        b &&
        Math.abs(a.segment.angle - b.segment.angle) < 0.01 &&
        Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0
      ) {
        // Orient the union by existing flow roots to avoid cycles in a
        // partially collapsed group, whose glyph rows may now interleave.
        const rootOf = (id) => (soft.has(id) ? rootOf(soft.get(id)) : id);
        const from = rootOf(g.group),
          to = rootOf(before);
        if (from !== to) {
          soft.set(from, to);
          joined.add(g.group);
        }
      }
    }
    before = g.group;
    pending = false;
  }
  const root = (id) => (soft.has(id) ? root(soft.get(id)) : id),
    nodes = [],
    byRoot = new Map();
  for (const d of ordered) {
    const id = root(d.segment.id);
    let n = byRoot.get(id);
    if (!n) {
      n = { id, members: [], ...d };
      byRoot.set(id, n);
      nodes.push(n);
    }
    n.members.push(d.segment.id);
  }
  for (const node of nodes) {
    const members = data.filter((d) => node.members.includes(d.segment.id));
    node.first = Math.min(...members.map((d) => d.first));
    node.last = Math.max(...members.map((d) => d.last));
    node.left = Math.min(...members.map((d) => d.left));
    node.right = Math.max(...members.map((d) => d.right));
    const prev = previous.get(node.id);
    node.after =
      prev !== undefined && root(prev) !== node.id ? root(prev) : undefined;
  }
  const chainRoot = (n) =>
    n.after !== undefined ? chainRoot(byRoot.get(n.after)) : n.id;
  for (const node of nodes) {
    const chain = nodes.filter((n) => chainRoot(n) === chainRoot(node));
    const l =
      chain.length > 1 ? Math.min(...chain.map((n) => n.left)) : node.left;
    const r =
      chain.length > 1
        ? median(
            chain
              .map((n) => n.right)
              .filter(
                (x) =>
                  x - l >= Math.max(...chain.map((n) => n.right - l)) * 0.8,
              ),
          )
        : node.right;
    const allOwn = data.filter((d) => node.members.includes(d.segment.id)),
      own = allOwn.some((d) => d.glyphs.length)
        ? allOwn.filter((d) => d.glyphs.length)
        : allOwn;
    const top = Math.min(
      ...own.map((d) => -node.s * d.segment.x + node.c * d.segment.y),
    );
    const bottom = Math.max(
      ...own.map(
        (d) => -node.s * d.segment.x + node.c * d.segment.y + d.segment.height,
      ),
    );
    const remembered = own.find(
      (d) =>
        Number.isFinite(d.segment.flowLeading) && d.segment.flowLeading > 0,
    )?.segment.flowLeading;
    const leading =
      remembered ??
      (own.length > 1
        ? own.some((d) => d.rows > 1)
          ? median(own.map((d) => d.segment.lineHeight))
          : median(own.slice(1).map((d, i) => d.first - own[i].first))
        : node.segment.lineHeight);
    node.joinBefore = node.members.filter((id) => joined.has(id));
    node.frame = {
      ...node.segment,
      id: node.id,
      x: node.c * l - node.s * top,
      y: node.s * l + node.c * top,
      width: Math.max(node.size, r - l),
      height: bottom - top,
      baseline: node.first - top,
      lineHeight: leading,
      flowing: node.members.length > 1 || !!node.segment.flowing,
      continuous: node.members.length > 1 || !!node.segment.flowing,
      continuationIndent:
        chain.length > 1 || node.members.length > 1 ? 0 : undefined,
    };
  }
  return nodes;
}

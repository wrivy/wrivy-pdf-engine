// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import { flowGlyphs, updatePaint } from "./glyph-model.mjs";

// Match actual characters, not browser rectangles. Preserve untouched islands
// after multiple keystrokes; comparing only a prefix loses all PDF TJ spacing.
function correspondence(old, chars) {
  const map = Array(chars.length).fill(-1);
  let a = 0,
    b = old.length - 1,
    c = chars.length - 1;
  while (a < old.length && a < chars.length && old[a].c === chars[a].c) {
    map[a] = a;
    a++;
  }
  while (b >= a && c >= a && old[b].c === chars[c].c) {
    map[c] = b;
    b--;
    c--;
  }
  const n = b - a + 1,
    m = c - a + 1;
  if (n > 0 && m > 0 && n * m <= 2000000) {
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        dp[i][j] =
          old[a + i].c === chars[a + j].c
            ? dp[i + 1][j + 1] + 1
            : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0,
      j = 0;
    while (i < n && j < m) {
      if (old[a + i].c === chars[a + j].c) {
        map[a + j] = a + i;
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
      else j++;
    }
  }
  // Replacement slots retain their spacing adjustments, but NOT the old GID.
  const slots = map.slice(),
    anchors = [];
  let oi = -1,
    ni = -1;
  for (let j = 0; j <= map.length; j++)
    if (j === map.length || map[j] >= 0) {
      const end = j === map.length ? old.length : map[j];
      for (let k = 1; k < j - ni; k++)
        anchors[ni + k] = Math.min(oi + 1, old.length - 1);
      if (end - oi - 1 === j - ni - 1)
        for (let k = 1; k < j - ni; k++) slots[ni + k] = oi + k;
      oi = end;
      ni = j;
    }
  return { map, slots, anchors };
}
const metricsEqual = (a, b) =>
  (a.unicode || a.c) === (b.unicode || b.c) &&
  a.gid < 0 === b.gid < 0 &&
  [
    "font",
    "fontId",
    "size",
    "bold",
    "italic",
    "tracking",
    "horizontalScale",
  ].every((k) => (a.style[k] ?? null) === (b.style[k] ?? null));

/** Incremental PDF layout. Original physical rows and measured inter-glyph
 * advances are anchors. Flowing edits can both overflow and backfill; unchanged
 * rows before the affected boundary retain their exact PDF spacing. */
export function flowAnchoredGlyphs(old, chars, p) {
  if (!old.length) return flowGlyphs([], chars, p);
  if (
    p.reflowFrom === undefined &&
    old.length === chars.length &&
    old.every((o, i) => o.c === chars[i].c && metricsEqual(o, chars[i]))
  )
    return flowGlyphs(old, chars, p);
  const { map, slots, anchors } = correspondence(old, chars),
    rows = [],
    rowOf = [];
  for (let i = 0; i < old.length; i++) {
    const g = old[i];
    let row = rows.at(-1);
    if (
      !row ||
      Math.abs(g.y - row.y) >
        Math.max(2, Math.min(row.size, g.style.size) * 0.65)
    ) {
      row = { y: g.y, x: g.x, size: g.style.size, indices: [] };
      rows.push(row);
    }
    row.indices.push(i);
    rowOf[i] = rows.length - 1;
  }
  const bins = rows.map(() => []);
  let nextSlot = old.length - 1;
  const following = [];
  for (let i = chars.length - 1; i >= 0; i--) {
    if (slots[i] >= 0) nextSlot = slots[i];
    following[i] = nextSlot;
  }
  for (let i = 0; i < chars.length; i++) {
    const g = chars[i],
      slot = slots[i],
      o = old[slot],
      anchor = slot >= 0 ? slot : (anchors[i] ?? following[i]),
      ri = rowOf[anchor] ?? 0;
    const exact = map[i] >= 0 && metricsEqual(g, o),
      next = old[slot + 1];
    const oldStep = o
      ? next && rowOf[slot + 1] === rowOf[slot] && !o.hardBreak
        ? next.x - o.x
        : o.synthetic
          ? 0
          : o.width + (o.style.tracking || 0)
      : 0;
    let glyph = exact
      ? {
          ...g,
          gid: o.gid ?? g.gid,
          unicode: o.unicode,
          transform: o.transform,
          paint: updatePaint(o.paint, o.style.color, g.style.color) || g.paint,
          synthetic: o.synthetic,
        }
      : g;
    let width = exact ? o.width : Math.max(0, g.advance || 0),
      step = exact
        ? oldStep
        : (g.advance || 0) +
          (o && !o.synthetic ? oldStep - o.width - (o.style.tracking || 0) : 0);
    if (g.hardBreak) {
      width = 0;
      step = 0;
    }
    bins[ri].push({
      i,
      g: glyph,
      width,
      step,
      dy: o ? o.y - rows[ri].y : 0,
      synthetic: !!(
        exact &&
        o.synthetic &&
        (!next || rowOf[slot + 1] !== rowOf[slot])
      ),
    });
  }
  const result = Array(chars.length);
  let carry = [],
    lastY = -Infinity,
    shift = 0,
    previousSize = 0,
    previousGrew = false;
  const leading = Math.max(1, p.lineHeight),
    continuation = rows[1]?.x ?? p.continuationIndent ?? rows[0].x;
  // Explicit newlines are paragraph content, unlike physical soft wraps.
  // Only deleting a newline permits crossing that explicit boundary.
  for (let r = 0; r < rows.length - 1; r++) {
    const tail = rows[r].indices.at(-1);
    if (old[tail]?.hardBreak && !map.includes(tail)) {
      bins[r].push(...bins[r + 1]);
      bins[r + 1] = [];
    }
  }
  if (p.continuous) {
    let first = 0;
    while (
      first < old.length &&
      first < chars.length &&
      old[first].c === chars[first].c &&
      metricsEqual(old[first], chars[first])
    )
      first++;
    if (p.reflowFrom !== undefined)
      first = Math.min(first, Math.max(0, p.reflowFrom));
    let start = rowOf[Math.min(first, old.length - 1)];
    // Deleting at the left edge of a soft row must reconsider the preceding
    // row too. Starting at the changed row alone can only push text down.
    if (
      (chars.length < old.length || p.reflowFrom !== undefined) &&
      start > 0 &&
      !old[rows[start - 1].indices.at(-1)]?.hardBreak
    )
      start--;
    bins[start] = bins.slice(start).flat();
    for (let r = start + 1; r < bins.length; r++) bins[r] = [];
  }
  for (let r = 0; r < rows.length || carry.length; r++) {
    const row = rows[r],
      input = [...carry, ...(bins[r] || [])];
    carry = [];
    if (!input.length) continue;
    const originalY = row ? row.y + shift : lastY + leading;
    let y = originalY;
    const size = Math.max(1, ...input.map((t) => t.g.style.size)),
      oldSize = row
        ? Math.max(...row.indices.map((i) => old[i].style.size))
        : 0;
    const grew = size > oldSize + 0.001;
    if (grew || previousGrew)
      y = Math.max(y, lastY + Math.max(size, previousSize) * 1.2);
    let start = row?.x ?? continuation,
      x = start,
      line = [],
      breakAt = -1;
    const flush = () => {
      let cursor = start;
      for (let k = 0; k < line.length; k++) {
        const t = line[k];
        const internal = t.synthetic && k < line.length - 1;
        const step = internal ? t.g.advance || 0 : t.step;
        result[t.i] = {
          ...t.g,
          x: cursor,
          y: y + t.dy,
          width: internal ? Math.max(0, t.g.advance || 0) : t.width,
        };
        cursor += step;
      }
      lastY = y;
    };
    for (let j = 0; j < input.length; j++) {
      const t = input[j];
      if (t.g.hardBreak) {
        line.push(t);
        flush();
        line = [];
        y += Math.max(leading, size * 1.2);
        start = continuation;
        x = start;
        breakAt = -1;
        continue;
      }
      if (
        line.length &&
        t.g.c.trim() &&
        x + t.width >
          Math.max(start + 1, p.width) +
            (p.continuous && /^[\uFF0C\u3002\uFF01\uFF1F\uFF1B\uFF1A\u3001\uFF09\u300B\u300D\u300F\u3011\u3015\u3009]/.test(t.g.c)
              ? t.width * 0.5
              : 0) +
            0.05
      ) {
        let split = breakAt >= 0 ? breakAt + 1 : line.length;
        if (p.continuous) {
          if (/^[\uFF0C\u3002\uFF01\uFF1F\uFF1B\uFF1A\u3001\uFF09\u300B\u300D\u300F\u3011\u3015\u3009]/.test((line[split] || t).g.c))
            split = Math.max(1, split - 1);
          while (split > 1 && /^[\uFF08\u300A\u300C\u300E\u3010\u3014\u3008]/.test(line[split - 1].g.c))
            split--;
        }
        carry = [...line.splice(split), ...input.slice(j)];
        flush();
        line = [];
        break;
      }
      line.push(t);
      x += t.synthetic && j < input.length - 1 ? t.g.advance || 0 : t.step;
      if (/\s|[-\u2e80-\uffef]/.test(t.g.c)) breakAt = line.length - 1;
    }
    if (line.length) flush();
    if (row) shift += Math.max(0, lastY - originalY);
    previousSize = size;
    previousGrew = grew;
  }
  return result;
}

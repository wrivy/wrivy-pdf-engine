// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// When an edit makes a paragraph taller, push the text blocks below it in the same column down (so they are no longer overlapped).
// Planning only uses the analysis (a.paragraphs / a.model.images); the actual move happens in edit() in core.mjs:
// the pushed paragraphs are removed together with the edited one, then rewritten from their original glyphs, fonts and
// positions + dy (the same write path as an edit).
// Fixed layouts are not pushed: pages with form fields (Widgets), edits of table cells (other blocks on the same line),
// callers passing pushFollowing:false, and writes with autoFit:false (the caller handles LAYOUT_OVERFLOW itself).

const plain = (p) => !p.complexLayout && !p.writingMode?.startsWith?.("vertical");
// Vertical right-to-left text (CJK vertical writing): columns run down the page and the next column is on the left, so in
// paragraph coordinates "along the line = page +y, downward = page -x", the same as 90 degrees
const vrl = (p) => p.writingMode === "vertical-rl" && !p.angle && !p.segments?.length;
const H = (p) => Math.abs(p.angle || 0) < 0.5 && plain(p);
const baselines = (gs) => gs.filter((g) => !g.hardBreak && Number.isFinite(g.y) && (g.c || "").trim()).map((g) => g.y);

/** How much lower the paragraph's lowest baseline is after the edit than before (pt, in the paragraph's own coordinates:
 * along the line = x, line advance = y).
 * In vertical text (vertical-rl) a glyph's x is the column position (decreasing to the left), and the column advance is -x. */
export function growthOf(p, plan) {
  const lines = vrl(p) ? (gs) => gs.filter((g) => !g.hardBreak && Number.isFinite(g.x) && (g.c || "").trim()).map((g) => -g.x) : baselines;
  const o = lines(p.glyphs || []),
    n = lines(plan || []);
  if (!o.length || !n.length) return 0;
  return Math.max(...n) - Math.max(...o);
}

/** Paragraph coordinates (paragraphs rotated by 0 / 90 / 180 / 270 are all treated as "along the line = x, downward = y";
 * all the text on a /Rotate page is at 90 degrees) */
function frameOf(angle) {
  const t = ((angle || 0) * Math.PI) / 180,
    u = [Math.cos(t), Math.sin(t)],
    v = [-u[1], u[0]];
  const box = (r) => {
    const cs = [[r[0], r[1]], [r[2], r[1]], [r[0], r[3]], [r[2], r[3]]];
    const xs = cs.map(([x, y]) => x * u[0] + y * u[1]),
      ys = cs.map(([x, y]) => x * v[0] + y * v[1]);
    return { x0: Math.min(...xs), x1: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
  };
  return { u, v, box };
}

/** Other text blocks on the same line (table cells, label lines of a form) -> treated as a fixed layout */
function inTableRow(a, p, F, same) {
  if (p.lineCount > 2) return false;
  const pb = F.box(p.rect);
  return a.paragraphs.some((q) => {
    if (q === p || !same(q)) return false;
    const b = F.box(q.rect);
    return Math.abs(b.top - pb.top) < 2.5 && Math.abs(b.bottom - pb.bottom) < 4 && (b.x0 > pb.x1 + 1 || b.x1 < pb.x0 - 1);
  });
}

/**
 * Plans the blocks to push down. Returns { moves: [{ q, dy, tx, ty }], reason } (dy = downward distance in paragraph
 * coordinates, tx / ty = movement on the page).
 * - Starting from the edited paragraph, blocks are processed from top to bottom by their top edge: a block below that
 *   overlaps horizontally with "a block already moving" must make room; the required shift = the new bottom edge of the
 *   block above + the original gap - this block's top edge (when the gap does not fit, it is squeezed to 1/2, then 1/4).
 * - Things that cannot move (images, text in another direction, vertical or complex layout text, footers, blocks that
 *   cannot be rewritten as they were) are obstacles: the new bottom edge of a moving block must not cross them; the same
 *   goes for the bottom page margin (the larger of the original lowest text and page - 24 pt). If it does not fit, nothing is pushed.
 */
export function planPush(a, p, plan, payload, opts = {}) {
  const none = (reason) => ({ moves: [], reason });
  if (payload.pushFollowing === false) return none("opt-out");
  if (payload.autoFit === false) return none("no-auto-fit");
  if (opts.fixedLayout) return none("form");
  // Text flows and manually merged multi-box paragraphs (segments) have their own box layout; they are neither pushed nor tightened
  if (p?.segments?.length) return none("segments");
  const vertical = !!p && vrl(p);
  if (!p || (!plain(p) && !vertical) || Math.abs((payload.angle ?? p.angle ?? 0) - (p.angle || 0)) > 0.5) return none("rotated");
  const ang = vertical ? 90 : p.angle || 0;
  if (Math.abs(ang / 90 - Math.round(ang / 90)) > 0.01) return none("rotated");
  // The text box was dragged or moved: that position was set by the user, so it does not count as "growing taller"
  if (Math.abs((payload.y ?? p.y) - p.y) > 0.01 || Math.abs((payload.x ?? p.x) - p.x) > 0.01) return none("moved");
  const F = frameOf(ang);
  const same = vertical ? vrl : (q) => plain(q) && Math.abs((q.angle || 0) - ang) < 0.5;
  if (inTableRow(a, p, F, same)) return none("table");
  const grow = growthOf(p, plan);
  if (!(grow > 0.5)) return none("no-growth");
  const size = p.runs?.[0]?.style?.size || 10;
  const page = F.box([0, 0, a.model.width, a.model.height]);
  const movable = opts.movable || (() => true);
  const pb = F.box(p.rect);
  // Extent of the edited paragraph along the line after the edit (widening and width changes both count)
  const ou = payload.x * F.u[0] + payload.y * F.u[1];
  // In vertical text a glyph's y is its position along the column (the glyph's bottom edge), and the glyph height = width
  const xs = (plan || [])
    .filter((g) => !g.hardBreak && Number.isFinite(vertical ? g.y : g.x))
    .flatMap((g) => (vertical ? [ou + g.y - (g.width || 0), ou + g.y] : [ou + g.x, ou + g.x + (g.width || 0)]));
  const head = { x0: Math.min(pb.x0, ...xs), x1: Math.max(pb.x1, ...xs), top: pb.top, bottom: pb.bottom, dy: grow };
  const below = a.paragraphs
    .filter((q) => q !== p && !(payload.ids || []).includes(q.id))
    .map((q) => ({ q, b: F.box(q.rect) }))
    // A top edge slightly above the edited paragraph's bottom edge still counts as "below" (footnotes and notes are often
    // tight against the last line of the previous paragraph, and the boxes overlap by a few pt)
    .filter(({ b }) => b.top >= pb.bottom - size * 0.6 && b.top < page.bottom)
    .sort((m, n) => m.b.top - n.b.top || m.b.x0 - n.b.x0);
  const pageH = page.bottom - page.top;
  const footer = (q, b) => q.lineCount <= 2 && b.top - page.top > pageH * 0.92;
  const hOver = (m, n) => Math.min(m.x1, n.x1) - Math.max(m.x0, n.x0) > 1;
  if (!below.length) return none("nothing-below");
  const fixed = [
    ...(a.model.images || []).filter((im) => im.rect).map((im) => ({ ...F.box(im.rect), what: "image" })),
    // Lines and filled areas (rules, table lines): text must not be pushed past them
    ...(opts.vectors?.() || []).map((r) => ({ ...F.box(r), what: "vector" })),
  ];
  let blocked = false;
  for (const keep of [1, 0.5, 0.25]) {
    const moving = [head],
      moves = [],
      barriers = [...fixed];
    for (const { q, b } of below) {
      const pushers = moving.filter((m) => hOver(m, b) && m.bottom <= b.top + size * 0.6);
      let dy = 0;
      for (const m of pushers) dy = Math.max(dy, m.bottom + m.dy + Math.max(0, b.top - m.bottom) * keep - b.top);
      if (dy < 0.3) continue; // Free space below, no need to move (and the blocks below it are not affected either)
      if (!same(q) || footer(q, b) || !movable(q)) {
        barriers.push({ ...b, what: "text" });
        blocked = true;
        continue;
      }
      moving.push({ ...b, dy });
      moves.push({ q, dy, tx: dy * F.v[0], ty: dy * F.v[1] });
    }
    if (!moves.length) return none(blocked ? "blocked" : "nothing-below");
    // Bounds check: the new bottom edge of a moving block must not overlap an obstacle (one below it that overlaps
    // horizontally), and must not leave the bottom margin
    const lowest = Math.max(...moving.map((m) => m.bottom));
    const limit = Math.max(lowest, page.bottom - 24);
    const ok = moving.every((m) => {
      const nb = m.bottom + m.dy;
      if (nb > limit + 0.01) return false;
      return barriers.every((z) => !(hOver(m, z) && z.top >= m.bottom - 0.5) || nb <= z.top - 0.5);
    });
    if (ok) return { moves, grow, reason: keep === 1 ? "push" : "push-tight" };
  }
  return none("no-room");
}

/** Link areas follow the text: characters covered by a link in the old paragraph -> the positions of the same characters
 * in the new layout (only the part on the first line) */
export function mapLinkRect(link, p, plan, payload, oldText, newText) {
  const src = p.glyphs || [];
  if (!plan || plan.length !== newText.length || src.length !== oldText.length) return null;
  const r = link.rect;
  const absX = (g, base) => base.x + g.x,
    absY = (g, base) => base.y + g.y;
  const hit = [];
  src.forEach((g, i) => {
    if (g.hardBreak || !(g.c || "").trim() || !Number.isFinite(g.x)) return;
    const cx = absX(g, p) + (g.width || 0) / 2,
      cy = absY(g, p) - (g.style?.size || 10) * 0.3;
    if (cx >= r[0] && cx <= r[2] && cy >= r[1] && cy <= r[3]) hit.push(i);
  });
  if (!hit.length) return null;
  let front = 0;
  while (front < oldText.length && front < newText.length && oldText[front] === newText[front]) front++;
  let oe = oldText.length - 1,
    ne = newText.length - 1;
  while (oe >= front && ne >= front && oldText[oe] === newText[ne]) {
    oe--;
    ne--;
  }
  const shift = newText.length - oldText.length;
  const mapped = hit
    .map((i) => (i < front ? i : i > oe ? i + shift : -1))
    .filter((j) => j >= 0 && plan[j] && !plan[j].hardBreak && Number.isFinite(plan[j].x));
  if (!mapped.length) return null;
  const first = src[hit[0]];
  const row = mapped.filter((j) => Math.abs(plan[j].y - plan[mapped[0]].y) < 1);
  const g0 = plan[mapped[0]];
  const dy = absY(g0, payload) - absY(src[hit.find((i) => (i < front ? i : i + shift) === mapped[0]) ?? hit[0]] || first, p);
  const x0 = Math.min(...row.map((j) => absX(plan[j], payload))),
    x1 = Math.max(...row.map((j) => absX(plan[j], payload) + (plan[j].width || 0)));
  // Left and right follow the new extent of the characters, keeping the margin by which the original area exceeded them;
  // top and bottom move with the baseline
  const ox0 = Math.min(...hit.map((i) => absX(src[i], p))),
    ox1 = Math.max(...hit.filter((i) => Math.abs(src[i].y - first.y) < 1).map((i) => absX(src[i], p) + (src[i].width || 0)));
  const padL = Math.max(0, ox0 - r[0]),
    padR = Math.max(0, r[2] - ox1);
  return [x0 - padL, r[1] + dy, x1 + padR, r[3] + dy];
}

/**
 * Fallback when pushing is not possible (forms, table cells, no room below, too many objects): tighten the edited
 * paragraph's line spacing so the extra lines fall within the original paragraph and the free space below (line spacing
 * not below 1.0 em; otherwise nothing is tightened and it stays as it is). Changes y in plan in place; returns whether it tightened.
 */
export function compressPlan(a, p, plan, payload) {
  if (!p || p.segments?.length || !H(p) || Math.abs(payload.angle || 0) > 0.5 || payload.autoFit === false || payload.pushFollowing === false) return false;
  const gs = plan.filter((g) => !g.hardBreak && Number.isFinite(g.y) && (g.c || "").trim());
  if (!gs.length) return false;
  const ys = [...new Set(gs.map((g) => Math.round(g.y * 2) / 2))].sort((u, v) => u - v);
  const rows = [];
  for (const y of ys) if (!rows.length || y - rows.at(-1) > 0.75) rows.push(y);
  if (rows.length < 2) return false;
  const size = Math.max(...gs.map((g) => g.style?.size || 10));
  const xs = gs.flatMap((g) => [payload.x + g.x, payload.x + g.x + (g.width || 0)]);
  const x0 = Math.min(p.rect[0], ...xs),
    x1 = Math.max(p.rect[2], ...xs);
  let lim = Math.max(p.rect[3], a.model.height - 24);
  const blocks = [...a.paragraphs.filter((q) => q !== p).map((q) => q.rect), ...(a.model.images || []).map((im) => im.rect).filter(Boolean)];
  for (const r of blocks)
    if (r[1] >= p.rect[3] - size * 0.3 && Math.min(r[2], x1) - Math.max(r[0], x0) > 1) lim = Math.min(lim, r[1] - 0.5);
  const maxLast = lim - size * 0.22 - payload.y;
  const last = rows.at(-1);
  if (last <= maxLast + 0.01) return false;
  const rowOf = (y) => {
    let k = 0;
    for (let i = 0; i < rows.length; i++) if (Math.abs(rows[i] - y) < Math.abs(rows[k] - y)) k = i;
    return k;
  };
  // Lines before the change stay exactly as they were: tighten from the line with the change
  const oldText = p.text || "",
    newText = (payload.runs || []).map((r) => r.text).join("");
  let front = 0;
  while (front < oldText.length && front < newText.length && oldText[front] === newText[front]) front++;
  const at = plan.slice(0, front + 1).reverse().find((g) => !g.hardBreak && Number.isFinite(g.y));
  const k0 = at ? rowOf(at.y) : 0;
  if (k0 >= rows.length - 1) return false;
  const first = rows[k0];
  const pitch = (maxLast - first) / (rows.length - 1 - k0);
  if (pitch < size * 1.0) return false;
  for (const g of plan)
    if (Number.isFinite(g.y)) {
      const k = rowOf(g.y);
      if (k > k0) g.y = first + (k - k0) * pitch + (g.y - rows[k]);
    }
  return true;
}

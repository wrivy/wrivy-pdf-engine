// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import * as pdf from "./pdf/index.mjs";
import { rasterize } from "./raster.mjs";
const round = (n) => Math.round(n * 100);
const key = (p, c) => `${round(p[0])}/${round(p[1])}/${c}`;
const rgb = (cs, c) =>
  c.length === 1
    ? [c[0], c[0], c[0]]
    : c.length === 4
      ? [
          1 - Math.min(1, c[0] + c[3]),
          1 - Math.min(1, c[1] + c[3]),
          1 - Math.min(1, c[2] + c[3]),
        ]
      : c.slice(0, 3);
const hex = (c) =>
  "#" +
  c
    .map((x) =>
      Math.round(Math.max(0, Math.min(1, x)) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("");
/** Actual drawn glyph ids and matrices, independent of a font's optional Unicode cmap. */
export function collectGlyphs(page, prefix = "", trace) {
  const fonts = new Map(),
    byPointer = new Map(),
    byOrigin = new Map(),
    byCharacter = new Map(),
    clusters = new Map(),
    drawn = [],
    matched = new Set();
  const complexOwners = [];
  function collect(text, ctm, cs, color, alpha, stroke, clip = false) {
    if (trace?.text(text, ctm)) return;
    let previous,
      joinedStroke = false;
    text.walk({
      showGlyph(font, trm, gid, unicode) {
        if (unicode < 0) return;
        if (gid < 0) {
          if (previous) {
            const c = String.fromCodePoint(unicode);
            if (!joinedStroke)
              previous.unicode = (previous.unicode || previous.c) + c;
            const matrix = [...previous.matrix];
            matrix[4] += matrix[0] * font.glyphAdvance(previous.gid);
            matrix[5] += matrix[1] * font.glyphAdvance(previous.gid);
            const g = { ...previous, c, gid: -1, unicode: undefined, matrix },
              k = key(matrix.slice(4), c);
            if (!byOrigin.has(k)) byOrigin.set(k, []);
            byOrigin.get(k).push(g);
          }
          return;
        }
        let id = byPointer.get(font.identityKey);
        if (!id) {
          id = `${prefix}font:${byPointer.size}`;
          byPointer.set(font.identityKey, id);
          fonts.set(id, font);
        }
        const matrix = pdf.Affine.compose(trm, ctm),
          c = String.fromCodePoint(unicode),
          origin = matrix.slice(4),
          k = key(origin, c);
        const existing = byOrigin
          .get(k)
          ?.findLast(
            (g) =>
              g.fontId === id &&
              g.gid === gid &&
              g.paint.fill &&
              !g.paint.stroke,
          );
        const ink = hex(rgb(cs, color));
        if (stroke && existing) {
          previous = existing;
          joinedStroke = true;
          if (trace) existing.sourceTags.push(trace.source());
          existing.paint.stroke = ink;
          existing.paint.strokeWidth =
            stroke.getLineWidth() * Math.hypot(ctm[0], ctm[1]);
          existing.paint.strokeAlpha = alpha;
          return;
        }
        const width = Math.hypot(matrix[0], matrix[1]),
          size =
            Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]) /
            Math.max(width, 1e-8);
        const g = {
          sourceId: drawn.length,
          complexOwner: complexOwners.findLast(Boolean),
          sourceTags: trace ? [trace.source()] : undefined,
          c,
          fontId: id,
          gid,
          matrix,
          size,
          // Glyph advance width (in the same space as matrix): the object list summary adds spaces by spacing
          advance: font.glyphAdvance(gid) * width,
          paint: {
            fill: stroke ? null : ink,
            alpha,
            stroke: stroke ? ink : null,
            strokeWidth: stroke
              ? stroke.getLineWidth() * Math.hypot(ctm[0], ctm[1])
              : 0,
            strokeAlpha: alpha,
          },
        };
        if (clip) g.clip = true;
        previous = g;
        joinedStroke = false;
        if (!byOrigin.has(k)) byOrigin.set(k, []);
        byOrigin.get(k).push(g);
        drawn.push(g);
        const ck = id + "|" + c;
        if (!byCharacter.has(ck)) byCharacter.set(ck, g);
      },
    });
  }
  let replayDepth = 0,
    maskDepth = 0,
    tileDepth = 0;
  const replayStack = [];
  const dev = new pdf.CanvasSink({
    openMask: () => maskDepth++,
    sealMask: () => maskDepth--,
    openPattern: () => {
      tileDepth++;
      return 0;
    },
    sealPattern: () => tileDepth--,
    openLayer: ({ name }) => {
      complexOwners.push(
        name.startsWith("WrivyComplexOwner:") ? name.slice("WrivyComplexOwner:".length) : null,
      );
      replayStack.push(name === "WrivyClipReplay");
      if (name === "WrivyClipReplay") replayDepth++;
      trace?.openLayer({ name });
    },
    sealLayer: () => {
      complexOwners.pop();
      if (replayStack.pop()) replayDepth--;
      trace?.sealLayer();
    },
    paintGlyphs: ({ glyphs: t, transform: m, space: cs, components: c, opacity: a }) =>
      !replayDepth && !maskDepth && !tileDepth && collect(t, m, cs, c, a),
    outlineGlyphs: ({ glyphs: t, pen: s, transform: m, space: cs, components: c, opacity: a }) =>
      !replayDepth && !maskDepth && !tileDepth && collect(t, m, cs, c, a, s),
    hiddenGlyphs: ({ glyphs: t, transform: m }) =>
      !replayDepth &&
      !maskDepth &&
      !tileDepth &&
      collect(t, m, pdf.ColorModel.rgb, [0, 0, 0], 0),
  });
  // Tr 7 contributes real source characters but has no fill/stroke callback.
  // Capture each run before ET accumulates clips and loses its source marker.
  dev.stageGlyphClip = ({ glyphs, transform, mode }) => {
    if (mode === 7 && !replayDepth && !maskDepth && !tileDepth)
      collect(glyphs, transform, pdf.ColorModel.rgb, [0, 0, 0], 1, null, true);
  };
  dev._handlesType3 = true;
  page.paintContent(dev, pdf.Affine.unit);
  dev.close();
  // Text extraction inserts spaces and rounds coordinates. Only
  // build a second index if exact lookup misses; retain drawing order for
  // coincident glyphs and for repeated invocations of the same Form.
  let byCodepoint;
  function nearby(c, origin, match) {
    if (!byCodepoint) {
      byCodepoint = new Map();
      for (const g of drawn) {
        if (!byCodepoint.has(g.c)) byCodepoint.set(g.c, []);
        byCodepoint.get(g.c).push(g);
      }
    }
    return byCodepoint.get(c)?.find((g) =>
      match(g) && Math.hypot(g.matrix[4] - origin[0], g.matrix[5] - origin[1]) < 0.12);
  }
  byCharacter.clear();
  for (const g of drawn) {
    const k = g.fontId + "|" + g.c;
    if (g.unicode) {
      if (!clusters.has(k)) clusters.set(k, []);
      clusters.get(k).push(g);
    } else if (!byCharacter.has(k)) byCharacter.set(k, g);
  }
  return {
    fonts,
    byPointer,
    byCharacter,
    clusters,
    drawn,
    find(c, origin, font) {
      const id = byPointer.get(font.identityKey);
      const candidates = byOrigin.get(key(origin, c)) || [];
      const match = (g) => g.fontId === id && !matched.has(g);
      const glyph =
        candidates.find(match) ||
        nearby(c, origin, match) ||
        candidates.find((g) => g.fontId === id);
      if (glyph) matched.add(glyph);
      return glyph;
    },
  };
}
/** One ordered document model: Unicode + source glyph identity + source geometry. */
const snap = (n) => Math.round(n * 1e6) / 1e6 || 0;
export function paragraphGlyphs(p) {
  const a = (p.angle * Math.PI) / 180,
    u = [Math.cos(a), Math.sin(a)],
    v = [-u[1], u[0]];
  const source = [...p._chars],
    out = [];
  let cursor = 0,
    last = null;
  for (const run of p.runs)
    for (const c of run.text) {
      if (c === "\n") {
        last = {
          c,
          style: run.style,
          hardBreak: true,
          x: last?.hardBreak ? 0 : last ? last.x + last.width : 0,
          y: last?.hardBreak ? last.y + p.lineHeight : (last?.y ?? p.baseline),
          width: 0,
        };
        out.push(last);
        continue;
      }
      let ch = source[cursor];
      if (ch?.c === c) cursor++;
      else if (c.trim()) {
        const found = source.findIndex((g, i) => i >= cursor && g.c === c);
        if (found >= 0) {
          ch = source[found];
          cursor = found + 1;
        } else ch = null;
      } else ch = null;
      if (ch?._synthetic) {
        const x = last ? last.x + last.width : 0,
          next = source[cursor];
        out.push({
          c,
          style: run.style,
          x,
          y: last?.y ?? p.baseline,
          width: next
            ? Math.max(
                0,
                (next.origin[0] - p.x) * u[0] +
                  (next.origin[1] - p.y) * u[1] -
                  x,
              )
            : 0,
          synthetic: true,
          transform: [1, 0, 0, 1],
        });
        continue;
      }
      if (ch) {
        const m = ch._glyph?.matrix,
          s = ch.style.size;
        // Coordinates projected on a rotated page carry errors around 1e-13 (22.75 comes out as 22.7499...). When lines are later
        // split by round(y*k), one line falls into two buckets and a character in the middle of the line is taken as a line-start
        // indent, so round to 1e-6
        const x = snap((ch.origin[0] - p.x) * u[0] + (ch.origin[1] - p.y) * u[1]),
          y = snap((ch.origin[0] - p.x) * v[0] + (ch.origin[1] - p.y) * v[1]);
        const width = Math.hypot(
          ch.quad[2] - ch.quad[0],
          ch.quad[3] - ch.quad[1],
        );
        const transform = m
          ? [
              (m[0] * u[0] + m[1] * u[1]) / s,
              (m[0] * v[0] + m[1] * v[1]) / s,
              -(m[2] * u[0] + m[3] * u[1]) / s,
              -(m[2] * v[0] + m[3] * v[1]) / s,
            ]
          : [1, 0, 0, 1];
        last = {
          c,
          owner: ch._owner,
          style: ch.style,
          x,
          y,
          width,
          transform,
          gid: ch._synthetic ? undefined : ch._glyph?.gid,
          unicode: ch._glyph?.unicode,
          paint: ch._synthetic ? undefined : ch._glyph?.paint,
        };
        out.push(last);
      } else {
        out.push({
          c,
          style: run.style,
          x: last ? last.x + last.width : 0,
          y: last?.y ?? p.baseline,
          width: 0,
          synthetic: true,
          transform: [1, 0, 0, 1],
        });
      }
    }
  let offset = 0;
  for (const run of p.runs)
    for (const c of run.text) {
      out[offset++].group = run.group;
    }
  return out;
}
export function updatePaint(paint, previousColor, color) {
  if (!paint) return undefined;
  return {
    ...paint,
    fill: paint.fill ? color : null,
    stroke: paint.stroke === previousColor ? color : paint.stroke,
  };
}
function equivalent(a, b) {
  return (
    a.c === b.c &&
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
    ].every((k) => (a.style[k] ?? null) === (b.style[k] ?? null))
  );
}
const CJK_CHAR = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;
const NO_GAP_BEFORE = /^[\uFF0C\u3002\uFF01\uFF1F\uFF1B\uFF1A\u3001\uFF09\u300B\u300D\u300F\u3011\u3015\u3009,.!?;:)\]]/;
/** Positions in a line that can be stretched (after the i-th character): spaces (word spacing), and between CJK characters
 *  and neighbouring non-space characters (character spacing); not before closing punctuation. Returns a Set; `cjk` = there
 *  are character-spacing positions (CJK lines have a tighter stretch limit). */
export function justifyGaps(body) {
  const gaps = new Set();
  let cjk = false;
  for (let i = 0; i < body.length - 1; i++) {
    const a = body[i].c,
      b = body[i + 1].c;
    if (a === " " && b !== " ") gaps.add(i);
    else if (a !== " " && b !== " " && (CJK_CHAR.test(a) || CJK_CHAR.test(b)) && !NO_GAP_BEFORE.test(b)) {
      gaps.add(i);
      cjk = true;
    }
  }
  gaps.cjk = cjk;
  return gaps;
}
/** The most width each word space (space) in a line can give up (20% of the natural width; trailing spaces do not count). */
function spaceShrink(line) {
  let end = line.length;
  while (end > 0 && line[end - 1].c === " ") end--;
  let s = 0;
  for (let i = 0; i < end; i++) if (line[i].c === " ") s += (line[i].advance || 0) * 0.2;
  return s;
}
/** Reflow only from the first affected physical line; keep all earlier origins.
 * Browser font metrics do not participate in this layout. */
export function flowGlyphs(source, chars, p) {
  const retained = (g, o) => ({
    ...g,
    gid: o.gid ?? g.gid,
    x: o.x,
    y: o.y,
    width: o.width,
    transform: o.transform,
    paint: updatePaint(o.paint, o.style.color, g.style.color) || g.paint,
    hardBreak: o.hardBreak,
  });
  const old = source || [];
  let first = 0;
  while (
    first < old.length &&
    first < chars.length &&
    equivalent(old[first], chars[first])
  )
    first++;
  if (first === old.length && first === chars.length)
    return chars.map((g, i) => retained(g, old[i]));
  let start = Math.min(first, Math.max(0, old.length - 1));
  while (start > 0 && old[start]?.y === undefined) start--;
  const originalY = old[start]?.y;
  while (
    start > 0 &&
    !old[start - 1].hardBreak &&
    (old[start - 1].y === undefined ||
      Math.abs((old[start - 1].y ?? 0) - (originalY ?? 0)) < 0.2)
  )
    start--;
  start = Math.min(start, chars.length);
  const result = chars.slice(0, start).map((g, i) => retained(g, old[i]));
  let y = old[start]?.y ?? p.baseline,
    line = [],
    width = 0,
    lastBreak = -1,
    lineIndex = 0;
  const leading = p.lineHeight;
  const firstIndent = old[start]?.x ?? 0;
  const starts = new Map();
  for (const g of old)
    if (
      Number.isFinite(g.y) &&
      Number.isFinite(g.x) &&
      !starts.has(Math.round(g.y * 10))
    )
      starts.set(Math.round(g.y * 10), g.x);
  const indents = [...starts.values()].slice(1).sort((a, b) => a - b);
  const continuation = indents.length
    ? indents[Math.floor(indents.length / 2)]
    : firstIndent;
  const indent = () => (lineIndex === 0 ? firstIndent : continuation);
  function push(final = false) {
    // Spaces at the line end hang past the edge: they neither count towards
    // alignment nor take a share of the justification.
    let tail = line.length;
    while (tail > 0 && line[tail - 1].c === " ") tail--;
    const body = line.slice(0, tail),
      natural = body.reduce((sum, g) => sum + g.advance, 0);
    let x = indent();
    if (p.align === "center") x = (p.width - natural) / 2;
    else if (p.align === "right") x = p.width - natural;
    // Justification = word spacing (spaces) and CJK character spacing (between CJK characters and their neighbours) fill the
    // line together; the last line and the line before a hard break are left aligned.
    const gaps = p.align === "justify" && !final ? justifyGaps(body) : null;
    const target = p.justifyWidth ?? p.width;
    let extra = gaps?.size ? (target - x - natural) / gaps.size : 0;
    const em = Math.max(1, ...body.map((g) => g.style.size || 0));
    // shrinkSpaces = word spaces can shrink to 80% (justified lines set by TeX often have narrowed word spaces; wrapping at
    // natural word spacing adds a line all the way down)
    const minus = p.shrinkSpaces && gaps && !gaps.cjk ? -spaceShrink(body) / Math.max(1, gaps.size) : 0;
    // Do not stretch when the gaps would be too wide (a line with only one or two words): that looks worse than leaving it
    if (extra < 0 && extra >= minus - 0.01) {
      // Narrow word spacing (spaces only)
    } else if (!(extra > 0) || extra > em * (gaps?.cjk ? 1 : 3)) extra = 0;
    for (const [i, g] of line.entries()) {
      const gap = extra && i < tail - 1 && gaps.has(i) ? extra : 0;
      // Spaces add the stretch to their own width (as before); CJK character spacing only moves the following characters
      result.push({ ...g, x, y, width: g.c === " " ? g.advance + gap : g.advance });
      x += g.advance + gap;
    }
    y += Math.max(leading, ...line.map((g) => g.style.size * 1.05), 1);
    line = [];
    width = 0;
    lastBreak = -1;
    lineIndex++;
  }
  for (const g of chars.slice(start)) {
    if (g.hardBreak) {
      const rowY = y,
        endX = indent() + width;
      push(true);
      result.push({ ...g, x: endX, y: rowY, width: 0 });
      continue;
    }
    if (
      !p.noWrap &&
      line.length &&
      g.c !== " " &&
      width + g.advance >
        // Centred and right-aligned lines wrap over the full width (their original line starts come from centring, not indentation)
        Math.max(1, p.width - (p.align === "center" || p.align === "right" ? 0 : indent())) +
          0.05 +
          (p.shrinkSpaces ? spaceShrink(line) : 0)
    ) {
      let split = lastBreak >= 0 ? lastBreak + 1 : -1;
      // With justification, keep the line-start and line-end rules: closing punctuation does not start a line (it moves down
      // together with the previous character), and opening brackets do not end a line
      if (p.align === "justify" && split >= 0) {
        if (split === line.length && /^[\uFF0C\u3002\uFF01\uFF1F\uFF1B\uFF1A\u3001\uFF09\u300B\u300D\u300F\u3011\u3015\u3009]/.test(g.c) && line.length > 1) split--;
        while (split > 1 && /^[\uFF08\u300A\u300C\u300E\u3010\u3014\u3008]/.test(line[split - 1].c)) split--;
      }
      if (split >= 0) {
        const tail = line.splice(split);
        push();
        line = tail;
        width = tail.reduce((s, c) => s + c.advance, 0);
      } else push();
    }
    line.push(g);
    width += g.advance;
    if (/\s|[-\u2e80-\uffef]/.test(g.c)) lastBreak = line.length - 1;
  }
  if (line.length) push(true);
  return result;
}
/** Paints projected glyphs (fill, stroke, underline) in page units. */
export function drawGlyphs(dev, glyphs, p) {
  const a = (p.angle * Math.PI) / 180,
    u = [Math.cos(a), Math.sin(a)],
    v = [-u[1], u[0]];
  for (const g of glyphs) {
    if (g.hardBreak || g.gid < 0) continue;
    const s = g.style.size,
      t = g.transform || [1, 0, 0, 1],
      text = new pdf.GlyphRun();
    const matrix = [
      s * (u[0] * t[0] + v[0] * t[1]),
      s * (u[1] * t[0] + v[1] * t[1]),
      -s * (u[0] * t[2] + v[0] * t[3]),
      -s * (u[1] * t[2] + v[1] * t[3]),
      p.x + u[0] * g.x + v[0] * g.y,
      p.y + u[1] * g.x + v[1] * g.y,
    ];
    text.showGlyph(g.font, matrix, g.gid, g.c.codePointAt(0));
    const color = (h) =>
        [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255),
      paint = g.paint || { fill: g.style.color, alpha: 1 };
    if (paint.fill)
      dev.paintGlyphs(
        { glyphs: text, transform: pdf.Affine.unit, space: pdf.ColorModel.rgb, components: color(paint.fill), opacity: paint.alpha ?? 1 },
      );
    if (paint.stroke) {
      const stroke = new pdf.PenStyle({
        lineWidth: paint.strokeWidth || s * 0.022,
        lineCap: "butt",
        lineJoin: "miter",
        miterLimit: 10,
      });
      dev.outlineGlyphs(
        { glyphs: text, pen: stroke, transform: pdf.Affine.unit, space: pdf.ColorModel.rgb, components: color(paint.stroke), opacity: paint.strokeAlpha ?? 1 },
      );
    }
    if (g.style.underline) {
      const path = new pdf.VectorShape(),
        off = s * 0.12,
        h = Math.hypot(t[0], t[1]) || 1,
        ux = (u[0] * t[0] + v[0] * t[1]) / h,
        uy = (u[1] * t[0] + v[1] * t[1]) / h;
      if (g.underline) {
        const [x0, y0, x1, y1] = g.underline;
        path.moveTo(p.x + u[0] * x0 + v[0] * y0, p.y + u[1] * x0 + v[1] * y0);
        path.lineTo(p.x + u[0] * x1 + v[0] * y1, p.y + u[1] * x1 + v[1] * y1);
      } else {
        path.moveTo(matrix[4] - uy * off, matrix[5] + ux * off);
        path.lineTo(
          matrix[4] + ux * g.width - uy * off,
          matrix[5] + uy * g.width + ux * off,
        );
      }
      const stroke = new pdf.PenStyle({
        lineWidth: Math.max(0.5, s / 20),
        lineCap: "butt",
        lineJoin: "miter",
        miterLimit: 10,
      });
      dev.outlineShape(
        { path, pen: stroke, transform: pdf.Affine.unit, space: pdf.ColorModel.rgb, components: color(g.style.color), opacity: 1 },
      );
    }
  }
}
export function renderGlyphs(glyphs, p, model, scale = 1.5) {
  const pix = new pdf.PixelSurface(
    pdf.ColorModel.rgb,
    [0, 0, Math.ceil(model.width * scale), Math.ceil(model.height * scale)],
    true,
  );
  pix.clear();
  const dev = new pdf.RasterPainter(pix, { transform: pdf.Affine.stretch(scale, scale) });
  drawGlyphs(dev, glyphs, p);
  dev.close();
  return pix.asPNG().slice();
}
/** Transparent raster of the glyphs inside a region request. Only the
 * glyphs' own bounds are rasterized; the result still covers the whole clip
 * (`area`), so an empty answer means "nothing to draw there". */
export function renderGlyphRegion(glyphs, p, model, region) {
  return rasterize(
    model.width,
    model.height,
    region,
    { alpha: true, limit: glyphBounds(glyphs, p) || [0, 0, 0, 0] },
    (dev) => drawGlyphs(dev, glyphs, p),
  );
}
/** Conservative page-unit bounds of what drawGlyphs paints: each glyph's em
 * box (with room for accents, descenders, italic overhang and strokes) and
 * explicit underlines, mapped like the glyph itself. Null when nothing paints. */
export function glyphBounds(glyphs, p) {
  const a = (p.angle * Math.PI) / 180,
    u = [Math.cos(a), Math.sin(a)],
    v = [-u[1], u[0]],
    box = [Infinity, Infinity, -Infinity, -Infinity],
    add = (x, y, pad) => {
      box[0] = Math.min(box[0], x - pad);
      box[1] = Math.min(box[1], y - pad);
      box[2] = Math.max(box[2], x + pad);
      box[3] = Math.max(box[3], y + pad);
    };
  for (const g of glyphs) {
    if (g.hardBreak || g.gid < 0) continue;
    const s = g.style?.size || 0;
    if (!(s > 0)) continue;
    const t = g.transform || [1, 0, 0, 1],
      m = [
        s * (u[0] * t[0] + v[0] * t[1]),
        s * (u[1] * t[0] + v[1] * t[1]),
        -s * (u[0] * t[2] + v[0] * t[3]),
        -s * (u[1] * t[2] + v[1] * t[3]),
        p.x + u[0] * g.x + v[0] * g.y,
        p.y + u[1] * g.x + v[1] * g.y,
      ],
      // em units; the advance is in page units along the (scaled) baseline
      scaleX = Math.hypot(m[0], m[1]) || s,
      advance = Math.max(1, Math.abs(g.width || g.advance || s) / scaleX),
      paint = g.paint || {},
      pad = Math.max(1, (paint.strokeWidth || s * 0.022) + s * 0.05);
    for (const [x, y] of [
      [-0.5, -0.65],
      [advance + 0.5, -0.65],
      [advance + 0.5, 1.45],
      [-0.5, 1.45],
    ])
      add(m[4] + m[0] * x + m[2] * y, m[5] + m[1] * x + m[3] * y, pad);
    if (g.style.underline && g.underline) {
      const [x0, y0, x1, y1] = g.underline,
        w = Math.max(1, s / 20) + 1;
      add(p.x + u[0] * x0 + v[0] * y0, p.y + u[1] * x0 + v[1] * y0, w);
      add(p.x + u[0] * x1 + v[0] * y1, p.y + u[1] * x1 + v[1] * y1, w);
    }
  }
  return box[0] < box[2] && box[1] < box[3] ? box : null;
}

// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import * as HB from "./shaping/index.mjs";
import bidiFactory from "./shaping/bidi.mjs";
import { scriptOf } from "./shaping/scripts.mjs";
import * as pdf from "./pdf/index.mjs";
import { presentationForm } from "./pdf/unicode.mjs";
import { readFontFile } from "./font-base.mjs";
const bidi = bidiFactory(),
  registry = new Map(),
  loads = new Map();
const normalized = (s) =>
  (s || "")
    .replace(/^[A-Z]{6}\+/, "")
    .replace(/[\s,_-]/g, "")
    .replace(/Regular$/i, "")
    .toLowerCase();
const manifest = {
  Latn: "NotoSans",
  Arab: "NotoNaskhArabic",
  Hebr: "NotoSansHebrew",
  Deva: "NotoSansDevanagari",
  Beng: "NotoSansBengali",
  Gujr: "NotoSansGujarati",
  Guru: "NotoSansGurmukhi",
  Taml: "NotoSansTamil",
  Telu: "NotoSansTelugu",
  Knda: "NotoSansKannada",
  Mlym: "NotoSansMalayalam",
  Sinh: "NotoSansSinhala",
  Thai: "NotoSansThai",
  Laoo: "NotoSansLao",
  Khmr: "NotoSansKhmer",
  Mymr: "NotoSansMyanmar",
  Tibt: "NotoSerifTibetan",
};
/* Bold faces of the bundled shaping fonts (same on-demand static files): a
 * run whose original font was bold is laid out in the bold face instead of
 * the regular one with a synthetic stroke. Scripts not listed here get the
 * synthetic stroke. */
const boldFaces = { Arab: "NotoNaskhArabic-Bold" };
const BOLD_NAME = /bold|black|heavy|semibold|demibold|extrabold/i;
const bareName = (name) => (name || "").replace(/^[A-Z]{6}\+/, "");
/** The run is bold: flagged bold, or its font is a bold face by name
 * (embedded subsets often carry no bold flag: "NewBasrahBold"). */
export function boldStyle(style) {
  return !!style && (!!style.bold || BOLD_NAME.test(bareName(style.font)));
}
/** A font that draws bold by itself (no synthetic stroke on top). */
export function isBoldFace(native, name) {
  try {
    if (native?.isBold?.()) return true;
  } catch {}
  return BOLD_NAME.test(bareName(name || native?.getName?.() || ""));
}
const simple = new Set([
  "Latn",
  "Grek",
  "Cyrl",
  "Hani",
  "Hira",
  "Kana",
  "Hang",
  "Bopo",
  "Zyyy",
  "Zinh",
  "Zzzz",
]);
/* Arabic presentation forms (U+FB50–FDFF, U+FE70–FEFC): positional forms and
 * ligatures such as lam-alef, as the ToUnicode of many older PDFs gives them.
 * Shaped as the letters they stand for, so HarfBuzz picks the contextual form
 * from the neighbours (letters typed next to them included) and a font only
 * needs the base letters. Cells keep the original characters. */
const arabicForm = (cp) =>
  (cp >= 0xfb50 && cp <= 0xfdff) || (cp >= 0xfe70 && cp <= 0xfefc);
const ARABIC_FORMS = /[\ufb50-\ufdff\ufe70-\ufefc]/;
/** `text` with Arabic presentation forms replaced by their letters, or null
 * when it has none. `from[i]` = index in `text` that unit i of the result
 * comes from; `at[j]` = index in the result where unit j of `text` starts. */
export function arabicLetters(text) {
  if (!ARABIC_FORMS.test(text)) return null;
  let out = "";
  const from = [],
    at = new Array(text.length + 1);
  for (let i = 0; i < text.length; i++) {
    at[i] = out.length;
    const cp = text.charCodeAt(i),
      add = (arabicForm(cp) && presentationForm(cp)) || text[i];
    for (let k = 0; k < add.length; k++) from.push(i);
    out += add;
  }
  at[text.length] = out.length;
  return { text: out, from, at };
}
const isControl = (c) => /^[\p{Cf}\r\n\t]$/u.test(c),
  graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const buffer = new HB.Buffer();
export function registerShapeFont(name, data) {
  const key = normalized(name);
  if (registry.has(key)) return registry.get(key);
  const blob = new HB.Blob(data),
    face = new HB.Face(blob),
    font = new HB.Font(face);
  if (!face.referenceTable("cmap")) return null;
  font.setScale(face.upem, face.upem);
  const record = {
    name,
    blob,
    face,
    font,
    native: new pdf.Typeface(name, data),
    data,
  };
  registry.set(key, record);
  return record;
}
async function loadFont(name) {
  if (registry.has(normalized(name))) return registry.get(normalized(name));
  const file = /-Bold$/.test(name) ? `${name}.ttf` : `${name}-Regular.ttf`;
  if (!loads.has(name))
    loads.set(
      name,
      (async () => {
        // Static file of our own deployment (font-base.mjs), fetched the first
        // time a run of its script is laid out: the Arabic font only once
        // Arabic text is edited. Embedded as a subset when the PDF is saved.
        let data;
        try {
          data = await readFontFile(file);
        } catch {
          throw new Error(`Cannot load the shaping font ${name}`);
        }
        return registerShapeFont(name, data);
      })().catch((e) => {
        loads.delete(name);
        throw e;
      }),
    );
  return loads.get(name);
}
export async function ensureComplexFonts(text = "", runs = null) {
  const names = new Set(["NotoSans"]);
  for (const c of text) {
    const name = manifest[scriptOf(c.codePointAt(0))];
    if (name) names.add(name);
  }
  // bold face only for a run that is bold (flag or font name) and not a
  // synthetic stroke of the original (fauxBold); without it: stroke
  const bold = new Set();
  for (const r of runs || [])
    if (boldStyle(r?.style) && !r.style.fauxBold && typeof r.text === "string")
      for (const c of r.text) {
        const face = boldFaces[scriptOf(c.codePointAt(0))];
        if (face) bold.add(face);
      }
  await Promise.all([
    ...[...names].map(loadFont),
    ...[...bold].map((name) => loadFont(name).catch(() => null)),
  ]);
}
/** Shaping fonts `text` needs that are not registered yet, as
 * `{ name, file, optional }` (file names under the font base). Lets a host
 * load them synchronously (Node) or report what to prepare. */
export function pendingShapingFonts(text = "", runs = null) {
  const out = [],
    seen = new Set();
  const want = (name, optional) => {
    if (!name || seen.has(name) || registry.has(normalized(name))) return;
    seen.add(name);
    out.push({ name, file: /-Bold$/.test(name) ? `${name}.ttf` : `${name}-Regular.ttf`, optional });
  };
  if (!requiresShaping(text) && !(runs || []).some((r) => r?.complexLayout)) return out;
  want("NotoSans", false);
  for (const c of text) want(manifest[scriptOf(c.codePointAt(0))], false);
  for (const r of runs || [])
    if (boldStyle(r?.style) && !r.style.fauxBold && typeof r.text === "string")
      for (const c of r.text) want(boldFaces[scriptOf(c.codePointAt(0))], true);
  return out;
}
export function requiresShaping(text, options = {}) {
  return (
    !!options.complexLayout ||
    (options.direction && options.direction !== "auto") ||
    (options.writingMode && options.writingMode !== "horizontal-tb") ||
    [...text].some(
      (c) =>
        !simple.has(scriptOf(c.codePointAt(0))) ||
        /\p{Mark}|[\u200c-\u200f\u202a-\u202e\u2066-\u2069]/u.test(c),
    )
  );
}
function fontFor(text, style, script) {
  const bold =
    style.bold && !style.fauxBold && boldFaces[script]
      ? registry.get(normalized(boldFaces[script]))
      : null;
  const candidates = [
    registry.get(normalized(style.font)),
    bold,
    registry.get(normalized(manifest[script])),
    registry.get(normalized("NotoSans")),
    ...registry.values(),
  ].filter(Boolean);
  const letters = arabicLetters(text)?.text ?? text;
  for (const record of new Set(candidates))
    if (
      [...letters].every(
        (c) =>
          isControl(c) ||
          c === "\uFE0F" ||
          c === "\uFE0E" ||
          record.font.nominalGlyph(c.codePointAt(0)),
      )
    )
      return record;
  throw new Error(
    `No loaded font covers "${text}". Import a TTF/OTF font that contains these characters; missing glyphs are never saved as boxes.`,
  );
}
function scriptFor(text, fallback = "Latn") {
  for (const c of text) {
    const script = scriptOf(c.codePointAt(0));
    if (!["Zyyy", "Zinh", "Zzzz"].includes(script)) return script;
  }
  return fallback;
}
function shapeItem(
  text,
  style,
  font,
  script,
  rtl,
  vertical,
  sideways,
  language,
  context = text,
  offset = 0,
) {
  buffer.reset();
  // Presentation forms are shaped as letters; clusters map back to `context`.
  const L = arabicLetters(context),
    shaped = L ? L.text : context,
    from = L ? L.at[offset] : offset,
    to = L ? L.at[offset + text.length] : offset + text.length;
  buffer.addText(shaped, from, to - from);
  buffer.setClusterLevel(HB.ClusterLevel.MONOTONE_GRAPHEMES);
  buffer.setFlags(
    (from === 0 ? HB.BufferFlag.BOT : 0) |
      (to === shaped.length ? HB.BufferFlag.EOT : 0) |
      HB.BufferFlag.DO_NOT_INSERT_DOTTED_CIRCLE,
  );
  buffer.setScript(script);
  buffer.setDirection(
    vertical && !sideways
      ? HB.Direction.TTB
      : rtl
        ? HB.Direction.RTL
        : HB.Direction.LTR,
  );
  if (language) buffer.setLanguage(language);
  buffer.guessSegmentProperties();
  HB.shape(font.font, buffer);
  const infos = buffer
      .getGlyphInfos()
      .map((g) => ({
        ...g,
        cluster: (L ? (L.from[g.cluster] ?? context.length) : g.cluster) - offset,
      })),
    positions = buffer.getGlyphPositions(),
    starts = [...new Set(infos.map((g) => g.cluster))].sort((a, b) => a - b);
  const clusters = new Map();
  let x = 0,
    y = 0;
  const scale = style.size / font.face.upem,
    hscale = style.horizontalScale || 1;
  const shear =
    (style.shear || 0) - (style.italic && !font.native.isItalic() ? 0.2 : 0);
  for (let n = 0; n < infos.length; n++) {
    const info = infos[n],
      p = positions[n],
      start = info.cluster,
      end = starts[starts.indexOf(start) + 1] ?? text.length;
    if (!clusters.has(start))
      clusters.set(start, {
        start,
        end,
        c: text.slice(start, end),
        primary: vertical && !sideways ? -y * scale : x * scale * hscale,
        advance: 0,
        draw: [],
      });
    const cluster = clusters.get(start),
      advance =
        (vertical && !sideways ? -p.yAdvance : p.xAdvance * hscale) * scale;
    cluster.advance += advance;
    if (info.codepoint === 0 && ![...cluster.c].every(isControl))
      throw new Error(`Font ${font.name} cannot shape "${cluster.c}"`);
    cluster.draw.push({
      gid: info.codepoint,
      x: (x + p.xOffset) * scale * hscale,
      y: -(y + p.yOffset) * scale,
      font: font.native,
      fontName: font.name,
      style,
      paint: {
        fill: style.color,
        alpha: 1,
        stroke: style.bold && !isBoldFace(font.native, font.name) ? style.color : null,
        strokeWidth: style.strokeWidth || style.size * 0.022,
      },
      transform: sideways ? [0, hscale, -1, shear] : [hscale, 0, shear, 1],
    });
    x += p.xAdvance;
    y += p.yAdvance;
  }
  let spacing = 0;
  for (const c of clusters.values()) {
    c.primary += spacing;
    for (const g of c.draw) {
      if (vertical && !sideways) g.y += spacing;
      else g.x += spacing;
    }
    // character spacing (Tc) after every cluster; word spacing (Tw) after
    // each space, both kept per run from the original
    const extra =
      (style.tracking || 0) + (/^\s+$/.test(c.c) ? style.wordSpacing || 0 : 0);
    c.advance += extra;
    spacing += extra;
  }
  return {
    clusters: [...clusters.values()],
    length: (vertical && !sideways ? -y : x * hscale) * scale + spacing,
  };
}
/** UAX #9 visual order + OpenType script/language shaping. Returned interaction
 * cells stay in LOGICAL order; positioned glyphs carry the visual order. No
 * character reversal or per-codepoint font.advanceGlyph approximation. */
export function layoutShaped(runs, options = {}) {
  for (const run of runs) {
    const s = run.style;
    if (
      typeof run.text !== "string" ||
      !s ||
      !Number.isFinite(s.size) ||
      s.size <= 0 ||
      !/^#[0-9a-f]{6}$/i.test(s.color) ||
      (s.horizontalScale !== undefined &&
        (!Number.isFinite(s.horizontalScale) || s.horizontalScale <= 0)) ||
      (s.tracking !== undefined && !Number.isFinite(s.tracking)) ||
      (s.wordSpacing !== undefined && !Number.isFinite(s.wordSpacing))
    )
      throw new Error("Invalid text style parameters");
  }
  const text = runs
    .map((r) => r.text)
    .join("")
    .replace(/\r\n?/g, "\n");
  const styles = [];
  for (const r of runs)
    for (let i = 0; i < r.text.length; i++) styles.push(r.style);
  const vertical =
      options.writingMode && options.writingMode !== "horizontal-tb",
    limit = vertical
      ? options.frameHeight || options.height || 400
      : options.width;
  if (!Number.isFinite(limit) || limit < 1)
    throw new Error("The layout area must have a positive width and height");
  const lineHeight = options.lineHeight || runs[0]?.style.size * 1.5 || 20,
    base = options.baseline ?? runs[0]?.style.size ?? 14;
  const levels = bidi.getEmbeddingLevels(
    text,
    options.direction === "rtl" || options.direction === "ltr"
      ? options.direction
      : undefined,
  );
  if (
    options.contextDirection &&
    options.direction !== "rtl" &&
    options.direction !== "ltr" &&
    levels.paragraphs.length
  ) {
    const p = levels.paragraphs[0],
      context = bidi.getEmbeddingLevels(
        text.slice(p.start, p.end + 1),
        options.contextDirection,
      );
    levels.levels.set(context.levels, p.start);
    p.level = context.paragraphs[0]?.level || 0;
  }
  const tokens = [];
  let priorScript = "Latn";
  for (const segment of graphemes.segment(text)) {
    const start = segment.index,
      c = segment.segment,
      style = styles[start] || runs[0]?.style;
    if (!style) continue;
    const script = scriptFor(c, priorScript);
    if (!c.match(/^\s+$/)) priorScript = script;
    // options.fixed[i]: glyphs given by the caller for the word at text index
    // i (an unchanged word in its original embedded font, or original-font
    // glyphs looked up by contextual form); laid out as one unit, unshaped
    const fixed = options.fixed?.[start];
    const font = fixed
      ? { name: fixed.fontName, native: fixed.font }
      : fontFor(c === "\n" ? " " : c, style, script);
    tokens.push({
      start,
      end: start + c.length,
      c,
      style,
      font,
      script,
      fixed,
      level: levels.levels[start] || 0,
    });
  }
  function line(start, end) {
    const items = [];
    let low = 0,
      high = tokens.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (tokens[mid].start < start) low = mid + 1;
      else high = mid;
    }
    for (let n = low; n < tokens.length && tokens[n].start < end; n++) {
      const t = tokens[n];
      if (t.c === "\n") continue;
      const last = items.at(-1),
        key = JSON.stringify([t.level, t.font.name, t.script, t.style, t.fixed ? t.fixed.id : -1]);
      if (last?.key === key) {
        last.text += t.c;
        last.end = t.end;
      } else items.push({ ...t, text: t.c, key });
    }
    const order = Array.from({ length: end - start }, (_, i) => i + start);
    for (const [a, b] of bidi.getReorderSegments(
      text,
      levels,
      start,
      end - 1,
    )) {
      const first = Math.max(a, start) - start,
        last = Math.min(b, end - 1) - start;
      const part = order.slice(first, last + 1).reverse();
      order.splice(first, part.length, ...part);
    }
    const rank = new Map(order.map((v, i) => [v, i]));
    for (const item of items) {
      item.rank = Infinity;
      for (let i = item.start; i < item.end; i++)
        item.rank = Math.min(item.rank, rank.get(i) ?? Infinity);
    }
    items.sort((a, b) => a.rank - b.rank);
    let pen = 0;
    const cells = [];
    for (const item of items) {
      const sideways =
        !!vertical &&
        (options.textOrientation === "sideways" ||
          (options.textOrientation !== "upright" &&
            !["Hani", "Hira", "Kana", "Hang", "Bopo"].includes(item.script)));
      const shaped = item.fixed ? fixedItem(item) : shapeItem(
        item.text,
        item.style,
        item.font,
        item.script,
        !!(item.level & 1),
        !!vertical,
        sideways,
        options.language,
        text.slice(start, end),
        item.start - start,
      );
      for (const cluster of shaped.clusters)
        cells.push({
          ...cluster,
          start: item.start + cluster.start,
          end: item.start + cluster.end,
          primary: pen + cluster.primary,
          style: item.style,
          font: item.font.native,
          fontName: item.font.name,
          rtl: !!(item.level & 1),
          sideways,
          draw: cluster.draw.map((g) => ({
            ...g,
            x: vertical ? (sideways ? -g.y : g.x) : g.x + pen,
            y: vertical ? (sideways ? g.x + pen : g.y + pen) : g.y,
          })),
        });
      pen += shaped.length;
    }
    return { cells: cells.sort((a, b) => a.start - b.start), length: pen };
  }
  const result = [];
  let row = 0,
    overflow = false;
  for (const paragraph of levels.paragraphs) {
    let start = paragraph.start;
    const finish = paragraph.end + 1;
    const wordEnds = new Set(
      [
        ...new Intl.Segmenter(options.language || undefined, {
          granularity: "word",
        }).segment(text.slice(start, finish)),
      ].map((s) => start + s.index + s.segment.length),
    );
    const paragraphEnd = text[finish - 1] === "\n" ? finish - 1 : finish;
    const measured =
      paragraphEnd > start
        ? line(start, paragraphEnd)
        : { cells: [], length: 0 };
    let measuredIndex = 0;
    while (start < finish) {
      if (text[start] === "\n") {
        result.push({
          c: "\n",
          hardBreak: true,
          style: styles[start] || runs[0].style,
          x: 0,
          y: base + row * lineHeight,
          width: 0,
          advance: 0,
          logicalStart: start,
          line: row,
        });
        start++;
        row++;
        continue;
      }
      const newline = text.indexOf("\n", start),
        endLimit = newline >= start ? Math.min(newline, finish) : finish;
      let width = 0,
        end = endLimit,
        lastBreak = -1;
      while (
        measuredIndex < measured.cells.length &&
        measured.cells[measuredIndex].start < start
      )
        measuredIndex++;
      for (let m = measuredIndex; m < measured.cells.length; m++) {
        const c = measured.cells[m];
        // whitespace at the end of a line hangs past the edge instead of
        // starting the next line (a full original line plus its space)
        if (width + c.advance > limit + 0.001 && c.start > start && !/^\s+$/.test(c.c)) {
          end = lastBreak > start ? lastBreak : c.start;
          break;
        }
        width += c.advance;
        // CJK and fullwidth break anywhere; Arabic presentation forms
        // (U+FB50–FDFF, U+FE70–FEFC) are letters and break only at word ends
        if (
          wordEnds.has(c.end) ||
          /[\s\-\u2e80-\ufaff\ufe00-\ufe6f\uff00-\uffef]$/.test(c.c)
        )
          lastBreak = c.end;
      }
      if (end <= start) end = measured.cells[measuredIndex]?.end || endLimit;
      let shaped =
        start === paragraph.start && end === paragraphEnd
          ? measured
          : line(start, end);
      // trailing (logical end) whitespace hangs: not counted against the width
      const hanging = (sh) => {
        let h = 0;
        for (let k = sh.cells.length - 1; k >= 0 && /^\s+$/.test(sh.cells[k].c); k--) h += sh.cells[k].advance;
        return h;
      };
      while (shaped.length - hanging(shaped) > limit + 0.001 && shaped.cells.length > 1) {
        end = shaped.cells.at(-1).start;
        shaped = line(start, end);
      }
      const hang = hanging(shaped);
      overflow ||= shaped.length - hang > limit + 0.01;
      // visible extent without the hanging whitespace
      let visLeft = 0,
        visRight = shaped.length;
      if (hang > 0) {
        const tail = new Set();
        for (let k = shaped.cells.length - 1; k >= 0 && /^\s+$/.test(shaped.cells[k].c); k--) tail.add(shaped.cells[k]);
        const body = shaped.cells.filter((c) => !tail.has(c));
        if (body.length) {
          visLeft = Math.min(...body.map((c) => c.primary));
          visRight = Math.max(...body.map((c) => c.primary + c.advance));
        }
      }
      const align =
        options.align === "start"
          ? paragraph.level & 1
            ? "right"
            : "left"
          : options.align || (paragraph.level & 1 ? "right" : "left");
      const offset =
        align === "right"
          ? limit - visRight
          : align === "center"
            ? (limit - visLeft - visRight) / 2
            : 0;
      const column =
        options.writingMode === "vertical-lr"
          ? lineHeight / 2 + row * lineHeight
          : options.width - lineHeight / 2 - row * lineHeight;
      for (const c of shaped.cells) {
        const g = {
          c: c.c,
          style: c.style,
          font: c.font,
          fontName: c.fontName,
          gid: c.draw[0]?.gid || 0,
          advance: c.advance,
          width: vertical ? c.style.size : c.advance,
          x: vertical ? column - c.style.size / 2 : offset + c.primary,
          y: vertical
            ? offset + c.primary + c.style.size
            : base + row * lineHeight,
          logicalStart: c.start,
          line: row,
          direction: c.rtl ? "rtl" : "ltr",
          vertical: !!vertical,
        };
        const draw = c.draw.map((p, i) => ({
          ...p,
          c: i === 0 ? c.c : "\ufeff",
          unicode: i === 0 ? c.c : "\ufeff",
          advance: i === 0 ? c.advance : 0,
          width: i === 0 ? g.width : 0,
          x: vertical ? column + p.x : offset + p.x,
          y: vertical ? offset + p.y : base + row * lineHeight + p.y,
          clusterStart: i === 0 ? c.c : undefined,
          clusterEnd: i === c.draw.length - 1,
          // from the glyph's paint: original fill / fill+stroke (fake bold
          // with "2 Tr") / stroke only, or the synthetic bold stroke
          renderMode: p.paint
            ? p.paint.stroke
              ? p.paint.fill
                ? 2
                : 1
              : 0
            : undefined,
          style: { ...p.style, underline: i === 0 && !!p.style.underline },
        }));
        if (draw.length && c.style.underline)
          draw[0].underline = vertical
            ? [
                column + c.style.size * 0.55,
                offset + c.primary,
                column + c.style.size * 0.55,
                offset + c.primary + c.advance,
              ]
            : [
                g.x,
                g.y + c.style.size * 0.12,
                g.x + c.advance,
                g.y + c.style.size * 0.12,
              ];
        if (!draw.length)
          draw.push({
            c: "\ufeff",
            unicode: "\ufeff",
            font: c.font,
            fontName: c.fontName,
            style: c.style,
            gid: c.font.glyphForCodePoint(" "),
            x: g.x,
            y: g.y,
            advance: 0,
            width: 0,
            clusterStart: c.c,
            clusterEnd: true,
            renderMode: 3,
            transform: [1, 0, 0, 1],
          });
        Object.defineProperty(g, "drawGlyphs", { value: draw });
        result.push(g);
      }
      if (end < endLimit) row++;
      start = end;
    }
    if (finish === text.length && text.at(-1) !== "\n") row++;
  }
  Object.defineProperties(result, {
    complex: { value: true },
    lineCount: { value: Math.max(1, row) },
    overflow: { value: overflow },
    writingMode: { value: options.writingMode || "horizontal-tb" },
  });
  return result;
}
/** Clusters of a word whose glyphs the caller fixed (see options.fixed):
 * `word.clusters` = [{ at (text index), end, x, advance, draw: [{ gid, x, y,
 * paint, transform }] }] with x from the word's visual left edge. A line
 * break inside the word keeps the part on this line, from its own left edge. */
function fixedItem(item) {
  const word = item.fixed,
    parts = word.clusters.filter((c) => c.at >= item.start && c.at < item.end);
  const left = Math.min(...parts.map((c) => c.x)),
    right = Math.max(...parts.map((c) => c.x + c.advance));
  return {
    clusters: parts.map((c) => ({
      start: c.at - item.start,
      end: Math.min(c.end, item.end) - item.start,
      c: item.text.slice(c.at - item.start, Math.min(c.end, item.end) - item.start),
      primary: c.x - left,
      advance: c.advance,
      draw: c.draw.map((g) => ({
        gid: g.gid,
        x: g.x - left,
        y: g.y || 0,
        font: word.font,
        fontName: word.fontName,
        style: item.style,
        paint: g.paint,
        transform: g.transform || [item.style.horizontalScale || 1, 0, 0, 1],
      })),
    })),
    length: parts.length ? right - left : 0,
  };
}
export function drawingGlyphs(cells) {
  return cells.flatMap((g) => (g.hardBreak ? [g] : g.drawGlyphs || [g]));
}
export function shapeFontNames() {
  return [...registry.values()].map((r) => r.name);
}

export function paragraphDirections(text, direction) {
  return bidi.getEmbeddingLevels(
    text,
    direction === "ltr" || direction === "rtl" ? direction : undefined,
  ).paragraphs;
}

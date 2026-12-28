// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import * as pdf from "./pdf/index.mjs";
import {
  layoutShaped,
  drawingGlyphs,
  paragraphDirections,
} from "./complex-layout.mjs";
import { complexParagraphs } from "./complex-text.mjs";
import { removeOwnedText } from "./owned-content.mjs";
import { attachObjectTag, reconcileStructure } from "./structure-tree.mjs";
const list = (o) =>
  o.holdsList()
    ? Array.from({ length: o.length }, (_, i) => o.lookup(i))
    : o.isAbsent()
      ? []
      : [o];
const refId = (o) => (o.isReference() ? o.objectNumber() : o.identityKey);
const defaultStyle = {
  font: "NotoSans",
  size: 16,
  color: "#202124",
  bold: false,
  italic: false,
};
function settings(thread) {
  const stream = thread.lookup("WrivyFlowSettings");
  if (!stream.hasStream()) return {};
  const b = stream.decodedBytes();
  return JSON.parse(b.stringValue());
}
function threads(d) {
  return list(d.getTrailer().lookup("Root", "Threads"));
}
function paragraphModels(d, index) {
  const page = d.page(index);
  return complexParagraphs(page, { drawn: [] });
}
export function flowModels(d) {
  const pages = new Map(),
    models = new Map();
  for (let n = 0; n < d.pageCount(); n++) pages.set(refId(d.pageRef(n)), n);
  const result = [];
  for (const thread of threads(d)) {
    const id = thread.lookup("WrivyFlowId").stringValue();
    if (!id) continue;
    const frames = [],
      runs = [],
      seen = new Set();
    let bead = thread.lookup("F");
    while (!bead.isAbsent() && !seen.has(refId(bead))) {
      seen.add(refId(bead));
      const page = pages.get(refId(bead.lookup("P"))),
        owner = bead.lookup("WrivyOwner").stringValue();
      if (page !== undefined) {
        if (!models.has(page)) models.set(page, paragraphModels(d, page));
        const p = models.get(page).find((p) => p._complexOwner === owner);
        if (p) {
          frames.push({
            page,
            rect: [p.x, p.y, p.x + p.width, p.y + (p.frameHeight || p.height)],
            angle: p.angle,
          });
          for (const run of p.runs) {
            const last = runs.at(-1);
            if (
              last &&
              JSON.stringify(last.style) === JSON.stringify(run.style)
            )
              last.text += run.text;
            else runs.push({ ...run });
          }
        }
      }
      bead = bead.lookup("N");
    }
    result.push({
      id,
      title: thread.lookup("I", "Title").stringValue(),
      settings: settings(thread),
      frames,
      runs,
      text: runs.map((r) => r.text).join(""),
    });
  }
  return result;
}
function sliceRuns(runs, start, end = Infinity) {
  const out = [];
  let index = 0;
  for (const run of runs) {
    const a = Math.max(0, start - index),
      b = Math.min(run.text.length, end - index);
    if (b > a) out.push({ ...run, text: run.text.slice(a, b) });
    index += run.text.length;
  }
  return out;
}
function cloneCells(cells, row, width, settings) {
  const vertical =
      settings.writingMode && settings.writingMode !== "horizontal-tb",
    dy = vertical ? 0 : -row * settings.lineHeight,
    dx = vertical
      ? (settings.writingMode === "vertical-lr" ? -1 : 1) *
        row *
        settings.lineHeight
      : 0;
  const out = cells.map((g) => {
    const n = { ...g, x: g.x + dx, y: g.y + dy, line: g.line - row };
    if (g.drawGlyphs)
      Object.defineProperty(n, "drawGlyphs", {
        value: g.drawGlyphs.map((p) => ({ ...p, x: p.x + dx, y: p.y + dy })),
      });
    return n;
  });
  Object.defineProperties(out, {
    complex: { value: true },
    lineCount: { value: Math.max(1, ...out.map((g) => g.line + 1)) },
    overflow: { value: false },
    writingMode: { value: settings.writingMode },
  });
  return out;
}
export function layoutFlow(d, payload) {
  const runs = (
    payload.runs?.length
      ? payload.runs
      : [{ text: payload.text || "", style: payload.style || defaultStyle }]
  ).map((r) => ({
    ...r,
    text: r.text.replace(/\r\n?/g, "\n"),
    style: { ...defaultStyle, ...r.style },
  }));
  const text = runs.map((r) => r.text).join(""),
    fontSize = Math.max(1, ...runs.map((r) => r.style.size));
  const config = {
    direction: "auto",
    writingMode: "horizontal-tb",
    textOrientation: "mixed",
    language: "",
    align: "start",
    ...payload.settings,
  };
  config.lineHeight = Number(config.lineHeight) || fontSize * 1.8;
  config.baseline = Number(config.baseline) || fontSize * 1.2;
  if (config.lineHeight <= 0 || config.baseline <= 0)
    throw new Error("Line height and baseline must be positive");
  if (
    !["auto", "ltr", "rtl"].includes(config.direction) ||
    !["horizontal-tb", "vertical-rl", "vertical-lr"].includes(
      config.writingMode,
    )
  )
    throw new Error("Invalid text direction");
  if (!payload.frames?.length) throw new Error("At least one text frame is required");
  const frames = payload.frames.map((f) => ({ ...f, rect: [...f.rect] }));
  const count = d.pageCount(),
    pageSizes = new Map();
  for (const frame of frames) {
    if (!Number.isInteger(frame.page) || frame.page < 0 || frame.page >= count)
      throw new Error("A text frame page does not exist");
    if (
      !Array.isArray(frame.rect) ||
      frame.rect.length !== 4 ||
      !frame.rect.every(Number.isFinite) ||
      frame.rect[2] - frame.rect[0] < 1 ||
      frame.rect[3] - frame.rect[1] < 1
    )
      throw new Error("Text frames must have a positive width and height");
    if (!pageSizes.has(frame.page)) {
      const page = d.page(frame.page);
      const b = page.getBounds();
      pageSizes.set(frame.page, [b[2] - b[0], b[3] - b[1]]);
    }
  }
  const directions = paragraphDirections(text, config.direction),
    output = [];
  let at = 0,
    frameIndex = 0,
    pool,
    poolKey = "",
    poolRow = 0,
    poolOffset = 0;
  while (at < text.length || (!text.length && !output.length)) {
    if (frameIndex >= 1000)
      throw new Error("This text flow needs more than 1000 frames; split it into several flows");
    let frame = frames[frameIndex];
    if (!frame) {
      if (!payload.autoPages)
        return {
          frames: output,
          runs,
          text,
          settings: config,
          overset: text.length - at,
          consumed: at,
          addedPages: 0,
        };
      const previous = frames.at(-1),
        page = previous.page + 1;
      let size = pageSizes.get(previous.page);
      if (page < count) {
        const p = d.page(page);
        const b = p.getBounds();
        size = [b[2] - b[0], b[3] - b[1]];
      }
      pageSizes.set(page, size);
      const old = pageSizes.get(previous.page),
        right = old[0] - previous.rect[2],
        bottom = old[1] - previous.rect[3];
      frame = {
        page,
        rect: [
          previous.rect[0],
          previous.rect[1],
          Math.max(previous.rect[0] + 1, size[0] - right),
          Math.max(previous.rect[1] + 1, size[1] - bottom),
        ],
        angle: previous.angle || 0,
      };
      frames.push(frame);
    }
    const width = frame.rect[2] - frame.rect[0],
      height = frame.rect[3] - frame.rect[1],
      vertical = config.writingMode !== "horizontal-tb";
    const capacity = vertical
      ? Math.floor(width / config.lineHeight)
      : Math.floor(
          (height - config.baseline - fontSize * 0.25) / config.lineHeight,
        ) + 1;
    if (capacity < 1)
      throw new Error(
        `Text frame ${frameIndex + 1} cannot hold a single line; increase its ${vertical ? "width" : "height"} or reduce the font size or line height`,
      );
    const key = [width, vertical ? height : 0].join(":");
    if (!pool || key !== poolKey) {
      const paragraph = directions.find((p) => at >= p.start && at <= p.end);
      pool = layoutShaped(sliceRuns(runs, at), {
        ...config,
        width,
        frameHeight: height,
        contextDirection:
          paragraph && at > paragraph.start
            ? paragraph.level & 1
              ? "rtl"
              : "ltr"
            : undefined,
      });
      poolKey = key;
      poolRow = 0;
      poolOffset = at;
    }
    const chosen = pool.filter(
        (g) => g.line >= poolRow && g.line < poolRow + capacity,
      ),
      plan = cloneCells(chosen, poolRow, width, config);
    let end = at;
    for (const g of chosen)
      end = Math.max(end, poolOffset + (g.logicalStart || 0) + g.c.length);
    if (text.length && end <= at)
      throw new Error("The text flow made no progress; check the fonts and frame sizes");
    const size = pageSizes.get(frame.page) ||
      pageSizes.get(frames[frameIndex - 1]?.page) || [595, 842];
    output.push({
      ...frame,
      width,
      height,
      pageSize: size,
      plan,
      start: at,
      end,
    });
    at = end;
    poolRow += capacity;
    frameIndex++;
  }
  return {
    frames: output,
    runs,
    text,
    settings: config,
    overset: 0,
    consumed: at,
    addedPages: Math.max(0, Math.max(...output.map((f) => f.page)) + 1 - count),
  };
}
function removeExisting(d, id) {
  if (!id) return;
  const thread = threads(d).find((t) => t.lookup("WrivyFlowId").stringValue() === id);
  if (!thread) throw new Error("The text flow does not exist");
  const owners = new Map(),
    beads = new Set(),
    seen = new Set();
  let bead = thread.lookup("F");
  while (!bead.isAbsent() && !seen.has(refId(bead))) {
    seen.add(refId(bead));
    beads.add(refId(bead));
    const p = refId(bead.lookup("P"));
    if (!owners.has(p)) owners.set(p, new Set());
    owners.get(p).add(bead.lookup("WrivyOwner").stringValue());
    bead = bead.lookup("N");
  }
  for (let n = 0; n < d.pageCount(); n++) {
    const page = d.page(n),
      obj = page.getObject();
    const selected = owners.get(refId(obj));
    if (selected) removeOwnedText(page, selected, () => {});
    if (obj.lookup("B").holdsList())
      obj.assign(
        "B",
        list(obj.lookup("B")).filter((b) => !beads.has(refId(b))),
      );
  }
  d.getTrailer()
    .lookup("Root")
    .assign(
      "Threads",
      threads(d).filter((t) => refId(t) !== refId(thread)),
    );
}
function removeSource(d, source, helpers) {
  if (!source) return;
  const analysis = helpers.analyze(d, source.page, false),
    selected = analysis.paragraphs.filter((p) => source.ids.includes(p.id));
  if (
    !selected.length ||
    (source.originalText !== undefined &&
      selected.map((p) => p.text).join("\n") !== source.originalText)
  )
    throw new Error("The source paragraphs changed; select them again (nothing else was removed)");
  const page = d.page(source.page);
  helpers.removeParagraphs(page, selected);
}
export function createFlowContext(d, payload, helpers) {
  if (payload.id) removeExisting(d, payload.id);
  else removeSource(d, payload.source, helpers);
  return { backgrounds: new Map() };
}
/** Layout of the previewed frame's page: every linked frame on that page,
 * with glyphs mapped to page units (one main-canvas preview per page). */
function previewPlan(d, payload) {
  const layout = layoutFlow(d, payload),
    frame =
      layout.frames[
        Math.max(
          0,
          Math.min(payload.previewFrame || 0, layout.frames.length - 1),
        )
      ];
  if (!frame) return { layout };
  const glyphs = layout.frames
    .filter((f) => f.page === frame.page)
    .flatMap((f) => {
      const angle = ((f.angle || 0) * Math.PI) / 180,
        c = Math.cos(angle),
        s = Math.sin(angle),
        point = (x, y) => [
          f.rect[0] + c * x - s * y,
          f.rect[1] + s * x + c * y,
        ];
      return drawingGlyphs(f.plan).map((g) => {
        if (g.hardBreak) return g;
        const t = g.transform || [1, 0, 0, 1],
          [x, y] = point(g.x, g.y),
          result = {
            ...g,
            x,
            y,
            transform: [
              c * t[0] - s * t[1],
              s * t[0] + c * t[1],
              c * t[2] - s * t[3],
              s * t[2] + c * t[3],
            ],
          };
        if (g.underline)
          result.underline = [
            ...point(g.underline[0], g.underline[1]),
            ...point(g.underline[2], g.underline[3]),
          ];
        return result;
      });
    });
  return {
    layout,
    frame,
    glyphs,
    settings: { ...layout.settings, x: 0, y: 0, angle: 0 },
    size: { width: frame.pageSize[0], height: frame.pageSize[1] },
  };
}
/** Opaque on-screen region of the preview: the page without the flow's old
 * text, with the new layout painted on top (both preview layers in one). */
function previewRegion(d, plan, region, helpers) {
  const page =
    plan.frame.page < d.pageCount() ? d.page(plan.frame.page) : null;
  return helpers.rasterize(
    plan.size.width,
    plan.size.height,
    region,
    {},
    (dev) => {
      if (page) helpers.runPage(page, dev);
      helpers.drawGlyphs(dev, plan.glyphs, plan.settings);
    },
  );
}
export function previewFlow(d, context, payload, helpers) {
  const plan = previewPlan(d, payload),
    { layout, frame } = plan;
  if (!frame) return { frames: [], overset: layout.overset };
  const scale = Math.min(1.25, 800 / frame.pageSize[0]);
  let background = context.backgrounds.get(frame.page);
  if (!background && frame.page < d.pageCount()) {
    background = helpers.render(d, frame.page, scale);
    context.backgrounds.set(frame.page, background);
  }
  const ink = helpers.renderGlyphs(plan.glyphs, plan.settings, plan.size, scale);
  const detail = payload.detail
    ? helpers.optionalRegion(() =>
        previewRegion(d, plan, payload.detail, helpers),
      )
    : undefined;
  return {
    background,
    png: ink,
    detail,
    scale,
    page: frame.page,
    width: frame.pageSize[0],
    height: frame.pageSize[1],
    frames: layout.frames.map(({ plan, ...f }) => ({
      ...f,
      lineCount: plan.lineCount,
    })),
    overset: layout.overset,
    addedPages: layout.addedPages,
    characters: layout.text.length,
  };
}
/** Only the on-screen region of the preview (zoom / scroll without edits). */
export function previewFlowRegion(d, payload, region, helpers) {
  const plan = previewPlan(d, payload);
  return plan.frame ? previewRegion(d, plan, region, helpers) : null;
}
export function writeFlow(d, payload, helpers) {
  const layout = layoutFlow(d, payload);
  if (layout.overset)
    throw new Error(
      `${layout.overset} characters do not fit into the text frames; add frames or enable automatic continuation`,
    );
  if (payload.id) removeExisting(d, payload.id);
  else removeSource(d, payload.source, helpers);
  const id = payload.id || crypto.randomUUID(),
    originalCount = d.pageCount();
  for (const frame of layout.frames)
    while (d.pageCount() <= frame.page)
      d.insertPage(-1, d.addPage([0, 0, ...frame.pageSize], 0, {}, ""));
  const root = d.getTrailer().lookup("Root"),
    thread = d.addObject({
      WrivyFlowId: d.newString(id),
      I: { Title: d.newString(payload.title || "Continuous text flow") },
      WrivyFlowSettings: d.addStream(
        JSON.stringify({
          ...layout.settings,
          autoPages: !!payload.autoPages,
          tagged: payload.tagged !== false,
        }),
        {},
      ),
    });
  const beads = [],
    written = [];
  const previousDeferral = d._deferNewFontSubset;
  d._deferNewFontSubset = true;
  try {
    for (const frame of layout.frames) {
      const result = helpers.writeParagraph(
        d,
        frame.page,
        {
          ...layout.settings,
          page: frame.page,
          ids: [],
          runs: [],
          x: frame.rect[0],
          y: frame.rect[1],
          width: frame.width,
          frameHeight: frame.height,
          angle: frame.angle || 0,
          flowId: id,
        },
        new Map(),
        frame.plan,
      );
      const page = d.page(frame.page),
        obj = page.getObject();
      written.push({ page: frame.page, form: result.form });
      const rect = pdf.Bounds.mapped(
        frame.rect,
        pdf.Affine.inverse(page.getTransform()),
      );
      const bead = d.addObject({
        T: thread,
        P: obj,
        R: rect,
        WrivyOwner: d.newString(result.nativeId),
      });
      beads.push(bead);
      obj.assign("B", [...list(obj.lookup("B")), bead]);
    }
  } finally {
    d._deferNewFontSubset = previousDeferral;
  }
  helpers.subsetNewForms(
    d,
    written.map((w) => w.form),
  );
  if (payload.tagged !== false)
    for (const w of written) {
      const page = d.page(w.page);
      attachObjectTag(page, w.form, {
        role: "P",
        language: layout.settings.language,
      });
    }
  beads.forEach((bead, i) => {
    bead.assign("N", beads[(i + 1) % beads.length]);
    bead.assign("V", beads[(i + beads.length - 1) % beads.length]);
  });
  thread.assign("F", beads[0]);
  root.assign("Threads", [...threads(d), thread]);
  reconcileStructure(d);
  return {
    flowId: id,
    frames: layout.frames.map(({ plan, ...f }) => f),
    addedPages: layout.addedPages,
    changedPages:
      d.pageCount() === originalCount
        ? [...new Set(layout.frames.map((f) => f.page + 1))]
        : undefined,
  };
}
export function deleteFlow(d, id) {
  removeExisting(d, id);
  reconcileStructure(d);
}

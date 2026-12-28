// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Region rasters for zoomed editing surfaces.
//
// Whole-page editing bitmaps (revision previews, paragraph drafts, object and
// flow previews) are rendered at a bounded base resolution. When the reader
// zooms in, the UI asks for the part that is actually on screen at screen
// resolution, the same idea as PDF.js' detail canvas. These helpers render
// such a region straight into an RGBA buffer (no PNG round trip), so the
// worker can hand it to the UI as a transferable ImageBitmap.
import * as pdf from "./pdf/index.mjs";

/** Largest region raster, in pixels (a 4K screen with some margin). */
export const DETAIL_PIXELS = 16_777_216;
/** Highest useful resolution in pixels per page unit (≈1800 % on a 1× screen). */
export const MAX_SCALE = 24;
/** Budget for whole-page base bitmaps: posters and maps stay cheap to encode. */
export const BASE_PIXELS = 6_000_000;

const finite = (v) => typeof v === "number" && Number.isFinite(v);

/** A region raster attached to another result is an enhancement only: if it
 * cannot be rendered (bad request, memory pressure) the main result still
 * goes out and the UI keeps its base bitmap. WASM traps still propagate:
 * the worker must not be reused after one. */
export function optionalRegion(render) {
  try {
    return render() ?? undefined;
  } catch (e) {
    if (e instanceof WebAssembly.RuntimeError) throw e;
    return undefined;
  }
}

/** Base bitmap resolution for a `width × height` page: the requested scale,
 * bounded by the base pixel budget. */
export function baseScale(width, height, scale, budget = BASE_PIXELS) {
  const s = finite(scale) && scale > 0 ? scale : 1.5;
  return Math.min(s, Math.sqrt(budget / Math.max(1, width * height)));
}

/** Validated region request: `{ scale, clip, offset }`, where `offset` is
 * the sub-pixel position of the page origin on the screen's pixel grid
 * (renders then land exactly on device pixels: no resampling blur). */
export function regionOf(region) {
  const offset = Array.isArray(region?.offset) ? region.offset : [0, 0];
  if (
    !region ||
    !Array.isArray(region.clip) ||
    region.clip.length !== 4 ||
    !region.clip.every(finite) ||
    !finite(region.scale) ||
    !(region.scale > 0) ||
    offset.length !== 2 ||
    !offset.every(finite)
  )
    throw new Error("Invalid render region");
  return {
    scale: region.scale,
    clip: region.clip,
    offset: offset.map((v) => v - Math.floor(v)),
  };
}

/** Integer device-pixel box of a page-unit `clip` at `scale` (with the page
 * origin at `offset` px), inside the `width × height` page and, optionally,
 * inside `limit` (page units). `area` is the part of the page the result is
 * authoritative for: the clip clamped to the page, even where `limit`
 * leaves nothing to draw. */
export function pixelBox(region, width, height, limit) {
  const { clip, scale, offset } = regionOf(region);
  if (!(width > 0 && height > 0)) throw new Error("Invalid render region");
  const area = [
    Math.max(0, Math.min(clip[0], clip[2])),
    Math.max(0, Math.min(clip[1], clip[3])),
    Math.min(width, Math.max(clip[0], clip[2])),
    Math.min(height, Math.max(clip[1], clip[3])),
  ];
  if (area[2] - area[0] <= 0 || area[3] - area[1] <= 0) return null;
  let s = Math.min(scale, MAX_SCALE),
    f = offset;
  // Never exceed the pixel budget: fall back to a lower resolution instead
  // (no longer 1:1 with the screen, so the grid offset is moot).
  const units = (area[2] - area[0]) * (area[3] - area[1]);
  if (units * s * s > DETAIL_PIXELS) {
    s = Math.sqrt(DETAIL_PIXELS / units);
    f = [0, 0];
  }
  let r = area;
  if (limit) {
    r = [
      Math.max(area[0], limit[0]),
      Math.max(area[1], limit[1]),
      Math.min(area[2], limit[2]),
      Math.min(area[3], limit[3]),
    ];
    if (r[2] - r[0] <= 0 || r[3] - r[1] <= 0)
      return { box: null, scale: s, offset: f, area };
  }
  const W = Math.ceil(width * s + f[0]),
    H = Math.ceil(height * s + f[1]),
    box = [
      Math.max(0, Math.floor(r[0] * s + f[0])),
      Math.max(0, Math.floor(r[1] * s + f[1])),
      Math.min(W, Math.ceil(r[2] * s + f[0])),
      Math.min(H, Math.ceil(r[3] * s + f[1])),
    ];
  if (box[2] - box[0] < 1 || box[3] - box[1] < 1)
    return { box: null, scale: s, offset: f, area };
  return { box, scale: s, offset: f, area };
}

/** Engine pixmaps are premultiplied; canvas ImageData is not. */
function unpremultiply(p) {
  for (let i = 0; i < p.length; i += 4) {
    const a = p[i + 3];
    if (a && a !== 255) {
      const f = 255 / a;
      p[i] *= f;
      p[i + 1] *= f;
      p[i + 2] *= f;
    }
  }
}

function take(pix, region, alpha) {
  const [x0, y0, x1, y1] = region.box,
    w = x1 - x0,
    h = y1 - y0,
    stride = pix.getStride(),
    src = pix.pixelBytes(); // a view into the WASM heap: copy it out
  const pixels = new Uint8ClampedArray(w * h * 4);
  if (alpha) {
    if (stride === w * 4) pixels.set(src.subarray(0, w * h * 4));
    else
      for (let y = 0; y < h; y++)
        pixels.set(src.subarray(y * stride, y * stride + w * 4), y * w * 4);
    unpremultiply(pixels);
  } else {
    // RGB → opaque RGBA, one 32-bit store per pixel.
    const out = new Uint32Array(pixels.buffer),
      little = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
    for (let y = 0, o = 0; y < h; y++) {
      let i = y * stride;
      for (let x = 0; x < w; x++, i += 3, o++)
        out[o] = little
          ? 0xff000000 | (src[i + 2] << 16) | (src[i + 1] << 8) | src[i]
          : ((src[i] << 24) | (src[i + 1] << 16) | (src[i + 2] << 8) | 0xff) >>> 0;
    }
  }
  const s = region.scale,
    [fx, fy] = region.offset;
  return {
    width: w,
    height: h,
    scale: s,
    offset: region.offset,
    // page units of the pixel box: pixel i covers [i - f, i + 1 - f] / scale
    rect: [(x0 - fx) / s, (y0 - fy) / s, (x1 - fx) / s, (y1 - fy) / s],
    area: region.area,
    pixels,
  };
}

/** Renders `draw(device)` (page units) for a region request into straight
 * RGBA pixels. Opaque rasters start white, `alpha` ones transparent. Returns
 * null when the clip misses the page, and `{ empty: true, area }` when only
 * `limit` (the drawing's own bounds) misses it. */
export function rasterize(
  width,
  height,
  region,
  { alpha = false, limit = null } = {},
  draw,
) {
  const r = pixelBox(region, width, height, limit);
  if (!r) return null;
  if (!r.box)
    return { empty: true, scale: r.scale, offset: r.offset, area: r.area };
  // Opaque rasters use an RGB pixmap on white, exactly like
  // render(alpha=false): with an alpha destination the renderer leaves isolated
  // transparency groups partly transparent even over the white backdrop.
  const pix = new pdf.PixelSurface(pdf.ColorModel.rgb, r.box, alpha);
  if (alpha) pix.clear();
  else pix.clear(255);
  const dev = new pdf.RasterPainter(pix, { transform: pdf.Affine.compose(
      pdf.Affine.stretch(r.scale, r.scale),
      pdf.Affine.shift(r.offset[0], r.offset[1]),
    ) });
  draw(dev);
  dev.close();
  return take(pix, r, alpha);
}

/** Runs a loaded page (contents, annotations, widgets, like render with
 * showExtras) on `device` in page units. */
export function runPage(page, device) {
  const b = page.getBounds();
  page.paintPage(device, pdf.Affine.shift(-b[0], -b[1]));
}

/** A region of page `index`, opaque on white. */
export function renderPageRegion(d, index, region) {
  const page = d.page(index);
  const b = page.getBounds();
  return rasterize(b[2] - b[0], b[3] - b[1], region, {}, (dev) =>
    runPage(page, dev),
  );
}

// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Raster identity within the renderer's arithmetic noise.
//
// The renderer (PDFium) works in single precision: a glyph origin is rounded
// to whole pixels and path coordinates to 1/256 pixel after the transform, so
// equivalent content written differently (one string vs. per-glyph matrices
// inside an edit's form XObject) can move an edge pixel across a rounding
// boundary. That shows as an isolated one or two level difference; lost,
// duplicated, moved, restyled or reordered ink differs by far more.
import assert from "node:assert/strict";
import * as pdf from "../../runtime/engine/pdf/index.mjs";

/** Largest channel difference allowed between equivalent renderings. */
export const RASTER_NOISE = 2;
/** Share of channel values allowed to show that noise. */
export const RASTER_NOISE_SHARE = 0.002;

function decode(png) {
  const image = new pdf.BitmapSource(png),
    pix = image.decodeRaster();
  const out = {
    width: pix.getWidth(),
    height: pix.getHeight(),
    n: pix.getNumberOfComponents(),
    pixels: pix.pixelBytes().slice(),
  };
  return out;
}

/** {max, count, total} channel differences between two PNG renderings. */
export function rasterDiff(a, b) {
  const x = decode(a),
    y = decode(b);
  assert.deepEqual([x.width, x.height, x.n], [y.width, y.height, y.n], "raster geometry differs");
  let max = 0,
    count = 0;
  for (let i = 0; i < x.pixels.length; i++) {
    const d = Math.abs(x.pixels[i] - y.pixels[i]);
    if (d) {
      count++;
      if (d > max) max = d;
    }
  }
  return { max, count, total: x.pixels.length };
}

/** Assert two PNG renderings show the same page, up to rounding noise. */
export function assertSameRaster(actual, expected, message = "raster changed") {
  const { max, count, total } = rasterDiff(actual, expected);
  assert.ok(
    max <= RASTER_NOISE && count <= total * RASTER_NOISE_SHARE,
    `${message}: ${count} of ${total} channel values differ, by up to ${max}`,
  );
}

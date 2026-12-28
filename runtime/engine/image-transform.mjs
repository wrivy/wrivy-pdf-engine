// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import * as pdf from "./pdf/index.mjs";
const valid = (a, length) =>
  Array.isArray(a) && a.length === length && a.every(Number.isFinite);

/** Matrices map image coordinates to the displayed (cropped/rotated) PDF page.
 * Rotation is clockwise about the image centre. Flips use its own local axes,
 * retaining any original rotation, shear, aspect ratio and source pixels. */
export function transformedImageMatrix(matrix, rect, operation) {
  if (
    !valid(matrix, 6) ||
    Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]) < 1e-8
  )
    throw new Error("The image transform is not invertible");
  if (
    ![
      "transform",
      "move",
      "resize",
      "rotate",
      "flipH",
      "flipV",
      "replace",
      "delete",
    ].includes(operation.type)
  )
    throw new Error("Unknown image operation");
  let next = matrix.slice();
  if (operation.type === "rotate") {
    if (!Number.isFinite(operation.degrees)) throw new Error("Invalid rotation angle");
    const a = (operation.degrees * Math.PI) / 180,
      c = Math.cos(a),
      s = Math.sin(a);
    const x = matrix[4] + (matrix[0] + matrix[2]) / 2,
      y = matrix[5] + (matrix[1] + matrix[3]) / 2;
    next = pdf.Affine.compose(next, [
      c,
      s,
      -s,
      c,
      x - c * x + s * y,
      y - s * x - c * y,
    ]);
  } else if (operation.type === "flipH" || operation.type === "flipV") {
    next = pdf.Affine.compose(
      operation.type === "flipH" ? [-1, 0, 0, 1, 1, 0] : [1, 0, 0, -1, 0, 1],
      next,
    );
  }
  if (operation.rect) {
    const r = operation.rect;
    if (
      !valid(r, 4) ||
      r[2] - r[0] < 1 ||
      r[3] - r[1] < 1 ||
      rect[2] - rect[0] < 1e-8 ||
      rect[3] - rect[1] < 1e-8
    )
      throw new Error("The image must be at least 1 pt wide and high");
    const sx = (r[2] - r[0]) / (rect[2] - rect[0]),
      sy = (r[3] - r[1]) / (rect[3] - rect[1]);
    next = pdf.Affine.compose(next, [
      sx,
      0,
      0,
      sy,
      r[0] - rect[0] * sx,
      r[1] - rect[1] * sy,
    ]);
  }
  return next;
}

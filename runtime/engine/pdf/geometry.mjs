// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ISO 32000-1:2008 §8.3 2D Affine Geometry & Axis-Aligned Bounding Boxes.
 *
 * Row-vector convention:
 *   [x' y' 1] = [x y 1] * [a b 0; c d 0; e f 1]
 *   x' = x * a + y * c + e
 *   y' = x * b + y * d + f
 *
 * All calculations use native IEEE-754 64-bit double-precision Numbers.
 */

export function transformPoint(x, y, m) {
  return [
    x * m[0] + y * m[2] + m[4],
    x * m[1] + y * m[3] + m[5],
  ];
}

export function transformRect(r, m) {
  const [x0, y0, x1, y1] = r;
  const p0x = x0 * m[0] + y0 * m[2] + m[4];
  const p0y = x0 * m[1] + y0 * m[3] + m[5];
  const p1x = x1 * m[0] + y0 * m[2] + m[4];
  const p1y = x1 * m[1] + y0 * m[3] + m[5];
  const p2x = x0 * m[0] + y1 * m[2] + m[4];
  const p2y = x0 * m[1] + y1 * m[3] + m[5];
  const p3x = x1 * m[0] + y1 * m[2] + m[4];
  const p3y = x1 * m[1] + y1 * m[3] + m[5];

  return [
    Math.min(p0x, p1x, p2x, p3x),
    Math.min(p0y, p1y, p2y, p3y),
    Math.max(p0x, p1x, p2x, p3x),
    Math.max(p0y, p1y, p2y, p3y),
  ];
}

export const Affine = {
  unit: Object.freeze([1, 0, 0, 1, 0, 0]),

  stretch(sx, sy = sx) {
    return [Number(sx), 0, 0, Number(sy), 0, 0];
  },

  shift(tx, ty) {
    return [1, 0, 0, 1, Number(tx), Number(ty)];
  },

  turn(degrees) {
    const norm = ((degrees % 360) + 360) % 360;
    if (norm === 0) return [1, 0, 0, 1, 0, 0];
    if (norm === 90) return [0, 1, -1, 0, 0, 0];
    if (norm === 180) return [-1, 0, 0, -1, 0, 0];
    if (norm === 270) return [0, -1, 1, 0, 0, 0];
    const rad = (degrees * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    return [c, s, -s, c, 0, 0];
  },

  inverse(m) {
    const [a, b, c, d, e, f] = m;
    const det = a * d - b * c;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-15) {
      return m;
    }
    const invDet = 1 / det;
    return [
      d * invDet,
      -b * invDet,
      -c * invDet,
      a * invDet,
      (c * f - d * e) * invDet,
      (b * e - a * f) * invDet,
    ];
  },

  compose(p, q) {
    return [
      p[0] * q[0] + p[1] * q[2],
      p[0] * q[1] + p[1] * q[3],
      p[2] * q[0] + p[3] * q[2],
      p[2] * q[1] + p[3] * q[3],
      p[4] * q[0] + p[5] * q[2] + q[4],
      p[4] * q[1] + p[5] * q[3] + q[5],
    ];
  },

  preTranslate(m, tx, ty) {
    return [
      m[0],
      m[1],
      m[2],
      m[3],
      tx * m[0] + ty * m[2] + m[4],
      tx * m[1] + ty * m[3] + m[5],
    ];
  },
};

export const Bounds = {
  empty: Object.freeze([Infinity, Infinity, -Infinity, -Infinity]),
  infinite: Object.freeze([-Infinity, -Infinity, Infinity, Infinity]),

  hasNoArea(r) {
    return r[0] >= r[2] || r[1] >= r[3];
  },

  isOrdered(r) {
    return r[0] <= r[2] && r[1] <= r[3];
  },

  isInfinite(r) {
    return (
      Boolean(r) &&
      r[0] === -Infinity &&
      r[1] === -Infinity &&
      r[2] === Infinity &&
      r[3] === Infinity
    );
  },

  isUnbounded(r) {
    return Bounds.isInfinite(r);
  },

  mapped(r, m) {
    if (Bounds.isInfinite(r) || !Bounds.isOrdered(r)) {
      return r;
    }
    return transformRect(r, m);
  },

  union(a, b) {
    if (Bounds.isInfinite(a) || Bounds.isInfinite(b)) {
      return Bounds.infinite;
    }
    if (!Bounds.isOrdered(a)) return b;
    if (!Bounds.isOrdered(b)) return a;
    return [
      Math.min(a[0], b[0]),
      Math.min(a[1], b[1]),
      Math.max(a[2], b[2]),
      Math.max(a[3], b[3]),
    ];
  },

  intersect(a, b) {
    if (Bounds.isInfinite(a)) return b;
    if (Bounds.isInfinite(b)) return a;
    if (!Bounds.isOrdered(a) || !Bounds.isOrdered(b)) return Bounds.empty;
    const x0 = Math.max(a[0], b[0]);
    const y0 = Math.max(a[1], b[1]);
    const x1 = Math.min(a[2], b[2]);
    const y1 = Math.min(a[3], b[3]);
    if (x0 > x1 || y0 > y1) return Bounds.empty;
    return [x0, y0, x1, y1];
  },
};

export function transformDelta(dx, dy, m) {
  return [dx * m[0] + dy * m[2], dx * m[1] + dy * m[3]];
}

export function normalizeRect(r) {
  if (!r || r.length < 4) return [0, 0, 0, 0];
  const x0 = Number(r[0]) || 0;
  const y0 = Number(r[1]) || 0;
  const x1 = Number(r[2]) || 0;
  const y1 = Number(r[3]) || 0;
  return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
}

export function intersectRect(a, b) {
  const [ax0, ay0, ax1, ay1] = normalizeRect(a);
  const [bx0, by0, bx1, by1] = normalizeRect(b);
  const x0 = Math.max(ax0, bx0);
  const y0 = Math.max(ay0, by0);
  const x1 = Math.min(ax1, bx1);
  const y1 = Math.min(ay1, by1);
  if (x1 <= x0 || y1 <= y0) return null;
  return [x0, y0, x1, y1];
}

export function rectOverlaps(a, b, eps = 0) {
  const [ax0, ay0, ax1, ay1] = normalizeRect(a);
  const [bx0, by0, bx1, by1] = normalizeRect(b);
  return ax0 < bx1 - eps && ax1 > bx0 + eps && ay0 < by1 - eps && ay1 > by0 + eps;
}

export function rectContainsRect(outer, inner, eps = 1e-4) {
  const [ox0, oy0, ox1, oy1] = normalizeRect(outer);
  const [ix0, iy0, ix1, iy1] = normalizeRect(inner);
  return ix0 >= ox0 - eps && iy0 >= oy0 - eps && ix1 <= ox1 + eps && iy1 <= oy1 + eps;
}

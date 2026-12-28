// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { Affine, Bounds, transformPoint, transformRect } from "./geometry.mjs";

/**
 * Wrivy editor selection hit-box tolerance (in em units around the glyph origin)
 * for unpainted or zero-extent glyphs such as whitespace `( ) Tj`.
 */
const GLYPH_HIT_TARGET_HALF_EM = 0.01;

function cleanZero(v) {
  return v === 0 ? 0 : v;
}

function cleanRect(r) {
  return [cleanZero(r[0]), cleanZero(r[1]), cleanZero(r[2]), cleanZero(r[3])];
}

/**
 * Exact 2x2 spectral norm (largest singular value) of affine matrix `m = [a, b, c, d, e, f]`.
 * Bounds the maximum Euclidean magnification of any unit vector under `m`.
 *
 * @param {readonly number[] | null | undefined} m
 * @returns {number}
 */
export function maxMatrixScale(m) {
  if (!m) return 1;
  const a = m[0];
  const b = m[1];
  const c = m[2];
  const d = m[3];
  return 0.5 * (Math.hypot(a + d, b - c) + Math.hypot(a - d, b + c));
}

function resolveCapIndex(cap) {
  if (typeof cap === "string") {
    const idx = PenStyle.LINE_CAP.indexOf(cap);
    return idx >= 0 ? idx : 0;
  }
  const n = Number(cap) | 0;
  return n >= 0 && n <= 2 ? n : 0;
}

function resolveJoinIndex(join) {
  if (typeof join === "string") {
    const idx = PenStyle.LINE_JOIN.indexOf(join);
    return idx >= 0 ? idx : 0;
  }
  const n = Number(join) | 0;
  return n >= 0 && n <= 2 ? n : 0;
}

function extractStrokeParams(stroke) {
  if (typeof stroke === "number") {
    return {
      lineWidth: Number.isFinite(stroke) && stroke >= 0 ? stroke : 0,
      lineCap: 0,
      lineJoin: 0,
      miterLimit: 10,
    };
  }
  if (typeof stroke === "object" && stroke !== null) {
    const rawLw =
      typeof stroke.getLineWidth === "function"
        ? stroke.getLineWidth()
        : Number(stroke.lineWidth ?? 1);
    const lineWidth = Number.isFinite(rawLw) && rawLw >= 0 ? rawLw : 1;

    const lineCap =
      typeof stroke.lineCap === "number" || typeof stroke.lineCap === "string"
        ? resolveCapIndex(stroke.lineCap)
        : typeof stroke.capName === "function"
          ? resolveCapIndex(stroke.capName())
          : 0;

    const lineJoin =
      typeof stroke.lineJoin === "number" || typeof stroke.lineJoin === "string"
        ? resolveJoinIndex(stroke.lineJoin)
        : typeof stroke.joinName === "function"
          ? resolveJoinIndex(stroke.joinName())
          : 0;

    const rawMiter =
      typeof stroke.getMiterLimit === "function"
        ? stroke.getMiterLimit()
        : Number(stroke.miterLimit ?? 10);
    const miterLimit = Number.isFinite(rawMiter) && rawMiter >= 1 ? rawMiter : 10;

    return { lineWidth, lineCap, lineJoin, miterLimit };
  }
  return { lineWidth: 1, lineCap: 0, lineJoin: 0, miterLimit: 10 };
}

function hasStroke(stroke) {
  return stroke !== null && stroke !== undefined && stroke !== false;
}

/**
 * Expand an ordered device/page-space bounding box by half the stroke width
 * scaled by `maxMatrixScale(ctm)` (with a 0.5-unit hairline minimum for `0 w`).
 *
 * @param {readonly number[]} rect
 * @param {PenStyle | object | number | boolean | null | undefined} stroke
 * @param {readonly number[]} [ctm=Affine.unit]
 * @returns {number[]}
 */
export function expandBoundsForStroke(rect, stroke, ctm = Affine.unit) {
  if (Bounds.isInfinite(rect) || !Bounds.isOrdered(rect)) {
    return rect;
  }
  if (!hasStroke(stroke)) {
    return cleanRect(rect);
  }
  const { lineWidth } = extractStrokeParams(stroke);
  const scale = maxMatrixScale(ctm ?? Affine.unit);
  let pad = 0.5 * lineWidth * scale;
  if (lineWidth === 0 && scale > 0 && pad < 0.5) {
    pad = 0.5;
  }
  return cleanRect([rect[0] - pad, rect[1] - pad, rect[2] + pad, rect[3] + pad]);
}

function unitVector(dx, dy) {
  const len = Math.hypot(dx, dy);
  if (!(len > 1e-9)) return null;
  return [dx / len, dy / len];
}

function cubicStartTangent(x0, y0, x1, y1, x2, y2, x3, y3) {
  return (
    unitVector(x1 - x0, y1 - y0) ??
    unitVector(x2 - x0, y2 - y0) ??
    unitVector(x3 - x0, y3 - y0)
  );
}

function cubicEndTangent(x0, y0, x1, y1, x2, y2, x3, y3) {
  return (
    unitVector(x3 - x2, y3 - y2) ??
    unitVector(x3 - x1, y3 - y1) ??
    unitVector(x3 - x0, y3 - y0)
  );
}

/**
 * Compute the axis-aligned bounding box of `path` transformed by `ctm`.
 *
 * - When `path` is empty, returns `[0, 0, 0, 0]`.
 * - When `stroke` is null/falsy, encloses all path endpoints and Bézier control points
 *   transformed by `ctm` (convex-hull invariance guarantees full curve containment).
 * - When `stroke` is truthy, starts from the half-width stroke envelope and walks each
 *   subpath in user space prior to `ctm` to include exact ISO 32000-1 §8.4.3.3
 *   projecting square-cap corners (`cap === 2`) and §8.4.3.4 miter-join apices
 *   (`join === 0` within `miterLimit`).
 *
 * @param {VectorShape | null | undefined} path
 * @param {PenStyle | object | number | boolean | null | undefined} [stroke=null]
 * @param {readonly number[]} [ctm=Affine.unit]
 * @returns {[number, number, number, number]}
 */
export function computePathBounds(path, stroke = null, ctm = Affine.unit) {
  if (!path || path.isEmpty() || path.coords.length < 2) {
    return [0, 0, 0, 0];
  }

  const m = ctm ?? Affine.unit;
  const coords = path.coords;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < coords.length; i += 2) {
    const [tx, ty] = transformPoint(coords[i], coords[i + 1], m);
    if (tx < minX) minX = tx;
    if (tx > maxX) maxX = tx;
    if (ty < minY) minY = ty;
    if (ty > maxY) maxY = ty;
  }

  if (!(minX <= maxX && minY <= maxY)) {
    return [0, 0, 0, 0];
  }

  const baseRect = [minX, minY, maxX, maxY];
  if (!hasStroke(stroke)) {
    return cleanRect(baseRect);
  }

  const expanded = expandBoundsForStroke(baseRect, stroke, m);
  let outX0 = expanded[0];
  let outY0 = expanded[1];
  let outX1 = expanded[2];
  let outY1 = expanded[3];

  const { lineWidth, lineCap, lineJoin, miterLimit } = extractStrokeParams(stroke);
  if (!(lineWidth > 0) || (lineCap !== 2 && lineJoin !== 0)) {
    return cleanRect([outX0, outY0, outX1, outY1]);
  }

  const hw = 0.5 * lineWidth;
  const miterLimitSq = miterLimit * miterLimit;

  const includeTransformed = (ux, uy) => {
    const [px, py] = transformPoint(ux, uy, m);
    if (px < outX0) outX0 = px;
    if (px > outX1) outX1 = px;
    if (py < outY0) outY0 = py;
    if (py > outY1) outY1 = py;
  };

  const includeMiterJoin = (vx, vy, u1x, u1y, u2x, u2y) => {
    const cross = u1x * u2y - u1y * u2x;
    if (Math.abs(cross) <= 1e-9) return;
    // Let alpha be the interior angle between -u1 and u2:
    //   2 * sin^2(alpha / 2) = 1 - cos(alpha) = 1 + (u1 . u2)
    // ISO 32000-1 §8.4.3.4: miterLength / lineWidth = 1 / sin(alpha / 2) <= miterLimit
    //   <=> 2 / (1 + u1 . u2) <= miterLimit^2
    const denom = 1 + (u1x * u2x + u1y * u2y);
    if (denom <= 1e-12 || denom * miterLimitSq < 2 - 1e-12) {
      return;
    }
    const side = cross > 0 ? 1 : -1;
    // Outer unit normals n1 = (side * u1y, -side * u1x), n2 = (side * u2y, -side * u2x);
    // Exact outer edge intersection: V + hw * (n1 + n2) / (1 + n1 . n2).
    const offsetX = (hw * side * (u1y + u2y)) / denom;
    const offsetY = (-hw * side * (u1x + u2x)) / denom;
    includeTransformed(vx + offsetX, vy + offsetY);
  };

  const flushSubpath = (segs, closed) => {
    if (segs.length === 0) return;

    if (!closed && lineCap === 2) {
      const first = segs[0];
      const sTx = first.u0x;
      const sTy = first.u0y;
      const sNx = -sTy;
      const sNy = sTx;
      includeTransformed(
        first.x0 - hw * sTx + hw * sNx,
        first.y0 - hw * sTy + hw * sNy,
      );
      includeTransformed(
        first.x0 - hw * sTx - hw * sNx,
        first.y0 - hw * sTy - hw * sNy,
      );

      const last = segs[segs.length - 1];
      const eTx = last.u1x;
      const eTy = last.u1y;
      const eNx = -eTy;
      const eNy = eTx;
      includeTransformed(
        last.x1 + hw * eTx + hw * eNx,
        last.y1 + hw * eTy + hw * eNy,
      );
      includeTransformed(
        last.x1 + hw * eTx - hw * eNx,
        last.y1 + hw * eTy - hw * eNy,
      );
    }

    if (lineJoin === 0) {
      for (let k = 0; k + 1 < segs.length; k++) {
        const a = segs[k];
        const b = segs[k + 1];
        includeMiterJoin(a.x1, a.y1, a.u1x, a.u1y, b.u0x, b.u0y);
      }
      if (closed) {
        const last = segs[segs.length - 1];
        const first = segs[0];
        if (Math.hypot(last.x1 - first.x0, last.y1 - first.y0) <= 1e-6) {
          includeMiterJoin(first.x0, first.y0, last.u1x, last.u1y, first.u0x, first.u0y);
        }
      }
    }
  };

  const cmds = path.cmds;
  let ci = 0;
  let startX = 0;
  let startY = 0;
  let curX = 0;
  let curY = 0;
  let segs = [];

  for (let i = 0; i < cmds.length; i++) {
    const cmd = cmds[i];
    if (cmd === VectorShape.MOVE) {
      if (segs.length > 0) {
        flushSubpath(segs, false);
        segs = [];
      }
      const mx = coords[ci];
      const my = coords[ci + 1];
      ci += 2;
      startX = mx;
      startY = my;
      curX = mx;
      curY = my;
    } else if (cmd === VectorShape.LINE) {
      const lx = coords[ci];
      const ly = coords[ci + 1];
      ci += 2;
      const u = unitVector(lx - curX, ly - curY);
      if (u) {
        segs.push({
          x0: curX,
          y0: curY,
          x1: lx,
          y1: ly,
          u0x: u[0],
          u0y: u[1],
          u1x: u[0],
          u1y: u[1],
        });
      }
      curX = lx;
      curY = ly;
    } else if (cmd === VectorShape.CURVE) {
      const x1 = coords[ci];
      const y1 = coords[ci + 1];
      const x2 = coords[ci + 2];
      const y2 = coords[ci + 3];
      const x3 = coords[ci + 4];
      const y3 = coords[ci + 5];
      ci += 6;
      const u0 = cubicStartTangent(curX, curY, x1, y1, x2, y2, x3, y3);
      const u1 = cubicEndTangent(curX, curY, x1, y1, x2, y2, x3, y3);
      if (u0 && u1) {
        segs.push({
          x0: curX,
          y0: curY,
          x1: x3,
          y1: y3,
          u0x: u0[0],
          u0y: u0[1],
          u1x: u1[0],
          u1y: u1[1],
        });
      }
      curX = x3;
      curY = y3;
    } else if (cmd === VectorShape.CLOSE) {
      const uClose = unitVector(startX - curX, startY - curY);
      if (uClose) {
        segs.push({
          x0: curX,
          y0: curY,
          x1: startX,
          y1: startY,
          u0x: uClose[0],
          u0y: uClose[1],
          u1x: uClose[0],
          u1y: uClose[1],
        });
      }
      if (segs.length > 0) {
        flushSubpath(segs, true);
        segs = [];
      }
      curX = startX;
      curY = startY;
    }
  }

  if (segs.length > 0) {
    flushSubpath(segs, false);
  }

  return cleanRect([outX0, outY0, outX1, outY1]);
}

export class VectorShape {
  static MOVE = 0;
  static LINE = 1;
  static CURVE = 2;
  static CLOSE = 3;

  constructor() {
    this.cmds = [];
    this.coords = [];
    this._curX = 0;
    this._curY = 0;
    this._startX = 0;
    this._startY = 0;
    this._hasCur = false;
    this._lastCmd = -1;
  }

  getCurrentPoint() {
    return this._hasCur ? [this._curX, this._curY] : null;
  }

  moveTo(x, y) {
    const nx = Number(x);
    const ny = Number(y);
    if (this._lastCmd === VectorShape.MOVE) {
      this.coords[this.coords.length - 2] = nx;
      this.coords[this.coords.length - 1] = ny;
    } else {
      this.cmds.push(VectorShape.MOVE);
      this.coords.push(nx, ny);
    }
    this._curX = nx;
    this._curY = ny;
    this._startX = nx;
    this._startY = ny;
    this._hasCur = true;
    this._lastCmd = VectorShape.MOVE;
    return this;
  }

  lineTo(x, y) {
    const nx = Number(x);
    const ny = Number(y);
    if (!this._hasCur) {
      return this.moveTo(nx, ny);
    }
    // ISO 32000-1 §8.5.3.2: retain zero-length lineTo immediately after MOVE
    // so round caps paint a dot; elide consecutive duplicate non-MOVE lineTos.
    if (
      this._lastCmd !== VectorShape.MOVE &&
      nx === this._curX &&
      ny === this._curY
    ) {
      return this;
    }
    this.cmds.push(VectorShape.LINE);
    this.coords.push(nx, ny);
    this._curX = nx;
    this._curY = ny;
    this._lastCmd = VectorShape.LINE;
    return this;
  }

  curveTo(x1, y1, x2, y2, x3, y3) {
    const nx1 = Number(x1);
    const ny1 = Number(y1);
    const nx2 = Number(x2);
    const ny2 = Number(y2);
    const nx3 = Number(x3);
    const ny3 = Number(y3);
    if (!this._hasCur) {
      this.moveTo(nx1, ny1);
    }
    this.cmds.push(VectorShape.CURVE);
    this.coords.push(nx1, ny1, nx2, ny2, nx3, ny3);
    this._curX = nx3;
    this._curY = ny3;
    this._lastCmd = VectorShape.CURVE;
    return this;
  }

  curveToV(x2, y2, x3, y3) {
    if (!this._hasCur) {
      this.moveTo(x2, y2);
    }
    return this.curveTo(this._curX, this._curY, x2, y2, x3, y3);
  }

  curveToY(x1, y1, x3, y3) {
    return this.curveTo(x1, y1, x3, y3, x3, y3);
  }

  closePath() {
    if (!this._hasCur || this._lastCmd === VectorShape.CLOSE) {
      return this;
    }
    this.cmds.push(VectorShape.CLOSE);
    this._curX = this._startX;
    this._curY = this._startY;
    this._lastCmd = VectorShape.CLOSE;
    return this;
  }

  rect(x0, y0, x1, y1) {
    this.moveTo(x0, y0);
    this.lineTo(x1, y0);
    this.lineTo(x1, y1);
    this.lineTo(x0, y1);
    this.closePath();
    return this;
  }

  isEmpty() {
    return this.cmds.length === 0;
  }

  walk(visitor = {}) {
    let ci = 0;
    for (let i = 0; i < this.cmds.length; i++) {
      const cmd = this.cmds[i];
      if (cmd === VectorShape.MOVE) {
        visitor.moveTo?.(this.coords[ci], this.coords[ci + 1]);
        ci += 2;
      } else if (cmd === VectorShape.LINE) {
        visitor.lineTo?.(this.coords[ci], this.coords[ci + 1]);
        ci += 2;
      } else if (cmd === VectorShape.CURVE) {
        visitor.curveTo?.(
          this.coords[ci],
          this.coords[ci + 1],
          this.coords[ci + 2],
          this.coords[ci + 3],
          this.coords[ci + 4],
          this.coords[ci + 5],
        );
        ci += 6;
      } else if (cmd === VectorShape.CLOSE) {
        visitor.closePath?.();
      }
    }
  }

  transform(m) {
    for (let i = 0; i < this.coords.length; i += 2) {
      const x = this.coords[i];
      const y = this.coords[i + 1];
      this.coords[i] = x * m[0] + y * m[2] + m[4];
      this.coords[i + 1] = x * m[1] + y * m[3] + m[5];
    }
    if (this._hasCur) {
      const [cx, cy] = transformPoint(this._curX, this._curY, m);
      const [sx, sy] = transformPoint(this._startX, this._startY, m);
      this._curX = cx;
      this._curY = cy;
      this._startX = sx;
      this._startY = sy;
    }
    return this;
  }

  clone() {
    const copy = new VectorShape();
    copy.cmds = this.cmds.slice();
    copy.coords = this.coords.slice();
    copy._curX = this._curX;
    copy._curY = this._curY;
    copy._startX = this._startX;
    copy._startY = this._startY;
    copy._hasCur = this._hasCur;
    copy._lastCmd = this._lastCmd;
    return copy;
  }

  getBounds(stroke = null, ctm = Affine.unit) {
    return computePathBounds(this, stroke, ctm);
  }
}

export class PenStyle {
  static LINE_CAP = ["butt", "round", "square"];
  static LINE_JOIN = ["miter", "round", "bevel"];

  constructor({
    lineWidth = 1,
    lineCap = 0,
    lineJoin = 0,
    miterLimit = 10,
    dashPhase = 0,
    dashes = [],
  } = {}) {
    this.lineWidth = Number(lineWidth);
    this.lineCap = resolveCapIndex(lineCap);
    this.lineJoin = resolveJoinIndex(lineJoin);
    this.miterLimit = Number(miterLimit);
    this.dashPhase = Number(dashPhase);
    this.dashes = dashes ? Array.from(dashes, Number) : [];
  }

  getLineWidth() {
    return this.lineWidth;
  }

  capName() {
    return PenStyle.LINE_CAP[this.lineCap] ?? "butt";
  }

  joinName() {
    return PenStyle.LINE_JOIN[this.lineJoin] ?? "miter";
  }

  getMiterLimit() {
    return this.miterLimit;
  }

  getDashPhase() {
    return this.dashPhase;
  }

  getDashPattern() {
    return this.dashes.length === 0 ? null : this.dashes.slice();
  }

  clone() {
    return new PenStyle({
      lineWidth: this.lineWidth,
      lineCap: this.lineCap,
      lineJoin: this.lineJoin,
      miterLimit: this.miterLimit,
      dashPhase: this.dashPhase,
      dashes: this.dashes.slice(),
    });
  }
}

function queryGlyphEmBox(font, gid, wmode) {
  if (!font) return null;
  const proto = Object.getPrototypeOf(font);
  const customGlyphBounds =
    typeof font.glyphBounds === "function" &&
    (Object.hasOwn(font, "glyphBounds") ||
      Boolean(
        proto &&
          Object.hasOwn(proto, "glyphBounds") &&
          !Object.hasOwn(proto, "glyphBox"),
      ));
  if (customGlyphBounds) {
    return font.glyphBounds(gid, wmode);
  }
  if (typeof font.glyphBox === "function") {
    return font.glyphBox(gid);
  }
  if (typeof font.glyphBBox === "function") {
    return font.glyphBBox(gid);
  }
  if (typeof font.glyphBounds === "function") {
    return font.glyphBounds(gid, wmode);
  }
  if (Array.isArray(font.bbox) && font.bbox.length === 4) {
    return font.bbox;
  }
  return null;
}

export class GlyphRun {
  constructor() {
    this.spans = [];
  }

  showGlyph(font, trm, gid, unicode, wmode = 0, bidi = 0, info) {
    const wm = wmode | 0;
    const bd = bidi | 0;
    const dir = info?.dir ?? 2;
    const lang = info?.lang ?? "";

    let span = this.spans.length > 0 ? this.spans[this.spans.length - 1] : null;
    if (
      !span ||
      span.font !== font ||
      span.wmode !== wm ||
      span.bidi !== bd ||
      span.lang !== lang ||
      span.trm[0] !== trm[0] ||
      span.trm[1] !== trm[1] ||
      span.trm[2] !== trm[2] ||
      span.trm[3] !== trm[3]
    ) {
      span = {
        font,
        trm: [trm[0], trm[1], trm[2], trm[3], 0, 0],
        wmode: wm,
        bidi: bd,
        dir,
        lang,
        items: [],
      };
      this.spans.push(span);
    }

    const adv =
      info?.adv ??
      (gid >= 0 && font && typeof font.glyphAdvance === "function"
        ? font.glyphAdvance(gid, wm)
        : 0);

    span.items.push({
      x: trm[4],
      y: trm[5],
      gid,
      ucs: unicode,
      code: info?.code,
      len: info?.len,
      cid: info?.cid,
      adv,
    });
  }

  showString(font, trm, str, wmode = 0) {
    const m = [trm[0], trm[1], trm[2], trm[3], trm[4], trm[5]];
    const wm = wmode | 0;
    for (const ch of str) {
      const u = ch.codePointAt(0);
      const gid =
        font && typeof font.glyphForCodePoint === "function"
          ? font.glyphForCodePoint(u)
          : u;
      const adv =
        gid >= 0 && font && typeof font.glyphAdvance === "function"
          ? font.glyphAdvance(gid, wm)
          : 0;
      this.showGlyph(font, m, gid, u, wm, 0, { adv });
      if (wm) {
        m[4] -= adv * m[2];
        m[5] -= adv * m[3];
      } else {
        m[4] += adv * m[0];
        m[5] += adv * m[1];
      }
    }
    return m;
  }

  isEmpty() {
    for (let i = 0; i < this.spans.length; i++) {
      if (this.spans[i].items.length > 0) return false;
    }
    return true;
  }

  walk(visitor = {}) {
    for (let i = 0; i < this.spans.length; i++) {
      const span = this.spans[i];
      visitor.beginSpan?.(span);
      for (let j = 0; j < span.items.length; j++) {
        const item = span.items[j];
        const glyphTrm = [
          span.trm[0],
          span.trm[1],
          span.trm[2],
          span.trm[3],
          item.x,
          item.y,
        ];
        visitor.showGlyph?.(
          span.font,
          glyphTrm,
          item.gid,
          item.ucs,
          span.wmode,
          span.bidi,
          item,
          span,
        );
      }
      visitor.endSpan?.(span);
    }
  }

  getBounds(stroke = null, ctm = Affine.unit) {
    if (this.isEmpty()) {
      return Bounds.empty;
    }
    const mCtm = ctm ?? Affine.unit;
    const pad = GLYPH_HIT_TARGET_HALF_EM;
    let bounds = Bounds.empty;

    for (let i = 0; i < this.spans.length; i++) {
      const span = this.spans[i];
      const font = span.font;
      for (let j = 0; j < span.items.length; j++) {
        const item = span.items[j];
        const rawBox = queryGlyphEmBox(font, item.gid, span.wmode);
        const box = rawBox && Bounds.isOrdered(rawBox) ? rawBox : [0, 0, 0, 0];
        const padded = [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
        const gm = [
          span.trm[0],
          span.trm[1],
          span.trm[2],
          span.trm[3],
          item.x,
          item.y,
        ];
        const total = Affine.compose(gm, mCtm);
        bounds = Bounds.union(bounds, transformRect(padded, total));
      }
    }

    if (!Bounds.isOrdered(bounds)) {
      return Bounds.empty;
    }
    const result = hasStroke(stroke) ? expandBoundsForStroke(bounds, stroke, mCtm) : bounds;
    return cleanRect(result);
  }

  clone() {
    const copy = new GlyphRun();
    copy.spans = this.spans.map((span) => ({
      font: span.font,
      trm: span.trm.slice(),
      wmode: span.wmode,
      bidi: span.bidi,
      dir: span.dir,
      lang: span.lang,
      items: span.items.map((it) => ({ ...it })),
    }));
    return copy;
  }
}

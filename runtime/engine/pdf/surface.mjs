// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { ColorModel } from "./colorspace.mjs";
import { zlibSync } from "../vendor/fflate.mjs";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(typeBytes, dataBytes) {
  let c = 0xffffffff;
  for (let i = 0; i < typeBytes.length; i++) {
    c = CRC32_TABLE[(c ^ typeBytes[i]) & 0xff] ^ (c >>> 8);
  }
  for (let i = 0; i < dataBytes.length; i++) {
    c = CRC32_TABLE[(c ^ dataBytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writeU32BE(buf, off, val) {
  buf[off] = (val >>> 24) & 0xff;
  buf[off + 1] = (val >>> 16) & 0xff;
  buf[off + 2] = (val >>> 8) & 0xff;
  buf[off + 3] = val & 0xff;
}

function makeChunk(typeStr, data) {
  const typeBytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) typeBytes[i] = typeStr.charCodeAt(i);
  const chunk = new Uint8Array(12 + data.length);
  writeU32BE(chunk, 0, data.length);
  chunk.set(typeBytes, 4);
  chunk.set(data, 8);
  writeU32BE(chunk, 8 + data.length, crc32(typeBytes, data));
  return chunk;
}

export class PixelSurface {
  constructor(colorspace, bbox, alpha = false) {
    const x = bbox[0] | 0;
    const y = bbox[1] | 0;
    const w = Math.max(0, (bbox[2] | 0) - x);
    const h = Math.max(0, (bbox[3] | 0) - y);

    this.colorspace = colorspace ?? null;
    this.x = x;
    this.y = y;
    this.w = w;
    this.h = h;
    this.alpha = !!alpha || !this.colorspace;
    this.n = (this.colorspace ? this.colorspace.n : 0) + (this.alpha ? 1 : 0);
    this.stride = this.w * this.n;
    this.samples = new Uint8ClampedArray(this.stride * this.h);
    this.xres = 72;
    this.yres = 72;
  }

  getX() {
    return this.x;
  }

  getY() {
    return this.y;
  }

  getWidth() {
    return this.w;
  }

  getHeight() {
    return this.h;
  }

  getStride() {
    return this.stride;
  }

  getNumberOfComponents() {
    return this.n;
  }

  getAlpha() {
    return this.alpha;
  }

  getColorSpace() {
    return this.colorspace;
  }

  getBounds() {
    return [this.x, this.y, this.x + this.w, this.y + this.h];
  }

  pixelBytes() {
    return new Uint8Array(
      this.samples.buffer,
      this.samples.byteOffset,
      this.samples.byteLength,
    );
  }

  getXResolution() {
    return this.xres;
  }

  getYResolution() {
    return this.yres;
  }

  setResolution(x, y = x) {
    this.xres = Number(x);
    this.yres = Number(y);
  }

  clear(value) {
    this.samples.fill(value === undefined ? 0 : value);
  }

  invert() {
    const s = this.samples;
    if (!this.colorspace) {
      for (let i = 0; i < s.length; i++) {
        s[i] = 255 - s[i];
      }
      return;
    }
    const cn = this.colorspace.n;
    const step = this.n;
    if (this.alpha) {
      for (let i = 0; i < s.length; i += step) {
        const a = s[i + cn];
        for (let k = 0; k < cn; k++) {
          s[i + k] = Math.max(0, a - s[i + k]);
        }
      }
    } else {
      for (let i = 0; i < s.length; i++) {
        s[i] = 255 - s[i];
      }
    }
  }

  clone() {
    const copy = new PixelSurface(
      this.colorspace,
      [this.x, this.y, this.x + this.w, this.y + this.h],
      this.alpha,
    );
    copy.samples.set(this.samples);
    copy.xres = this.xres;
    copy.yres = this.yres;
    return copy;
  }

  asPNG() {
    return encodePNG(this);
  }
}

function unpremultiplyByte(c, a) {
  if (a === 0) return 0;
  if (a >= 255) return c;
  const v = Math.round((c * 255) / a);
  return v > 255 ? 255 : v;
}

export function encodePNG(surface) {
  const w = Math.max(1, surface.getWidth());
  const h = Math.max(1, surface.getHeight());
  const srcW = surface.getWidth();
  const srcH = surface.getHeight();
  const cs = surface.getColorSpace() ?? null;
  const hasAlpha = surface.getAlpha();
  const src = surface.samples;
  const srcN = surface.getNumberOfComponents();

  let colorType;
  let outChannels;
  if (!cs) {
    // Alpha-only stencil mask encoded as 8-bit grayscale
    colorType = 0;
    outChannels = 1;
  } else if (cs.n === 1 && !cs.isIndexed() && !cs.isDeviceN()) {
    colorType = hasAlpha ? 4 : 0;
    outChannels = hasAlpha ? 2 : 1;
  } else {
    // RGB, CMYK (converted to RGB), Lab, Indexed, Separation, DeviceN
    colorType = hasAlpha ? 6 : 2;
    outChannels = hasAlpha ? 4 : 3;
  }

  const rowStride = 1 + w * outChannels;
  const rawScanlines = new Uint8Array(rowStride * h);

  if (srcW > 0 && srcH > 0) {
    const isCMYK = cs ? cs.isCMYK() : false;
    const isDirectRGB = cs ? cs.isRGB() && cs.n === 3 : false;
    const isDirectGray = cs ? cs.isGray() && cs.n === 1 : false;

    for (let y = 0; y < srcH; y++) {
      const dstRow = y * rowStride;
      rawScanlines[dstRow] = 0; // Filter type 0 (None)
      let sOff = y * surface.getStride();
      let dOff = dstRow + 1;

      for (let x = 0; x < srcW; x++) {
        if (!cs) {
          rawScanlines[dOff] = src[sOff];
        } else if (isDirectGray) {
          if (hasAlpha) {
            const a = src[sOff + 1];
            rawScanlines[dOff] = unpremultiplyByte(src[sOff], a);
            rawScanlines[dOff + 1] = a;
          } else {
            rawScanlines[dOff] = src[sOff];
          }
        } else if (isDirectRGB) {
          if (hasAlpha) {
            const a = src[sOff + 3];
            rawScanlines[dOff] = unpremultiplyByte(src[sOff], a);
            rawScanlines[dOff + 1] = unpremultiplyByte(src[sOff + 1], a);
            rawScanlines[dOff + 2] = unpremultiplyByte(src[sOff + 2], a);
            rawScanlines[dOff + 3] = a;
          } else {
            rawScanlines[dOff] = src[sOff];
            rawScanlines[dOff + 1] = src[sOff + 1];
            rawScanlines[dOff + 2] = src[sOff + 2];
          }
        } else if (isCMYK) {
          const a = hasAlpha ? src[sOff + 4] : 255;
          const c = hasAlpha ? unpremultiplyByte(src[sOff], a) : src[sOff];
          const m = hasAlpha ? unpremultiplyByte(src[sOff + 1], a) : src[sOff + 1];
          const yv = hasAlpha ? unpremultiplyByte(src[sOff + 2], a) : src[sOff + 2];
          const k = hasAlpha ? unpremultiplyByte(src[sOff + 3], a) : src[sOff + 3];
          const invK = 255 - k;
          rawScanlines[dOff] = Math.round(((255 - c) * invK) / 255);
          rawScanlines[dOff + 1] = Math.round(((255 - m) * invK) / 255);
          rawScanlines[dOff + 2] = Math.round(((255 - yv) * invK) / 255);
          if (hasAlpha) rawScanlines[dOff + 3] = a;
        } else {
          const a = hasAlpha ? src[sOff + cs.n] : 255;
          const comps = new Array(cs.n);
          for (let k = 0; k < cs.n; k++) {
            const b = hasAlpha ? unpremultiplyByte(src[sOff + k], a) : src[sOff + k];
            comps[k] = cs.isIndexed() ? b : b / 255;
          }
          const [rf, gf, bf] =
            typeof cs.toRGB === "function"
              ? cs.toRGB(comps)
              : ColorModel.rgb.toRGB(comps);
          rawScanlines[dOff] = Math.round(rf * 255);
          rawScanlines[dOff + 1] = Math.round(gf * 255);
          rawScanlines[dOff + 2] = Math.round(bf * 255);
          if (hasAlpha) rawScanlines[dOff + 3] = a;
        }
        sOff += srcN;
        dOff += outChannels;
      }
    }
  }

  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, w);
  writeU32BE(ihdr, 4, h);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const chunks = [makeChunk("IHDR", ihdr)];

  const xres = surface.getXResolution();
  const yres = surface.getYResolution();
  if (xres > 0 && yres > 0 && (xres !== 72 || yres !== 72)) {
    const phys = new Uint8Array(9);
    writeU32BE(phys, 0, Math.round(xres / 0.0254));
    writeU32BE(phys, 4, Math.round(yres / 0.0254));
    phys[8] = 1; // pixels per meter
    chunks.push(makeChunk("pHYs", phys));
  }

  const compressed = zlibSync(rawScanlines);
  chunks.push(makeChunk("IDAT", compressed));
  chunks.push(makeChunk("IEND", new Uint8Array(0)));

  let totalLen = 8;
  for (let i = 0; i < chunks.length; i++) totalLen += chunks[i].length;

  const png = new Uint8Array(totalLen);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  let pos = 8;
  for (let i = 0; i < chunks.length; i++) {
    png.set(chunks[i], pos);
    pos += chunks[i].length;
  }
  return png;
}

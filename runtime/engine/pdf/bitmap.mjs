// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { ColorModel, loadColorSpace } from "./colorspace.mjs";
import { PixelSurface } from "./surface.mjs";
import { IMAGE_FILTERS, filterList, decodeStream, inflate } from "./filters.mjs";
import { asBytes } from "./bytes.mjs";

let registeredImageDecoder = null;

export function setImageDecoder(fn) {
  registeredImageDecoder = typeof fn === "function" ? fn : null;
}

function isPdfVal(v) {
  return Boolean(v && typeof v === "object" && typeof v.dereference === "function" && "t" in v);
}

function deref(doc, val) {
  if (val == null || typeof val !== "object") return val;
  if (isPdfVal(val)) {
    const d = val.dereference();
    if (d.isAbsent()) return undefined;
    if (d.holdsBoolean()) return d.boolValue();
    if (d.holdsNumber()) return d.numberValue();
    return d;
  }
  if (typeof val.resolve === "function") return val.resolve(doc);
  return val;
}

function getDictVal(doc, obj, key, altKey = null) {
  if (isPdfVal(obj)) {
    const d = obj.dereference();
    if (!d.holdsDictionary()) return undefined;
    let v = d.lookup(key);
    if (v.isAbsent() && altKey) v = d.lookup(altKey);
    if (v.isAbsent()) return undefined;
    if (v.holdsBoolean()) return v.boolValue();
    if (v.holdsNumber()) return v.numberValue();
    return v;
  }
  const resolved = deref(doc, obj);
  if (!resolved || typeof resolved !== "object") return undefined;
  const dict = resolved.dict && typeof resolved.dict === "object" ? resolved.dict : resolved;
  const lookup = (k) => {
    if (!k) return undefined;
    if (typeof dict.get === "function") {
      const v = dict.get(k);
      return v !== undefined ? v : dict.get("/" + k);
    }
    if (dict.entries instanceof Map) {
      const v = dict.entries.get(k);
      return v !== undefined ? v : dict.entries.get("/" + k);
    }
    return dict[k] !== undefined ? dict[k] : dict["/" + k];
  };
  let val = lookup(key);
  if (val === undefined && altKey) val = lookup(altKey);
  return deref(doc, val);
}

function toArray(doc, val) {
  if (isPdfVal(val)) {
    const r = val.dereference();
    if (!r.holdsList()) return null;
    const out = new Array(r.length);
    for (let i = 0; i < r.length; i++) out[i] = r.lookup(i);
    return out;
  }
  const resolved = deref(doc, val);
  if (Array.isArray(resolved)) return resolved;
  if (resolved && Array.isArray(resolved.items)) return resolved.items;
  if (resolved && Array.isArray(resolved.array)) return resolved.array;
  return null;
}

function readU32BE(bytes, off) {
  return (
    ((bytes[off] << 24) |
      (bytes[off + 1] << 16) |
      (bytes[off + 2] << 8) |
      bytes[off + 3]) >>>
    0
  );
}

function readU16BE(bytes, off) {
  return (bytes[off] << 8) | bytes[off + 1];
}

export function jpegInfo(input) {
  const bytes = asBytes(input);
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }

  let xres = 72;
  let yres = 72;
  let adobeTransform = null;
  let pos = 2;

  while (pos + 1 < bytes.length) {
    if (bytes[pos] !== 0xff) {
      pos++;
      continue;
    }
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.length) break;
    const marker = bytes[pos++];

    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }
    if (pos + 2 > bytes.length) break;
    const segLen = readU16BE(bytes, pos);
    if (segLen < 2 || pos + segLen > bytes.length) break;
    const segStart = pos + 2;

    if (
      marker === 0xe0 &&
      segLen >= 16 &&
      bytes[segStart] === 0x4a &&
      bytes[segStart + 1] === 0x46 &&
      bytes[segStart + 2] === 0x49 &&
      bytes[segStart + 3] === 0x46 &&
      bytes[segStart + 4] === 0x00
    ) {
      const units = bytes[segStart + 7];
      const xd = readU16BE(bytes, segStart + 8);
      const yd = readU16BE(bytes, segStart + 10);
      if (units === 1 && xd > 0 && yd > 0) {
        xres = xd;
        yres = yd;
      } else if (units === 2 && xd > 0 && yd > 0) {
        xres = Math.round(xd * 2.54);
        yres = Math.round(yd * 2.54);
      }
    } else if (
      marker === 0xee &&
      segLen >= 14 &&
      bytes[segStart] === 0x41 &&
      bytes[segStart + 1] === 0x64 &&
      bytes[segStart + 2] === 0x6f &&
      bytes[segStart + 3] === 0x62 &&
      bytes[segStart + 4] === 0x65
    ) {
      adobeTransform = bytes[segStart + 11];
    } else if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc &&
      segLen >= 8
    ) {
      const bpc = bytes[segStart];
      const height = readU16BE(bytes, segStart + 1);
      const width = readU16BE(bytes, segStart + 3);
      const components = bytes[segStart + 5];
      const colorspace =
        components === 1
          ? ColorModel.gray
          : components === 4
            ? ColorModel.cmyk
            : ColorModel.rgb;
      return {
        width,
        height,
        components,
        bpc,
        colorspace,
        xres,
        yres,
        progressive: marker === 0xc2,
        adobeTransform,
      };
    }

    pos += segLen;
  }

  return null;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterPass(src, offset, width, height, channels, bitDepth) {
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
  const out = new Uint8Array(rowBytes * height);
  let pos = offset;

  for (let y = 0; y < height; y++) {
    const filterType = src[pos++];
    const dRow = y * rowBytes;
    const pRow = (y - 1) * rowBytes;
    for (let i = 0; i < rowBytes; i++) {
      const x = src[pos++] ?? 0;
      const a = i >= bpp ? out[dRow + i - bpp] : 0;
      const b = y > 0 ? out[pRow + i] : 0;
      const c = y > 0 && i >= bpp ? out[pRow + i - bpp] : 0;
      let val = x;
      if (filterType === 1) val = (x + a) & 0xff;
      else if (filterType === 2) val = (x + b) & 0xff;
      else if (filterType === 3) val = (x + ((a + b) >>> 1)) & 0xff;
      else if (filterType === 4) val = (x + paeth(a, b, c)) & 0xff;
      out[dRow + i] = val;
    }
  }

  return { data: out, nextOffset: pos, rowBytes };
}

function readSampleAt(rowBuf, rowOff, sampleIdx, bitDepth) {
  if (bitDepth === 8) return rowBuf[rowOff + sampleIdx];
  if (bitDepth === 16) {
    const p = rowOff + sampleIdx * 2;
    return (rowBuf[p] << 8) | rowBuf[p + 1];
  }
  const bitPos = sampleIdx * bitDepth;
  const byteIdx = rowOff + (bitPos >>> 3);
  const shift = 8 - bitDepth - (bitPos & 7);
  const mask = (1 << bitDepth) - 1;
  return (rowBuf[byteIdx] >>> shift) & mask;
}

export function decodePNG(input) {
  const bytes = asBytes(input);
  if (
    bytes.length < 33 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    throw new Error("Invalid PNG signature");
  }

  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 2;
  let interlace = 0;
  let plte = null;
  let trns = null;
  let xres = 72;
  let yres = 72;
  const idatParts = [];

  let pos = 8;
  while (pos + 8 <= bytes.length) {
    const len = readU32BE(bytes, pos);
    const type = String.fromCharCode(
      bytes[pos + 4],
      bytes[pos + 5],
      bytes[pos + 6],
      bytes[pos + 7],
    );
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd > bytes.length) break;
    const chunk = bytes.subarray(dataStart, dataEnd);

    if (type === "IHDR") {
      width = readU32BE(chunk, 0);
      height = readU32BE(chunk, 4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      interlace = chunk[12];
    } else if (type === "PLTE") {
      plte = chunk;
    } else if (type === "tRNS") {
      trns = chunk;
    } else if (type === "pHYs" && len >= 9) {
      if (chunk[8] === 1) {
        const ppux = readU32BE(chunk, 0);
        const ppuy = readU32BE(chunk, 4);
        if (ppux > 0) xres = Math.round(ppux * 0.0254);
        if (ppuy > 0) yres = Math.round(ppuy * 0.0254);
      }
    } else if (type === "IDAT") {
      idatParts.push(chunk);
    } else if (type === "IEND") {
      break;
    }

    pos = dataEnd + 4; // skip CRC
  }

  let totalIdat = 0;
  for (let i = 0; i < idatParts.length; i++) totalIdat += idatParts[i].length;
  const idatBytes = new Uint8Array(totalIdat);
  let idatOff = 0;
  for (let i = 0; i < idatParts.length; i++) {
    idatBytes.set(idatParts[i], idatOff);
    idatOff += idatParts[i].length;
  }

  const decompressed = inflate(idatBytes);

  const channels =
    colorType === 0
      ? 1
      : colorType === 2
        ? 3
        : colorType === 3
          ? 1
          : colorType === 4
            ? 2
            : 4;

  const isGrayOut = colorType === 0 || colorType === 4;
  const hasAlpha = colorType === 4 || colorType === 6 || trns !== null;
  const outCS = isGrayOut ? ColorModel.gray : ColorModel.rgb;
  const surface = new PixelSurface(outCS, [0, 0, width, height], hasAlpha);
  surface.setResolution(xres, yres);
  const dst = surface.samples;
  const dstStride = surface.getStride();
  const dstN = surface.getNumberOfComponents();

  const maxVal = (1 << bitDepth) - 1;
  const scaleTo8 = (v) =>
    bitDepth === 8
      ? v
      : bitDepth === 16
        ? Math.round((v * 255) / 65535)
        : Math.round((v * 255) / maxVal);

  const trnsGray =
    colorType === 0 && trns && trns.length >= 2 ? readU16BE(trns, 0) : -1;
  const trnsR =
    colorType === 2 && trns && trns.length >= 6 ? readU16BE(trns, 0) : -1;
  const trnsG =
    colorType === 2 && trns && trns.length >= 6 ? readU16BE(trns, 2) : -1;
  const trnsB =
    colorType === 2 && trns && trns.length >= 6 ? readU16BE(trns, 4) : -1;

  const writePixel = (px, py, rowBuf, rowOff, sx) => {
    const dIdx = py * dstStride + px * dstN;
    if (colorType === 0) {
      const rawG = readSampleAt(rowBuf, rowOff, sx, bitDepth);
      const g = scaleTo8(rawG);
      if (hasAlpha) {
        const a = rawG === trnsGray ? 0 : 255;
        dst[dIdx] = a === 255 ? g : 0;
        dst[dIdx + 1] = a;
      } else {
        dst[dIdx] = g;
      }
    } else if (colorType === 4) {
      const g = scaleTo8(readSampleAt(rowBuf, rowOff, sx * 2, bitDepth));
      const a = scaleTo8(readSampleAt(rowBuf, rowOff, sx * 2 + 1, bitDepth));
      dst[dIdx] = a === 255 ? g : Math.round((g * a) / 255);
      dst[dIdx + 1] = a;
    } else if (colorType === 2) {
      const rRaw = readSampleAt(rowBuf, rowOff, sx * 3, bitDepth);
      const gRaw = readSampleAt(rowBuf, rowOff, sx * 3 + 1, bitDepth);
      const bRaw = readSampleAt(rowBuf, rowOff, sx * 3 + 2, bitDepth);
      const r = scaleTo8(rRaw);
      const g = scaleTo8(gRaw);
      const b = scaleTo8(bRaw);
      if (hasAlpha) {
        const a =
          rRaw === trnsR && gRaw === trnsG && bRaw === trnsB ? 0 : 255;
        dst[dIdx] = a === 255 ? r : 0;
        dst[dIdx + 1] = a === 255 ? g : 0;
        dst[dIdx + 2] = a === 255 ? b : 0;
        dst[dIdx + 3] = a;
      } else {
        dst[dIdx] = r;
        dst[dIdx + 1] = g;
        dst[dIdx + 2] = b;
      }
    } else if (colorType === 6) {
      const r = scaleTo8(readSampleAt(rowBuf, rowOff, sx * 4, bitDepth));
      const g = scaleTo8(readSampleAt(rowBuf, rowOff, sx * 4 + 1, bitDepth));
      const b = scaleTo8(readSampleAt(rowBuf, rowOff, sx * 4 + 2, bitDepth));
      const a = scaleTo8(readSampleAt(rowBuf, rowOff, sx * 4 + 3, bitDepth));
      dst[dIdx] = a === 255 ? r : Math.round((r * a) / 255);
      dst[dIdx + 1] = a === 255 ? g : Math.round((g * a) / 255);
      dst[dIdx + 2] = a === 255 ? b : Math.round((b * a) / 255);
      dst[dIdx + 3] = a;
    } else if (colorType === 3) {
      const idx = readSampleAt(rowBuf, rowOff, sx, bitDepth);
      const r = plte ? (plte[idx * 3] ?? 0) : 0;
      const g = plte ? (plte[idx * 3 + 1] ?? 0) : 0;
      const b = plte ? (plte[idx * 3 + 2] ?? 0) : 0;
      if (hasAlpha) {
        const a = trns && idx < trns.length ? trns[idx] : 255;
        dst[dIdx] = a === 255 ? r : Math.round((r * a) / 255);
        dst[dIdx + 1] = a === 255 ? g : Math.round((g * a) / 255);
        dst[dIdx + 2] = a === 255 ? b : Math.round((b * a) / 255);
        dst[dIdx + 3] = a;
      } else {
        dst[dIdx] = r;
        dst[dIdx + 1] = g;
        dst[dIdx + 2] = b;
      }
    }
  };

  if (interlace === 0) {
    const { data, rowBytes } = unfilterPass(
      decompressed,
      0,
      width,
      height,
      channels,
      bitDepth,
    );
    for (let y = 0; y < height; y++) {
      const rOff = y * rowBytes;
      for (let x = 0; x < width; x++) {
        writePixel(x, y, data, rOff, x);
      }
    }
  } else {
    // Adam7 7-pass deinterlacing
    const X0 = [0, 4, 0, 2, 0, 1, 0];
    const Y0 = [0, 0, 4, 0, 2, 0, 1];
    const DX = [8, 8, 4, 4, 2, 2, 1];
    const DY = [8, 8, 4, 4, 2, 2, 1];
    let streamOff = 0;
    for (let pass = 0; pass < 7; pass++) {
      const pw = Math.ceil((width - X0[pass]) / DX[pass]);
      const ph = Math.ceil((height - Y0[pass]) / DY[pass]);
      if (pw <= 0 || ph <= 0) continue;
      const { data, nextOffset, rowBytes } = unfilterPass(
        decompressed,
        streamOff,
        pw,
        ph,
        channels,
        bitDepth,
      );
      streamOff = nextOffset;
      for (let sy = 0; sy < ph; sy++) {
        const py = Y0[pass] + sy * DY[pass];
        const rOff = sy * rowBytes;
        for (let sx = 0; sx < pw; sx++) {
          const px = X0[pass] + sx * DX[pass];
          writePixel(px, py, data, rOff, sx);
        }
      }
    }
  }

  return surface;
}

function decodeAsciiHex(bytes) {
  const nibbles = [];
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (c === 0x3e) break; // '>'
    if (c >= 0x30 && c <= 0x39) nibbles.push(c - 0x30);
    else if (c >= 0x41 && c <= 0x46) nibbles.push(c - 0x41 + 10);
    else if (c >= 0x61 && c <= 0x66) nibbles.push(c - 0x61 + 10);
  }
  if (nibbles.length & 1) nibbles.push(0);
  const out = new Uint8Array(nibbles.length >>> 1);
  for (let i = 0; i < out.length; i++) {
    out[i] = (nibbles[i * 2] << 4) | nibbles[i * 2 + 1];
  }
  return out;
}

function decodeAscii85(bytes) {
  const out = [];
  const tuple = [];
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (c === 0x7e) break; // '~>'
    if (c <= 0x20) continue;
    if (c === 0x7a && tuple.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    if (c >= 0x21 && c <= 0x75) {
      tuple.push(c - 0x21);
      if (tuple.length === 5) {
        let v = 0;
        for (let k = 0; k < 5; k++) v = v * 85 + tuple[k];
        out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
        tuple.length = 0;
      }
    }
  }
  if (tuple.length >= 2) {
    const count = tuple.length;
    while (tuple.length < 5) tuple.push(84);
    let v = 0;
    for (let k = 0; k < 5; k++) v = v * 85 + tuple[k];
    const tmp = [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
    for (let k = 0; k < count - 1; k++) out.push(tmp[k]);
  }
  return Uint8Array.from(out);
}

function decodeRunLength(bytes) {
  const out = [];
  let i = 0;
  while (i < bytes.length) {
    const len = bytes[i++];
    if (len === 128) break;
    if (len < 128) {
      const count = len + 1;
      for (let k = 0; k < count && i < bytes.length; k++) out.push(bytes[i++]);
    } else if (i < bytes.length) {
      const count = 257 - len;
      const val = bytes[i++];
      for (let k = 0; k < count; k++) out.push(val);
    }
  }
  return Uint8Array.from(out);
}

function decodeJpegWithFallback(bytes) {
  const info = jpegInfo(bytes);
  if (registeredImageDecoder) {
    const res = registeredImageDecoder(bytes, info);
    if (res instanceof PixelSurface) {
      return res;
    }
    if (res && typeof res === "object" && (res.samples || res.data)) {
      const w = res.width ?? info?.width ?? 1;
      const h = res.height ?? info?.height ?? 1;
      const alpha = !!res.alpha;
      const cs =
        res.colorspace ??
        info?.colorspace ??
        (res.channels === 1 ? ColorModel.gray : ColorModel.rgb);
      const surf = new PixelSurface(cs, [0, 0, w, h], alpha);
      surf.samples.set(asBytes(res.samples ?? res.data).subarray(0, surf.samples.length));
      if (info) surf.setResolution(info.xres, info.yres);
      return surf;
    }
  }
  const w = info?.width ?? 1;
  const h = info?.height ?? 1;
  const cs = info?.colorspace ?? ColorModel.rgb;
  const surf = new PixelSurface(cs, [0, 0, w, h], false);
  if (info) surf.setResolution(info.xres, info.yres);
  return surf;
}

export class BitmapSource {
  constructor(arg0, arg1 = null, arg2 = null) {
    this.doc = null;
    this.obj = null;
    this.inline = null;
    this._surface = null;
    this._mask = null;
    this._maskOverride = undefined;
    this._bytes = null;
    this._resources = null;
    this._fileInfo = null;

    if (arg0 instanceof PixelSurface) {
      this.kind = "pixmap";
      this._surface = arg0;
      if (arg1 instanceof BitmapSource) {
        this._mask = arg1;
      } else if (arg1 instanceof PixelSurface) {
        this._mask = new BitmapSource(arg1);
      }
    } else if (
      arg0 instanceof Uint8Array ||
      ArrayBuffer.isView(arg0) ||
      arg0 instanceof ArrayBuffer ||
      (arg0 && typeof arg0.asUint8Array === "function") ||
      Array.isArray(arg0) ||
      typeof arg0 === "string"
    ) {
      this.kind = "file";
      this._bytes = asBytes(arg0);
      this._parseFileHeader();
    } else if (arg0 && arg0.__inlineInit) {
      this.kind = "inline";
      this.inline = {
        dict: arg0.dict,
        data: asBytes(arg0.data),
        resources: arg0.resources ?? null,
      };
      this._resources = arg0.resources ?? null;
    } else {
      this.kind = "pdf";
      this.doc = arg0 ?? null;
      this.obj = isPdfVal(arg1) ? arg1 : deref(this.doc, arg1);
      this._resources = arg2 ?? null;
    }
  }

  static fromInline(dictMap, dataBytes, resources = null) {
    return new BitmapSource({
      __inlineInit: true,
      dict: dictMap,
      data: dataBytes,
      resources,
    });
  }

  _parseFileHeader() {
    const b = this._bytes;
    if (
      b.length >= 26 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47 &&
      b[4] === 0x0d &&
      b[5] === 0x0a &&
      b[6] === 0x1a &&
      b[7] === 0x0a
    ) {
      const width = readU32BE(b, 16);
      const height = readU32BE(b, 20);
      const bpc = b[24];
      const ct = b[25];
      if (!width || !height) throw new Error("unrecognized image format");
      const cs = ct === 0 || ct === 4 ? ColorModel.gray : ColorModel.rgb;
      this._fileInfo = { width, height, bpc, colorspace: cs, xres: 72, yres: 72, format: "png" };
      return;
    }
    if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
      const j = jpegInfo(b);
      if (!j || !j.width || !j.height) throw new Error("unrecognized image format");
      this._fileInfo = { ...j, format: "jpeg" };
      return;
    }
    throw new Error("unrecognized image format");
  }

  _dict() {
    if (this.kind === "inline") return this.inline.dict;
    if (this.kind === "pdf") return isPdfVal(this.obj) ? this.obj.dereference() : this.obj;
    return null;
  }

  get width() {
    return this.getWidth();
  }

  get height() {
    return this.getHeight();
  }

  get colorspace() {
    return this.getColorSpace();
  }

  get isMask() {
    return this.getImageMask();
  }

  get mask() {
    return this._maskOverride !== undefined ? this._maskOverride : this.getMask();
  }

  set mask(v) {
    this._maskOverride = v;
  }

  getWidth() {
    if (this.kind === "pixmap") return this._surface.getWidth();
    if (this.kind === "file") return this._fileInfo?.width ?? 0;
    return Number(getDictVal(this.doc, this._dict(), "Width", "W") ?? 0) | 0;
  }

  getHeight() {
    if (this.kind === "pixmap") return this._surface.getHeight();
    if (this.kind === "file") return this._fileInfo?.height ?? 0;
    return Number(getDictVal(this.doc, this._dict(), "Height", "H") ?? 0) | 0;
  }

  getXResolution() {
    if (this.kind === "pixmap") return this._surface.getXResolution();
    if (this.kind === "file") return this._fileInfo?.xres ?? 72;
    return 72;
  }

  getYResolution() {
    if (this.kind === "pixmap") return this._surface.getYResolution();
    if (this.kind === "file") return this._fileInfo?.yres ?? 72;
    return 72;
  }

  getImageMask() {
    if (this.kind === "pixmap") return this._surface.getColorSpace() === null;
    if (this.kind === "file") return false;
    return !!getDictVal(this.doc, this._dict(), "ImageMask", "IM");
  }

  getInterpolate() {
    if (this.kind === "pixmap" || this.kind === "file") return false;
    return !!getDictVal(this.doc, this._dict(), "Interpolate", "I");
  }

  getColorSpace() {
    if (this.kind === "pixmap") return this._surface.getColorSpace();
    if (this.kind === "file") return this._fileInfo?.colorspace ?? ColorModel.rgb;
    if (this.getImageMask()) return null;
    const csObj = getDictVal(this.doc, this._dict(), "ColorSpace", "CS");
    if (!csObj) return ColorModel.gray;
    return loadColorSpace(this.doc, csObj, this._resources) ?? ColorModel.rgb;
  }

  getNumberOfComponents() {
    if (this.kind === "pixmap") return this._surface.getNumberOfComponents();
    if (this.getImageMask()) return 1;
    const cs = this.getColorSpace();
    return cs ? cs.getNumberOfComponents() : 0;
  }

  getBitsPerComponent() {
    if (this.kind === "pixmap") return 8;
    if (this.kind === "file") return this._fileInfo?.bpc ?? 8;
    if (this.getImageMask()) {
      return Number(getDictVal(this.doc, this._dict(), "BitsPerComponent", "BPC") ?? 1) | 0;
    }
    return Number(getDictVal(this.doc, this._dict(), "BitsPerComponent", "BPC") ?? 8) | 0;
  }

  getMask() {
    if (this._maskOverride !== undefined) return this._maskOverride;
    if (this.kind === "pixmap") return this._mask;
    if (this.kind !== "pdf") return null;
    const dict = this._dict();
    if (!dict) return null;
    const smask = getDictVal(this.doc, dict, "SMask");
    if (smask && (isPdfVal(smask) ? smask.hasStream() : typeof smask === "object" && !Array.isArray(smask))) {
      return new BitmapSource(this.doc, smask, this._resources);
    }
    const mask = getDictVal(this.doc, dict, "Mask");
    if (mask && (isPdfVal(mask) ? mask.hasStream() : typeof mask === "object" && !Array.isArray(mask) && !Array.isArray(mask.items))) {
      return new BitmapSource(this.doc, mask, this._resources);
    }
    return null;
  }

  _extractStreamBytes() {
    const dict = this._dict();
    const { names: filters } = filterList(dict);
    const hasCodec = filters.some((f) => IMAGE_FILTERS.has(f));

    if (this.kind === "inline") {
      const raw = this.inline.data;
      if (filters.length === 0) return { bytes: raw, hasCodec: false };
      const decoded = decodeStream(raw, dict);
      return { bytes: decoded, hasCodec };
    }

    const o = this.obj;
    if (isPdfVal(o)) {
      const target = o.dereference();
      if (hasCodec) {
        return { bytes: target.decodedBytes().asUint8Array(), hasCodec: true };
      }
      return { bytes: target.decodedBytes().asUint8Array(), hasCodec: false };
    }

    let bytes;
    let alreadyDecoded = false;
    if (o instanceof Uint8Array) {
      bytes = o;
    } else if (typeof o?.decode === "function") {
      bytes = asBytes(o.decode());
      alreadyDecoded = true;
    } else if (typeof o?.getBytes === "function") {
      bytes = asBytes(o.getBytes());
      alreadyDecoded = true;
    } else {
      bytes = asBytes(o?.bytes ?? o?.data ?? o?.content ?? new Uint8Array(0));
      alreadyDecoded = !o?.isRaw && filters.length === 0;
    }
    if (!alreadyDecoded && filters.length > 0) {
      bytes = decodeStream(bytes, dict);
    }
    return { bytes, hasCodec };
  }

  /**
   * Direct JS sample decoding when no image codec (DCT/JPX/JBIG2/CCITT) is needed;
   * returns `null` when codec decoding via `registeredImageDecoder` is required.
   */
  _samples() {
    if (this.kind === "pixmap") return this._surface;
    if (this.kind === "file") {
      if (this._fileInfo?.format === "png") {
        const surf = decodePNG(this._bytes);
        this._fileInfo.xres = surf.getXResolution();
        this._fileInfo.yres = surf.getYResolution();
        return surf;
      }
      return null;
    }
    const { bytes, hasCodec } = this._extractStreamBytes();
    if (hasCodec) return null;
    return this._decodeRawSamples(bytes);
  }

  _decodeRawSamples(bytes) {
    const w = this.getWidth();
    const h = this.getHeight();
    const bpc = this.getBitsPerComponent();
    const isMask = this.getImageMask();
    const dict = this._dict();
    const decodeRaw = toArray(this.doc, getDictVal(this.doc, dict, "Decode", "D"));

    if (isMask) {
      const d0 = decodeRaw && decodeRaw.length >= 2 ? Number(deref(this.doc, decodeRaw[0])) : 0;
      const d1 = decodeRaw && decodeRaw.length >= 2 ? Number(deref(this.doc, decodeRaw[1])) : 1;
      const surf = new PixelSurface(null, [0, 0, w, h], true);
      const dst = surf.samples;
      const rowBytes = Math.ceil((w * bpc) / 8);
      const maxS = (1 << bpc) - 1;

      for (let y = 0; y < h; y++) {
        const rOff = y * rowBytes;
        for (let x = 0; x < w; x++) {
          const s = readSampleAt(bytes, rOff, x, bpc);
          const norm = maxS > 0 ? s / maxS : 0;
          const mapped = d0 + norm * (d1 - d0);
          dst[y * w + x] = Math.round((1 - Math.max(0, Math.min(1, mapped))) * 255);
        }
      }
      return surf;
    }

    const cs = this.getColorSpace() ?? ColorModel.gray;
    const n = cs.getNumberOfComponents();
    const maxS = bpc === 16 ? 65535 : (1 << bpc) - 1;

    let decodeArr;
    if (decodeRaw && decodeRaw.length >= n * 2) {
      decodeArr = decodeRaw.slice(0, n * 2).map((x) => Number(deref(this.doc, x)));
    } else if (cs.isIndexed()) {
      decodeArr = [0, maxS];
    } else if (cs.isLab()) {
      const r = cs.range ?? [-100, 100, -100, 100];
      decodeArr = [0, 100, r[0], r[1], r[2], r[3]];
    } else if (cs.range && cs.range.length >= n * 2) {
      decodeArr = cs.range.slice(0, n * 2);
    } else {
      decodeArr = new Array(n * 2).fill(0).map((_, i) => i & 1);
    }

    const maskObj = getDictVal(this.doc, dict, "Mask");
    const colorKeyArr = toArray(this.doc, maskObj);
    const colorKeys =
      colorKeyArr && colorKeyArr.length >= n * 2
        ? colorKeyArr.slice(0, n * 2).map((x) => Number(deref(this.doc, x)))
        : null;

    const rowBytes = Math.ceil((w * n * bpc) / 8);

    if (cs.isIndexed() && cs.base && cs.lookup) {
      const baseCS = cs.base;
      const bn = baseCS.n;
      const hasAlpha = colorKeys !== null;
      const surf = new PixelSurface(baseCS, [0, 0, w, h], hasAlpha);
      const dst = surf.samples;
      const dstN = surf.getNumberOfComponents();
      const hival = cs.hival ?? 255;

      for (let y = 0; y < h; y++) {
        const rOff = y * rowBytes;
        for (let x = 0; x < w; x++) {
          const rawIdx = readSampleAt(bytes, rOff, x, bpc);
          const norm = maxS > 0 ? rawIdx / maxS : 0;
          const mapped = decodeArr[0] + norm * (decodeArr[1] - decodeArr[0]);
          const idx = Math.max(0, Math.min(hival, Math.round(mapped)));
          const dIdx = (y * w + x) * dstN;
          const masked = colorKeys && rawIdx >= colorKeys[0] && rawIdx <= colorKeys[1];
          const a = masked ? 0 : 255;
          for (let k = 0; k < bn; k++) {
            const c = cs.lookup[idx * bn + k] ?? 0;
            dst[dIdx + k] = a === 255 ? c : 0;
          }
          if (hasAlpha) dst[dIdx + bn] = a;
        }
      }
      return surf;
    }

    const hasAlpha = colorKeys !== null;
    const surf = new PixelSurface(cs, [0, 0, w, h], hasAlpha);
    const dst = surf.samples;
    const dstN = surf.getNumberOfComponents();
    const rawSamples = new Array(n);

    for (let y = 0; y < h; y++) {
      const rOff = y * rowBytes;
      for (let x = 0; x < w; x++) {
        let masked = colorKeys !== null;
        const dIdx = (y * w + x) * dstN;
        for (let k = 0; k < n; k++) {
          const s = readSampleAt(bytes, rOff, x * n + k, bpc);
          rawSamples[k] = s;
          if (colorKeys && (s < colorKeys[2 * k] || s > colorKeys[2 * k + 1])) {
            masked = false;
          }
        }
        const a = masked ? 0 : 255;
        for (let k = 0; k < n; k++) {
          const norm = maxS > 0 ? rawSamples[k] / maxS : 0;
          const dMin = decodeArr[2 * k];
          const dMax = decodeArr[2 * k + 1];
          let mapped = dMin + norm * (dMax - dMin);
          if (cs.isLab()) {
            if (k === 0) mapped /= 100;
            else {
              const r = cs.range ?? [-100, 100, -100, 100];
              const lo = r[(k - 1) * 2];
              const hi = r[(k - 1) * 2 + 1];
              mapped = hi === lo ? 0 : (mapped - lo) / (hi - lo);
            }
          }
          const byteVal = Math.round(Math.max(0, Math.min(1, mapped)) * 255);
          dst[dIdx + k] = a === 255 ? byteVal : 0;
        }
        if (hasAlpha) dst[dIdx + n] = a;
      }
    }

    return surf;
  }

  decodeRaster() {
    const direct = this._samples();
    if (direct) {
      const sm = this.getMask();
      if (!sm || direct.getAlpha()) return direct;
      // Composite soft-mask / stencil mask onto decoded color samples
      const maskSurf = sm.decodeRaster();
      const w = direct.getWidth(),
        h = direct.getHeight(),
        cs = direct.getColorSpace() ?? ColorModel.rgb,
        cn = cs.n;
      const out = new PixelSurface(cs, [0, 0, w, h], true);
      out.setResolution(direct.getXResolution(), direct.getYResolution());
      const srcBytes = direct.samples,
        mBytes = maskSurf.samples,
        mStride = maskSurf.getStride(),
        mN = maskSurf.getNumberOfComponents(),
        mw = maskSurf.getWidth(),
        mh = maskSurf.getHeight(),
        dst = out.samples;
      for (let y = 0; y < h; y++) {
        const my = mw && mh ? Math.min(mh - 1, Math.floor((y * mh) / h)) : 0;
        for (let x = 0; x < w; x++) {
          const mx = mw && mh ? Math.min(mw - 1, Math.floor((x * mw) / w)) : 0;
          const a = mw && mh ? mBytes[my * mStride + mx * mN + (mN - 1)] : 255;
          const si = (y * w + x) * cn,
            di = (y * w + x) * (cn + 1);
          for (let k = 0; k < cn; k++) {
            dst[di + k] = a === 255 ? srcBytes[si + k] : Math.round((srcBytes[si + k] * a) / 255);
          }
          dst[di + cn] = a;
        }
      }
      return out;
    }
    if (registeredImageDecoder) {
      const res = registeredImageDecoder(this);
      if (res instanceof PixelSurface) {
        if (this.kind === "file" && this._fileInfo) {
          res.setResolution(this._fileInfo.xres, this._fileInfo.yres);
        }
        return res;
      }
    }
    const w = Math.max(1, this.getWidth());
    const h = Math.max(1, this.getHeight());
    const cs = this.getColorSpace() ?? ColorModel.rgb;
    const surf = new PixelSurface(cs, [0, 0, w, h], false);
    surf.setResolution(this.getXResolution(), this.getYResolution());
    return surf;
  }
}

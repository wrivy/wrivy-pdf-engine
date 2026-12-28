// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { loadFunction } from "./functions.mjs";

function isPdfVal(v) {
  return Boolean(v && typeof v === "object" && typeof v.dereference === "function" && "t" in v);
}

function deref(doc, val) {
  if (val == null || typeof val !== "object") return val;
  if (isPdfVal(val)) {
    const d = val.dereference();
    if (d.isAbsent()) return null;
    if (d.holdsBoolean()) return d.boolValue();
    if (d.holdsNumber()) return d.numberValue();
    return d;
  }
  if (doc) {
    if (typeof doc.deref === "function") return doc.deref(val);
    if (typeof doc.resolve === "function") return doc.resolve(val);
  }
  if (typeof val.resolve === "function") return val.resolve(doc);
  return val;
}

function getKey(doc, obj, key) {
  const resolved = isPdfVal(obj) ? obj.dereference() : deref(doc, obj);
  if (!resolved || typeof resolved !== "object") return undefined;
  if (isPdfVal(resolved)) {
    if (!resolved.holdsDictionary()) return undefined;
    const entry = resolved.lookup(key);
    if (entry.isAbsent()) return undefined;
    return deref(doc, entry);
  }
  const dict = resolved.dict && typeof resolved.dict === "object" ? resolved.dict : resolved;
  let val;
  if (typeof dict.get === "function") {
    val = dict.get(key);
    if (val === undefined) val = dict.get("/" + key);
  } else if (dict.entries instanceof Map) {
    val = dict.entries.get(key);
    if (val === undefined) val = dict.entries.get("/" + key);
  } else {
    val = dict[key];
    if (val === undefined) val = dict["/" + key];
  }
  return deref(doc, val);
}

function nameOf(val) {
  if (!val) return null;
  if (isPdfVal(val)) return val.holdsName() ? val.nameValue() : null;
  if (typeof val === "string") return val.startsWith("/") ? val.slice(1) : val;
  if (typeof val.name === "string") return val.name;
  return null;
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
  if (isPdfVal(resolved)) return toArray(doc, resolved);
  if (Array.isArray(resolved)) return resolved;
  if (resolved && Array.isArray(resolved.items)) return resolved.items;
  if (resolved && Array.isArray(resolved.array)) return resolved.array;
  return null;
}

function numList(doc, val, fallback = null) {
  const arr = toArray(doc, val);
  if (!arr) return fallback;
  return arr.map((item) => Number(deref(doc, item)));
}

function extractLookupBytes(doc, val, expectedLen) {
  if (isPdfVal(val)) {
    const r = val.dereference();
    let raw = null;
    if (r.hasStream()) raw = r.decodedBytes().asUint8Array();
    else if (r.holdsString()) raw = r.byteValue();
    const out = new Uint8Array(Math.max(0, expectedLen));
    if (raw) out.set(raw.subarray(0, out.length));
    return out;
  }
  const resolved = deref(doc, val);
  let raw = null;
  if (resolved instanceof Uint8Array) {
    raw = resolved;
  } else if (ArrayBuffer.isView(resolved)) {
    raw = new Uint8Array(resolved.buffer, resolved.byteOffset, resolved.byteLength);
  } else if (typeof resolved === "string") {
    raw = new Uint8Array(resolved.length);
    for (let i = 0; i < resolved.length; i++) {
      raw[i] = resolved.charCodeAt(i) & 0xff;
    }
  } else if (resolved && typeof resolved === "object") {
    if (typeof resolved. decodedBytes === "function") {
      raw = resolved.decodedBytes().asUint8Array();
    } else if (typeof resolved.decode === "function") {
      raw = extractLookupBytes(null, resolved.decode(), expectedLen);
    } else if (typeof resolved.getBytes === "function") {
      raw = extractLookupBytes(null, resolved.getBytes(), expectedLen);
    } else if (resolved.bytes || resolved.data || resolved.value) {
      raw = extractLookupBytes(null, resolved.bytes ?? resolved.data ?? resolved.value, expectedLen);
    }
  }
  const out = new Uint8Array(Math.max(0, expectedLen));
  if (raw) {
    out.set(raw.subarray(0, out.length));
  }
  return out;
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

function tagSig(bytes, off) {
  return String.fromCharCode(
    bytes[off],
    bytes[off + 1],
    bytes[off + 2],
    bytes[off + 3],
  );
}

export class ColorModel {
  constructor(name, n, type, extra = {}) {
    this.name = name;
    this.n = n;
    this.type = type;
    this.pdf = extra.pdf ?? null;
    this.base = extra.base ?? null;
    this.hival = extra.hival;
    this.lookup = extra.lookup;
    this.tint = extra.tint;
    this.range = extra.range;
    this.whitePoint = extra.whitePoint;
  }

  getName() {
    return this.name;
  }

  getNumberOfComponents() {
    return this.n;
  }

  getType() {
    return this.type;
  }

  isGray() {
    return this.type === "Gray";
  }

  isRGB() {
    return this.type === "RGB";
  }

  isCMYK() {
    return this.type === "CMYK";
  }

  isIndexed() {
    return this.type === "Indexed";
  }

  isLab() {
    return this.type === "Lab";
  }

  isDeviceN() {
    return this.type === "Separation" || this.type === "DeviceN";
  }

  isSubtractive() {
    return (
      this.type === "CMYK" ||
      this.type === "Separation" ||
      this.type === "DeviceN"
    );
  }

  toRGB(components) {
    if (this.type === "Gray") {
      const g = Math.max(0, Math.min(1, Number(components[0] ?? 0)));
      return [g, g, g];
    }
    if (this.type === "RGB") {
      return [
        Math.max(0, Math.min(1, Number(components[0] ?? 0))),
        Math.max(0, Math.min(1, Number(components[1] ?? 0))),
        Math.max(0, Math.min(1, Number(components[2] ?? 0))),
      ];
    }
    if (this.type === "CMYK") {
      const c = Math.max(0, Math.min(1, Number(components[0] ?? 0)));
      const m = Math.max(0, Math.min(1, Number(components[1] ?? 0)));
      const y = Math.max(0, Math.min(1, Number(components[2] ?? 0)));
      const k = Math.max(0, Math.min(1, Number(components[3] ?? 0)));
      const invK = 1 - k;
      return [(1 - c) * invK, (1 - m) * invK, (1 - y) * invK];
    }
    if (this.type === "Lab") {
      const L = Number(components[0] ?? 0);
      const a = Number(components[1] ?? 0);
      const b = Number(components[2] ?? 0);
      const wp = this.whitePoint ?? [0.9505, 1.0, 1.089];
      const fy = (L + 16) / 116;
      const fx = fy + a / 500;
      const fz = fy - b / 200;
      const delta = 6 / 29;
      const finv = (t) =>
        t >= delta ? t * t * t : 3 * delta * delta * (t - 4 / 29);
      const X = wp[0] * finv(fx);
      const Y = wp[1] * finv(fy);
      const Z = wp[2] * finv(fz);
      const linToSrgb = (u) => {
        const c = Math.max(0, Math.min(1, u));
        return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
      };
      const rl = 3.2406 * X - 1.5372 * Y - 0.4986 * Z;
      const gl = -0.9689 * X + 1.8758 * Y + 0.0415 * Z;
      const bl = 0.0557 * X - 0.204 * Y + 1.057 * Z;
      return [linToSrgb(rl), linToSrgb(gl), linToSrgb(bl)];
    }
    if (this.type === "Indexed" && this.base && this.lookup) {
      const idx = Math.max(
        0,
        Math.min(this.hival ?? 255, Math.round(Number(components[0] ?? 0))),
      );
      const bn = this.base.n;
      const baseComps = new Array(bn);
      const r = this.base.range;
      for (let k = 0; k < bn; k++) {
        const byteVal = this.lookup[idx * bn + k] ?? 0;
        if (this.base.isLab()) {
          if (k === 0) baseComps[0] = (byteVal * 100) / 255;
          else {
            const lo = r ? r[(k - 1) * 2] : -100;
            const hi = r ? r[(k - 1) * 2 + 1] : 100;
            baseComps[k] = lo + (byteVal * (hi - lo)) / 255;
          }
        } else {
          baseComps[k] = byteVal / 255;
        }
      }
      return this.base.toRGB(baseComps);
    }
    if ((this.type === "Separation" || this.type === "DeviceN") && this.base) {
      if (this.tint) {
        const altComps = this.tint(components);
        return this.base.toRGB(altComps);
      }
      return this.base.toRGB(initialColor(this.base));
    }
    return [0, 0, 0];
  }

  static gray = new ColorModel("DeviceGray", 1, "Gray");
  static rgb = new ColorModel("DeviceRGB", 3, "RGB");
  static cmyk = new ColorModel("DeviceCMYK", 4, "CMYK");
  static lab = new ColorModel("Lab", 3, "Lab", {
    whitePoint: [0.9505, 1.0, 1.089],
    range: [-100, 100, -100, 100],
  });
}

export const NoColorSpace = new ColorModel("", 0, "None");

export function initialColor(cs) {
  if (!cs || cs.n <= 0) return [];
  if (cs.type === "CMYK") return [0, 0, 0, 1];
  if (cs.type === "Separation" || cs.type === "DeviceN") {
    return new Array(cs.n).fill(1);
  }
  return new Array(cs.n).fill(0);
}

export function iccDescription(bytes) {
  if (!bytes) return null;
  const buf =
    bytes instanceof Uint8Array
      ? bytes
      : ArrayBuffer.isView(bytes)
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : null;
  if (!buf || buf.length < 132) return null;

  const tagCount = readU32BE(buf, 128);
  if (tagCount === 0 || tagCount > 4096 || 132 + tagCount * 12 > buf.length) {
    return null;
  }

  for (let i = 0; i < tagCount; i++) {
    const entryOff = 132 + i * 12;
    if (tagSig(buf, entryOff) !== "desc") continue;
    const off = readU32BE(buf, entryOff + 4);
    const sz = readU32BE(buf, entryOff + 8);
    if (sz < 12 || off + sz > buf.length) return null;

    const kind = tagSig(buf, off);
    if (kind === "desc") {
      const asciiLen = readU32BE(buf, off + 8);
      const end = Math.min(off + sz, off + 12 + asciiLen);
      let out = "";
      for (let p = off + 12; p < end; p++) {
        if (buf[p] === 0) break;
        out += String.fromCharCode(buf[p]);
      }
      return out.trim() || null;
    }
    if (kind === "mluc" && sz >= 16) {
      const recCount = readU32BE(buf, off + 8);
      const recSize = readU32BE(buf, off + 12);
      if (recCount === 0 || recSize < 12) return null;
      let chosenIdx = 0;
      for (let r = 0; r < recCount; r++) {
        const rOff = off + 16 + r * recSize;
        if (rOff + 12 > off + sz) break;
        if (
          buf[rOff] === 0x65 &&
          buf[rOff + 1] === 0x6e &&
          buf[rOff + 2] === 0x55 &&
          buf[rOff + 3] === 0x53
        ) {
          chosenIdx = r;
          break;
        }
      }
      const rOff = off + 16 + chosenIdx * recSize;
      if (rOff + 12 > off + sz) return null;
      const byteLen = readU32BE(buf, rOff + 4);
      const strRelOff = readU32BE(buf, rOff + 8);
      const strStart = off + strRelOff;
      const strEnd = Math.min(off + sz, strStart + byteLen);
      if (strStart >= off + sz) return null;
      let out = "";
      for (let p = strStart; p + 1 < strEnd; p += 2) {
        const cu = (buf[p] << 8) | buf[p + 1];
        if (cu === 0) break;
        out += String.fromCharCode(cu);
      }
      return out.trim() || null;
    }
    if (kind === "text") {
      let out = "";
      for (let p = off + 8; p < off + sz; p++) {
        if (buf[p] === 0) break;
        out += String.fromCharCode(buf[p]);
      }
      return out.trim() || null;
    }
    return null;
  }

  return null;
}

export function loadColorSpace(doc, obj, resources = null, depth = 0) {
  if (depth > 8) return ColorModel.rgb;
  const resolved = deref(doc, obj);
  if (!resolved) return null;
  if (resolved instanceof ColorModel) return resolved;

  const directName = nameOf(resolved);
  if (directName) {
    if (directName === "DeviceGray" || directName === "G") return ColorModel.gray;
    if (directName === "DeviceRGB" || directName === "RGB") return ColorModel.rgb;
    if (directName === "DeviceCMYK" || directName === "CMYK") return ColorModel.cmyk;
    if (directName === "Pattern") {
      return new ColorModel("Pattern", 0, "Pattern");
    }
    if (resources) {
      const csDict = getKey(doc, resources, "ColorSpace");
      const entry = csDict ? getKey(doc, csDict, directName) : undefined;
      if (entry && entry !== resolved) {
        return loadColorSpace(doc, entry, resources, depth + 1);
      }
    }
    return null;
  }

  const arr = toArray(doc, resolved);
  if (!arr || arr.length === 0) return null;

  const family = nameOf(deref(doc, arr[0]));
  if (!family) return null;

  switch (family) {
    case "DeviceGray":
    case "G":
      return ColorModel.gray;

    case "DeviceRGB":
    case "RGB":
      return ColorModel.rgb;

    case "DeviceCMYK":
    case "CMYK":
      return ColorModel.cmyk;

    case "CalGray": {
      const dict = deref(doc, arr[1]);
      const wp = numList(doc, getKey(doc, dict, "WhitePoint"), [0.9505, 1, 1.089]);
      return new ColorModel("CalGray", 1, "Gray", {
        pdf: isPdfVal(obj) ? obj : resolved,
        whitePoint: wp,
      });
    }

    case "CalRGB": {
      const dict = deref(doc, arr[1]);
      const wp = numList(doc, getKey(doc, dict, "WhitePoint"), [0.9505, 1, 1.089]);
      return new ColorModel("CalRGB", 3, "RGB", {
        pdf: isPdfVal(obj) ? obj : resolved,
        whitePoint: wp,
      });
    }

    case "Lab": {
      const dict = deref(doc, arr[1]);
      const wp = numList(doc, getKey(doc, dict, "WhitePoint"), [0.9505, 1, 1.089]);
      const range = numList(doc, getKey(doc, dict, "Range"), [-100, 100, -100, 100]);
      return new ColorModel("Lab", 3, "Lab", {
        pdf: isPdfVal(obj) ? obj : resolved,
        whitePoint: wp,
        range,
      });
    }

    case "ICCBased": {
      const stream = deref(doc, arr[1]);
      const nRaw = Number(getKey(doc, stream, "N") ?? 3) | 0;
      const n = nRaw === 1 || nRaw === 4 ? nRaw : 3;
      const altObj = getKey(doc, stream, "Alternate");
      const alt =
        (altObj ? loadColorSpace(doc, altObj, resources, depth + 1) : null) ??
        (n === 1 ? ColorModel.gray : n === 4 ? ColorModel.cmyk : ColorModel.rgb);
      const range = numList(
        doc,
        getKey(doc, stream, "Range"),
        new Array(n * 2).fill(0).map((_, i) => i & 1),
      );
      const type = n === 1 ? "Gray" : n === 4 ? "CMYK" : "RGB";
      return new ColorModel(`ICCBased:${n}`, n, type, {
        pdf: isPdfVal(obj) ? obj : resolved,
        base: alt,
        range,
      });
    }

    case "Indexed":
    case "I": {
      const base =
        loadColorSpace(doc, arr[1], resources, depth + 1) ?? ColorModel.rgb;
      const hival = Math.max(
        0,
        Math.min(255, Number(deref(doc, arr[2]) ?? 255) | 0),
      );
      const lookup = extractLookupBytes(doc, arr[3], (hival + 1) * base.n);
      return new ColorModel(`Indexed:${base.name}:${hival}`, 1, "Indexed", {
        pdf: isPdfVal(obj) ? obj : resolved,
        base,
        hival,
        lookup,
      });
    }

    case "Separation": {
      const spotName = nameOf(deref(doc, arr[1])) ?? "All";
      const alt =
        loadColorSpace(doc, arr[2], resources, depth + 1) ?? ColorModel.cmyk;
      const tint = arr[3] ? loadFunction(arr[3]) : null;
      return new ColorModel(`Separation:${spotName}->${alt.name}`, 1, "Separation", {
        pdf: isPdfVal(obj) ? obj : resolved,
        base: alt,
        tint,
      });
    }

    case "DeviceN": {
      const namesArr = toArray(doc, arr[1]) ?? [];
      const names = namesArr.map((item) => nameOf(deref(doc, item)) ?? "");
      const alt =
        loadColorSpace(doc, arr[2], resources, depth + 1) ?? ColorModel.cmyk;
      const tint = arr[3] ? loadFunction(arr[3]) : null;
      return new ColorModel(
        `DeviceN:${names.join("+")}->${alt.name}`,
        names.length,
        "DeviceN",
        {
          pdf: isPdfVal(obj) ? obj : resolved,
          base: alt,
          tint,
        },
      );
    }

    case "Pattern": {
      if (arr.length >= 2 && arr[1] != null) {
        const base =
          loadColorSpace(doc, arr[1], resources, depth + 1) ?? ColorModel.rgb;
        return new ColorModel(`Pattern:${base.name}`, base.n, "Pattern", {
          pdf: isPdfVal(obj) ? obj : resolved,
          base,
        });
      }
      return new ColorModel("Pattern", 0, "Pattern", {
        pdf: isPdfVal(obj) ? obj : resolved,
      });
    }

    default:
      return null;
  }
}

// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

// Character maps: embedded CMap streams (encodings and ToUnicode), the
// predefined Identity CMaps and the named Adobe CMaps (decoded from binary
// ".bcmap" resources via bcmap.mjs), and decoding of byte strings into
// character codes with variable-length codespace ranges.
import { loadResource } from "../resources.mjs";
import { glyphList } from "./glyphlist.mjs";
import { readBinaryCMap } from "./bcmap.mjs";

/** Decode the next character code from `bytes` at `p` using variable-length codespace ranges. */
export function decodeCode(own, parent, bytes, p) {
  const ranges = own.length ? own : parent;
  if (!ranges?.length) {
    if (p + 1 >= bytes.length) return [bytes[p], 1];

    // The default two-byte code pads missing leading bytes with zero.
    const first = p < 0 ? 0 : bytes[p] ?? 0;
    const second = p + 1 < 0 ? 0 : bytes[p + 1] ?? 0;
    return [first * 256 + second, 2];
  }

  if (p < 0) return [0, 1];
  const limit = Math.min(4, bytes.length - p);
  let code = 0;
  for (let n = 1; n <= limit; n++) {
    const byte = bytes[p + (n - 1)];
    if (byte === undefined) break;
    code = code * 256 + byte;
    for (const range of ranges) {
      if (range.n === n && range.low <= code && code <= range.high) {
        return [code, n];
      }
    }
  }
  return [0, 1];
}

export class CMap {
  constructor(name = "") {
    this.name = name;
    this.wmode = 0;
    this.codespace = []; // {n, low, high}
    this.single = new Map(); // code -> cid | code points
    this.ranges = []; // [low, high, value, kind] kind: 0 cid base, 1 utf16 bytes (bf string), 2 array
    this.usecmap = null;
    this._sorted = false;
  }
  addCodespace(n, low, high) {
    this.codespace.push({ n, low, high });
  }
  mapCid(code, cid) {
    this.single.set(code, cid);
  }
  mapCidRange(low, high, cid) {
    if (high - low < 16) for (let c = low; c <= high; c++) this.single.set(c, cid + c - low);
    else this.ranges.push([low, high, cid, 0]);
    this._sorted = false;
  }
  mapUnicode(code, cps) {
    this.single.set(code, cps);
  }
  /** bfrange with a destination string: the last byte(s) increment. */
  mapUnicodeRange(low, high, bytes) {
    this.ranges.push([low, high, bytes, 1]);
    this._sorted = false;
  }
  _sort() {
    if (this._sorted) return;
    this.ranges.sort((a, b) => a[0] - b[0]);
    this._sorted = true;
  }
  _range(code) {
    this._sort();
    const r = this.ranges;
    // ranges may overlap; later definitions win, so search linearly from the
    // end among candidates (lists are short in practice), binary search first.
    let lo = 0,
      hi = r.length - 1,
      found = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (r[m][0] <= code) {
        found = m;
        lo = m + 1;
      } else hi = m - 1;
    }
    for (let i = found; i >= 0 && i > found - 64; i--) {
      if (code >= r[i][0] && code <= r[i][1]) return r[i];
    }
    return null;
  }
  /** code -> CID (undefined when unmapped). */
  lookupCid(code) {
    const s = this.single.get(code);
    if (s !== undefined) return s;
    const r = this._range(code);
    if (r) return r[2] + (code - r[0]);
    return this.usecmap ? this.usecmap.lookupCid(code) : undefined;
  }
  /** code -> array of Unicode code points (undefined when unmapped). */
  lookupUnicode(code) {
    const s = this.single.get(code);
    if (s !== undefined) return typeof s === "number" ? [s] : s;
    const r = this._range(code);
    if (r) {
      const bytes = r[2].slice();
      // increment the destination by (code - low) in its last two bytes
      let add = code - r[0];
      for (let i = bytes.length - 1; i >= 0 && add; i--) {
        const v = bytes[i] + (add & 255);
        bytes[i] = v & 255;
        add = (add >> 8) + (v >> 8);
      }
      return utf16ToCodePoints(bytes);
    }
    return this.usecmap ? this.usecmap.lookupUnicode(code) : undefined;
  }
  /** All mapped codes (for reverse lookups); calls fn(code, value). */
  forEach(fn, limit = 1 << 20) {
    if (this.usecmap) this.usecmap.forEach(fn, limit);
    let n = 0;
    for (const [lo, hi, v, kind] of this.ranges)
      for (let c = lo; c <= hi && n < limit; c++, n++) fn(c, kind === 0 ? v + c - lo : this.lookupUnicode(c));
    for (const [c, v] of this.single) fn(c, v);
  }
  /** Decode one character code at byte offset `p`; returns `[code, byteLength]`. */
  decode(bytes, p) {
    return decodeCode(this.codespace, this.usecmap ? this.usecmap.codespace : null, bytes, p);
  }
}

export function utf16ToCodePoints(bytes) {
  const out = [];
  if (bytes.length === 1) return [bytes[0]];
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const u = (bytes[i] << 8) | bytes[i + 1];
    if (u >= 0xd800 && u <= 0xdbff && i + 3 < bytes.length) {
      const l = (bytes[i + 2] << 8) | bytes[i + 3];
      if (l >= 0xdc00 && l <= 0xdfff) {
        out.push(0x10000 + ((u - 0xd800) << 10) + (l - 0xdc00));
        i += 2;
        continue;
      }
    }
    out.push(u);
  }
  if (bytes.length & 1) out.push(bytes[bytes.length - 1]);
  return out;
}

// ---------------------------------------------------------------------------
// Embedded (text) CMaps

function* cmapTokens(b) {
  const n = b.length;
  let i = 0;
  while (i < n) {
    const c = b[i];
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 0) {
      i++;
      continue;
    }
    if (c === 37) {
      while (i < n && b[i] !== 10 && b[i] !== 13) i++;
      continue;
    }
    if (c === 60 && b[i + 1] !== 60) {
      // <hex>
      const bytes = [];
      let hi = -1;
      i++;
      while (i < n && b[i] !== 62) {
        const d = b[i++];
        let v = -1;
        if (d >= 48 && d <= 57) v = d - 48;
        else if (d >= 65 && d <= 70) v = d - 55;
        else if (d >= 97 && d <= 102) v = d - 87;
        if (v < 0) continue;
        if (hi < 0) hi = v;
        else {
          bytes.push((hi << 4) | v);
          hi = -1;
        }
      }
      if (hi >= 0) bytes.push(hi << 4);
      i++;
      yield { t: "hex", v: bytes };
      continue;
    }
    if (c === 40) {
      // (literal); rare in CMaps; treat bytes literally
      const bytes = [];
      let depth = 1;
      i++;
      while (i < n && depth) {
        const d = b[i++];
        if (d === 92 && i < n) {
          const e = b[i++];
          if (e >= 48 && e <= 55) {
            let v = e - 48;
            for (let k = 0; k < 2 && b[i] >= 48 && b[i] <= 55; k++) v = v * 8 + b[i++] - 48;
            bytes.push(v & 255);
          } else bytes.push({ 110: 10, 114: 13, 116: 9, 98: 8, 102: 12 }[e] ?? e);
          continue;
        }
        if (d === 40) depth++;
        else if (d === 41 && --depth === 0) break;
        bytes.push(d);
      }
      yield { t: "hex", v: bytes };
      continue;
    }
    if (c === 91 || c === 93) {
      yield { t: c === 91 ? "[" : "]" };
      i++;
      continue;
    }
    if (c === 60 || c === 62 || c === 123 || c === 125) {
      i += c === 60 || c === 62 ? 2 : 1;
      continue; // << >> { } are irrelevant here
    }
    let j = i + 1;
    while (j < n) {
      const d = b[j];
      if (d <= 32 || d === 47 || d === 60 || d === 62 || d === 91 || d === 93 || d === 40 || d === 37 || d === 123 || d === 125) break;
      j++;
    }
    let word = "";
    for (let k = i; k < j; k++) word += String.fromCharCode(b[k]);
    i = j;
    if (word[0] === "/") yield { t: "name", v: word.slice(1) };
    else if (/^[-+]?\d+(\.\d*)?$/.test(word)) yield { t: "num", v: +word };
    else yield { t: "op", v: word };
  }
}

const bytesToInt = (a) => {
  let v = 0;
  for (const x of a) v = v * 256 + x;
  return v;
};

/** Parse an embedded CMap stream (bytes). `kind` "cid" or "unicode". */
export function parseCMap(bytes, kind = "cid") {
  const cmap = new CMap();
  const it = persistent(cmapTokens(bytes));
  const stack = [];
  for (const tk of it) {
    if (tk.t !== "op") {
      stack.push(tk);
      if (stack.length > 64) stack.shift();
      continue;
    }
    switch (tk.v) {
      case "usecmap": {
        const n = stack.pop();
        if (n?.t === "name") cmap.usecmap = getPredefinedCMap(n.v);
        break;
      }
      case "def": {
        const v = stack.pop(),
          k = stack.pop();
        if (k?.t === "name" && k.v === "WMode" && v?.t === "num") cmap.wmode = v.v;
        if (k?.t === "name" && k.v === "CMapName" && v?.t === "name") cmap.name = v.v;
        break;
      }
      case "begincodespacerange":
      case "begincidchar":
      case "begincidrange":
      case "beginbfchar":
      case "beginbfrange":
      case "beginnotdefchar":
      case "beginnotdefrange": {
        const section = tk.v.slice(5);
        stack.length = 0;
        const items = [];
        let inArray = null;
        for (const t of it) {
          if (t.t === "op" && t.v === "end" + section) break;
          if (t.t === "[") {
            inArray = [];
            continue;
          }
          if (t.t === "]") {
            items.push({ t: "arr", v: inArray });
            inArray = null;
            continue;
          }
          if (inArray) inArray.push(t);
          else items.push(t);
        }
        applySection(cmap, section, items, kind);
        break;
      }
      default:
        stack.length = 0;
    }
  }
  return cmap;
}

function applySection(cmap, section, items, kind) {
  switch (section) {
    case "codespacerange":
      for (let i = 0; i + 1 < items.length; i += 2) {
        const a = items[i],
          b = items[i + 1];
        if (a.t !== "hex" || b.t !== "hex") continue;
        cmap.addCodespace(a.v.length || 1, bytesToInt(a.v), bytesToInt(b.v));
      }
      break;
    case "cidchar":
      for (let i = 0; i + 1 < items.length; i += 2) {
        const a = items[i],
          b = items[i + 1];
        if (a.t === "hex" && b.t === "num") cmap.mapCid(bytesToInt(a.v), b.v);
      }
      break;
    case "cidrange":
      for (let i = 0; i + 2 < items.length; i += 3) {
        const a = items[i],
          b = items[i + 1],
          c = items[i + 2];
        if (a.t === "hex" && b.t === "hex" && c.t === "num")
          cmap.mapCidRange(bytesToInt(a.v), bytesToInt(b.v), c.v);
      }
      break;
    case "bfchar":
      for (let i = 0; i + 1 < items.length; i += 2) {
        const a = items[i],
          b = items[i + 1];
        if (a.t !== "hex") continue;
        const code = bytesToInt(a.v);
        if (b.t === "hex") {
          if (kind === "cid") cmap.mapCid(code, bytesToInt(b.v));
          else cmap.mapUnicode(code, utf16ToCodePoints(b.v));
        } else if (b.t === "name") {
          const u = glyphList.get(b.v);
          if (u !== undefined) cmap.mapUnicode(code, typeof u === "number" ? [u] : u);
        } else if (b.t === "num" && kind === "cid") cmap.mapCid(code, b.v);
      }
      break;
    case "bfrange":
      for (let i = 0; i + 2 < items.length; i += 3) {
        const a = items[i],
          b = items[i + 1],
          c = items[i + 2];
        if (a.t !== "hex" || b.t !== "hex") continue;
        const lo = bytesToInt(a.v),
          hi = bytesToInt(b.v);
        if (hi < lo || hi - lo > 0x10000) continue;
        if (c.t === "hex") {
          if (kind === "cid") cmap.mapCidRange(lo, hi, bytesToInt(c.v));
          else if (hi - lo < 256)
            for (let k = lo; k <= hi; k++)
              cmap.mapUnicode(k, utf16ToCodePoints(incremented(c.v, k - lo)));
          else cmap.mapUnicodeRange(lo, hi, c.v);
        } else if (c.t === "arr") {
          c.v.forEach((d, k) => {
            if (lo + k > hi || d.t !== "hex") return;
            if (kind === "cid") cmap.mapCid(lo + k, bytesToInt(d.v));
            else cmap.mapUnicode(lo + k, utf16ToCodePoints(d.v));
          });
        }
      }
      break;
    default:
      break; // notdef ranges map to CID 0 implicitly
  }
}

function incremented(bytes, add) {
  const out = bytes.slice();
  for (let i = out.length - 1; i >= 0 && add; i--) {
    const v = out[i] + (add & 255);
    out[i] = v & 255;
    add = (add >> 8) + (v >> 8);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Predefined CMaps

const predefined = new Map();

/** Identity-H/V or a named Adobe CMap (null when unknown). */
export function getPredefinedCMap(name) {
  if (predefined.has(name)) return predefined.get(name);
  let cmap = null;
  if (name === "Identity-H" || name === "Identity-V") {
    cmap = new CMap(name);
    cmap.wmode = name.endsWith("-V") ? 1 : 0;
    cmap.addCodespace(2, 0, 0xffff);
    cmap.identity = true;
    cmap.lookupCid = (code) => code;
  } else if (/^[\w.-]+$/.test(name)) {
    const data = loadResource(`cmaps/${name}.bcmap`);
    if (data) {
      try {
        cmap = readBinaryCMap(data, CMap, name, getPredefinedCMap);
      } catch {
        cmap = null;
      }
    }
  }
  predefined.set(name, cmap);
  return cmap;
}

CMap.getPredefined = getPredefinedCMap;

const ucsCache = new Map();
/** CID -> Unicode for an Adobe character collection (e.g. "Adobe-GB1"). */
export function collectionToUnicode(registry, ordering) {
  const key = `${registry}-${ordering}`;
  if (ucsCache.has(key)) return ucsCache.get(key);
  let cmap = null;
  if (registry === "Adobe" && /^(GB1|CNS1|Japan1|Korea1|KR)$/.test(ordering))
    cmap = getPredefinedCMap(`Adobe-${ordering === "KR" ? "Korea1" : ordering}-UCS2`);
  ucsCache.set(key, cmap);
  return cmap;
}

/** An iterator that a `break` in for…of does not close, so nested loops can
 * share one token stream. */
function persistent(gen) {
  return {
    next: () => gen.next(),
    return: () => ({ done: true, value: undefined }),
    [Symbol.iterator]() {
      return this;
    },
  };
}

// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

// Stream filters. Generic filters are decoded here; image codecs (DCT, JPX,
// JBIG2, CCITT) are left encoded; rendering is done by PDFium.
import { Inflate, zlibSync } from "../vendor/fflate.mjs";

export const IMAGE_FILTERS = new Set([
  "DCTDecode",
  "DCT",
  "JPXDecode",
  "JBIG2Decode",
  "CCITTFaxDecode",
  "CCF",
]);
const ABBREV = {
  AHx: "ASCIIHexDecode",
  A85: "ASCII85Decode",
  LZW: "LZWDecode",
  Fl: "FlateDecode",
  RL: "RunLengthDecode",
  CCF: "CCITTFaxDecode",
  DCT: "DCTDecode",
};
export const filterName = (n) => ABBREV[n] || n;

/** Tolerant inflate: returns whatever decodes before corruption, so a
 * broken stream keeps its partial data. */
export function inflate(data) {
  if (!data.length) return new Uint8Array(0);
  let start = 0;
  // zlib header? (CMF/FLG check)
  if (data.length >= 2 && (data[0] & 0x0f) === 8 && ((data[0] << 8) | data[1]) % 31 === 0) start = 2;
  const chunks = [];
  let total = 0;
  const run = (from) => {
    const inf = new Inflate((chunk) => {
      chunks.push(chunk);
      total += chunk.length;
    });
    try {
      inf.push(data.subarray(from), true);
      return true;
    } catch {
      return false;
    }
  };
  if (!run(start) && start === 2 && total === 0) run(0);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

export const deflate = (data, level = 6) => zlibSync(data, { level });

function asciiHex(data) {
  const out = new Uint8Array((data.length >> 1) + 1);
  let n = 0,
    hi = -1;
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (c === 0x3e) break;
    let v;
    if (c >= 48 && c <= 57) v = c - 48;
    else if (c >= 65 && c <= 70) v = c - 55;
    else if (c >= 97 && c <= 102) v = c - 87;
    else continue;
    if (hi < 0) hi = v;
    else {
      out[n++] = (hi << 4) | v;
      hi = -1;
    }
  }
  if (hi >= 0) out[n++] = hi << 4;
  return out.subarray(0, n);
}

function ascii85(data) {
  const out = new Uint8Array(Math.ceil((data.length * 4) / 5) + 4);
  let n = 0,
    count = 0,
    word = 0;
  let i = 0;
  if (data[0] === 0x3c && data[1] === 0x7e) i = 2;
  for (; i < data.length; i++) {
    const c = data[i];
    if (c === 0x7e) break;
    if (c === 0x7a && count === 0) {
      out[n++] = 0;
      out[n++] = 0;
      out[n++] = 0;
      out[n++] = 0;
      continue;
    }
    if (c < 0x21 || c > 0x75) continue;
    word = word * 85 + (c - 0x21);
    if (++count === 5) {
      out[n++] = (word >>> 24) & 255;
      out[n++] = (word >>> 16) & 255;
      out[n++] = (word >>> 8) & 255;
      out[n++] = word & 255;
      count = 0;
      word = 0;
    }
  }
  if (count > 1) {
    for (let k = count; k < 5; k++) word = word * 85 + 84;
    const bytes = [(word >>> 24) & 255, (word >>> 16) & 255, (word >>> 8) & 255, word & 255];
    for (let k = 0; k < count - 1; k++) out[n++] = bytes[k];
  }
  return out.subarray(0, n);
}

function runLength(data) {
  const out = [];
  for (let i = 0; i < data.length; ) {
    const len = data[i++];
    if (len === 128) break;
    if (len < 128) {
      for (let k = 0; k <= len && i < data.length; k++) out.push(data[i++]);
    } else {
      const v = data[i++];
      for (let k = 0; k < 257 - len; k++) out.push(v);
    }
  }
  return Uint8Array.from(out);
}

function lzw(data, early = 1) {
  const out = [];
  let dict = [],
    codeLen = 9,
    prev = null,
    bitBuf = 0,
    bitCnt = 0;
  const reset = () => {
    dict = [];
    for (let i = 0; i < 256; i++) dict.push([i]);
    dict.push(null, null);
    codeLen = 9;
    prev = null;
  };
  reset();
  for (let i = 0; i < data.length; i++) {
    bitBuf = (bitBuf << 8) | data[i];
    bitCnt += 8;
    while (bitCnt >= codeLen) {
      const code = (bitBuf >>> (bitCnt - codeLen)) & ((1 << codeLen) - 1);
      bitCnt -= codeLen;
      bitBuf &= (1 << bitCnt) - 1;
      if (code === 256) {
        reset();
        continue;
      }
      if (code === 257) return Uint8Array.from(out);
      let entry;
      if (code < dict.length && dict[code]) entry = dict[code];
      else if (prev) entry = prev.concat(prev[0]);
      else continue;
      for (const v of entry) out.push(v);
      if (prev) dict.push(prev.concat(entry[0]));
      prev = entry;
      if (dict.length + early >= 1 << codeLen && codeLen < 12) codeLen++;
    }
  }
  return Uint8Array.from(out);
}

function predict(data, parms) {
  const predictor = num(parms, "Predictor", 1);
  if (predictor < 2) return data;
  const colors = num(parms, "Colors", 1),
    bpc = num(parms, "BitsPerComponent", 8),
    columns = num(parms, "Columns", 1);
  const bpp = Math.max(1, (colors * bpc) >> 3),
    rowLen = (colors * bpc * columns + 7) >> 3;
  if (predictor === 2) {
    // TIFF predictor (8-bit components only in practice).
    const out = data.slice();
    if (bpc !== 8) return out;
    for (let r = 0; r * rowLen < out.length; r++)
      for (let i = r * rowLen + bpp; i < Math.min(out.length, (r + 1) * rowLen); i++)
        out[i] = (out[i] + out[i - bpp]) & 255;
    return out;
  }
  // PNG predictors: each row starts with its filter type byte.
  const rows = Math.floor(data.length / (rowLen + 1));
  const out = new Uint8Array(rows * rowLen);
  let prior = new Uint8Array(rowLen);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (rowLen + 1)],
      src = data.subarray(r * (rowLen + 1) + 1, (r + 1) * (rowLen + 1)),
      row = out.subarray(r * rowLen, (r + 1) * rowLen);
    for (let i = 0; i < rowLen; i++) {
      const a = i >= bpp ? row[i - bpp] : 0,
        b = prior[i],
        c = i >= bpp ? prior[i - bpp] : 0;
      let v = src[i];
      switch (type) {
        case 1:
          v += a;
          break;
        case 2:
          v += b;
          break;
        case 3:
          v += (a + b) >> 1;
          break;
        case 4: {
          const p = a + b - c,
            pa = Math.abs(p - a),
            pb = Math.abs(p - b),
            pc = Math.abs(p - c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
      }
      row[i] = v & 255;
    }
    prior = row;
  }
  return out;
}
const ALT_PARM_KEYS = { Predictor: "Predictor", Colors: "Colors", BitsPerComponent: "BPC", Columns: "Columns", EarlyChange: "EarlyChange" };
const num = (parms, key, dflt) => {
  if (!parms) return dflt;
  if (typeof parms.holdsDictionary === "function") {
    if (!parms.holdsDictionary()) return dflt;
    const v = parms.lookup(key);
    return v.holdsNumber() ? v.numberValue() : dflt;
  }
  if (parms instanceof Map) {
    const v = parms.get(key) ?? parms.get(ALT_PARM_KEYS[key]);
    return typeof v === "number" ? v : dflt;
  }
  if (typeof parms === "object") {
    const v = parms[key] ?? parms[ALT_PARM_KEYS[key]];
    return typeof v === "number" ? v : dflt;
  }
  return dflt;
};

export function applyPredictor(data, parms) {
  return predict(data, parms);
}

/** Filter / DecodeParms arrays of a stream dictionary (PdfValue, Map, or plain object). */
export function filterList(dict) {
  const names = [],
    parms = [];
  if (!dict) return { names, parms };
  if (typeof dict.lookup === "function") {
    let f = dict.lookup("Filter");
    if (f.isAbsent()) f = dict.lookup("F");
    const dp = dict.lookup("DecodeParms");
    const p = dp.isAbsent() ? dict.lookup("DP") : dp;
    if (f.holdsName()) {
      names.push(filterName(f.nameValue()));
      parms.push(p.holdsList() ? p.lookup(0) : p);
    } else if (f.holdsList()) {
      for (let i = 0; i < f.length; i++) {
        names.push(filterName(f.lookup(i).nameValue()));
        parms.push(p.holdsList() ? p.lookup(i) : i === 0 ? p : null);
      }
    }
    return { names, parms };
  }
  const f = dict instanceof Map ? (dict.get("Filter") ?? dict.get("F")) : (dict.Filter ?? dict.F);
  const p = dict instanceof Map ? (dict.get("DecodeParms") ?? dict.get("DP")) : (dict.DecodeParms ?? dict.DP);
  const rawName = (x) => (typeof x === "string" ? (x.startsWith("/") ? x.slice(1) : x) : x?.name || "");
  if (typeof f === "string" || f?.name) {
    const n = rawName(f);
    if (n) {
      names.push(filterName(n));
      parms.push(Array.isArray(p) ? p[0] : p ?? null);
    }
  } else if (Array.isArray(f)) {
    for (let i = 0; i < f.length; i++) {
      const n = rawName(f[i]);
      if (n) {
        names.push(filterName(n));
        parms.push(Array.isArray(p) ? p[i] : i === 0 ? p ?? null : null);
      }
    }
  }
  return { names, parms };
}

/** Decode a stream's data through its non-image filters, stopping before
 * terminal image codecs (DCT/JPX/JBIG2/CCITTFax remain encoded for the image decoder). */
export function decodeStream(data, dict) {
  const { names, parms } = filterList(dict);
  for (let i = 0; i < names.length; i++) {
    const name = names[i],
      parm = parms[i];
    if (IMAGE_FILTERS.has(name)) break;
    switch (name) {
      case "FlateDecode":
        data = predict(inflate(data), parm);
        break;
      case "LZWDecode":
        data = predict(lzw(data, num(parm, "EarlyChange", 1)), parm);
        break;
      case "ASCIIHexDecode":
        data = asciiHex(data);
        break;
      case "ASCII85Decode":
        data = ascii85(data);
        break;
      case "RunLengthDecode":
        data = runLength(data);
        break;
      case "Crypt":
        break;
      default:
        // Unknown filter: give up decoding and return the data as is.
        return data;
    }
  }
  return data;
}

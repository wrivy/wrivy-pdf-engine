// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
//
// Shared byte/text conversion, PDFDocEncoding, and numeric formatting helpers.

export const latin1 = (bytes, start = 0, end = bytes.length) => {
  let s = "";
  for (let i = start; i < end; i += 8192)
    s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(end, i + 8192)));
  return s;
};

export const fromLatin1 = (s) => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 255;
  return out;
};

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8");
export const utf8 = (s) => utf8Encoder.encode(s);
export const fromUtf8 = (b) => utf8Decoder.decode(b);

export function concatBytes(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Growable byte buffer for PDF serialization. */
export class ByteWriter {
  constructor(size = 1024) {
    this.buf = new Uint8Array(size);
    this.len = 0;
  }
  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const b = new Uint8Array(size);
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
  }
  bytes(b) {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
    return this;
  }
  byte(v) {
    this.ensure(1);
    this.buf[this.len++] = v;
    return this;
  }
  ascii(s) {
    this.ensure(s.length);
    for (let i = 0; i < s.length; i++) this.buf[this.len++] = s.charCodeAt(i) & 255;
    return this;
  }
  result() {
    return this.buf.slice(0, this.len);
  }
  get offset() {
    return this.len;
  }
  get length() {
    return this.len;
  }
  writeByte(v) {
    return this.byte(v);
  }
  writeBytes(b) {
    return this.bytes(b);
  }
  writeAscii(s) {
    return this.ascii(s);
  }
  toUint8Array() {
    return this.result();
  }
  asUint8Array() {
    return this.buf.subarray(0, this.len);
  }
}

// PDFDocEncoding (ISO 32000-1 Annex D) code points for 0x18-0x1f and 0x80-0xa0.
const PDFDOC_HIGH = {
  0x18: 0x02d8, 0x19: 0x02c7, 0x1a: 0x02c6, 0x1b: 0x02d9, 0x1c: 0x02dd, 0x1d: 0x02db,
  0x1e: 0x02da, 0x1f: 0x02dc, 0x80: 0x2022, 0x81: 0x2020, 0x82: 0x2021, 0x83: 0x2026,
  0x84: 0x2014, 0x85: 0x2013, 0x86: 0x0192, 0x87: 0x2044, 0x88: 0x2039, 0x89: 0x203a,
  0x8a: 0x2212, 0x8b: 0x2030, 0x8c: 0x201e, 0x8d: 0x201c, 0x8e: 0x201d, 0x8f: 0x2018,
  0x90: 0x2019, 0x91: 0x201a, 0x92: 0x2122, 0x93: 0xfb01, 0x94: 0xfb02, 0x95: 0x0141,
  0x96: 0x0152, 0x97: 0x0160, 0x98: 0x0178, 0x99: 0x017d, 0x9a: 0x0131, 0x9b: 0x0142,
  0x9c: 0x0153, 0x9d: 0x0161, 0x9e: 0x017e, 0x9f: 0xfffd, 0xa0: 0x20ac,
};
const PDFDOC = new Uint16Array(256);
for (let i = 0; i < 256; i++) PDFDOC[i] = PDFDOC_HIGH[i] ?? i;
PDFDOC[0x7f] = 0xfffd;
PDFDOC[0xad] = 0xfffd;

/** JS string -> PDFDocEncoding bytes; unrepresentable chars are dropped
 * (used for revision 2-4 passwords). */
export function encodePDFDoc(s) {
  const out = [];
  for (const ch of s) {
    const c = ch.codePointAt(0);
    let code = -1;
    if (c < 256 && PDFDOC[c] === c) code = c;
    else for (let i = 0; i < 256; i++) if (PDFDOC[i] === c) (code = i), (i = 256);
    if (code >= 0) out.push(code);
  }
  return Uint8Array.from(out);
}

/** PDF text string bytes -> JS string (UTF-16BE / UTF-16LE / UTF-8 BOM or PDFDocEncoding). */
export function decodeTextString(b) {
  if (b == null) return "";
  if (typeof b === "string") return b;
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
    let s = "";
    for (let i = 2; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]);
    return s;
  }
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
    let s = "";
    for (let i = 2; i + 1 < b.length; i += 2) s += String.fromCharCode(b[i] | (b[i + 1] << 8));
    return s;
  }
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf)
    return fromUtf8(b.subarray(3));
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(PDFDOC[b[i]]);
  return s;
}

/** JS string -> PDF text string bytes: plain printable ASCII stays as is,
 * anything else becomes UTF-16BE with a byte order mark. */
export function encodeTextString(s) {
  let ascii = true;
  for (let i = 0; i < s.length; i++)
    if (s.charCodeAt(i) > 126) {
      ascii = false;
      break;
    }
  if (ascii) return fromLatin1(s);
  const out = new Uint8Array(2 + s.length * 2);
  out[0] = 0xfe;
  out[1] = 0xff;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out[2 + i * 2] = c >> 8;
    out[3 + i * 2] = c & 255;
  }
  return out;
}

/**
 * Formats a 64-bit IEEE-754 number as a PDF real token (ISO 32000-1 §7.3.3):
 * fixed decimal notation without exponent, up to 6 fractional digits,
 * trailing fractional zeros stripped, and leading zero before decimal point omitted.
 */
export function formatReal(x) {
  if (!Number.isFinite(x) || x === 0) return "0";
  if (Number.isInteger(x) && Math.abs(x) < 1e15) return String(x);
  const abs = Math.abs(x);
  if (abs < 5e-7) return "0";
  if (abs >= 1e15) return Math.trunc(x).toLocaleString("en-US", { useGrouping: false });
  let s = x.toFixed(6).replace(/\.?0+$/, "");
  if (s === "-0" || s === "") return "0";
  if (s.startsWith("0.")) s = s.slice(1);
  else if (s.startsWith("-0.")) s = "-" + s.slice(2);
  return s;
}

export const encodeLatin1 = fromLatin1;

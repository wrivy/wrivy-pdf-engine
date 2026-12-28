// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Binary-safe PDF content lexer. Offsets refer to the original decoded stream;
// unedited operators, comments, strings and inline images are copied verbatim.
//
// Performance: every editing operation tokenizes whole content streams (often
// several times, across all pages for the structure tree), so the lexer works
// on character codes with lookup tables and slices instead of per-character
// regular expressions and string concatenation. Tokens are unchanged.
const latin1 =
  typeof TextDecoder !== "undefined" ? new TextDecoder("utf-16le") : null;
/** Bytes → a "binary" string (one char per byte, 0–255). Widening to UTF-16
 * code units and decoding them natively is exact for every byte value and an
 * order of magnitude faster than String.fromCharCode over chunks. */
export const binary = (bytes) => {
  if (latin1 && bytes.length > 256) {
    const wide = new Uint16Array(bytes.length);
    wide.set(bytes);
    return latin1.decode(wide);
  }
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192)
    s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return s;
};
export const bytes = (s) => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    // Surrogate pairs iterate as ONE code point (Uint8Array.from semantics).
    if (c >= 0xd800 && c <= 0xdfff)
      return Uint8Array.from(s, (ch) => ch.charCodeAt(0));
    out[i] = c;
  }
  return out;
};
export const hexString = (s) =>
  "<" +
  [...s].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("") +
  ">";
// PDF white-space and delimiter classes by character code.
const WS = new Uint8Array(256),
  DELIM = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = DELIM[c] = 1;
for (const c of "()[]<>/%") DELIM[c.charCodeAt(0)] = 1;
const ws = (c) => {
  if (c === undefined) return true;
  const k = c.charCodeAt(0);
  return k < 256 && WS[k] === 1;
};
// Words that may be numbers: [+-.0-9] first.
const NUMERIC_START = new Uint8Array(256);
for (const c of "+-.0123456789") NUMERIC_START[c.charCodeAt(0)] = 1;
const ESCAPES = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };
export function lexer(s) {
  let pos = 0;
  const n = s.length;
  function next() {
    while (pos < n) {
      const k = s.charCodeAt(pos);
      if (k < 256 && WS[k] === 1) {
        pos++;
        continue;
      }
      if (k === 37 /* % */) {
        while (pos < n) {
          const e = s.charCodeAt(pos);
          if (e === 13 || e === 10) break;
          pos++;
        }
        continue;
      }
      break;
    }
    if (pos >= n) return null;
    const start = pos;
    let value = "",
      type = "word";
    const c = s[pos++];
    if (c === "(") {
      type = "string";
      let depth = 1,
        run = pos;
      while (pos < n) {
        const k = s.charCodeAt(pos);
        if (k === 92 /* \ */) {
          value += s.slice(run, pos);
          pos++;
          if (pos >= n) {
            run = pos;
            break;
          }
          const e = s.charCodeAt(pos++);
          if (e >= 48 && e <= 55) {
            let v = e - 48;
            for (let i = 0; i < 2 && pos < n; i++) {
              const o = s.charCodeAt(pos);
              if (o < 48 || o > 55) break;
              v = v * 8 + (o - 48);
              pos++;
            }
            value += String.fromCharCode(v & 255);
          } else if (e === 13 || e === 10) {
            if (e === 13 && s.charCodeAt(pos) === 10) pos++;
          } else {
            const ch = s[pos - 1];
            value += ESCAPES[ch] ?? ch;
          }
          run = pos;
        } else if (k === 40 /* ( */) {
          depth++;
          pos++;
        } else if (k === 41 /* ) */) {
          if (--depth === 0) {
            value += s.slice(run, pos);
            pos++;
            run = -1;
            break;
          }
          pos++;
        } else if (k === 13 /* CR, CRLF → LF */) {
          value += s.slice(run, pos) + "\n";
          pos++;
          if (s.charCodeAt(pos) === 10) pos++;
          run = pos;
        } else pos++;
      }
      if (run >= 0) value += s.slice(run, pos);
    } else if (c === "<" && s[pos] !== "<") {
      type = "string";
      let close = s.indexOf(">", pos);
      if (close < 0) close = n;
      let h = s.slice(pos, close);
      pos = close + 1;
      h = h.replace(/\s/g, "");
      if (h.length % 2) h += "0";
      for (let i = 0; i < h.length; i += 2)
        value += String.fromCharCode(parseInt(h.slice(i, i + 2), 16));
    } else if (c === "[" || (c === "<" && s[pos] === "<")) {
      type = c === "[" ? "array" : "dict";
      if (type === "dict") pos++;
      value = [];
      let t;
      while ((t = next()) && !(t.type === "close")) value.push(t);
    } else if (c === "]" || (c === ">" && s[pos] === ">")) {
      type = "close";
      if (c === ">") pos++;
    } else {
      const from = c === "/" ? pos : pos - 1;
      if (c === "/") type = "name";
      while (pos < n) {
        const k = s.charCodeAt(pos);
        if (k < 256 && DELIM[k] === 1) break;
        pos++;
      }
      value = s.slice(from, pos);
      if (type === "name") {
        if (value.includes("#"))
          value = value.replace(/#([0-9a-f]{2})/gi, (_, h) =>
            String.fromCharCode(parseInt(h, 16)),
          );
      } else {
        const k = value.charCodeAt(0);
        if (
          k < 256 &&
          NUMERIC_START[k] === 1 &&
          /^[+-]?(?:\d*\.\d+|\d+\.?\d*)$/.test(value)
        ) {
          type = "number";
          value = Number(value);
        }
      }
    }
    return { type, value, start, end: pos };
  }
  return {
    next,
    get pos() {
      return pos;
    },
    set pos(p) {
      pos = p;
    },
  };
}
// Inline image boundaries are not ordinary tokens. Use exact raster length for
// unfiltered data, encoded terminators for ASCII/JPEG, and decode/checksum for
// Flate data (only a tolerant decoder would accept a truncated stream).
function inlineEnd(s, lex, d, resources) {
  const dict = new Map();
  let k;
  while ((k = lex.next()) && k.value !== "ID") dict.set(k.value, lex.next());
  let start = lex.pos;
  if (s[start] === "\r" && s[start + 1] === "\n") start += 2;
  else if (ws(s[start])) start++;
  const get = (a, b) => dict.get(a) || dict.get(b);
  let filter = get("F", "Filter");
  if (filter?.type === "array") filter = filter.value[0];
  const f = filter?.value;
  let end;
  if (!f) {
    const w = get("W", "Width")?.value,
      h = get("H", "Height")?.value;
    const cs = get("CS", "ColorSpace"),
      mask = get("IM", "ImageMask")?.value === "true";
    const counts = {
      G: 1,
      DeviceGray: 1,
      RGB: 3,
      DeviceRGB: 3,
      CMYK: 4,
      DeviceCMYK: 4,
      I: 1,
      Indexed: 1,
      Separation: 1,
      CalGray: 1,
      CalRGB: 3,
      Lab: 3,
    };
    let n = mask
      ? 1
      : counts[cs?.type === "array" ? cs.value[0]?.value : cs?.value];
    if (!n && resources && !resources.isAbsent() && cs?.type === "name") {
      const space = resources.lookup("ColorSpace", cs.value);
      if (space.holdsName()) n = counts[space.nameValue()];
      else if (space.holdsList()) {
        const kind = space.lookup(0).nameValue();
        n =
          counts[kind] ||
          (kind === "ICCBased"
            ? space.lookup(1, "N").numberValue()
            : kind === "DeviceN"
              ? space.lookup(1).length
              : 0);
      }
    }
    const b = get("BPC", "BitsPerComponent")?.value || (mask ? 1 : 8);
    if (w && h && n) end = start + Math.ceil((w * n * b) / 8) * h;
  } else if (["A85", "ASCII85Decode"].includes(f))
    end = s.indexOf("~>", start) + 2;
  else if (["AHx", "ASCIIHexDecode"].includes(f))
    end = s.indexOf(">", start) + 1;
  else if (["DCT", "DCTDecode"].includes(f))
    end = s.indexOf("\xff\xd9", start) + 2;
  else if (["RL", "RunLengthDecode"].includes(f)) {
    let p = start;
    while (p < s.length) {
      const n = s.charCodeAt(p++);
      if (n === 128) break;
      p += n < 128 ? n + 1 : 1;
    }
    end = p;
  }
  const re = /[\x00\t\n\f\r ]EI(?=[\x00\t\n\f\r /]|$)/g;
  re.lastIndex = end || start;
  let m;
  while ((m = re.exec(s))) {
    if (!end && ["Fl", "FlateDecode"].includes(f)) {
      const stream = d.addRawStream(bytes(s.slice(start, m.index)), {
        Filter: "FlateDecode",
      });
      let buf;
      try {
        buf = stream.decodedBytes();
        const data = buf.asUint8Array();
        let a = 1,
          b = 0;
        for (const x of data) {
          a = (a + x) % 65521;
          b = (b + a) % 65521;
        }
        const sum = (b * 65536 + a) >>> 0;
        let valid = false;
        for (let p = m.index; p >= Math.max(start + 4, m.index - 8); p--) {
          const v = [0, 1, 2, 3].reduce(
            (v, i) => (v * 256 + s.charCodeAt(p - 4 + i)) >>> 0,
            0,
          );
          if (v === sum) {
            valid = true;
            break;
          }
          if (!ws(s[p - 1])) break;
        }
        if (!valid) continue;
      } catch {
        continue;
      }
    }
    lex.pos = m.index + m[0].length;
    return;
  }
  throw new Error("Unterminated PDF inline image");
}
export function operators(s, d, resources, includeInline = false) {
  const lex = lexer(s),
    result = [];
  let args = [],
    t;
  while ((t = lex.next())) {
    if (
      t.type !== "word" ||
      t.value === "true" ||
      t.value === "false" ||
      t.value === "null"
    ) {
      args.push(t);
      continue;
    }
    if (t.value === "BI") {
      inlineEnd(s, lex, d, resources);
      if (includeInline)
        result.push({ op: "BI", args: [], start: t.start, end: lex.pos });
      args = [];
      continue;
    }
    result.push({
      op: t.value,
      args,
      start: args[0]?.start ?? t.start,
      end: t.end,
    });
    args = [];
  }
  return result;
}

/** Convert a content operand without interpreting strings as PDF names. */
export function operandObject(d, token) {
  if (!token) return d.newNull();
  if (token.type === "name") return d.newName(token.value);
  if (token.type === "string") return d.newByteString(bytes(token.value));
  if (token.type === "number") return d._toPDFObject(token.value);
  if (token.type === "array" || token.type === "dict") {
    const out = token.type === "array" ? d.newArray() : d.newDictionary();
    const values = token.value;
    for (let i = 0; i < values.length;) {
      const name = token.type === "dict" ? values[i++].value : null;
      let value;
      if (
        values[i]?.type === "number" &&
        values[i + 1]?.type === "number" &&
        values[i + 2]?.value === "R"
      ) {
        value = d.newIndirect(values[i].value);
        i += 3;
      } else value = operandObject(d, values[i++]);
      if (name === null) out.appendItem(value);
      else out.assign(name, value);
    }
    return out;
  }
  return d._toPDFObject(
    token.value === "true" ? true : token.value === "false" ? false : null,
  );
}

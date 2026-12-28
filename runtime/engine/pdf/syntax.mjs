// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { asBytes } from "./bytes.mjs";
import { PdfValue } from "./values.mjs";

/**
 * ISO 32000-1:2008 §7.2.2 Table 1: White-space characters.
 */
export const WS = new Uint8Array(256);
WS[0x00] = 1; // NUL
WS[0x09] = 1; // HT
WS[0x0a] = 1; // LF
WS[0x0c] = 1; // FF
WS[0x0d] = 1; // CR
WS[0x20] = 1; // SP
Object.defineProperty(WS, "has", {
  value: (b) => WS[b & 0xff] === 1,
  enumerable: false,
});

/**
 * ISO 32000-1:2008 §7.2.2 Table 2: Delimiter characters.
 */
export const DELIM = new Uint8Array(256);
DELIM[0x28] = 1; // (
DELIM[0x29] = 1; // )
DELIM[0x3c] = 1; // <
DELIM[0x3e] = 1; // >
DELIM[0x5b] = 1; // [
DELIM[0x5d] = 1; // ]
DELIM[0x7b] = 1; // {
DELIM[0x7d] = 1; // }
DELIM[0x2f] = 1; // /
DELIM[0x25] = 1; // %
Object.defineProperty(DELIM, "has", {
  value: (b) => DELIM[b & 0xff] === 1,
  enumerable: false,
});

/**
 * Lexical token types for PDF syntax and content streams.
 */
export const T = Object.freeze({
  EOF: 0,
  INT: 1,
  REAL: 2,
  NAME: 3,
  STRING: 4,
  KEYWORD: 5,
  OP: 5,
  OPEN_ARRAY: 6,
  ARRAY_START: 6,
  CLOSE_ARRAY: 7,
  ARRAY_END: 7,
  OPEN_DICT: 8,
  DICT_START: 8,
  CLOSE_DICT: 9,
  DICT_END: 9,
  OPEN_BRACE: 10,
  CLOSE_BRACE: 11,
  BOOL: 12,
  NULL: 13,
});

/**
 * @param {number} b
 * @returns {number} 0..15 or -1
 */
function hexVal(b) {
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  if (b >= 0x41 && b <= 0x46) return b - 0x41 + 10;
  if (b >= 0x61 && b <= 0x66) return b - 0x61 + 10;
  return -1;
}

/**
 * @param {string} kw
 * @returns {boolean}
 */
function isStructuralBoundaryKeyword(kw) {
  return (
    kw === "endobj" ||
    kw === "stream" ||
    kw === "endstream" ||
    kw === "xref" ||
    kw === "trailer" ||
    kw === "startxref"
  );
}

/**
 * ISO 32000-1 §7.2 lexical analyzer over a byte buffer.
 */
export class Lexer {
  /**
   * @param {Uint8Array | import("./bytes.mjs").ByteStore | ArrayBuffer | string} input
   * @param {number} [startPos=0]
   */
  constructor(input, startPos = 0) {
    this.bytes = asBytes(input);
    this.length = this.bytes.length;
    this.pos = Math.max(0, Math.min(this.length, startPos | 0));
  }

  /** @returns {number} */
  get offset() {
    return this.pos;
  }

  /** @param {number} p */
  seek(p) {
    this.pos = Math.max(0, Math.min(this.length, Math.trunc(p)));
  }

  /** @returns {boolean} */
  isEOF() {
    this.skipWhitespace();
    return this.pos >= this.length;
  }

  /** @returns {number} */
  peekByte() {
    return this.pos < this.length ? this.bytes[this.pos] : -1;
  }

  /** @returns {number} */
  readByte() {
    return this.pos < this.length ? this.bytes[this.pos++] : -1;
  }

  /**
   * Advance past PDF whitespace and `%` comments.
   */
  skipWhitespace() {
    const buf = this.bytes;
    const len = this.length;
    let p = this.pos;
    while (p < len) {
      const b = buf[p];
      if (WS[b]) {
        p++;
      } else if (b === 0x25) {
        // % comment runs until CR or LF
        p++;
        while (p < len) {
          const c = buf[p];
          if (c === 0x0a || c === 0x0d) break;
          p++;
        }
      } else {
        break;
      }
    }
    this.pos = p;
  }

  /**
   * Read the next lexical token.
   * @returns {{ type: number, value: any, pos: number }}
   */
  nextToken() {
    this.skipWhitespace();
    const buf = this.bytes;
    const len = this.length;
    const start = this.pos;
    if (start >= len) {
      return { type: T.EOF, value: null, pos: start, start, end: start };
    }

    const b = buf[this.pos++];

    switch (b) {
      case 0x5b: // [
        return { type: T.OPEN_ARRAY, value: "[", pos: start, start, end: this.pos };
      case 0x5d: // ]
        return { type: T.CLOSE_ARRAY, value: "]", pos: start, start, end: this.pos };
      case 0x7b: // {
        return { type: T.OPEN_BRACE, value: "{", pos: start, start, end: this.pos };
      case 0x7d: // }
        return { type: T.CLOSE_BRACE, value: "}", pos: start, start, end: this.pos };
      case 0x28: // ( literal string
        const sv = this._readLiteralString(); return { type: T.STRING, value: sv, pos: start, start, end: this.pos };
      case 0x3c: { // < or <<
        if (this.pos < len && buf[this.pos] === 0x3c) {
          this.pos++;
          return { type: T.OPEN_DICT, value: "<<", pos: start, start, end: this.pos };
        }
        const hv = this._readHexString(); return { type: T.STRING, value: hv, pos: start, start, end: this.pos };
      }
      case 0x3e: { // >> or stray >
        if (this.pos < len && buf[this.pos] === 0x3e) {
          this.pos++;
          return { type: T.CLOSE_DICT, value: ">>", pos: start, start, end: this.pos };
        }
        return { type: T.KEYWORD, value: ">", pos: start, start, end: this.pos };
      }
      case 0x2f: // /Name
        const nv = this._readName(); return { type: T.NAME, value: nv, pos: start, start, end: this.pos };
      default:
        break;
    }

    // Check potential number (tolerant of repeated leading signs like +-3 and missing spaces before next sign/dot)
    if (b === 0x2b || b === 0x2d || b === 0x2e || (b >= 0x30 && b <= 0x39)) {
      const numTok = this._tryReadNumber(start);
      if (numTok !== null) return numTok;
    }

    // Regular keyword token up to whitespace or delimiter
    let p = start;
    while (p < len && !WS[buf[p]] && !DELIM[buf[p]]) {
      p++;
    }
    this.pos = p;
    let kw = "";
    for (let i = start; i < p; i++) {
      kw += String.fromCharCode(buf[i]);
    }
    return { type: T.KEYWORD, value: kw, pos: start, start, end: p };
  }

  /**
   * Read next token for content streams, mapping `true`/`false` to `T.BOOL` and `null` to `T.NULL`.
   */
  next() {
    const tok = this.nextToken();
    if (tok.type === T.KEYWORD) {
      if (tok.value === "true") return { ...tok, type: T.BOOL, value: true };
      if (tok.value === "false") return { ...tok, type: T.BOOL, value: false };
      if (tok.value === "null") return { ...tok, type: T.NULL, value: null };
    }
    return tok;
  }

  /**
   * Parse an integer or 64-bit IEEE-754 real number if valid; otherwise restore `pos` and return null.
   * Supports consecutive signs (`+-3` -> `-3`) and stops cleanly at mid-token signs (`10-20` -> `10`, `-20`).
   *
   * @param {number} start
   * @returns {{ type: number, value: number, pos: number } | null}
   */
  _tryReadNumber(start) {
    const buf = this.bytes;
    const len = this.length;
    let p = start;
    let neg = false;

    while (p < len && (buf[p] === 0x2b || buf[p] === 0x2d)) {
      if (buf[p] === 0x2d) neg = !neg;
      p++;
    }

    let hasDot = false;
    let digitCount = 0;
    const digitsStart = p;

    while (p < len) {
      const c = buf[p];
      if (c >= 0x30 && c <= 0x39) {
        digitCount++;
        p++;
      } else if (c === 0x2e && !hasDot) {
        hasDot = true;
        p++;
      } else {
        break;
      }
    }

    if (digitCount === 0) {
      return null;
    }

    // Ensure the stopping character is a valid boundary (EOF, whitespace, delimiter, sign, or second dot)
    if (p < len) {
      const next = buf[p];
      if (!WS[next] && !DELIM[next] && next !== 0x2b && next !== 0x2d && next !== 0x2e) {
        return null;
      }
    }

    let body = "";
    for (let i = digitsStart; i < p; i++) {
      body += String.fromCharCode(buf[i]);
    }
    this.pos = p;

    // Parse using IEEE-754 64-bit double precision
    const rawNum = Number((neg ? "-" : "") + body);
    const val = rawNum === 0 ? 0 : rawNum;

    if (!hasDot && Number.isSafeInteger(val)) {
      return { type: T.INT, value: val, pos: start, start, end: p };
    }
    return { type: T.REAL, value: val, pos: start, start, end: p };
  }

  /**
   * Read a literal string `(...)` after the opening `(` has been consumed.
   * @returns {Uint8Array}
   */
  _readLiteralString() {
    const buf = this.bytes;
    const len = this.length;
    let p = this.pos;
    let depth = 1;
    const out = [];

    while (p < len && depth > 0) {
      const b = buf[p++];
      if (b === 0x28) {
        depth++;
        out.push(0x28);
      } else if (b === 0x29) {
        depth--;
        if (depth > 0) out.push(0x29);
      } else if (b === 0x5c) {
        if (p >= len) break;
        const esc = buf[p++];
        switch (esc) {
          case 0x6e: // \n
            out.push(0x0a);
            break;
          case 0x72: // \r
            out.push(0x0d);
            break;
          case 0x74: // \t
            out.push(0x09);
            break;
          case 0x62: // \b
            out.push(0x08);
            break;
          case 0x66: // \f
            out.push(0x0c);
            break;
          case 0x28:
          case 0x29:
          case 0x5c:
            out.push(esc);
            break;
          case 0x0d: // \<CR> or \<CR><LF> line continuation
            if (p < len && buf[p] === 0x0a) p++;
            break;
          case 0x0a: // \<LF> line continuation
            break;
          default: {
            if (esc >= 0x30 && esc <= 0x37) {
              let oct = esc - 0x30;
              if (p < len && buf[p] >= 0x30 && buf[p] <= 0x37) {
                oct = (oct << 3) | (buf[p++] - 0x30);
                if (p < len && buf[p] >= 0x30 && buf[p] <= 0x37) {
                  oct = (oct << 3) | (buf[p++] - 0x30);
                }
              }
              out.push(oct & 0xff);
            } else {
              out.push(esc);
            }
            break;
          }
        }
      } else if (b === 0x0d) {
        // Normalize unescaped CR / CRLF to LF per ISO 32000-1 §7.3.4.2
        if (p < len && buf[p] === 0x0a) p++;
        out.push(0x0a);
      } else {
        out.push(b);
      }
    }

    this.pos = p;
    return Uint8Array.from(out);
  }

  /**
   * Read a hexadecimal string `<...>` after the opening `<` has been consumed.
   * @returns {Uint8Array}
   */
  _readHexString() {
    const buf = this.bytes;
    const len = this.length;
    let p = this.pos;
    const out = [];
    let hi = -1;

    while (p < len) {
      const b = buf[p++];
      if (b === 0x3e) break; // >
      if (WS[b]) continue;
      const hv = hexVal(b);
      if (hv < 0) continue;
      if (hi < 0) {
        hi = hv;
      } else {
        out.push((hi << 4) | hv);
        hi = -1;
      }
    }
    if (hi >= 0) {
      out.push(hi << 4);
    }

    this.pos = p;
    return Uint8Array.from(out);
  }

  /**
   * Read a PDF Name token after `/` has been consumed, decoding `#XX` escapes into raw bytes.
   * @returns {string}
   */
  _readName() {
    const buf = this.bytes;
    const len = this.length;
    let p = this.pos;
    let raw = "";

    while (p < len) {
      const b = buf[p];
      if (WS[b] || DELIM[b]) break;
      if (b === 0x23 && p + 2 < len) {
        const h1 = hexVal(buf[p + 1]);
        const h2 = hexVal(buf[p + 2]);
        if (h1 >= 0 && h2 >= 0) {
          raw += String.fromCharCode((h1 << 4) | h2);
          p += 3;
          continue;
        }
      }
      raw += String.fromCharCode(b);
      p++;
    }

    this.pos = p;
    return raw;
  }
}

/**
 * Recursive-descent parser for ISO 32000-1 §7.3 PDF objects.
 * Tolerates unclosed arrays/dictionaries interrupted by `endobj` / `stream` / `endstream`.
 *
 * @param {Lexer} lex
 * @param {any} [doc=null]
 * @param {((bytes: Uint8Array) => Uint8Array) | null} [decryptStr=null]
 * @param {number} [depth=0]
 * @returns {PdfValue}
 */
export function parseObject(lex, doc = null, decryptStr = null, depth = 0) {
  if (depth > 256) {
    return doc && typeof doc.newNull === "function" ? doc.newNull() : PdfValue.Null;
  }

  const tok = lex.nextToken();
  switch (tok.type) {
    case T.EOF:
      return PdfValue.Null;

    case T.KEYWORD: {
      if (tok.value === "true") {
        return new PdfValue("bool", true, doc);
      }
      if (tok.value === "false") {
        return new PdfValue("bool", false, doc);
      }
      if (tok.value === "null") {
        return PdfValue.Null;
      }
      if (isStructuralBoundaryKeyword(tok.value)) {
        lex.seek(tok.pos);
        return PdfValue.Null;
      }
      return PdfValue.Null;
    }

    case T.INT: {
      if (tok.value > 0) {
        const saved = lex.pos;
        const genTok = lex.nextToken();
        if (genTok.type === T.INT && genTok.value >= 0) {
          const rTok = lex.nextToken();
          if (rTok.type === T.KEYWORD && rTok.value === "R") {
            return doc && typeof doc.newIndirect === "function"
              ? doc.newIndirect(tok.value, genTok.value)
              : new PdfValue("ref", tok.value, doc, genTok.value);
          }
        }
        lex.seek(saved);
      }
      return new PdfValue("int", tok.value, doc);
    }

    case T.REAL:
      return new PdfValue("real", tok.value, doc);

    case T.NAME:
      return new PdfValue("name", tok.value, doc);

    case T.STRING: {
      const raw = decryptStr ? decryptStr(tok.value) : tok.value;
      return new PdfValue("string", raw, doc);
    }

    case T.OPEN_ARRAY: {
      const items = [];
      while (true) {
        const saved = lex.pos;
        const peek = lex.nextToken();
        if (peek.type === T.EOF || peek.type === T.CLOSE_ARRAY) {
          break;
        }
        if (peek.type === T.CLOSE_DICT || (peek.type === T.KEYWORD && isStructuralBoundaryKeyword(peek.value))) {
          lex.seek(peek.pos);
          break;
        }
        lex.seek(saved);
        items.push(parseObject(lex, doc, decryptStr, depth + 1));
      }
      return new PdfValue("array", items, doc);
    }

    case T.OPEN_DICT: {
      const map = new Map();
      while (true) {
        const keyTok = lex.nextToken();
        if (keyTok.type === T.EOF || keyTok.type === T.CLOSE_DICT) {
          break;
        }
        if (keyTok.type === T.KEYWORD && isStructuralBoundaryKeyword(keyTok.value)) {
          lex.seek(keyTok.pos);
          break;
        }
        if (keyTok.type !== T.NAME) {
          // Skip unexpected garbage token inside dictionary
          continue;
        }

        const valSaved = lex.pos;
        const valPeek = lex.nextToken();
        if (valPeek.type === T.EOF || valPeek.type === T.CLOSE_DICT) {
          break;
        }
        if (valPeek.type === T.KEYWORD && isStructuralBoundaryKeyword(valPeek.value)) {
          lex.seek(valPeek.pos);
          break;
        }
        lex.seek(valSaved);
        const val = parseObject(lex, doc, decryptStr, depth + 1);
        map.set(keyTok.value, val);
      }
      return new PdfValue("dict", map, doc);
    }

    default:
      return PdfValue.Null;
  }
}

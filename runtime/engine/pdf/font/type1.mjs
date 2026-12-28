// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

// Type 1 font program reader (PFB, PFA and the raw segments of a PDF
// FontFile): font dictionary, built-in encoding, eexec-encrypted private
// dictionary, Subrs and CharStrings, plus a Type 1 charstring interpreter
// that yields advance widths and glyph control boxes.
// Glyph ids follow the order of the CharStrings dictionary with /.notdef
// moved to id 0; the numbering FreeType (and so PDFium) uses for Type 1.
// Reference: Adobe Type 1 Font Format.
import { StandardEncoding } from "./encodings.mjs";

const isHex = (c) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 0;

/** Split a Type 1 program into its clear-text and (decrypted) private part. */
function segments(bytes, lengths) {
  if (bytes[0] === 0x80 && bytes[1] === 1) {
    // PFB: segments of type 1 (ASCII) and 2 (binary).
    const clear = [],
      binary = [];
    let p = 0;
    while (p + 6 <= bytes.length && bytes[p] === 0x80) {
      const type = bytes[p + 1];
      if (type === 3) break;
      const len = bytes[p + 2] | (bytes[p + 3] << 8) | (bytes[p + 4] << 16) | (bytes[p + 5] << 24);
      const seg = bytes.subarray(p + 6, Math.min(bytes.length, p + 6 + len));
      (type === 1 && !binary.length ? clear : binary).push(seg);
      p += 6 + len;
    }
    return { clear: concat(clear), cipher: concat(binary) };
  }
  // Raw / PFA: find "eexec" in the clear text.
  let split = lengths?.[0] > 0 && lengths[0] < bytes.length ? lengths[0] : -1;
  const marker = indexOf(bytes, "eexec", 0, split > 0 ? split + 16 : bytes.length);
  if (marker >= 0) {
    let p = marker + 5;
    while (p < bytes.length && isSpace(bytes[p])) p++;
    if (split < 0 || Math.abs(split - p) > 16) split = p;
  }
  if (split < 0) return { clear: bytes, cipher: new Uint8Array(0) };
  let cipher = bytes.subarray(split, lengths?.[1] > 0 ? Math.min(bytes.length, split + lengths[1]) : bytes.length);
  // Hex (PFA) or binary eexec section.
  if (cipher.length >= 4 && isHex(cipher[0]) && isHex(cipher[1]) && isHex(cipher[2]) && isHex(cipher[3])) {
    const out = new Uint8Array(cipher.length >> 1);
    let n = 0,
      hi = -1;
    for (const c of cipher) {
      if (!isHex(c)) continue;
      const v = c <= 57 ? c - 48 : (c | 32) - 87;
      if (hi < 0) hi = v;
      else {
        out[n++] = (hi << 4) | v;
        hi = -1;
      }
    }
    cipher = out.subarray(0, n);
  }
  return { clear: bytes.subarray(0, split), cipher };
}

function concat(parts) {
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

function indexOf(b, s, from, to) {
  const end = Math.min(to, b.length) - s.length;
  outer: for (let i = from; i <= end; i++) {
    for (let k = 0; k < s.length; k++) if (b[i + k] !== s.charCodeAt(k)) continue outer;
    return i;
  }
  return -1;
}

export function decrypt(data, key, skip) {
  let r = key;
  const out = new Uint8Array(Math.max(0, data.length - skip));
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    const p = c ^ (r >> 8);
    r = ((c + r) * 52845 + 22719) & 0xffff;
    if (i >= skip) out[i - skip] = p;
  }
  return out;
}

const latin = (b, s = 0, e = b.length) => {
  let out = "";
  for (let i = s; i < e; i++) out += String.fromCharCode(b[i]);
  return out;
};

/** Minimal PostScript tokenizer over the clear-text part. */
function* tokens(text) {
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (c === 37) {
      while (i < n && text[i] !== "\n" && text[i] !== "\r") i++;
      continue;
    }
    if (c === 40) {
      // (string)
      let depth = 1,
        j = i + 1;
      while (j < n && depth) {
        const d = text[j];
        if (d === "\\") j++;
        else if (d === "(") depth++;
        else if (d === ")") depth--;
        j++;
      }
      yield { t: "str", v: text.slice(i + 1, j - 1) };
      i = j;
      continue;
    }
    if ("[]{}".includes(text[i])) {
      yield { t: text[i] };
      i++;
      continue;
    }
    let j = i + (text[i] === "/" ? 1 : 0);
    while (j < n && !isSpace(text.charCodeAt(j)) && !"[]{}()/%<>".includes(text[j])) j++;
    if (j === i) j++;
    const word = text.slice(i, j);
    i = j;
    if (word[0] === "/") yield { t: "name", v: word.slice(1) };
    else if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(word)) yield { t: "num", v: parseFloat(word) };
    else if (/^\d+#[0-9a-zA-Z]+$/.test(word)) {
      const [radix, digits] = word.split("#");
      yield { t: "num", v: parseInt(digits, +radix) };
    } else yield { t: "op", v: word };
  }
}

function parseClearText(text) {
  const info = {
    fontName: "",
    fontMatrix: [0.001, 0, 0, 0.001, 0, 0],
    fontBBox: [0, 0, 0, 0],
    encoding: null, // array of names or "StandardEncoding"
    isFixedPitch: false,
    italicAngle: 0,
    weight: "",
    familyName: "",
    fullName: "",
  };
  const it = persistent(tokens(text));
  const readArray = () => {
    const a = [];
    for (const tk of it) {
      if (tk.t === "]" || tk.t === "}") break;
      if (tk.t === "num") a.push(tk.v);
    }
    return a;
  };
  for (const tk of it) {
    if (tk.t === "name") {
      const key = tk.v;
      if (key === "FontName") {
        const v = it.next().value;
        if (v?.t === "name") info.fontName = v.v;
      } else if (key === "FontMatrix" || key === "FontBBox") {
        const v = it.next().value;
        if (v?.t === "[" || v?.t === "{") {
          const a = readArray();
          if (key === "FontMatrix" && a.length === 6 && a.some((x) => x)) info.fontMatrix = a;
          if (key === "FontBBox" && a.length === 4) info.fontBBox = a;
        }
      } else if (key === "isFixedPitch") {
        const v = it.next().value;
        info.isFixedPitch = v?.v === "true";
      } else if (key === "ItalicAngle") {
        const v = it.next().value;
        if (v?.t === "num") info.italicAngle = v.v;
      } else if (key === "Weight" || key === "FamilyName" || key === "FullName") {
        const v = it.next().value;
        if (v?.t === "str") info[key[0].toLowerCase() + key.slice(1)] = v.v;
      } else if (key === "Encoding") {
        const v = it.next().value;
        if (v?.t === "op" && v.v === "StandardEncoding") info.encoding = "StandardEncoding";
        else if (v?.t === "num") {
          // "256 array ... dup <code> /<name> put ... readonly def"
          const enc = new Array(256).fill("");
          let code = null,
            dup = false;
          for (const e of it) {
            if (e.t === "op" && (e.v === "def" || e.v === "readonly")) {
              if (e.v === "def") break;
              continue;
            }
            if (e.t === "op" && e.v === "dup") {
              dup = true;
              code = null;
            } else if (e.t === "num" && dup && code === null) code = e.v;
            else if (e.t === "name" && dup && code !== null) {
              if (code >= 0 && code < 256) enc[code] = e.v;
              dup = false;
              code = null;
            }
          }
          info.encoding = enc;
        }
      }
    } else if (tk.t === "op" && tk.v === "eexec") break;
  }
  return info;
}

/** Parse the decrypted private part: lenIV, Subrs and CharStrings. */
function parsePrivate(p) {
  const out = { lenIV: 4, subrs: [], charStrings: [] };
  const text = latin(p, 0, Math.min(p.length, 4096));
  const lm = /\/lenIV\s+(-?\d+)/.exec(text);
  if (lm) out.lenIV = +lm[1];
  // Binary sections follow "<len> RD " / "<len> -| ".
  const n = p.length;
  let i = 0;
  const skipSpace = () => {
    while (i < n && isSpace(p[i])) i++;
  };
  const readWord = () => {
    skipSpace();
    const s = i;
    while (i < n && !isSpace(p[i]) && p[i] !== 47 && p[i] !== 91 && p[i] !== 93 && p[i] !== 123 && p[i] !== 125) i++;
    if (s === i && i < n) i++;
    return latin(p, s, i);
  };
  const readName = () => {
    skipSpace();
    if (p[i] !== 47) return null;
    i++;
    const s = i;
    while (i < n && !isSpace(p[i]) && p[i] !== 47 && p[i] !== 91 && p[i] !== 93 && p[i] !== 123 && p[i] !== 125 && p[i] !== 40) i++;
    return latin(p, s, i);
  };
  const readBinary = (len) => {
    // after the RD token exactly one space separates the data
    readWord(); // RD or -|
    i++;
    const data = p.subarray(i, Math.min(n, i + len));
    i += len;
    return data;
  };
  const subrsAt = indexOf(p, "/Subrs", 0, n);
  if (subrsAt >= 0) {
    i = subrsAt + 6;
    const count = parseInt(readWord(), 10);
    readWord(); // array
    for (let k = 0; k < count && i < n; k++) {
      const w = readWord();
      if (w !== "dup") break;
      const index = parseInt(readWord(), 10),
        len = parseInt(readWord(), 10);
      if (!Number.isFinite(index) || !Number.isFinite(len)) break;
      out.subrs[index] = readBinary(len);
      // NP / | / noaccess put
      const save = i;
      const t = readWord();
      if (t === "noaccess") readWord();
      else if (t !== "NP" && t !== "|") i = save;
    }
  }
  const csAt = indexOf(p, "/CharStrings", 0, n);
  if (csAt >= 0) {
    i = csAt + 12;
    readWord(); // count
    // up to "begin"
    for (let guard = 0; guard < 8 && i < n; guard++) if (readWord() === "begin") break;
    for (;;) {
      skipSpace();
      if (i >= n) break;
      if (p[i] !== 47) {
        const w = readWord();
        if (w === "end" || w === "") break;
        continue;
      }
      const name = readName();
      const len = parseInt(readWord(), 10);
      if (!name || !Number.isFinite(len) || len < 0) break;
      const data = readBinary(len);
      out.charStrings.push([name, data]);
      const save = i;
      const t = readWord();
      if (t === "noaccess") readWord();
      else if (t !== "ND" && t !== "|-") i = save;
    }
  }
  return out;
}

export class Type1Font {
  constructor(bytes, lengths) {
    const { clear, cipher } = segments(bytes, lengths);
    const info = parseClearText(latin(clear));
    Object.assign(this, info);
    const priv = parsePrivate(decrypt(cipher, 55665, 4));
    const decode = (cs) => (priv.lenIV >= 0 ? decrypt(cs, 4330, priv.lenIV) : cs);
    this.subrs = priv.subrs.map((s) => (s ? decode(s) : null));
    const glyphs = priv.charStrings.map(([name, data]) => [name, decode(data)]);
    // FreeType numbering: /.notdef must be glyph 0.
    const notdef = glyphs.findIndex((g) => g[0] === ".notdef");
    if (notdef > 0) [glyphs[0], glyphs[notdef]] = [glyphs[notdef], glyphs[0]];
    else if (notdef < 0) {
      if (glyphs.length) glyphs.push(glyphs[0]);
      glyphs[0] = [".notdef", new Uint8Array([139, 139, 13, 14])]; // 0 0 hsbw endchar
    }
    this.glyphs = glyphs;
    this.numGlyphs = glyphs.length;
    this.nameIndex = new Map();
    glyphs.forEach(([name], i) => {
      if (!this.nameIndex.has(name)) this.nameIndex.set(name, i);
    });
    this.builtinEncoding =
      this.encoding === "StandardEncoding" || !this.encoding ? StandardEncoding : this.encoding;
    this._metrics = new Map();
  }
  glyphName(gid) {
    return this.glyphs[gid]?.[0] ?? "";
  }
  gidOfName(name) {
    return this.nameIndex.get(name) ?? -1;
  }
  /** Built-in encoding: code -> gid (0 when the glyph is missing). */
  gidOfCode(code) {
    const name = this.builtinEncoding[code];
    return name ? this.nameIndex.get(name) ?? 0 : 0;
  }
  metrics(gid) {
    let m = this._metrics.get(gid);
    if (!m) {
      try {
        m = runType1(this, this.glyphs[gid]?.[1], this.subrs, 0);
      } catch {
        m = { width: 0, box: null };
      }
      this._metrics.set(gid, m);
    }
    return m;
  }
  /** Advance width in glyph space (× fontMatrix for em). */
  width(gid) {
    return this.metrics(gid).width;
  }
  advance(gid) {
    return this.width(gid) * this.fontMatrix[0];
  }
  glyphBBox(gid) {
    return this.metrics(gid).box;
  }
}

/**
 * Type 1 charstring interpreter. `font` provides gidOfName/glyphs for seac;
 * returns { width, box } in glyph space.
 */
export function runType1(font, code, subrs, depth) {
  const out = { width: 0, box: null };
  if (!code) return out;
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  let x = 0,
    y = 0,
    open = false;
  const point = (px, py) => {
    if (px < box[0]) box[0] = px;
    if (py < box[1]) box[1] = py;
    if (px > box[2]) box[2] = px;
    if (py > box[3]) box[3] = py;
  };
  let stack = [],
    ps = [],
    flex = null,
    done = false,
    seac = null;
  const move = (dx, dy) => {
    x += dx;
    y += dy;
    if (flex) {
      flex.push([x, y]);
      return;
    }
    open = true;
    point(x, y);
  };
  const line = (dx, dy) => {
    x += dx;
    y += dy;
    point(x, y);
  };
  const curve = (a, b, c, d, e, f) => {
    const x1 = x + a,
      y1 = y + b,
      x2 = x1 + c,
      y2 = y1 + d;
    x = x2 + e;
    y = y2 + f;
    point(x1, y1);
    point(x2, y2);
    point(x, y);
  };
  const exec = (cs, level) => {
    if (level > 10) throw new Error("Type 1: subroutine nesting");
    for (let i = 0; i < cs.length && !done; ) {
      const v = cs[i++];
      if (v >= 32) {
        if (v <= 246) stack.push(v - 139);
        else if (v <= 250) stack.push((v - 247) * 256 + cs[i++] + 108);
        else if (v <= 254) stack.push(-(v - 251) * 256 - cs[i++] - 108);
        else {
          stack.push((cs[i] << 24) | (cs[i + 1] << 16) | (cs[i + 2] << 8) | cs[i + 3]);
          i += 4;
        }
        continue;
      }
      switch (v) {
        case 13: // hsbw: sbx wx
          x = stack[0] || 0;
          y = 0;
          out.width = stack[1] || 0;
          stack = [];
          break;
        case 1:
        case 3:
          stack = [];
          break;
        case 4: // vmoveto
          move(0, stack.pop() || 0);
          stack = [];
          break;
        case 22: // hmoveto
          move(stack.pop() || 0, 0);
          stack = [];
          break;
        case 21: {
          // rmoveto
          const dy = stack.pop() || 0,
            dx = stack.pop() || 0;
          move(dx, dy);
          stack = [];
          break;
        }
        case 5:
          line(stack[0] || 0, stack[1] || 0);
          stack = [];
          break;
        case 6:
          line(stack[0] || 0, 0);
          stack = [];
          break;
        case 7:
          line(0, stack[0] || 0);
          stack = [];
          break;
        case 8:
          curve(stack[0], stack[1], stack[2], stack[3], stack[4], stack[5]);
          stack = [];
          break;
        case 30: // vhcurveto: dy1 dx2 dy2 dx3
          curve(0, stack[0], stack[1], stack[2], stack[3], 0);
          stack = [];
          break;
        case 31: // hvcurveto: dx1 dx2 dy2 dy3
          curve(stack[0], 0, stack[1], stack[2], 0, stack[3]);
          stack = [];
          break;
        case 9: // closepath
          stack = [];
          break;
        case 10: {
          // callsubr
          const n = stack.pop();
          const s = subrs[n];
          if (s) exec(s, level + 1);
          break;
        }
        case 11:
          return;
        case 14: // endchar
          done = true;
          break;
        case 12: {
          const e = cs[i++];
          switch (e) {
            case 0: // dotsection
            case 1: // vertical stem triple
            case 2: // horizontal stem triple
              stack = [];
              break;
            case 6: // seac: asb adx ady bchar achar
              seac = stack.slice(-5);
              done = true;
              break;
            case 7: // sbw: sbx sby wx wy
              x = stack[0] || 0;
              y = stack[1] || 0;
              out.width = stack[2] || 0;
              stack = [];
              break;
            case 12: {
              const b = stack.pop(),
                a = stack.pop();
              stack.push(b ? a / b : 0);
              break;
            }
            case 16: {
              // callothersubr: arg1 ... argn n othersubr#
              const index = stack.pop(),
                n = stack.pop();
              const args = stack.splice(stack.length - n, n);
              if (index === 1) {
                flex = [];
              } else if (index === 2) {
                // flex point is added by the preceding rmoveto
              } else if (index === 0 && flex) {
                // 7 points: reference point + 2 curves
                const pts = flex;
                flex = null;
                if (pts.length >= 7) {
                  for (let k = 1; k < 7; k++) point(pts[k][0], pts[k][1]);
                  x = pts[6][0];
                  y = pts[6][1];
                }
                ps = [y, x];
                break;
              }
              ps = args.reverse();
              break;
            }
            case 17: // pop
              stack.push(ps.length ? ps.shift() : 0);
              break;
            case 33: {
              // setcurrentpoint
              const sy = stack.pop(),
                sx = stack.pop();
              x = sx;
              y = sy;
              stack = [];
              break;
            }
            default:
              stack = [];
          }
          break;
        }
        default:
          stack = [];
      }
    }
  };
  exec(code, 0);
  if (seac && font?.gidOfName && depth < 2) {
    const [asb, adx, ady, bchar, achar] = seac;
    const base = font.gidOfName(StandardEncoding[bchar] || ""),
      accent = font.gidOfName(StandardEncoding[achar] || "");
    if (base >= 0) {
      const m = runType1(font, font.charStrings?.items[base] ?? font.glyphs?.[base]?.[1], subrs, depth + 1);
      out.width = m.width;
      if (m.box) {
        point(m.box[0], m.box[1]);
        point(m.box[2], m.box[3]);
        open = true;
      }
    }
    if (accent >= 0) {
      const m = runType1(font, font.charStrings?.items[accent] ?? font.glyphs?.[accent]?.[1], subrs, depth + 1);
      if (m.box) {
        const dx = adx - asb;
        point(m.box[0] + dx, m.box[1] + ady);
        point(m.box[2] + dx, m.box[3] + ady);
        open = true;
      }
    }
  }
  out.box = open && box[0] <= box[2] ? box : null;
  return out;
}

export function parseType1(bytes, lengths) {
  return new Type1Font(bytes, lengths);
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

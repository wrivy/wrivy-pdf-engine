// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

// Compact Font Format (CFF 1) reader: Top/Private DICTs, charsets,
// encodings, CID-keyed fonts (FDArray/FDSelect) and a Type 2 charstring
// interpreter that yields advance widths and glyph control boxes.
// Reference: Adobe Technical Notes #5176 (CFF) and #5177 (Type 2 charstrings).
import { standardStrings, isoAdobeCharset, expertCharset, expertSubsetCharset } from "./cffdata.mjs";
import { runType1 } from "./type1.mjs";
import { StandardEncoding, ExpertEncoding } from "./encodings.mjs";

export function readIndex(b, p) {
  const count = (b[p] << 8) | b[p + 1];
  if (count === 0) return { count: 0, items: [], start: p, end: p + 2 };
  const offSize = b[p + 2];
  if (offSize < 1 || offSize > 4) throw new Error("CFF: bad INDEX offset size");
  const offsets = new Array(count + 1);
  let q = p + 3;
  for (let i = 0; i <= count; i++) {
    let v = 0;
    for (let k = 0; k < offSize; k++) v = v * 256 + b[q++];
    offsets[i] = v;
  }
  const base = q - 1;
  const items = new Array(count);
  for (let i = 0; i < count; i++) {
    const s = base + offsets[i],
      e = base + offsets[i + 1];
    if (s > e || e > b.length) throw new Error("CFF: INDEX out of range");
    items[i] = b.subarray(s, e);
  }
  return { count, items, start: p, end: base + offsets[count] };
}

const REAL_NIBBLES = "0123456789.EE?-";
/** DICT -> Map(operator key -> operand array). Escaped operators are 1200+n. */
export function readDict(data) {
  const out = new Map();
  let ops = [];
  for (let i = 0; i < data.length; ) {
    const b0 = data[i];
    if (b0 <= 21) {
      let key = b0;
      i++;
      if (b0 === 12) key = 1200 + data[i++];
      out.set(key, ops);
      ops = [];
    } else if (b0 === 28) {
      ops.push(((data[i + 1] << 24) | (data[i + 2] << 16)) >> 16);
      i += 3;
    } else if (b0 === 29) {
      ops.push((data[i + 1] << 24) | (data[i + 2] << 16) | (data[i + 3] << 8) | data[i + 4]);
      i += 5;
    } else if (b0 === 30) {
      let s = "";
      i++;
      for (;;) {
        const v = data[i++];
        const a = v >> 4,
          c = v & 15;
        if (a === 15) break;
        s += a === 12 ? "E-" : REAL_NIBBLES[a];
        if (c === 15) break;
        s += c === 12 ? "E-" : REAL_NIBBLES[c];
      }
      ops.push(parseFloat(s) || 0);
    } else if (b0 >= 32 && b0 <= 246) {
      ops.push(b0 - 139);
      i++;
    } else if (b0 >= 247 && b0 <= 250) {
      ops.push((b0 - 247) * 256 + data[i + 1] + 108);
      i += 2;
    } else if (b0 >= 251 && b0 <= 254) {
      ops.push(-(b0 - 251) * 256 - data[i + 1] - 108);
      i += 2;
    } else i++; // reserved
  }
  return out;
}

const subrBias = (n) => (n < 1240 ? 107 : n < 33900 ? 1131 : 32768);

export class CFFFont {
  constructor(bytes) {
    this.bytes = bytes;
    const b = bytes;
    if (b.length < 4 || b[0] !== 1) throw new Error("CFF: unsupported version");
    const hdrSize = b[2];
    this.names = readIndex(b, hdrSize);
    this.topDicts = readIndex(b, this.names.end);
    this.strings = readIndex(b, this.topDicts.end);
    this.gsubrs = readIndex(b, this.strings.end);
    this.gsubrsEnd = this.gsubrs.end;
    if (!this.topDicts.count) throw new Error("CFF: no Top DICT");
    this.name = latin(this.names.items[0] || new Uint8Array());
    const top = (this.top = readDict(this.topDicts.items[0]));
    this.isCID = top.has(1230);
    this.fontMatrix = top.get(1207) || [0.001, 0, 0, 0.001, 0, 0];
    this.fontBBox = top.get(5) || [0, 0, 0, 0];
    this.isFixedPitch = !!(top.get(1201)?.[0] ?? 0);
    this.italicAngle = top.get(1202)?.[0] ?? 0;
    this.charstringType = top.get(1206)?.[0] ?? 2;
    const csOff = top.get(17)?.[0];
    if (csOff === undefined) throw new Error("CFF: no CharStrings");
    this.charStrings = readIndex(b, csOff);
    this.numGlyphs = this.charStrings.count;
    // Private DICT(s)
    if (this.isCID) {
      const fdArray = readIndex(b, top.get(1236)[0]);
      this.fdArray = fdArray;
      this.fds = fdArray.items.map((d) => this._private(readDict(d)));
      this.fdSelect = this._readFDSelect(top.get(1237)?.[0]);
    } else {
      this.fds = [this._private(top)];
      this.fdSelect = null;
    }
    this.charsetOffset = top.get(15)?.[0] ?? 0;
    this.charset = this._readCharset(this.charsetOffset);
    this.encodingOffset = top.get(16)?.[0] ?? 0;
    this.encoding = this.isCID ? null : this._readEncoding(this.encodingOffset);
    this._widths = new Map();
    this._boxes = new Map();
    this._nameIndex = null;
  }
  _private(dict) {
    const p = dict.get(18);
    const out = { dict, subrs: null, defaultWidthX: 0, nominalWidthX: 0, size: 0, offset: 0 };
    if (!p || p.length < 2) return out;
    const [size, offset] = p;
    out.size = size;
    out.offset = offset;
    if (offset + size > this.bytes.length) return out;
    const priv = readDict(this.bytes.subarray(offset, offset + size));
    out.private = priv;
    out.defaultWidthX = priv.get(20)?.[0] ?? 0;
    out.nominalWidthX = priv.get(21)?.[0] ?? 0;
    const subrs = priv.get(19)?.[0];
    if (subrs !== undefined) {
      try {
        out.subrs = readIndex(this.bytes, offset + subrs);
      } catch {
        out.subrs = null;
      }
    }
    return out;
  }
  _readFDSelect(off) {
    const n = this.numGlyphs,
      b = this.bytes,
      sel = new Uint8Array(n);
    if (off === undefined || off >= b.length) return sel;
    const format = b[off];
    if (format === 0) {
      for (let i = 0; i < n; i++) sel[i] = b[off + 1 + i];
    } else if (format === 3) {
      const ranges = (b[off + 1] << 8) | b[off + 2];
      let p = off + 3;
      for (let i = 0; i < ranges; i++) {
        const first = (b[p] << 8) | b[p + 1],
          fd = b[p + 2],
          next = (b[p + 3] << 8) | b[p + 4];
        for (let g = first; g < next && g < n; g++) sel[g] = fd;
        p += 3;
      }
    }
    return sel;
  }
  /** gid -> SID (or CID for CID-keyed fonts). */
  _readCharset(off) {
    const n = this.numGlyphs,
      out = new Uint16Array(n);
    if (!this.isCID && off <= 2) {
      const pre = off === 0 ? isoAdobeCharset : off === 1 ? expertCharset : expertSubsetCharset;
      for (let g = 0; g < n && g < pre.length; g++) out[g] = this.sidOfName(pre[g]);
      return out;
    }
    const b = this.bytes;
    if (off >= b.length) return out;
    const format = b[off];
    let p = off + 1,
      g = 1;
    if (format === 0) {
      for (; g < n; g++, p += 2) out[g] = (b[p] << 8) | b[p + 1];
    } else if (format === 1 || format === 2) {
      while (g < n && p < b.length) {
        let first = (b[p] << 8) | b[p + 1];
        const left = format === 1 ? b[p + 2] : (b[p + 2] << 8) | b[p + 3];
        p += format === 1 ? 3 : 4;
        for (let i = 0; i <= left && g < n; i++) out[g++] = first++;
      }
    }
    return out;
  }
  /** code -> gid for non-CID fonts (built-in encoding). */
  _readEncoding(off) {
    const enc = new Map();
    if (off <= 1) {
      // Predefined encodings map codes to glyph names; resolve through the charset.
      const names = off === 0 ? StandardEncoding : ExpertEncoding;
      names.forEach((name, code) => {
        if (!name) return;
        const gid = this.gidOfName(name);
        if (gid > 0) enc.set(code, gid);
      });
      return enc;
    }
    const b = this.bytes;
    if (off >= b.length) return enc;
    const format = b[off] & 0x7f,
      sups = b[off] & 0x80;
    let p = off + 1;
    if (format === 0) {
      const n = b[p++];
      for (let i = 1; i <= n; i++) enc.set(b[p++], i);
    } else if (format === 1) {
      const ranges = b[p++];
      let g = 1;
      for (let i = 0; i < ranges; i++) {
        const first = b[p],
          left = b[p + 1];
        p += 2;
        for (let k = 0; k <= left; k++) enc.set(first + k, g++);
      }
    }
    if (sups) {
      const n = b[p++];
      for (let i = 0; i < n; i++) {
        const code = b[p],
          sid = (b[p + 1] << 8) | b[p + 2];
        p += 3;
        const gid = this.gidOfSid(sid);
        if (gid > 0) enc.set(code, gid);
      }
    }
    return enc;
  }
  string(sid) {
    if (sid < standardStrings.length) return standardStrings[sid];
    const s = this.strings.items[sid - standardStrings.length];
    return s ? latin(s) : "";
  }
  sidOfName(name) {
    if (!this._sidByName) {
      this._sidByName = new Map();
      standardStrings.forEach((s, i) => this._sidByName.set(s, i));
      this.strings.items.forEach((s, i) => {
        const n = latin(s);
        if (!this._sidByName.has(n)) this._sidByName.set(n, standardStrings.length + i);
      });
    }
    return this._sidByName.get(name) ?? 0;
  }
  gidOfSid(sid) {
    for (let g = 0; g < this.numGlyphs; g++) if (this.charset[g] === sid) return g;
    return -1;
  }
  /** Glyph name of a gid (non-CID fonts), "" for CID fonts. */
  glyphName(gid) {
    if (this.isCID || gid < 0 || gid >= this.numGlyphs) return "";
    return gid === 0 ? ".notdef" : this.string(this.charset[gid]);
  }
  get nameIndex() {
    if (this._nameIndex) return this._nameIndex;
    const m = new Map();
    if (!this.isCID)
      for (let g = 0; g < this.numGlyphs; g++) {
        const n = this.glyphName(g);
        if (n && !m.has(n)) m.set(n, g);
      }
    return (this._nameIndex = m);
  }
  gidOfName(name) {
    if (this.isCID) return -1;
    // Called while the encoding is being read: the charset is ready by then.
    if (!this._nameIndex && this.charset) return this.nameIndex.get(name) ?? -1;
    return this.nameIndex.get(name) ?? -1;
  }
  /** CID -> gid for CID-keyed fonts. */
  gidOfCid(cid) {
    if (!this.isCID) return cid < this.numGlyphs ? cid : 0;
    if (!this._cidIndex) {
      this._cidIndex = new Map();
      for (let g = 0; g < this.numGlyphs; g++)
        if (!this._cidIndex.has(this.charset[g])) this._cidIndex.set(this.charset[g], g);
    }
    return this._cidIndex.get(cid) ?? 0;
  }
  cidOfGid(gid) {
    return this.isCID ? this.charset[gid] ?? 0 : gid;
  }
  fdOf(gid) {
    return this.fds[this.fdSelect ? this.fdSelect[gid] || 0 : 0] || this.fds[0];
  }
  /** Advance width in glyph-space units (× fontMatrix for em). */
  width(gid) {
    if (gid < 0 || gid >= this.numGlyphs) return 0;
    if (!this._widths.has(gid)) this._run(gid);
    return this._widths.get(gid) ?? 0;
  }
  /** Advance in em. */
  advance(gid) {
    return this.width(gid) * this.fontMatrix[0];
  }
  /** Control box in glyph-space units, null for an empty glyph. */
  glyphBBox(gid) {
    if (gid < 0 || gid >= this.numGlyphs) return null;
    if (!this._boxes.has(gid)) this._run(gid);
    return this._boxes.get(gid) ?? null;
  }
  _run(gid) {
    let result;
    try {
      result = this.charstringType === 1 ? runType1Charstring(this, gid) : runType2(this, gid);
    } catch {
      result = { width: this.fdOf(gid).defaultWidthX, box: null };
    }
    this._widths.set(gid, result.width);
    this._boxes.set(gid, result.box);
  }
}

function latin(b) {
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
}

/** Type 2 charstring interpreter collecting width and control box. */
function runType2(font, gid) {
  const fd = font.fdOf(gid);
  const out = { width: fd.defaultWidthX, box: null };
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
  const move = (dx, dy) => {
    x += dx;
    y += dy;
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
  let stack = [],
    nStems = 0,
    haveWidth = false,
    done = false,
    seac = null;
  const transient = new Array(32).fill(0);
  const gsubrs = font.gsubrs,
    gbias = subrBias(gsubrs.count),
    lsubrs = fd.subrs,
    lbias = lsubrs ? subrBias(lsubrs.count) : 0;
  const takeWidth = (even) => {
    if (haveWidth) return;
    haveWidth = true;
    if (stack.length % 2 !== (even ? 0 : 1) && stack.length > 0) {
      out.width = fd.nominalWidthX + stack.shift();
    }
  };
  const exec = (code, depth) => {
    if (depth > 10) throw new Error("charstring: subroutine nesting");
    for (let i = 0; i < code.length && !done; ) {
      const v = code[i++];
      if (v >= 32 || v === 28) {
        if (v === 28) {
          stack.push(((code[i] << 24) | (code[i + 1] << 16)) >> 16);
          i += 2;
        } else if (v <= 246) stack.push(v - 139);
        else if (v <= 250) stack.push((v - 247) * 256 + code[i++] + 108);
        else if (v <= 254) stack.push(-(v - 251) * 256 - code[i++] - 108);
        else {
          stack.push(
            ((code[i] << 24) | (code[i + 1] << 16) | (code[i + 2] << 8) | code[i + 3]) / 65536,
          );
          i += 4;
        }
        continue;
      }
      switch (v) {
        case 1: // hstem
        case 3: // vstem
        case 18: // hstemhm
        case 23: // vstemhm
          takeWidth(true);
          nStems += stack.length >> 1;
          stack = [];
          break;
        case 19: // hintmask
        case 20: // cntrmask
          takeWidth(true);
          nStems += stack.length >> 1;
          stack = [];
          i += (nStems + 7) >> 3;
          break;
        case 21: // rmoveto
          takeWidth(true);
          move(stack[0] || 0, stack[1] || 0);
          stack = [];
          break;
        case 22: // hmoveto
          takeWidth(false);
          move(stack[0] || 0, 0);
          stack = [];
          break;
        case 4: // vmoveto
          takeWidth(false);
          move(0, stack[0] || 0);
          stack = [];
          break;
        case 5: // rlineto
          for (let k = 0; k + 1 < stack.length; k += 2) line(stack[k], stack[k + 1]);
          stack = [];
          break;
        case 6: // hlineto
        case 7: {
          // vlineto
          let horizontal = v === 6;
          for (let k = 0; k < stack.length; k++) {
            if (horizontal) line(stack[k], 0);
            else line(0, stack[k]);
            horizontal = !horizontal;
          }
          stack = [];
          break;
        }
        case 8: // rrcurveto
          for (let k = 0; k + 5 < stack.length; k += 6)
            curve(stack[k], stack[k + 1], stack[k + 2], stack[k + 3], stack[k + 4], stack[k + 5]);
          stack = [];
          break;
        case 24: {
          // rcurveline
          let k = 0;
          for (; k + 5 < stack.length - 2; k += 6)
            curve(stack[k], stack[k + 1], stack[k + 2], stack[k + 3], stack[k + 4], stack[k + 5]);
          line(stack[k] || 0, stack[k + 1] || 0);
          stack = [];
          break;
        }
        case 25: {
          // rlinecurve
          let k = 0;
          for (; k + 1 < stack.length - 6; k += 2) line(stack[k], stack[k + 1]);
          curve(stack[k], stack[k + 1], stack[k + 2], stack[k + 3], stack[k + 4], stack[k + 5]);
          stack = [];
          break;
        }
        case 26: {
          // vvcurveto
          let k = 0,
            dx1 = 0;
          if (stack.length % 4) dx1 = stack[k++];
          for (; k + 3 < stack.length; k += 4) {
            curve(dx1, stack[k], stack[k + 1], stack[k + 2], 0, stack[k + 3]);
            dx1 = 0;
          }
          stack = [];
          break;
        }
        case 27: {
          // hhcurveto
          let k = 0,
            dy1 = 0;
          if (stack.length % 4) dy1 = stack[k++];
          for (; k + 3 < stack.length; k += 4) {
            curve(stack[k], dy1, stack[k + 1], stack[k + 2], stack[k + 3], 0);
            dy1 = 0;
          }
          stack = [];
          break;
        }
        case 30: // vhcurveto
        case 31: {
          // hvcurveto
          let k = 0,
            horizontal = v === 31;
          while (k + 3 < stack.length) {
            const last = stack.length - k === 5;
            if (horizontal)
              curve(stack[k], 0, stack[k + 1], stack[k + 2], last ? stack[k + 4] : 0, stack[k + 3]);
            else
              curve(0, stack[k], stack[k + 1], stack[k + 2], stack[k + 3], last ? stack[k + 4] : 0);
            k += last ? 5 : 4;
            horizontal = !horizontal;
          }
          stack = [];
          break;
        }
        case 10: {
          // callsubr
          const n = stack.pop() + lbias;
          if (lsubrs && n >= 0 && n < lsubrs.count) exec(lsubrs.items[n], depth + 1);
          break;
        }
        case 29: {
          // callgsubr
          const n = stack.pop() + gbias;
          if (n >= 0 && n < gsubrs.count) exec(gsubrs.items[n], depth + 1);
          break;
        }
        case 11: // return
          return;
        case 14: // endchar
          if (!haveWidth) {
            haveWidth = true;
            if (stack.length === 1 || stack.length === 5) out.width = fd.nominalWidthX + stack.shift();
          }
          if (stack.length >= 4) seac = stack.slice(-4);
          done = true;
          stack = [];
          break;
        case 12: {
          const e = code[i++];
          switch (e) {
            case 3: {
              const b = stack.pop(),
                a = stack.pop();
              stack.push(a && b ? 1 : 0);
              break;
            }
            case 4: {
              const b = stack.pop(),
                a = stack.pop();
              stack.push(a || b ? 1 : 0);
              break;
            }
            case 5:
              stack.push(stack.pop() ? 0 : 1);
              break;
            case 9:
              stack.push(Math.abs(stack.pop()));
              break;
            case 10:
              stack.push(stack.pop() + stack.pop());
              break;
            case 11: {
              const b = stack.pop();
              stack.push(stack.pop() - b);
              break;
            }
            case 12: {
              const b = stack.pop();
              stack.push(b ? stack.pop() / b : (stack.pop(), 0));
              break;
            }
            case 14:
              stack.push(-stack.pop());
              break;
            case 15:
              stack.push(stack.pop() === stack.pop() ? 1 : 0);
              break;
            case 18:
              stack.pop();
              break;
            case 20: {
              const idx = stack.pop();
              transient[idx & 31] = stack.pop();
              break;
            }
            case 21:
              stack.push(transient[stack.pop() & 31]);
              break;
            case 22: {
              const v2 = stack.pop(),
                v1 = stack.pop(),
                s2 = stack.pop(),
                s1 = stack.pop();
              stack.push(v1 <= v2 ? s1 : s2);
              break;
            }
            case 23:
              stack.push(0.5);
              break;
            case 24:
              stack.push(stack.pop() * stack.pop());
              break;
            case 26:
              stack.push(Math.sqrt(Math.max(0, stack.pop())));
              break;
            case 27:
              stack.push(stack.at(-1));
              break;
            case 28: {
              const b = stack.pop(),
                a = stack.pop();
              stack.push(b, a);
              break;
            }
            case 29: {
              const idx = stack.pop();
              stack.push(stack[stack.length - 1 - Math.max(0, idx)]);
              break;
            }
            case 30: {
              const j = stack.pop(),
                n = stack.pop();
              if (n > 0 && n <= stack.length) {
                const part = stack.splice(stack.length - n, n);
                const s = ((j % n) + n) % n;
                stack.push(...part.slice(n - s), ...part.slice(0, n - s));
              }
              break;
            }
            case 34: {
              // hflex
              const [dx1, dx2, dy2, dx3, dx4, dx5, dx6] = stack;
              curve(dx1, 0, dx2, dy2, dx3, 0);
              curve(dx4, 0, dx5, -dy2, dx6, 0);
              stack = [];
              break;
            }
            case 35: {
              // flex
              const s = stack;
              curve(s[0], s[1], s[2], s[3], s[4], s[5]);
              curve(s[6], s[7], s[8], s[9], s[10], s[11]);
              stack = [];
              break;
            }
            case 36: {
              // hflex1
              const [dx1, dy1, dx2, dy2, dx3, dx4, dx5, dy5, dx6] = stack;
              curve(dx1, dy1, dx2, dy2, dx3, 0);
              curve(dx4, 0, dx5, dy5, dx6, -(dy1 + dy2 + dy5));
              stack = [];
              break;
            }
            case 37: {
              // flex1
              const s = stack;
              const dx = s[0] + s[2] + s[4] + s[6] + s[8],
                dy = s[1] + s[3] + s[5] + s[7] + s[9];
              curve(s[0], s[1], s[2], s[3], s[4], s[5]);
              if (Math.abs(dx) > Math.abs(dy)) curve(s[6], s[7], s[8], s[9], s[10], -dy);
              else curve(s[6], s[7], s[8], s[9], -dx, s[10]);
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
  exec(font.charStrings.items[gid], 0);
  if (seac && !font.isCID) {
    // Standard-encoding accented character: base + accent offset.
    const [adx, ady, bchar, achar] = seac;
    const base = font.gidOfName(StandardEncoding[bchar] || ""),
      accent = font.gidOfName(StandardEncoding[achar] || "");
    if (base > 0) {
      const bb = font.glyphBBox(base);
      if (bb) {
        point(bb[0], bb[1]);
        point(bb[2], bb[3]);
      }
    }
    if (accent > 0) {
      const ab = font.glyphBBox(accent);
      if (ab) {
        point(ab[0] + adx, ab[1] + ady);
        point(ab[2] + adx, ab[3] + ady);
      }
    }
  }
  out.box = open && box[0] <= box[2] ? box : null;
  return out;
}

/** CFF fonts with CharstringType 1 hold Type 1 charstrings (unencrypted). */
function runType1Charstring(font, gid) {
  return runType1(font, font.charStrings.items[gid], font.fdOf(gid).subrs?.items || [], 0);
}

export function parseCFF(bytes) {
  return new CFFFont(bytes);
}

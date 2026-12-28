/*!
 * Copyright 2012 Mozilla Foundation
 * SPDX-License-Identifier: Apache-2.0
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Origin:
 *   Derived from Mozilla pdf.js `src/core/binary_cmap.js`
 *   (https://github.com/mozilla/pdf.js).
 *
 * Modifications (Copyright 2026 Wrivy, pursuant to Apache-2.0 Section 4(b)):
 *   - Converted from an asynchronous stream/class reader (`BinaryCMapReader` /
 *     `BinaryCMapStream`) into a synchronous standalone function
 *     `readBinaryCMap(data, CMapClass, name, resolveUseCMap)`.
 *   - Removed pdf.js internal module imports; accepted the target `CMap`
 *     constructor/factory and optional `usecmap` resolver as parameters to
 *     avoid circular dependencies.
 *   - Adapted decoded entries (`addCodespace`, `mapCid`, `mapCidRange`,
 *     `mapUnicode`, `mapUnicodeRange`, `wmode`, `usecmap`) and UTF-16BE code
 *     point conversion to populate this engine's `CMap` data structure, with
 *     bounds checks against truncated binary streams.
 */

function utf16BytesToCodePoints(bytes) {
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

/**
 * Reader for the compact binary CMap format used by `.bcmap` files.
 *
 * @param {Uint8Array} data - Raw `.bcmap` binary buffer.
 * @param {Function} CMapClass - `CMap` class constructor or `(name) => CMap` factory.
 * @param {string} [name=""] - CMap resource name.
 * @param {((useName: string) => any) | null} [resolveUseCMap] - Optional resolver for `usecmap` references.
 */
export function readBinaryCMap(data, CMapClass, name = "", resolveUseCMap = CMapClass?.getPredefined) {
  const cmap = CMapClass.prototype ? new CMapClass(name) : CMapClass(name);
  let p = 0;
  const byte = () => (p < data.length ? data[p++] : -1);
  // Inside an entry the data must not run out (a damaged or wrong file would
  // otherwise read endless 0xff bytes for as many entries as it claims).
  const must = () => {
    if (p >= data.length) throw new Error("bcmap: truncated");
    return data[p++];
  };
  const number = () => {
    let n = 0,
      b;
    do {
      b = byte();
      if (b < 0) throw new Error("bcmap: truncated");
      n = n * 128 + (b & 0x7f);
    } while (b & 0x80);
    return n;
  };
  const signed = () => {
    const n = number();
    return n % 2 ? -((n - 1) / 2) - 1 : n / 2;
  };
  const string = () => {
    const len = number();
    let s = "";
    for (let i = 0; i < len; i++) s += String.fromCharCode(number());
    return s;
  };
  // Fixed-size big-endian numbers kept as byte arrays (up to 16 bytes).
  const readHex = (out, size) => {
    for (let i = 0; i <= size; i++) out[i] = must();
  };
  const readHexNumber = (out, size) => {
    const stack = [];
    let b;
    do {
      b = must();
      stack.push(b & 0x7f);
    } while (b & 0x80);
    let i = size,
      buffer = 0,
      bits = 0;
    while (i >= 0) {
      while (bits < 8 && stack.length) {
        buffer |= stack.pop() << bits;
        bits += 7;
      }
      out[i] = buffer & 255;
      i--;
      buffer >>= 8;
      bits -= 8;
    }
  };
  const readHexSigned = (out, size) => {
    readHexNumber(out, size);
    const sign = out[size] & 1 ? 255 : 0;
    let c = 0;
    for (let i = 0; i <= size; i++) {
      c = ((c & 1) << 8) | out[i];
      out[i] = (c >> 1) ^ sign;
    }
  };
  const add = (a, b, size) => {
    let c = 0;
    for (let i = size; i >= 0; i--) {
      c += a[i] + b[i];
      a[i] = c & 255;
      c >>= 8;
    }
  };
  const inc = (a, size) => {
    let c = 1;
    for (let i = size; i >= 0 && c > 0; i--) {
      c += a[i];
      a[i] = c & 255;
      c >>= 8;
    }
  };
  const toInt = (a, size) => {
    let n = 0;
    for (let i = 0; i <= size; i++) n = n * 256 + a[i];
    return n;
  };
  const header = byte();
  if (header < 0 || header > 7) throw new Error("bcmap: not a binary CMap");
  cmap.wmode = header & 1;
  const start = new Uint8Array(16),
    end = new Uint8Array(16),
    char = new Uint8Array(16),
    code = new Uint8Array(16),
    tmp = new Uint8Array(16);
  let use = null,
    b;
  while ((b = byte()) >= 0) {
    const type = b >> 5;
    if (type === 7) {
      const sub = b & 0x1f;
      if (sub === 0) string();
      else if (sub === 1) use = string();
      continue;
    }
    const sequence = !!(b & 0x10),
      size = b & 15,
      count = number();
    // every entry occupies at least one more byte
    if (count > data.length - p + 1) throw new Error("bcmap: bad entry count");
    switch (type) {
      case 0: // codespacerange
        readHex(start, size);
        readHexNumber(end, size);
        add(end, start, size);
        cmap.addCodespace(size + 1, toInt(start, size), toInt(end, size));
        for (let i = 1; i < count; i++) {
          inc(end, size);
          readHexNumber(start, size);
          add(start, end, size);
          readHexNumber(end, size);
          add(end, start, size);
          cmap.addCodespace(size + 1, toInt(start, size), toInt(end, size));
        }
        break;
      case 1: // notdefrange
        readHex(start, size);
        readHexNumber(end, size);
        add(end, start, size);
        number();
        for (let i = 1; i < count; i++) {
          inc(end, size);
          readHexNumber(start, size);
          add(start, end, size);
          readHexNumber(end, size);
          add(end, start, size);
          number();
        }
        break;
      case 2: {
        // cidchar
        readHex(char, size);
        let cid = number();
        cmap.mapCid(toInt(char, size), cid);
        for (let i = 1; i < count; i++) {
          inc(char, size);
          if (!sequence) {
            readHexNumber(tmp, size);
            add(char, tmp, size);
          }
          cid = signed() + cid + 1;
          cmap.mapCid(toInt(char, size), cid);
        }
        break;
      }
      case 3: {
        // cidrange
        readHex(start, size);
        readHexNumber(end, size);
        add(end, start, size);
        let cid = number();
        cmap.mapCidRange(toInt(start, size), toInt(end, size), cid);
        for (let i = 1; i < count; i++) {
          inc(end, size);
          if (!sequence) {
            readHexNumber(start, size);
            add(start, end, size);
          } else start.set(end);
          readHexNumber(end, size);
          add(end, start, size);
          cid = number();
          cmap.mapCidRange(toInt(start, size), toInt(end, size), cid);
        }
        break;
      }
      case 4: {
        // bfchar: 2-byte source, (size+1)-byte destination
        readHex(char, 1);
        readHex(code, size);
        cmap.mapUnicode(toInt(char, 1), utf16BytesToCodePoints(code.slice(0, size + 1)));
        for (let i = 1; i < count; i++) {
          inc(char, 1);
          if (!sequence) {
            readHexNumber(tmp, 1);
            add(char, tmp, 1);
          }
          inc(code, size);
          readHexSigned(tmp, size);
          add(code, tmp, size);
          cmap.mapUnicode(toInt(char, 1), utf16BytesToCodePoints(code.slice(0, size + 1)));
        }
        break;
      }
      case 5: {
        // bfrange
        readHex(start, 1);
        readHexNumber(end, 1);
        add(end, start, 1);
        readHex(code, size);
        cmap.mapUnicodeRange(toInt(start, 1), toInt(end, 1), Array.from(code.slice(0, size + 1)));
        for (let i = 1; i < count; i++) {
          inc(end, 1);
          if (!sequence) {
            readHexNumber(start, 1);
            add(start, end, 1);
          } else start.set(end);
          readHexNumber(end, 1);
          add(end, start, 1);
          readHex(code, size);
          cmap.mapUnicodeRange(toInt(start, 1), toInt(end, 1), Array.from(code.slice(0, size + 1)));
        }
        break;
      }
      default:
        throw new Error("bcmap: unknown entry type " + type);
    }
  }
  if (use && typeof resolveUseCMap === "function") {
    cmap.usecmap = resolveUseCMap(use);
  }
  return cmap;
}

// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { asBytes, ByteStore } from "./bytes.mjs";
import { decodeTextString, encodeTextString, formatReal } from "./util.mjs";

const utf8Encoder = new TextEncoder();
const utf8DecoderFatal = new TextDecoder("utf-8", { fatal: true });

const HEX_DIGITS = "0123456789ABCDEF";
let nextValueIdentityKey = 0;

/**
 * Convert a JS string (UTF-8) into the internal raw byte-string representation of a PDF Name.
 * Pure ASCII strings pass through without allocation.
 *
 * @param {string | Uint8Array} str
 * @returns {string}
 */
export function nameIn(str) {
  if (str instanceof Uint8Array) {
    let raw = "";
    for (let i = 0; i < str.length; i++) {
      raw += String.fromCharCode(str[i]);
    }
    return raw;
  }
  const s = String(str);
  let allAscii = true;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) {
      allAscii = false;
      break;
    }
  }
  if (allAscii) return s;
  const bytes = utf8Encoder.encode(s);
  let raw = "";
  for (let i = 0; i < bytes.length; i++) {
    raw += String.fromCharCode(bytes[i]);
  }
  return raw;
}

/**
 * Convert an internal raw PDF Name byte-string back into a JS string via UTF-8 decoding
 * (with lossless Latin-1 fallback for legacy non-UTF-8 8-bit names).
 *
 * @param {string} raw
 * @returns {string}
 */
export function nameOut(raw) {
  const r = String(raw);
  let allAscii = true;
  for (let i = 0; i < r.length; i++) {
    if (r.charCodeAt(i) > 0x7f) {
      allAscii = false;
      break;
    }
  }
  if (allAscii) return r;
  const bytes = new Uint8Array(r.length);
  for (let i = 0; i < r.length; i++) {
    bytes[i] = r.charCodeAt(i) & 0xff;
  }
  try {
    return utf8DecoderFatal.decode(bytes);
  } catch {
    return r;
  }
}

/**
 * @param {number} b
 * @returns {boolean}
 */
function isNameSpecialByte(b) {
  if (b < 0x21 || b > 0x7e) return true;
  switch (b) {
    case 0x23: // #
    case 0x25: // %
    case 0x28: // (
    case 0x29: // )
    case 0x2f: // /
    case 0x3c: // <
    case 0x3e: // >
    case 0x5b: // [
    case 0x5d: // ]
    case 0x7b: // {
    case 0x7d: // }
      return true;
    default:
      return false;
  }
}

/**
 * Wrapper around any PDF object value:
 * `"null" | "bool" | "int" | "real" | "name" | "string" | "array" | "dict" | "ref"`.
 */
export class PdfValue {
  /**
   * @param {"null"|"bool"|"int"|"real"|"name"|"string"|"array"|"dict"|"ref"} t
   * @param {any} v
   * @param {any} [doc=null]
   * @param {number} [gen=0]
   */
  constructor(t, v = null, doc = null, gen = 0) {
    this.t = t;
    this.v = v;
    this.gen = gen | 0;
    this._doc = doc || null;
    this.identityKey = ++nextValueIdentityKey;
    this._ownerObj = 0;
    this._hasStream = false;
    this._streamDecoded = null;
    this._streamEncoded = null;
  }

  /**
   * Dereference indirect references transparently via the owning PdfFile.
   * @returns {PdfValue}
   */
  _target() {
    if (this.t === "ref") {
      if (this._doc && typeof this._doc._resolveRef === "function") {
        return this._doc._resolveRef(this) || PdfValue.Null;
      }
      return PdfValue.Null;
    }
    return this;
  }

  /**
   * Attach document and owning indirect object number recursively to direct children.
   * @param {any} doc
   * @param {number} ownerObj
   */
  _bindOwner(doc, ownerObj) {
    if (this === PdfValue.Null) return;
    if (doc) this._doc = doc;
    if (this.t === "ref") return;
    if (ownerObj > 0) this._ownerObj = ownerObj;
    if (this.t === "array") {
      for (let i = 0; i < this.v.length; i++) {
        this.v[i]._bindOwner(this._doc, this._ownerObj);
      }
    } else if (this.t === "dict") {
      for (const child of this.v.values()) {
        child._bindOwner(this._doc, this._ownerObj);
      }
    }
  }

  get _num() {
    return this._ownerObj;
  }

  set _num(v) {
    this._ownerObj = v | 0;
  }

  _dirty() {
    this._notifyMutated();
  }

  _notifyMutated() {
    if (this._doc && typeof this._doc._markDirty === "function") {
      this._doc._markDirty(this._ownerObj);
    }
  }

  /**
   * Convert a native JS value or PdfValue into a PdfValue bound to this node's document.
   * @param {any} val
   * @returns {PdfValue}
   */
  _wrapValue(val) {
    if (val instanceof PdfValue) {
      if (this._doc && val._doc && val._doc !== this._doc && val !== PdfValue.Null && typeof this._doc._toPDFObject === "function") {
        const grafted = this._doc._toPDFObject(val);
        if (this._ownerObj > 0 && grafted.t !== "ref" && grafted !== PdfValue.Null) {
          grafted._bindOwner(this._doc, this._ownerObj);
        }
        return grafted;
      }
      if (this._doc && !val._doc && val !== PdfValue.Null) {
        val._bindOwner(this._doc, this._ownerObj);
      } else if (this._ownerObj > 0 && val.t !== "ref" && val !== PdfValue.Null && val._ownerObj === 0) {
        val._bindOwner(this._doc, this._ownerObj);
      }
      return val;
    }
    if (this._doc && typeof this._doc._toPDFObject === "function") {
      const converted = this._doc._toPDFObject(val);
      if (this._ownerObj > 0 && converted.t !== "ref" && converted !== PdfValue.Null) {
        converted._bindOwner(this._doc, this._ownerObj);
      }
      return converted;
    }
    return jsToPdfFallback(val, this._doc);
  }

  /** @returns {boolean} */
  isAbsent() {
    return this._target().t === "null";
  }

  /** @returns {boolean} */
  isReference() {
    return this.t === "ref";
  }

  /** @returns {boolean} */
  holdsBoolean() {
    return this._target().t === "bool";
  }

  /** @returns {boolean} */
  holdsInteger() {
    return this._target().t === "int";
  }

  /** @returns {boolean} */
  holdsReal() {
    return this._target().t === "real";
  }

  /** @returns {boolean} */
  holdsNumber() {
    const t = this._target().t;
    return t === "int" || t === "real";
  }

  /** @returns {boolean} */
  holdsName() {
    return this._target().t === "name";
  }

  /** @returns {boolean} */
  holdsString() {
    return this._target().t === "string";
  }

  /** @returns {boolean} */
  holdsList() {
    return this._target().t === "array";
  }

  /** @returns {boolean} */
  holdsDictionary() {
    return this._target().t === "dict";
  }

  /** @returns {boolean} */
  hasStream() {
    const x = this._target();
    return x.t === "dict" && Boolean(x._hasStream);
  }

  /** @returns {number} */
  objectNumber() {
    return this.t === "ref" ? this.v : 0;
  }

  /** @returns {number} */
  generationNumber() {
    return this.t === "ref" ? this.gen : 0;
  }

  /** @returns {boolean} */
  boolValue() {
    const x = this._target();
    return x.t === "bool" ? Boolean(x.v) : false;
  }

  /** @returns {number} */
  numberValue() {
    const x = this._target();
    return x.t === "int" || x.t === "real" ? x.v : 0;
  }

  /** @returns {string} */
  nameValue() {
    const x = this._target();
    return x.t === "name" ? nameOut(x.v) : "";
  }

  /** @returns {string} */
  stringValue() {
    const x = this._target();
    if (x.t === "string") return decodeTextString(x.v);
    if (x.t === "name") return nameOut(x.v);
    return "";
  }

  /** @returns {Uint8Array} */
  byteValue() {
    const x = this._target();
    return x.t === "string" ? x.v : new Uint8Array(0);
  }

  /** @returns {PdfValue} */
  dereference() {
    return this._target();
  }

  /** @returns {number} */
  get length() {
    const x = this._target();
    if (x.t === "array") return x.v.length;
    if (x.t === "dict") return x.v.size;
    if (x.t === "string") return x.v.length;
    return 0;
  }

  /**
   * Look up a dictionary entry by key or array item by 0-based index.
   * Returns `PdfValue.Null` when missing or out of bounds.
   *
   * @param {string | number | PdfValue} keyOrIndex
   * @returns {PdfValue}
   */
  _lookupOne(keyOrIndex) {
    const x = this._target();
    if (x.t === "array") {
      const idx = typeof keyOrIndex === "number" ? keyOrIndex : Number(keyOrIndex);
      if (!Number.isInteger(idx) || idx < 0 || idx >= x.v.length) {
        return PdfValue.Null;
      }
      return x.v[idx] ?? PdfValue.Null;
    }
    if (x.t === "dict") {
      const rawKey =
        keyOrIndex instanceof PdfValue
          ? keyOrIndex.t === "name"
            ? keyOrIndex.v
            : nameIn(keyOrIndex.stringValue())
          : nameIn(String(keyOrIndex));
      return x.v.get(rawKey) ?? PdfValue.Null;
    }
    return PdfValue.Null;
  }

  lookup(...keys) {
    if (keys.length === 0) return PdfValue.Null;
    let cur = this._lookupOne(keys[0]);
    for (let i = 1; i < keys.length && !cur.isAbsent(); i++) {
      cur = cur._lookupOne(keys[i]);
    }
    return cur;
  }

  /**
   * Walk up the `/Parent` dictionary chain to find an inherited attribute (cycle-safe).
   * @param {string} key
   * @returns {PdfValue}
   */
  inherited(key) {
    const visited = new Set();
    let cur = this._target();
    while (cur.t === "dict" && !visited.has(cur)) {
      visited.add(cur);
      const val = cur.lookup(key);
      if (!val.isAbsent()) return val;
      const parent = cur.lookup("Parent");
      if (!parent.holdsDictionary()) break;
      cur = parent.dereference();
    }
    return PdfValue.Null;
  }

  /**
   * Assign a dictionary entry or array slot and mark the owning indirect object dirty.
   * @param {string | number} keyOrIndex
   * @param {any} jsOrPdfVal
   * @returns {this}
   */
  assign(keyOrIndex, jsOrPdfVal) {
    const x = this._target();
    if (x.t === "dict") {
      const rawKey = nameIn(String(keyOrIndex));
      if (jsOrPdfVal === undefined) {
        x.v.delete(rawKey);
      } else {
        const wrapped = x._wrapValue(jsOrPdfVal);
        x.v.set(rawKey, wrapped);
      }
      x._notifyMutated();
      return this;
    }
    if (x.t === "array") {
      const idx = Number(keyOrIndex);
      if (!Number.isInteger(idx) || idx < 0) {
        throw new RangeError(`Invalid PDF array index: ${keyOrIndex}`);
      }
      while (x.v.length < idx) {
        x.v.push(PdfValue.Null);
      }
      x.v[idx] = x._wrapValue(jsOrPdfVal);
      x._notifyMutated();
      return this;
    }
    throw new TypeError(`Cannot assign into PDF value of type ${x.t}`);
  }

  /**
   * Append an item to a PDF array.
   * @param {any} val
   * @returns {this}
   */
  appendItem(val) {
    const x = this._target();
    if (x.t !== "array") {
      throw new TypeError(`Cannot appendItem to PDF value of type ${x.t}`);
    }
    x.v.push(x._wrapValue(val));
    x._notifyMutated();
    return this;
  }

  /**
   * Remove a dictionary key or splice an array element.
   * @param {string | number} keyOrIndex
   * @returns {this}
   */
  removeEntry(keyOrIndex) {
    const x = this._target();
    if (x.t === "dict") {
      if (x.v.delete(nameIn(String(keyOrIndex)))) {
        x._notifyMutated();
      }
      return this;
    }
    if (x.t === "array") {
      const idx = Number(keyOrIndex);
      if (Number.isInteger(idx) && idx >= 0 && idx < x.v.length) {
        x.v.splice(idx, 1);
        x._notifyMutated();
      }
      return this;
    }
    return this;
  }

  /**
   * Iterate over a dictionary (`fn(val, key)`) or array (`fn(val, index)`).
   * @param {(val: PdfValue, keyOrIndex: any) => void} fn
   */
  eachEntry(fn) {
    const x = this._target();
    if (x.t === "dict") {
      for (const [rawKey, entryVal] of x.v.entries()) {
        fn(entryVal, nameOut(rawKey));
      }
    } else if (x.t === "array") {
      for (let i = 0; i < x.v.length; i++) {
        fn(x.v[i], i);
      }
    }
  }

  /**
   * Convert recursively into plain JavaScript primitives, arrays, and objects.
   * @param {Set<PdfValue>} [seen]
   * @returns {any}
   */
  toNative(seen = new Set()) {
    const x = this._target();
    switch (x.t) {
      case "null":
        return null;
      case "bool":
      case "int":
      case "real":
        return x.v;
      case "name":
        return nameOut(x.v);
      case "string":
        return decodeTextString(x.v);
      case "array": {
        if (seen.has(x)) return [];
        seen.add(x);
        const out = x.v.map((item) => item.toNative(seen));
        seen.delete(x);
        return out;
      }
      case "dict": {
        if (seen.has(x)) return {};
        seen.add(x);
        const out = {};
        for (const [rawKey, entryVal] of x.v.entries()) {
          if (!entryVal.isAbsent()) {
            out[nameOut(rawKey)] = entryVal.toNative(seen);
          }
        }
        seen.delete(x);
        return out;
      }
      default:
        return null;
    }
  }

  /**
   * Decode and return the uncompressed stream payload as a ByteStore.
   * @returns {ByteStore}
   */
  decodedBytes() {
    const x = this._target();
    if (x.t !== "dict" || !x._hasStream) {
      return new ByteStore(0);
    }
    if (x._streamDecoded !== null) {
      return new ByteStore(x._streamDecoded);
    }
    if (x._streamEncoded !== null) {
      if (x._doc && typeof x._doc._decodeStreamDict === "function") {
        const decoded = x._doc._decodeStreamDict(x, x._streamEncoded);
        x._streamDecoded = decoded;
        return new ByteStore(decoded);
      }
      return new ByteStore(x._streamEncoded);
    }
    return new ByteStore(0);
  }

  /**
   * Return the raw (filter-encoded) stream payload as a ByteStore.
   * @returns {ByteStore}
   */
  encodedBytes() {
    const x = this._target();
    if (x.t !== "dict" || !x._hasStream) {
      return new ByteStore(0);
    }
    if (x._streamEncoded !== null) {
      return new ByteStore(x._streamEncoded);
    }
    if (x._streamDecoded !== null) {
      return new ByteStore(x._streamDecoded);
    }
    return new ByteStore(0);
  }

  /**
   * Replace the decoded stream bytes and clear any pre-existing stream compression filters.
   * @param {Uint8Array | ByteStore | ArrayBuffer | ArrayBufferView | number[] | string} bytes
   * @returns {this}
   */
  replaceDecoded(bytes) {
    const x = this._target();
    if (x.t !== "dict") {
      throw new TypeError("replaceDecoded requires a PDF stream/dictionary object");
    }
    const raw = asBytes(bytes).slice();
    x._hasStream = true;
    x._streamDecoded = raw;
    x._streamEncoded = null;
    x.v.delete("Filter");
    x.v.delete("DecodeParms");
    x.v.delete("DL");
    x.v.set("Length", new PdfValue("int", raw.length, x._doc));
    if (x._doc && typeof x._doc._markStreamDirty === "function") x._doc._markStreamDirty(x._ownerObj);
    x._notifyMutated();
    return this;
  }

  /**
   * Replace the raw encoded stream bytes without altering Filter/DecodeParms entries.
   * @param {Uint8Array | ByteStore | ArrayBuffer | ArrayBufferView | number[] | string} bytes
   * @returns {this}
   */
  replaceEncoded(bytes) {
    const x = this._target();
    if (x.t !== "dict") {
      throw new TypeError("replaceEncoded requires a PDF stream/dictionary object");
    }
    const raw = asBytes(bytes).slice();
    x._hasStream = true;
    x._streamEncoded = raw;
    x._streamDecoded = null;
    x.v.set("Length", new PdfValue("int", raw.length, x._doc));
    if (x._doc && typeof x._doc._markStreamDirty === "function") x._doc._markStreamDirty(x._ownerObj);
    x._notifyMutated();
    return this;
  }

  /**
   * Replace an indirect object's value or overwrite this direct PdfValue in-place.
   * @param {any} val
   * @returns {this}
   */
  replaceValue(val) {
    if (this.t === "ref" && this._doc && typeof this._doc._replaceObject === "function") {
      this._doc._replaceObject(this.v, val);
      return this;
    }
    if (this === PdfValue.Null) {
      throw new TypeError("Cannot mutate PdfValue.Null");
    }
    const next = this._wrapValue(val).dereference();
    this.t = next.t;
    this.gen = next.gen;
    if (next.t === "array") {
      this.v = next.v.slice();
    } else if (next.t === "dict") {
      this.v = new Map(next.v);
    } else if (next.t === "string") {
      this.v = next.v.slice();
    } else {
      this.v = next.v;
    }
    this._hasStream = next._hasStream;
    this._streamDecoded = next._streamDecoded ? next._streamDecoded.slice() : null;
    this._streamEncoded = next._streamEncoded ? next._streamEncoded.slice() : null;
    this._bindOwner(this._doc, this._ownerObj);
    this._notifyMutated();
    return this;
  }
}

PdfValue.Null = new PdfValue("null", null, null, 0);

/**
 * Fallback converter used when a PdfValue has no attached PdfFile.
 * @param {any} val
 * @param {any} doc
 * @returns {PdfValue}
 */
export function jsToPdfFallback(val, doc = null) {
  if (val instanceof PdfValue) return val;
  if (val === null || val === undefined) return PdfValue.Null;
  if (typeof val === "boolean") return new PdfValue("bool", val, doc);
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return new PdfValue("int", 0, doc);
    if (Number.isInteger(val) && Math.abs(val) <= Number.MAX_SAFE_INTEGER) {
      return new PdfValue("int", val === 0 ? 0 : val, doc);
    }
    return new PdfValue("real", val, doc);
  }
  if (typeof val === "string") {
    if (val.length >= 2 && val.startsWith("(") && val.endsWith(")")) {
      return new PdfValue("string", encodeTextString(val.slice(1, -1)), doc);
    }
    return new PdfValue("name", nameIn(val.startsWith("/") ? val.slice(1) : val), doc);
  }
  if (val instanceof Uint8Array || val instanceof ByteStore || ArrayBuffer.isView(val) || val instanceof ArrayBuffer) {
    return new PdfValue("string", asBytes(val).slice(), doc);
  }
  if (Array.isArray(val)) {
    const items = val.map((item) => jsToPdfFallback(item, doc));
    return new PdfValue("array", items, doc);
  }
  if (typeof val === "object") {
    const map = new Map();
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) {
        map.set(nameIn(k), jsToPdfFallback(v, doc));
      }
    }
    return new PdfValue("dict", map, doc);
  }
  return PdfValue.Null;
}

/**
 * Determine whether a PDF value starts with a self-delimiting character (`/`, `(`, `<`, `[`).
 * @param {PdfValue} val
 * @param {any} ctx
 * @returns {boolean}
 */
function isSelfDelimitingStart(val, ctx) {
  if (!val) return false;
  if (val.t === "ref") {
    if (ctx && typeof ctx.ref === "function") {
      const m = ctx.ref(val);
      if (m === null || m === 0) return false; // writes "null"
    }
    return false;
  }
  return val.t === "name" || val.t === "string" || val.t === "array" || val.t === "dict";
}

/**
 * Determine whether a PDF value ends with a self-delimiting character (`)`, `>`, `]`).
 * @param {PdfValue} val
 * @param {any} ctx
 * @returns {boolean}
 */
function isSelfDelimitingEnd(val, ctx) {
  if (!val) return false;
  if (val.t === "ref") return false;
  return val.t === "string" || val.t === "array" || val.t === "dict";
}

/**
 * Write raw string bytes as either a literal string `(...)` or hex string `<...>`.
 * @param {import("./util.mjs").ByteWriter} writer
 * @param {Uint8Array} bytes
 * @param {boolean} forceHex
 */
function writePdfStringBytes(writer, bytes, forceHex) {
  let useHex = forceHex;
  if (!useHex) {
    if (bytes.length >= 2 && ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0xff && bytes[1] === 0xfe))) {
      useHex = true;
    } else {
      let binaryCount = 0;
      for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        if ((b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) || b > 0x7e) {
          binaryCount++;
        }
      }
      if (binaryCount > 0 && binaryCount * 3 >= bytes.length) {
        useHex = true;
      }
    }
  }

  if (useHex) {
    writer.writeByte(0x3c); // <
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      writer.writeByte(HEX_DIGITS.charCodeAt((b >>> 4) & 0x0f));
      writer.writeByte(HEX_DIGITS.charCodeAt(b & 0x0f));
    }
    writer.writeByte(0x3e); // >
    return;
  }

  writer.writeByte(0x28); // (
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x28 || b === 0x29 || b === 0x5c) {
      writer.writeByte(0x5c);
      writer.writeByte(b);
    } else if (b === 0x0a) {
      writer.writeByte(0x5c);
      writer.writeByte(0x6e); // \n
    } else if (b === 0x0d) {
      writer.writeByte(0x5c);
      writer.writeByte(0x72); // \r
    } else if (b === 0x09) {
      writer.writeByte(0x5c);
      writer.writeByte(0x74); // \t
    } else if (b < 0x20 || b > 0x7e) {
      writer.writeByte(0x5c);
      writer.writeByte(0x30 + ((b >>> 6) & 7));
      writer.writeByte(0x30 + ((b >>> 3) & 7));
      writer.writeByte(0x30 + (b & 7));
    } else {
      writer.writeByte(b);
    }
  }
  writer.writeByte(0x29); // )
}

/**
 * Write a raw PDF Name (`/Name`) escaping special and non-ASCII bytes with `#XX`.
 * @param {import("./util.mjs").ByteWriter} writer
 * @param {string} raw
 */
function writePdfName(writer, raw) {
  writer.writeByte(0x2f); // /
  for (let i = 0; i < raw.length; i++) {
    const b = raw.charCodeAt(i) & 0xff;
    if (isNameSpecialByte(b)) {
      writer.writeByte(0x23); // #
      writer.writeByte(HEX_DIGITS.charCodeAt((b >>> 4) & 0x0f));
      writer.writeByte(HEX_DIGITS.charCodeAt(b & 0x0f));
    } else {
      writer.writeByte(b);
    }
  }
}

/**
 * Serialize a `PdfValue` into `writer`.
 *
 * @param {import("./util.mjs").ByteWriter} writer
 * @param {PdfValue | null | undefined} val
 * @param {boolean} [compact=true]
 * @param {number} [indent=0]
 * @param {{ ref?: (r: PdfValue) => (number | { num: number, gen?: number } | null), str?: (b: Uint8Array) => Uint8Array } | null} [ctx=null]
 */
export function writeObject(writer, val, compact = true, indent = 0, ctx = null) {
  if (!val || val.t === "null") {
    writer.writeAscii("null");
    return;
  }

  switch (val.t) {
    case "bool":
      writer.writeAscii(val.v ? "true" : "false");
      return;

    case "int":
      writer.writeAscii(String(Math.trunc(val.v)));
      return;

    case "real":
      writer.writeAscii(formatReal(val.v));
      return;

    case "name":
      writePdfName(writer, val.v);
      return;

    case "string": {
      const encrypted = Boolean(ctx && typeof ctx.str === "function");
      const outBytes = encrypted ? ctx.str(val.v) : val.v;
      writePdfStringBytes(writer, outBytes, encrypted);
      return;
    }

    case "ref": {
      if (ctx && typeof ctx.ref === "function") {
        const mapped = ctx.ref(val);
        if (mapped === null || mapped === undefined || mapped === 0) {
          writer.writeAscii("null");
          return;
        }
        if (typeof mapped === "number") {
          const g = typeof ctx.gen === "function" ? ctx.gen(val, mapped) || 0 : 0;
          writer.writeAscii(`${mapped} ${g} R`);
          return;
        }
        writer.writeAscii(`${mapped.num} ${mapped.gen ?? 0} R`);
        return;
      }
      writer.writeAscii(`${val.v} ${val.gen || 0} R`);
      return;
    }

    case "array": {
      writer.writeByte(0x5b); // [
      const arr = val.v;
      for (let i = 0; i < arr.length; i++) {
        const item = arr[i] || PdfValue.Null;
        if (i > 0) {
          const prev = arr[i - 1] || PdfValue.Null;
          if (!compact || (!isSelfDelimitingEnd(prev, ctx) && !isSelfDelimitingStart(item, ctx))) {
            writer.writeByte(0x20);
          }
        }
        writeObject(writer, item, compact, indent + 1, ctx);
      }
      writer.writeByte(0x5d); // ]
      return;
    }

    case "dict": {
      writer.writeAscii("<<");
      const pad = compact ? "" : "  ".repeat(indent + 1);
      let wroteAny = false;
      for (const [rawKey, entryVal] of val.v.entries()) {
        if (!entryVal || entryVal.t === "null") continue;
        if (entryVal.t === "ref" && ctx && typeof ctx.ref === "function") {
          const mapped = ctx.ref(entryVal);
          if (mapped === null || mapped === undefined || mapped === 0) continue;
        }
        if (!compact) {
          writer.writeByte(0x0a);
          writer.writeAscii(pad);
        }
        writePdfName(writer, rawKey);
        if (!compact || !isSelfDelimitingStart(entryVal, ctx)) {
          writer.writeByte(0x20);
        }
        writeObject(writer, entryVal, compact, indent + 1, ctx);
        wroteAny = true;
      }
      if (!compact && wroteAny) {
        writer.writeByte(0x0a);
        if (indent > 0) writer.writeAscii("  ".repeat(indent));
      }
      writer.writeAscii(">>");
      return;
    }

    default:
      writer.writeAscii("null");
  }
}

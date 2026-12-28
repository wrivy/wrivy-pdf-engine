// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

/**
 * Normalize an arbitrary binary or string input into a plain Uint8Array.
 * Node Buffers are converted into pure Uint8Array views over the same ArrayBuffer
 * so that `.slice()` always produces an independent Uint8Array copy.
 *
 * @param {Uint8Array | ByteStore | ArrayBuffer | ArrayBufferView | number[] | string | null | undefined} v
 * @returns {Uint8Array}
 */
export function asBytes(v) {
  if (v == null) {
    return new Uint8Array(0);
  }
  if (v instanceof Uint8Array) {
    if (v.constructor !== Uint8Array) {
      return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    }
    return v;
  }
  if (v instanceof ByteStore) {
    return v.asUint8Array();
  }
  if (v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && v instanceof SharedArrayBuffer)) {
    return new Uint8Array(v);
  }
  if (ArrayBuffer.isView(v)) {
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  if (typeof v === "string") {
    return utf8Encoder.encode(v);
  }
  if (Array.isArray(v)) {
    return Uint8Array.from(v);
  }
  throw new TypeError("Unsupported byte sequence input");
}

/**
 * Growable contiguous byte buffer used for PDF streams and binary payloads.
 */
export class ByteStore {
  /**
   * @param {number | Uint8Array | ByteStore | ArrayBuffer | ArrayBufferView | number[] | string} [initial=0]
   */
  constructor(initial = 0) {
    if (typeof initial === "number") {
      const cap = Math.max(0, Math.trunc(initial));
      this._buf = new Uint8Array(cap);
      this._len = 0;
    } else {
      const src = asBytes(initial);
      this._buf = new Uint8Array(src.length);
      this._buf.set(src);
      this._len = src.length;
    }
  }

  /** @param {number} extra */
  _reserve(extra) {
    const needed = this._len + extra;
    if (needed <= this._buf.length) return;
    let cap = this._buf.length > 0 ? this._buf.length * 2 : 64;
    if (cap < needed) cap = needed;
    const next = new Uint8Array(cap);
    if (this._len > 0) {
      next.set(this._buf.subarray(0, this._len));
    }
    this._buf = next;
  }

  /** @returns {number} */
  get length() {
    return this._len;
  }

  /** @returns {number} */
  getLength() {
    return this._len;
  }

  /**
   * Append a single byte (0..255).
   * @param {number} b
   * @returns {this}
   */
  appendByte(b) {
    this._reserve(1);
    this._buf[this._len++] = b & 0xff;
    return this;
  }

  /**
   * Append raw bytes from any supported byte source.
   * @param {Uint8Array | ByteStore | ArrayBuffer | ArrayBufferView | number[] | string} bytes
   * @returns {this}
   */
  appendBytes(bytes) {
    const src = asBytes(bytes);
    if (src.length === 0) return this;
    this._reserve(src.length);
    this._buf.set(src, this._len);
    this._len += src.length;
    return this;
  }

  /**
   * Encode `str` as UTF-8 and append it.
   * @param {string} str
   * @returns {this}
   */
  appendText(str) {
    const encoded = utf8Encoder.encode(String(str));
    return this.appendBytes(encoded);
  }

  /**
   * Append string (as UTF-8) or binary byte sequence.
   * @param {Uint8Array | ByteStore | ArrayBuffer | ArrayBufferView | number[] | string} data
   * @returns {this}
   */
  write(data) {
    return typeof data === "string" ? this.appendText(data) : this.appendBytes(data);
  }

  /**
   * Return a plain Uint8Array view over the active byte range.
   * @returns {Uint8Array}
   */
  asUint8Array() {
    return this._buf.subarray(0, this._len);
  }

  /**
   * Decode UTF-8 from byte 0 up to the first NUL byte (0x00) or end of buffer.
   * @returns {string}
   */
  stringValue() {
    const view = this.asUint8Array();
    const nulIndex = view.indexOf(0);
    const slice = nulIndex >= 0 ? view.subarray(0, nulIndex) : view;
    return utf8Decoder.decode(slice);
  }

  /**
   * Copy a sub-range into a new plain Uint8Array.
   * @param {number} [start=0]
   * @param {number} [end=this._len]
   * @returns {Uint8Array}
   */
  slice(start = 0, end = this._len) {
    return this.asUint8Array().slice(start, end);
  }
}

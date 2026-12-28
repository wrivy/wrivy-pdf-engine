// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
//
// Incremental PDF updates (ISO 32000-1 §7.5.6). Original file bytes stay intact;
// modified, newly added, and freed objects plus an updated cross-reference section
// are appended at the end with /Prev pointing back to the prior xref offset.
// Used for digitally signed documents so the signed ByteRange remains untouched.
import { PdfValue, writeObject } from "./values.mjs";
import { deflate } from "./filters.mjs";
import { ByteWriter, latin1 } from "./util.mjs";

/** Fresh parse of `doc.bytes` used strictly as the baseline for byte-level diffing. */
function baseDocOf(doc) {
  const Doc = doc.constructor;
  const base = new Doc(doc.bytes);
  if (base.isEncrypted() && doc._password !== undefined) base.unlock(doc._password || "");
  else if (doc.security?.key && base.security && !base.security.key) base.unlock(doc._password || "");
  return base;
}

function serial(obj) {
  const w = new ByteWriter(256);
  writeObject(w, obj, true, 0, { ref: (o) => o.objectNumber(), gen: (o) => o.gen || 0 });
  return w.buf.subarray(0, w.len);
}
function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Objects modified or deleted relative to `doc.bytes`: `{ changed: number[], freed: number[], base }`. */
export function changedObjects(doc) {
  if (!doc.bytes) throw new Error("An incremental save needs the original file bytes");
  const base = baseDocOf(doc);
  const changed = [],
    freed = [];
  for (let num = 1; num < doc.xref.length; num++) {
    const e = doc.xref[num];
    if (!e) continue;
    const o = base.xref[num];
    const oldLive = o && o.type !== "f";
    if (e.type === "f") {
      if (oldLive) freed.push(num);
      continue;
    }
    if (!oldLive) {
      if (e.type === "new" || e.loaded) changed.push(num);
      continue;
    }
    if (!e.loaded && !e.data) continue;
    if (e.data) {
      changed.push(num);
      continue;
    }
    let before;
    try {
      before = base._entryObject(num);
    } catch {
      changed.push(num);
      continue;
    }
    if (!before || !sameBytes(serial(before), serial(e.obj ?? PdfValue.Null))) changed.push(num);
  }
  return { changed, freed, base };
}

/** Whether the original file's last cross-reference section is an XRef stream. */
function lastXrefIsStream(doc) {
  const b = doc.bytes;
  try {
    const ofs = doc._findStartXref();
    let p = ofs;
    while (p < b.length && (b[p] === 0x20 || b[p] === 0x0a || b[p] === 0x0d || b[p] === 0x09)) p++;
    return !latin1(b, p, p + 4).startsWith("xref");
  } catch {
    return false;
  }
}

/**
 * Incremental save: returns `Uint8Array` (`original bytes + appended update`).
 * Returns `doc.bytes` unchanged when nothing was modified.
 */
export function saveIncremental(doc, opts = {}) {
  const { changed, freed, base } = changedObjects(doc);
  if (!changed.length && !freed.length) return doc.bytes;
  return writeUpdate(base, doc, changed, freed, opts);
}

/**
 * Emits the object-by-object delta between `prev` (original bytes) and `next`
 * (a rewritten copy of the same document) as an incremental update.
 * Returns `null` when encryption is active.
 */
export function incrementalFrom(prev, next, opts = {}) {
  if (prev.security?.key || next.security?.key) return null;
  const changed = [],
    freed = [];
  const n = Math.max(prev.xref.length, next.xref.length);
  for (let num = 1; num < n; num++) {
    const a = prev.xref[num],
      b = next.xref[num];
    const aLive = a && a.type !== "f",
      bLive = b && b.type !== "f";
    if (!bLive) {
      if (aLive) freed.push(num);
      continue;
    }
    if (!aLive) {
      changed.push(num);
      continue;
    }
    let oa, ob;
    try {
      oa = prev._entryObject(num);
      ob = next._entryObject(num);
    } catch {
      changed.push(num);
      continue;
    }
    if (!oa || !ob || !sameBytes(serial(oa), serial(ob))) {
      changed.push(num);
      continue;
    }
    const sa = prev._isStream(num),
      sb = next._isStream(num);
    if (sa !== sb) changed.push(num);
    else if (sa) {
      const ea = prev._encodedStream(num),
        eb = next._encodedStream(num);
      if (!ea || !eb || ea.raw !== eb.raw || !sameBytes(ea.bytes, eb.bytes)) changed.push(num);
    }
  }
  const tA = prev.trailer,
    tB = next.trailer;
  const sameRef = (k) => {
    const x = tA.lookup(k),
      y = tB.lookup(k);
    return x.isReference() === y.isReference() && (!x.isReference() || x.objectNumber() === y.objectNumber());
  };
  if (!changed.length && !freed.length && sameRef("Root") && sameRef("Info")) return prev.bytes;
  return writeUpdate(prev, next, changed, freed, opts);
}

function writeUpdate(base, src, changed, freed, opts = {}) {
  const doc = src;
  const compress = opts.compress !== false;
  const B = base.bytes;
  const trailer = doc.trailer;
  const handler = doc.security?.key ? doc.security : null;
  const encRef = trailer.lookup("Encrypt");
  const encryptNum = encRef.isReference() ? encRef.objectNumber() : -1;
  const genOf = (num) => {
    const x = doc.xref[num];
    if (!x || x.type === "o" || x.type === "new") return 0;
    return x.gen || 0;
  };
  const startxref = base._findStartXref();
  const w = new ByteWriter(1 << 16);
  const L = B.length + (B[B.length - 1] === 0x0a || B[B.length - 1] === 0x0d ? 0 : 1);
  if (L > B.length) w.byte(0x0a);
  const entries = new Map();
  for (const num of changed) {
    if (num === encryptNum) continue;
    const e = doc.xref[num];
    const gen = e && e.type === "n" ? e.gen || 0 : 0;
    const obj = doc._entryObject(num) ?? PdfValue.Null;
    let out = obj,
      bytes = null;
    if (doc._isStream(num) && obj.t === "dict") {
      const enc = doc._encodedStream(num);
      bytes = enc.bytes;
      const dict = new Map(obj.v);
      const type = dict.get("Type")?.t === "name" ? dict.get("Type").v : "";
      if (!enc.raw) {
        if (compress && bytes.length > 0 && type !== "Metadata") {
          bytes = deflate(bytes);
          dict.set("Filter", new PdfValue("name", "FlateDecode", doc));
        } else dict.delete("Filter");
        dict.delete("DecodeParms");
      }
      if (handler && !(type === "Metadata" && !handler.encryptMetadata)) bytes = handler.encryptStream(num, gen, bytes);
      dict.set("Length", new PdfValue("int", bytes.length, doc));
      out = new PdfValue("dict", dict, doc);
    }
    entries.set(num, { ofs: L + w.len, gen });
    w.ascii(`${num} ${gen} obj\n`);
    writeObject(w, out, true, 0, {
      ref: (o) => (o._doc && o._doc !== doc ? null : o.objectNumber()),
      gen: (o, n) => genOf(n),
      str: handler ? (s) => handler.encryptString(num, gen, s) : null,
    });
    if (bytes) {
      w.ascii("\nstream\n");
      w.bytes(bytes);
      w.ascii("\nendstream");
    }
    w.ascii("\nendobj\n");
  }
  for (const num of freed) entries.set(num, { free: true, gen: Math.min(65535, (base.xref[num]?.gen || 0) + 1) });
  const oldSize = base.trailer.lookup("Size").numberValue() || 0;
  const t = new Map();
  for (const key of ["Root", "Info", "ID", "Encrypt"]) {
    const val = key === "ID" || key === "Encrypt" ? base.trailer.v.get(key) ?? trailer.v.get(key) : trailer.v.get(key);
    if (val && !val.isAbsent()) t.set(key, val);
  }
  const refCtx = { ref: (o) => o.objectNumber(), gen: (o, n) => genOf(n) };
  if (lastXrefIsStream(base)) {
    const xnum = Math.max(doc.xref.length, oldSize);
    const size = xnum + 1;
    const xofs = L + w.len;
    entries.set(xnum, { ofs: xofs, gen: 0 });
    const nums = [...entries.keys()].sort((a, b) => a - b);
    const maxOfs = Math.max(...[...entries.values()].map((x) => x.ofs || 0));
    const w2 = maxOfs > 0xffffffff ? 8 : maxOfs > 0xffffff ? 4 : 3;
    const rows = new Uint8Array(nums.length * (1 + w2 + 2));
    const index = [];
    nums.forEach((num, k) => {
      if (!index.length || index[index.length - 2] + index[index.length - 1] !== num) index.push(num, 1);
      else index[index.length - 1]++;
      const x = entries.get(num);
      const o = k * (1 + w2 + 2);
      rows[o] = x.free ? 0 : 1;
      let val = x.free ? 0 : x.ofs;
      for (let b = w2 - 1; b >= 0; b--) (rows[o + 1 + b] = val % 256), (val = Math.floor(val / 256));
      rows[o + 1 + w2] = (x.gen >> 8) & 255;
      rows[o + 2 + w2] = x.gen & 255;
    });
    const z = deflate(rows);
    const d = new Map([
      ["Type", new PdfValue("name", "XRef", doc)],
      ["Size", new PdfValue("int", size, doc)],
      ["Index", new PdfValue("array", index.map((x) => new PdfValue("int", x, doc)), doc)],
      ["W", new PdfValue("array", [1, w2, 2].map((x) => new PdfValue("int", x, doc)), doc)],
      ["Prev", new PdfValue("int", startxref, doc)],
      ...t,
      ["Filter", new PdfValue("name", "FlateDecode", doc)],
      ["Length", new PdfValue("int", z.length, doc)],
    ]);
    w.ascii(`${xnum} 0 obj\n`);
    writeObject(w, new PdfValue("dict", d, doc), true, 0, refCtx);
    w.ascii("\nstream\n");
    w.bytes(z);
    w.ascii(`\nendstream\nendobj\nstartxref\n${xofs}\n%%EOF\n`);
  } else {
    const size = Math.max(doc.xref.length, oldSize);
    const xofs = L + w.len;
    const nums = [...entries.keys()].sort((a, b) => a - b);
    w.ascii("xref\n");
    for (let i = 0; i < nums.length; ) {
      let j = i;
      while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
      w.ascii(`${nums[i]} ${j - i + 1}\n`);
      for (let k = i; k <= j; k++) {
        const x = entries.get(nums[k]);
        if (x.free) w.ascii(`0000000000 ${String(x.gen).padStart(5, "0")} f\r\n`);
        else w.ascii(`${String(x.ofs).padStart(10, "0")} ${String(x.gen).padStart(5, "0")} n\r\n`);
      }
      i = j + 1;
    }
    const d = new Map([["Size", new PdfValue("int", size, doc)], ["Prev", new PdfValue("int", startxref, doc)], ...t]);
    w.ascii("trailer\n");
    writeObject(w, new PdfValue("dict", d, doc), true, 0, refCtx);
    w.ascii(`\nstartxref\n${xofs}\n%%EOF\n`);
  }
  const out = new Uint8Array(B.length + w.len);
  out.set(B);
  out.set(w.buf.subarray(0, w.len), B.length);
  return out;
}

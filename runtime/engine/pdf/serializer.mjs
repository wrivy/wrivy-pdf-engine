// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { PdfValue, writeObject } from "./values.mjs";
import { deflate } from "./filters.mjs";
import { createAES256, md5 } from "./crypt.mjs";
import { ByteWriter } from "./util.mjs";

/**
 * Merge a page's `/Contents` array of streams into a single stream separated by LF (`0x0a`).
 * @param {import("./file.mjs").PdfFile} doc
 */
function mergePageContentStreams(doc) {
  const count = doc.pageCount();
  for (let i = 0; i < count; i++) {
    const pageDict = doc.page(i).getObject();
    const contents = pageDict.lookup("Contents");
    if (!contents.holdsList() || contents.length <= 1) continue;
    const chunks = [];
    let total = 0;
    for (let k = 0; k < contents.length; k++) {
      const stm = contents.lookup(k);
      if (!stm.hasStream()) continue;
      const bytes = stm.decodedBytes().asUint8Array();
      chunks.push(bytes);
      total += bytes.length + (k > 0 ? 1 : 0);
    }
    const merged = new Uint8Array(total);
    let off = 0;
    for (let k = 0; k < chunks.length; k++) {
      if (k > 0) merged[off++] = 0x0a;
      merged.set(chunks[k], off);
      off += chunks[k].length;
    }
    const newStm = doc.addStream(merged);
    pageDict.assign("Contents", newStm);
  }
}

/**
 * Traverse reachable indirect object numbers starting from root values.
 * @param {import("./file.mjs").PdfFile} doc
 * @param {PdfValue[]} roots
 * @returns {Set<number>}
 */
function collectReachableObjects(doc, roots) {
  const reachable = new Set();
  const stack = [...roots];

  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || cur.t === "null") continue;
    if (cur.t === "ref") {
      const num = cur.v;
      if (num > 0 && num !== doc._encryptObjNum && !reachable.has(num) && !doc._deleted.has(num)) {
        const resolved = doc._resolveObjNum(num);
        if (!resolved.isAbsent()) {
          reachable.add(num);
          stack.push(resolved);
        }
      }
      continue;
    }
    if (cur.t === "array") {
      for (let i = 0; i < cur.v.length; i++) stack.push(cur.v[i]);
    } else if (cur.t === "dict") {
      for (const [k, v] of cur.v.entries()) {
        if (k === "Encrypt") continue;
        stack.push(v);
      }
    }
  }
  return reachable;
}

/**
 * Prepare a clone of a dictionary + final encoded stream payload ready for writing.
 * @param {import("./file.mjs").PdfFile} doc
 * @param {PdfValue} obj
 * @param {{ deflateStreams: boolean, deflateImages: boolean }} opts
 * @returns {{ dict: PdfValue, streamBytes: Uint8Array | null }}
 */
function prepareObjectPayload(doc, obj, opts) {
  if (obj.t !== "dict" || !obj._hasStream) {
    return { dict: obj, streamBytes: null };
  }

  const outMap = new Map(obj.v);
  const cloneDict = new PdfValue("dict", outMap, doc);
  const isImage = cloneDict.lookup("Subtype").nameValue() === "Image";
  const hasFilter = !cloneDict.lookup("Filter").isAbsent();

  let rawBytes;
  if (obj._streamEncoded !== null && hasFilter) {
    rawBytes = obj._streamEncoded;
  } else {
    const decoded = obj.decodedBytes().asUint8Array();
    const shouldDeflate = isImage ? opts.deflateImages && !hasFilter : opts.deflateStreams && !hasFilter;
    if (shouldDeflate && decoded.length > 32) {
      const compressed = deflate(decoded);
      if (compressed.length + 20 < decoded.length) {
        rawBytes = compressed;
        outMap.set("Filter", doc.newName("FlateDecode"));
        outMap.delete("DecodeParms");
      } else {
        rawBytes = decoded;
      }
    } else {
      rawBytes = decoded;
    }
  }

  outMap.set("Length", doc.newInteger(rawBytes.length));
  return { dict: cloneDict, streamBytes: rawBytes };
}

/**
 * Compute a canonical content fingerprint for `"compact"` duplicate object elimination.
 * @param {PdfValue} val
 * @param {(r: PdfValue) => number | null} mapRef
 * @returns {string}
 */
function canonicalDigest(val, mapRef) {
  const w = new ByteWriter(256);
  writeObject(w, val, true, 0, { ref: mapRef });
  if (val.t === "dict" && val._hasStream) {
    w.writeAscii("|stream:");
    w.writeBytes(val.encodedBytes().asUint8Array());
  }
  const digest = md5(w.asUint8Array());
  let hex = `${val.t}:`;
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Serialize `doc` into complete ISO 32000-1 / 32000-2 PDF bytes.
 *
 * @param {import("./file.mjs").PdfFile} doc
 * @param {{
 *   cleanup?: "retain" | "garbage" | "compact",
 *   encryption?: "keep" | "aes-256" | "none",
 *   userPassword?: string,
 *   ownerPassword?: string,
 *   permissions?: number,
 *   deflateStreams?: boolean,
 *   deflateImages?: boolean,
 *   mergeStreams?: boolean,
 *   packObjects?: boolean,
 * }} [options={}]
 * @returns {Uint8Array}
 */
export function saveDocument(doc, options = {}) {
  const cleanup = options.cleanup || "retain";
  const encryptionMode = options.encryption || "keep";
  const deflateStreams = options.deflateStreams ?? true;
  const deflateImages = options.deflateImages ?? false;
  const mergeStreams = options.mergeStreams ?? false;
  const packObjects = options.packObjects ?? false;

  if (mergeStreams) {
    mergePageContentStreams(doc);
  }

  const trailer = doc.getTrailer();
  const rootEntry = trailer.lookup("Root");
  const infoEntry = trailer.lookup("Info");

  // 1. Determine live original object numbers
  /** @type {number[]} */
  let liveNums = [];
  if (cleanup === "prune" || cleanup === "garbage" || cleanup === "compact") {
    const roots = [rootEntry];
    if (!infoEntry.isAbsent()) roots.push(infoEntry);
    const reachable = collectReachableObjects(doc, roots);
    liveNums = Array.from(reachable).sort((a, b) => a - b);
  } else {
    for (let num = 1; num <= doc._maxObjNum; num++) {
      if (num === doc._encryptObjNum || doc._deleted.has(num)) continue;
      const resolved = doc._resolveObjNum(num);
      if (!resolved.isAbsent()) {
        liveNums.push(num);
      }
    }
  }

  // 2. Build old -> new object number mapping (with optional compact deduplication)
  /** @type {Map<number, number>} */
  const remap = new Map();
  /** @type {Array<{ newNum: number, oldNum: number, val: PdfValue }>} */
  const finalObjects = [];

  if (cleanup === "retain" || cleanup === "prune") {
    for (const num of liveNums) {
      remap.set(num, num);
      finalObjects.push({ newNum: num, oldNum: num, val: doc._resolveObjNum(num) });
    }
  } else {
    // Initial sequential numbering 1..K
    for (let i = 0; i < liveNums.length; i++) {
      remap.set(liveNums[i], i + 1);
    }

    if (cleanup === "compact") {
      // Deduplicate non-Page objects that share identical canonical representations
      const rootOldNum = rootEntry.objectNumber();
      const byHash = new Map();
      const dedupTarget = new Map();
      for (const oldNum of liveNums) {
        const val = doc._resolveObjNum(oldNum);
        const typeName = val.holdsDictionary() ? val.lookup("Type").nameValue() : "";
        // Never merge distinct /Page or /Catalog dictionaries
        if (oldNum === rootOldNum || typeName === "Page" || typeName === "Pages" || typeName === "Catalog") {
          continue;
        }
        const fp = canonicalDigest(val, (r) => remap.get(r.v) ?? null);
        const winner = byHash.get(fp);
        if (winner !== undefined) {
          dedupTarget.set(oldNum, winner);
        } else {
          byHash.set(fp, oldNum);
        }
      }
      if (dedupTarget.size > 0) {
        remap.clear();
        let nextNum = 1;
        for (const oldNum of liveNums) {
          if (!dedupTarget.has(oldNum)) {
            remap.set(oldNum, nextNum++);
          }
        }
        for (const [dupOld, winnerOld] of dedupTarget.entries()) {
          remap.set(dupOld, remap.get(winnerOld));
        }
      }
    }

    const seenNew = new Set();
    for (const oldNum of liveNums) {
      const mappedNum = remap.get(oldNum);
      if (!seenNew.has(mappedNum)) {
        seenNew.add(mappedNum);
        finalObjects.push({ newNum: mappedNum, oldNum, val: doc._resolveObjNum(oldNum) });
      }
    }
    finalObjects.sort((a, b) => a.newNum - b.newNum);
  }

  let maxAssignedNum = finalObjects.reduce((acc, it) => Math.max(acc, it.newNum), 0);

  // 3. Configure encryption handler if requested or retained
  let activeCrypt = null;
  let encryptNewNum = 0;
  if (encryptionMode === "aes-256") {
    const created = createAES256({
      userPassword: options.userPassword ?? "",
      ownerPassword: options.ownerPassword ?? "",
      permissions: options.permissions,
    });
    activeCrypt = {
      handler: created.handler,
      dictValue: doc._toPDFObject(created.dict),
    };
    encryptNewNum = ++maxAssignedNum;
  } else if (encryptionMode === "keep" && doc._security && doc._security.isAuthenticated()) {
    if (options.userPassword !== undefined || options.ownerPassword !== undefined) {
      const created = createAES256({
        userPassword: options.userPassword ?? "",
        ownerPassword: options.ownerPassword ?? "",
        permissions: options.permissions ?? doc._security.P,
      });
      activeCrypt = {
        handler: created.handler,
        dictValue: doc._toPDFObject(created.dict),
      };
    } else {
      activeCrypt = {
        handler: doc._security,
        dictValue: doc._security._rawDict || doc._toPDFObject(doc._security.e),
      };
    }
    encryptNewNum = ++maxAssignedNum;
  }

  const refMapper = (refVal) => remap.get(refVal.v) ?? null;

  // 4. Determine PDF header version
  let headerVersion = doc.getVersion() || "1.7";
  if (encryptionMode === "aes-256") {
    headerVersion = "2.0";
  } else if (packObjects && Number(headerVersion) < 1.5) {
    headerVersion = "1.7";
  }

  const out = new ByteWriter(4096);
  out.writeAscii(`%PDF-${headerVersion}\n%`);
  // Binary comment marker per ISO 32000-1 §7.5.2
  out.writeBytes(new Uint8Array([0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  const origIdArr = trailer.lookup("ID");
  const origId0 =
    origIdArr.holdsList() && origIdArr.length > 0 && origIdArr.lookup(0).byteValue().length > 0
      ? origIdArr.lookup(0).byteValue()
      : null;

  // 5. Object stream packing vs classic indirect object serialization
  /** @type {Map<number, { type: 1|2, f2: number, f3: number }>} */
  const xrefRecords = new Map();

  const rootMappedNum = rootEntry.isReference() ? remap.get(rootEntry.v) || 0 : 0;

  if (packObjects) {
    /** @type {Array<{ newNum: number, val: PdfValue }>} */
    const packable = [];
    /** @type {Array<{ newNum: number, val: PdfValue }>} */
    const standalone = [];

    for (const item of finalObjects) {
      const v = item.val;
      const isStream = v.t === "dict" && v._hasStream;
      // Keep streams and Catalog outside ObjStm when encrypted; pack all non-stream objects otherwise
      if (isStream || (activeCrypt && item.newNum === rootMappedNum)) {
        standalone.push(item);
      } else {
        packable.push(item);
      }
    }

    // Write standalone objects first
    for (const item of standalone) {
      xrefRecords.set(item.newNum, { type: 1, f2: out.offset, f3: 0 });
      writeIndirectEntry(doc, out, item.newNum, item.val, refMapper, activeCrypt, {
        deflateStreams,
        deflateImages,
      });
    }

    // Group packable objects into `/Type /ObjStm` chunks of up to 100 objects
    const chunkSize = 100;
    for (let i = 0; i < packable.length; i += chunkSize) {
      const batch = packable.slice(i, i + chunkSize);
      const stmNum = ++maxAssignedNum;
      const headerWriter = new ByteWriter(batch.length * 12);
      const bodyWriter = new ByteWriter(batch.length * 64);

      for (let idx = 0; idx < batch.length; idx++) {
        const entry = batch[idx];
        const relOff = bodyWriter.offset;
        if (idx > 0) headerWriter.writeByte(0x20);
        headerWriter.writeAscii(`${entry.newNum} ${relOff}`);
        // Inside ObjStm, strings are NOT individually encrypted; the ObjStm stream itself is encrypted
        writeObject(bodyWriter, entry.val, true, 0, { ref: refMapper });
        bodyWriter.writeByte(0x0a);
        xrefRecords.set(entry.newNum, { type: 2, f2: stmNum, f3: idx });
      }

      headerWriter.writeByte(0x0a);
      const firstOffset = headerWriter.offset;
      const combined = new Uint8Array(firstOffset + bodyWriter.length);
      combined.set(headerWriter.asUint8Array(), 0);
      combined.set(bodyWriter.asUint8Array(), firstOffset);

      const objStmDict = doc.newDictionary({
        Type: doc.newName("ObjStm"),
        N: doc.newInteger(batch.length),
        First: doc.newInteger(firstOffset),
      });
      objStmDict._hasStream = true;
      objStmDict._streamDecoded = combined;
      objStmDict._streamEncoded = null;

      xrefRecords.set(stmNum, { type: 1, f2: out.offset, f3: 0 });
      writeIndirectEntry(doc, out, stmNum, objStmDict, refMapper, activeCrypt, {
        deflateStreams: true,
        deflateImages,
      });
    }

    // Write `/Encrypt` dictionary uncompressed & unencrypted if active
    if (activeCrypt && encryptNewNum > 0) {
      const encDictVal = activeCrypt.dictValue;
      xrefRecords.set(encryptNewNum, { type: 1, f2: out.offset, f3: 0 });
      out.writeAscii(`${encryptNewNum} 0 obj\n`);
      writeObject(out, encDictVal, true, 0, { ref: refMapper });
      out.writeAscii("\nendobj\n");
    }

    // Write PDF 1.5+ `/Type /XRef` cross-reference stream
    const xrefStmNum = ++maxAssignedNum;
    const xrefOffset = out.offset;
    xrefRecords.set(xrefStmNum, { type: 1, f2: xrefOffset, f3: 0 });
    const totalSize = maxAssignedNum + 1;

    const rawXref = new Uint8Array(totalSize * 7); // W = [1, 4, 2]
    // Object 0 free entry
    rawXref[0] = 0;
    rawXref[5] = 0xff;
    rawXref[6] = 0xff;

    for (let num = 1; num < totalSize; num++) {
      const base = num * 7;
      const rec = xrefRecords.get(num);
      if (!rec) {
        rawXref[base] = 0;
        continue;
      }
      rawXref[base] = rec.type;
      rawXref[base + 1] = (rec.f2 >>> 24) & 0xff;
      rawXref[base + 2] = (rec.f2 >>> 16) & 0xff;
      rawXref[base + 3] = (rec.f2 >>> 8) & 0xff;
      rawXref[base + 4] = rec.f2 & 0xff;
      rawXref[base + 5] = (rec.f3 >>> 8) & 0xff;
      rawXref[base + 6] = rec.f3 & 0xff;
    }

    const bodyDigest = md5(out.asUint8Array());
    const id0 = origId0 || bodyDigest;
    const id1 = bodyDigest;
    const compressedXref = deflate(rawXref);
    const xrefDict = doc.newDictionary({
      Type: doc.newName("XRef"),
      Size: doc.newInteger(totalSize),
      W: doc.newArray([1, 4, 2]),
      Filter: doc.newName("FlateDecode"),
      Length: doc.newInteger(compressedXref.length),
      ID: doc.newArray([doc.newByteString(id0), doc.newByteString(id1)]),
    });
    if (rootMappedNum > 0) {
      xrefDict.assign("Root", doc.newIndirect(rootMappedNum, 0));
    }
    if (infoEntry.isReference() && remap.has(infoEntry.v)) {
      xrefDict.assign("Info", doc.newIndirect(remap.get(infoEntry.v), 0));
    }
    if (encryptNewNum > 0) {
      xrefDict.assign("Encrypt", doc.newIndirect(encryptNewNum, 0));
    }

    out.writeAscii(`${xrefStmNum} 0 obj\n`);
    writeObject(out, xrefDict, true, 0, null);
    out.writeAscii("\nstream\n");
    out.writeBytes(compressedXref);
    out.writeAscii("\nendstream\nendobj\n");
    out.writeAscii(`startxref\n${xrefOffset}\n%%EOF\n`);
    return out.toUint8Array();
  }

  // Classic PDF 1.7 `xref` table + `trailer` serialization
  for (const item of finalObjects) {
    xrefRecords.set(item.newNum, { type: 1, f2: out.offset, f3: 0 });
    writeIndirectEntry(doc, out, item.newNum, item.val, refMapper, activeCrypt, {
      deflateStreams,
      deflateImages,
    });
  }

  if (activeCrypt && encryptNewNum > 0) {
    const encDictVal = activeCrypt.dictValue;
    xrefRecords.set(encryptNewNum, { type: 1, f2: out.offset, f3: 0 });
    out.writeAscii(`${encryptNewNum} 0 obj\n`);
    writeObject(out, encDictVal, true, 0, { ref: refMapper });
    out.writeAscii("\nendobj\n");
  }

  const totalSize = maxAssignedNum + 1;
  const xrefOffset = out.offset;
  out.writeAscii(`xref\n0 ${totalSize}\n`);
  out.writeAscii("0000000000 65535 f \n");
  for (let num = 1; num < totalSize; num++) {
    const rec = xrefRecords.get(num);
    if (!rec) {
      out.writeAscii("0000000000 00000 f \n");
    } else {
      const offStr = String(rec.f2).padStart(10, "0");
      const genStr = String(rec.f3).padStart(5, "0");
      out.writeAscii(`${offStr} ${genStr} n \n`);
    }
  }

  const bodyDigest = md5(out.asUint8Array());
  const id0 = origId0 || bodyDigest;
  const id1 = bodyDigest;
  const outTrailer = doc.newDictionary({
    Size: doc.newInteger(totalSize),
    ID: doc.newArray([doc.newByteString(id0), doc.newByteString(id1)]),
  });
  if (rootMappedNum > 0) {
    outTrailer.assign("Root", doc.newIndirect(rootMappedNum, 0));
  }
  if (infoEntry.isReference() && remap.has(infoEntry.v)) {
    outTrailer.assign("Info", doc.newIndirect(remap.get(infoEntry.v), 0));
  } else if (!infoEntry.isAbsent() && !infoEntry.isReference()) {
    outTrailer.assign("Info", infoEntry);
  }
  if (encryptNewNum > 0) {
    outTrailer.assign("Encrypt", doc.newIndirect(encryptNewNum, 0));
  }

  out.writeAscii("trailer\n");
  writeObject(out, outTrailer, true, 0, null);
  out.writeAscii(`\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return out.toUint8Array();
}


/**
 * Write `<num> 0 obj ... endobj` (including optional compressed/encrypted stream body).
 * @param {import("./file.mjs").PdfFile} doc
 * @param {ByteWriter} out
 * @param {number} objNum
 * @param {PdfValue} val
 * @param {(r: PdfValue) => number | null} refMapper
 * @param {any} activeCrypt
 * @param {{ deflateStreams: boolean, deflateImages: boolean }} opts
 */
function writeIndirectEntry(doc, out, objNum, val, refMapper, activeCrypt, opts) {
  const { dict, streamBytes } = prepareObjectPayload(doc, val, opts);
  let finalStream = streamBytes;
  const isMetadata = dict.t === "dict" && dict.lookup("Type").nameValue() === "Metadata";
  if (finalStream !== null && activeCrypt && !(isMetadata && !activeCrypt.handler.encryptMetadata)) {
    finalStream = activeCrypt.handler.encryptStream(objNum, 0, finalStream);
    dict.v.set("Length", doc.newInteger(finalStream.length));
  }

  const ctx = {
    ref: refMapper,
    str: activeCrypt ? (b) => activeCrypt.handler.encryptString(objNum, 0, b) : undefined,
  };

  out.writeAscii(`${objNum} 0 obj\n`);
  writeObject(out, dict, true, 0, ctx);
  if (finalStream !== null) {
    out.writeAscii("\nstream\n");
    out.writeBytes(finalStream);
    out.writeAscii("\nendstream");
  }
  out.writeAscii("\nendobj\n");
}

// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { asBytes, ByteStore } from "./bytes.mjs";
import { PdfValue, nameIn, jsToPdfFallback } from "./values.mjs";
import { Lexer, T, WS, parseObject } from "./syntax.mjs";
import { decodeStream } from "./filters.mjs";
import { StandardSecurity } from "./crypt.mjs";
import { encodeTextString, latin1 } from "./util.mjs";
import { PageView } from "./page.mjs";
import { saveDocument } from "./serializer.mjs";

const closeListeners = new Set();
export function onDocumentClose(fn) {
  if (typeof fn === "function") closeListeners.add(fn);
}

const DOC_INFO_KEYS = [
  ["title", "Title"],
  ["author", "Author"],
  ["subject", "Subject"],
  ["keywords", "Keywords"],
  ["creator", "Creator"],
  ["producer", "Producer"],
  ["creationDate", "CreationDate"],
  ["modDate", "ModDate"],
];

/**
 * Search backwards in `bytes` for an ASCII needle.
 * @param {Uint8Array} bytes
 * @param {string} needle
 * @param {number} [fromEnd=bytes.length]
 * @param {number} [minPos=0]
 * @returns {number}
 */
function lastIndexOfAscii(bytes, needle, fromEnd = bytes.length, minPos = 0) {
  const nLen = needle.length;
  const first = needle.charCodeAt(0);
  const start = Math.min(bytes.length - nLen, fromEnd);
  const stop = Math.max(0, minPos);
  for (let i = start; i >= stop; i--) {
    if (bytes[i] !== first) continue;
    let ok = true;
    for (let k = 1; k < nLen; k++) {
      if (bytes[i + k] !== needle.charCodeAt(k)) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

/**
 * Search forwards in `bytes` for an ASCII needle.
 * @param {Uint8Array} bytes
 * @param {string} needle
 * @param {number} [fromPos=0]
 * @returns {number}
 */
function indexOfAscii(bytes, needle, fromPos = 0) {
  const nLen = needle.length;
  const first = needle.charCodeAt(0);
  const limit = bytes.length - nLen;
  for (let i = Math.max(0, fromPos); i <= limit; i++) {
    if (bytes[i] !== first) continue;
    let ok = true;
    for (let k = 1; k < nLen; k++) {
      if (bytes[i + k] !== needle.charCodeAt(k)) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

/**
 * Core ISO 32000-1 / 32000-2 PDF document container, xref/ObjStm parser, repair engine, and page tree manager.
 */
export class PdfFile {
  /**
   * @param {Uint8Array | ByteStore | ArrayBuffer | ArrayBufferView | string | null} [source=null]
   */
  constructor(source = null) {
    /** @type {Uint8Array | null} */
    this._rawBytes = null;
    /** @type {string} */
    this._pdfVersion = "1.7";
    /** @type {number} */
    this._version = 0;
    /** @type {boolean} */
    this.repaired = false;
    /** @type {string | undefined} */
    this._password = undefined;
    /** @type {Set<number>} */
    this._streamDirty = new Set();
    /** @type {PageImporter | null} */
    this._defaultImporter = null;
    /** @type {Map<number, { type: 1|2, offset: number, gen: number, stmObj?: number, index?: number }>} */
    this._xref = new Map();
    /** @type {Map<number, PdfValue>} */
    this._objects = new Map();
    /** @type {Set<number>} */
    this._deleted = new Set();
    /** @type {Set<number>} */
    this._dirty = new Set();
    /** @type {Map<number, Array<{ objNum: number, offset: number }> & { data?: Uint8Array, first?: number }>} */
    this._objStmCache = new Map();
    /** @type {Set<number>} */
    this._resolving = new Set();
    /** @type {number} */
    this._maxObjNum = 0;
    /** @type {PdfValue} */
    this._trailer = new PdfValue("dict", new Map(), this);
    /** @type {StandardSecurity | null} */
    this._security = null;
    /** @type {number} */
    this._encryptObjNum = 0;
    /** @type {PdfValue[] | null} */
    this._pageRefs = null;
    /** @type {Set<number>} */
    this._sessionEmbeddedFonts = new Set();

    if (source === null || source === undefined) {
      this._initBlank();
    } else {
      this._rawBytes = asBytes(source);
      this._loadFromBytes();
    }
  }

  _initBlank() {
    this._pdfVersion = "1.7";
    const pagesDict = this.newDictionary({
      Type: this.newName("Pages"),
      Kids: this.newArray([]),
      Count: this.newInteger(0),
    });
    const pagesRef = this.addObject(pagesDict);
    const catalogDict = this.newDictionary({
      Type: this.newName("Catalog"),
      Pages: pagesRef,
    });
    const rootRef = this.addObject(catalogDict);
    this._trailer = this.newDictionary({
      Size: this.newInteger(this._maxObjNum + 1),
      Root: rootRef,
    });
  }

  _loadFromBytes() {
    const bytes = this._rawBytes;
    const headStr = latin1(bytes.subarray(0, Math.min(1024, bytes.length)));
    const verMatch = /%PDF-(\d+\.\d+)/.exec(headStr);
    if (!verMatch) {
      throw new Error("Invalid PDF: missing %PDF- header");
    }
    this._pdfVersion = verMatch[1];

    let parsedOk = false;
    const startxrefPos = lastIndexOfAscii(bytes, "startxref", bytes.length, Math.max(0, bytes.length - 8192));
    const sxPos = startxrefPos >= 0 ? startxrefPos : lastIndexOfAscii(bytes, "startxref");

    if (sxPos >= 0) {
      const lex = new Lexer(bytes, sxPos + 9);
      const offTok = lex.nextToken();
      if (offTok.type === T.INT && offTok.value >= 0 && offTok.value < bytes.length) {
        parsedOk = this._walkXrefChain(offTok.value);
      }
    }

    if (!parsedOk || this._xref.size === 0 || this._trailer.lookup("Root").isAbsent()) {
      this._repair();
      return;
    }

    this._initEncryption();

    // If unlocked (or unencrypted), check whether page tree resolves to 0 pages despite /Type /Page existing
    if (!this.isEncrypted()) {
      let count = 0;
      try {
        count = this.pageCount();
      } catch {
        count = 0;
      }
      if (count === 0 && this._bufferContainsPageMarker()) {
        this._repair();
      }
    }
  }

  /** @returns {boolean} */
  _bufferContainsPageMarker() {
    if (!this._rawBytes) return false;
    // Check either raw /Type /Page or /ObjStm presence
    const text = latin1(this._rawBytes);
    return /\/Type\s*\/Page(?![a-zA-Z])/.test(text) || /\/Type\s*\/ObjStm(?![a-zA-Z])/.test(text);
  }

  /**
   * Follow `/Prev` and `/XRefStm` pointers across traditional xref tables and XRef streams.
   * @param {number} startOffset
   * @returns {boolean}
   */
  _walkXrefChain(startOffset) {
    const visited = new Set();
    let offset = startOffset;
    let mergedTrailer = null;

    while (offset >= 0 && offset < this._rawBytes.length && !visited.has(offset)) {
      visited.add(offset);
      const lex = new Lexer(this._rawBytes, offset);
      const first = lex.nextToken();

      let trailerDict = null;
      if (first.type === T.KEYWORD && first.value === "xref") {
        trailerDict = this._parseClassicXref(lex);
      } else if (first.type === T.INT) {
        trailerDict = this._parseXrefStreamAt(offset);
      } else {
        return false;
      }

      if (!trailerDict || !trailerDict.holdsDictionary()) {
        return false;
      }

      if (!mergedTrailer) {
        mergedTrailer = this.newDictionary();
      }
      trailerDict.eachEntry((val, key) => {
        if (mergedTrailer.lookup(key).isAbsent()) {
          mergedTrailer.assign(key, val);
        }
      });

      const xrefStm = trailerDict.lookup("XRefStm");
      if (xrefStm.holdsInteger()) {
        const stmOff = xrefStm.numberValue();
        if (stmOff > 0 && !visited.has(stmOff)) {
          visited.add(stmOff);
          this._parseXrefStreamAt(stmOff);
        }
      }

      const prev = trailerDict.lookup("Prev");
      if (prev.holdsInteger() && prev.numberValue() >= 0) {
        offset = prev.numberValue();
      } else {
        break;
      }
    }

    if (!mergedTrailer) return false;
    this._trailer = mergedTrailer;
    const sizeVal = mergedTrailer.lookup("Size");
    if (sizeVal.holdsInteger()) {
      this._maxObjNum = Math.max(this._maxObjNum, sizeVal.numberValue() - 1);
    }
    return true;
  }

  /**
   * Parse a classic `xref` table and trailing `trailer << ... >>`.
   * @param {Lexer} lex
   * @returns {PdfValue | null}
   */
  _parseClassicXref(lex) {
    while (true) {
      const saved = lex.pos;
      const t1 = lex.nextToken();
      if (t1.type === T.EOF) return null;
      if (t1.type === T.KEYWORD && t1.value === "trailer") {
        return parseObject(lex, this, null);
      }
      if (t1.type !== T.INT) {
        lex.seek(saved);
        const search = indexOfAscii(this._rawBytes, "trailer", lex.pos);
        if (search < 0) return null;
        lex.seek(search + 7);
        return parseObject(lex, this, null);
      }
      const countTok = lex.nextToken();
      if (countTok.type !== T.INT) return null;
      const firstObj = t1.value;
      const count = countTok.value;

      for (let i = 0; i < count; i++) {
        const offTok = lex.nextToken();
        const genTok = lex.nextToken();
        const flagTok = lex.nextToken();
        if (offTok.type !== T.INT || genTok.type !== T.INT || flagTok.type !== T.KEYWORD) {
          break;
        }
        const objNum = firstObj + i;
        if (objNum > this._maxObjNum) this._maxObjNum = objNum;
        if (!this._xref.has(objNum) && !this._deleted.has(objNum)) {
          if (flagTok.value === "n" && offTok.value > 0) {
            this._xref.set(objNum, {
              type: 1,
              offset: offTok.value,
              gen: genTok.value,
            });
          } else if (flagTok.value === "f") {
            this._deleted.add(objNum);
          }
        }
      }
    }
  }

  /**
   * Parse a PDF 1.5+ `/Type /XRef` cross-reference stream object at `offset`.
   * @param {number} offset
   * @returns {PdfValue | null}
   */
  _parseXrefStreamAt(offset) {
    const parsed = this._readIndirectAt(offset, true);
    if (!parsed || !parsed.val.holdsDictionary() || !parsed.val.hasStream()) {
      return null;
    }
    const dict = parsed.val;
    if (dict.lookup("Type").nameValue() !== "XRef") {
      return null;
    }
    const wArr = dict.lookup("W");
    if (!wArr.holdsList() || wArr.length < 3) return null;
    const w1 = wArr.lookup(0).numberValue() | 0;
    const w2 = wArr.lookup(1).numberValue() | 0;
    const w3 = wArr.lookup(2).numberValue() | 0;
    const entrySize = w1 + w2 + w3;
    if (entrySize <= 0) return dict;

    const size = dict.lookup("Size").holdsInteger() ? dict.lookup("Size").numberValue() : 0;
    if (size - 1 > this._maxObjNum) this._maxObjNum = size - 1;

    const indexArr = dict.lookup("Index");
    /** @type {Array<[number, number]>} */
    const subsections = [];
    if (indexArr.holdsList() && indexArr.length >= 2) {
      for (let i = 0; i + 1 < indexArr.length; i += 2) {
        subsections.push([indexArr.lookup(i).numberValue() | 0, indexArr.lookup(i + 1).numberValue() | 0]);
      }
    } else {
      subsections.push([0, size]);
    }

    const data = dict.decodedBytes().asUint8Array();
    let pos = 0;

    const readUint = (n) => {
      let v = 0;
      for (let i = 0; i < n; i++) {
        v = v * 256 + (pos < data.length ? data[pos++] : 0);
      }
      return v;
    };

    for (const [startObj, count] of subsections) {
      for (let i = 0; i < count && pos + entrySize <= data.length; i++) {
        const f1 = w1 === 0 ? 1 : readUint(w1);
        const f2 = readUint(w2);
        const f3 = readUint(w3);
        const objNum = startObj + i;
        if (objNum > this._maxObjNum) this._maxObjNum = objNum;
        if (this._xref.has(objNum) || this._deleted.has(objNum)) continue;

        if (f1 === 0) {
          this._deleted.add(objNum);
        } else if (f1 === 1) {
          if (f2 > 0) {
            this._xref.set(objNum, { type: 1, offset: f2, gen: f3 });
          }
        } else if (f1 === 2) {
          this._xref.set(objNum, { type: 2, offset: 0, gen: 0, stmObj: f2, index: f3 });
        }
      }
    }

    return dict;
  }

  _initEncryption() {
    const encEntry = this._trailer.lookup("Encrypt");
    if (encEntry.t === "null") return;
    if (encEntry.isReference()) {
      this._encryptObjNum = encEntry.objectNumber();
    }
    const encDict = encEntry.dereference();
    if (!encDict.holdsDictionary()) return;

    const idArr = this._trailer.lookup("ID");
    const id0 = idArr.holdsList() && idArr.length > 0 ? idArr.lookup(0).byteValue() : new Uint8Array(0);
    this._security = new StandardSecurity(encDict, id0);
    // Attempt automatic unlock with empty user password ""
    if (this._security.unlock("").ok) {
      this._password = "";
    }
  }

  /**
   * Full-file scan recovery when xref is missing/corrupted or yields 0 pages despite `/Type /Page` objects.
   */
  _repair() {
    this.repaired = true;
    const bytes = this._rawBytes;
    if (!bytes || bytes.length === 0) {
      this._initBlank();
      return;
    }

    this._xref.clear();
    this._objects.clear();
    this._deleted.clear();
    this._objStmCache.clear();
    this._pageRefs = null;
    this._maxObjNum = 0;

    // Scan for `<num> <gen> obj` boundaries across the entire byte buffer
    const text = latin1(bytes);
    const objRegex = /(?:^|[\x00\t\n\f\r ])(\d+)\s+(\d+)\s+obj(?=[\x00\t\n\f\r <<\/\[(%])/g;
    let m;
    while ((m = objRegex.exec(text)) !== null) {
      const lead = m[0].charCodeAt(0);
      const tokenOffset =
        lead === 0 || lead === 9 || lead === 10 || lead === 12 || lead === 13 || lead === 32
          ? m.index + 1
          : m.index;
      const objNum = Number(m[1]);
      const genNum = Number(m[2]);
      if (objNum > 0 && Number.isSafeInteger(objNum)) {
        this._xref.set(objNum, { type: 1, offset: tokenOffset, gen: genNum });
        if (objNum > this._maxObjNum) this._maxObjNum = objNum;
      }
    }

    // Recover trailer dictionary if present
    let foundTrailer = null;
    const trailerRegex = /trailer[\x00\t\n\f\r ]*<</g;
    while ((m = trailerRegex.exec(text)) !== null) {
      const dictStart = m.index + m[0].length - 2;
      const lex = new Lexer(bytes, dictStart);
      const td = parseObject(lex, this, null);
      if (td.holdsDictionary()) foundTrailer = td;
    }
    this._trailer = foundTrailer || this.newDictionary();

    // Initialize encryption before inspecting objects if /Encrypt exists
    if (!this._trailer.lookup("Encrypt").isAbsent()) {
      this._initEncryption();
    }

    // Unpack any discovered /ObjStm streams so compressed objects are also recovered
    const initialIds = Array.from(this._xref.keys());
    for (const objNum of initialIds) {
      if (objNum === this._encryptObjNum) continue;
      const val = this._resolveObjNum(objNum);
      if (val.holdsDictionary() && val.hasStream() && val.lookup("Type").nameValue() === "ObjStm") {
        const entries = this._unpackObjStm(objNum, val);
        for (let idx = 0; idx < entries.length; idx++) {
          const subNum = entries[idx].objNum;
          if (!this._xref.has(subNum)) {
            this._xref.set(subNum, { type: 2, offset: 0, gen: 0, stmObj: objNum, index: idx });
            if (subNum > this._maxObjNum) this._maxObjNum = subNum;
          }
        }
      }
    }

    // Locate Catalog, Info, and leaf Page objects
    let catalogNum = 0;
    let infoNum = 0;
    /** @type {number[]} */
    const discoveredPages = [];

    const allNums = Array.from(this._xref.keys()).sort((a, b) => a - b);
    for (const objNum of allNums) {
      if (objNum === this._encryptObjNum) continue;
      const val = this._resolveObjNum(objNum);
      if (!val.holdsDictionary()) continue;
      const type = val.lookup("Type").nameValue();
      if (type === "Catalog") {
        catalogNum = objNum;
      } else if (type === "Page") {
        discoveredPages.push(objNum);
      } else if (!type && infoNum === 0 && (!val.lookup("Title").isAbsent() || !val.lookup("Producer").isAbsent())) {
        infoNum = objNum;
      }
    }

    if (catalogNum > 0 && this._trailer.lookup("Root").isAbsent()) {
      this._trailer.assign("Root", this.newIndirect(catalogNum, 0));
    }
    if (infoNum > 0 && this._trailer.lookup("Info").isAbsent()) {
      this._trailer.assign("Info", this.newIndirect(infoNum, 0));
    }

    // Validate page tree; rebuild /Pages if missing or empty while /Type /Page objects exist
    let validPages = 0;
    if (!this._trailer.lookup("Root").isAbsent()) {
      try {
        this._pageRefs = null;
        validPages = this.pageCount();
      } catch {
        validPages = 0;
      }
    }

    if (validPages === 0 && (discoveredPages.length > 0 || this._trailer.lookup("Root").isAbsent())) {
      const kids = this.newArray(discoveredPages.map((n) => this.newIndirect(n, 0)));
      const pagesDict = this.newDictionary({
        Type: this.newName("Pages"),
        Kids: kids,
        Count: this.newInteger(discoveredPages.length),
      });
      const pagesRef = this.addObject(pagesDict);
      for (const pNum of discoveredPages) {
        const pDict = this._resolveObjNum(pNum);
        if (pDict.holdsDictionary()) {
          pDict.assign("Parent", pagesRef);
        }
      }
      let rootRef = this._trailer.lookup("Root");
      if (!rootRef.holdsDictionary()) {
        const cat = this.newDictionary({
          Type: this.newName("Catalog"),
          Pages: pagesRef,
        });
        rootRef = this.addObject(cat);
        this._trailer.assign("Root", rootRef);
      } else {
        rootRef.assign("Pages", pagesRef);
      }
      this._pageRefs = null;
    }

    this._trailer.assign("Size", this.newInteger(this._maxObjNum + 1));
  }

  /**
   * Read an indirect object `<num> <gen> obj ... endobj` from `_rawBytes` at `offset`.
   * @param {number} offset
   * @param {boolean} [unencrypted=false]
   * @returns {{ objNum: number, genNum: number, val: PdfValue } | null}
   */
  _readIndirectAt(offset, unencrypted = false) {
    if (!this._rawBytes || offset < 0 || offset >= this._rawBytes.length) return null;
    const lex = new Lexer(this._rawBytes, offset);
    const numTok = lex.nextToken();
    const genTok = lex.nextToken();
    const objTok = lex.nextToken();
    if (numTok.type !== T.INT || genTok.type !== T.INT || objTok.type !== T.KEYWORD || objTok.value !== "obj") {
      return null;
    }
    const objNum = numTok.value;
    const genNum = genTok.value;
    const shouldDecrypt =
      !unencrypted && this._security && this._security.isAuthenticated() && objNum !== this._encryptObjNum;
    const decryptStr = shouldDecrypt ? (b) => this._security.decryptString(objNum, genNum, b) : null;

    const val = parseObject(lex, this, decryptStr, 0);
    val._bindOwner(this, objNum);

    // Check for `stream` keyword immediately following a dictionary
    if (val.t === "dict") {
      const saved = lex.pos;
      const next = lex.nextToken();
      if (next.type === T.KEYWORD && next.value === "stream") {
        let dataPos = lex.pos;
        if (dataPos < this._rawBytes.length && this._rawBytes[dataPos] === 0x0d) {
          dataPos++;
          if (dataPos < this._rawBytes.length && this._rawBytes[dataPos] === 0x0a) dataPos++;
        } else if (dataPos < this._rawBytes.length && this._rawBytes[dataPos] === 0x0a) {
          dataPos++;
        } else {
          // Tolerate extra spaces before LF/CR after `stream`
          while (dataPos < this._rawBytes.length && this._rawBytes[dataPos] === 0x20) dataPos++;
          if (dataPos < this._rawBytes.length && this._rawBytes[dataPos] === 0x0d) dataPos++;
          if (dataPos < this._rawBytes.length && this._rawBytes[dataPos] === 0x0a) dataPos++;
        }

        let streamLen = -1;
        const lenEntry = val.v.get("Length");
        if (lenEntry) {
          if (lenEntry.t === "int") {
            streamLen = lenEntry.v;
          } else if (lenEntry.t === "ref" && lenEntry.v !== objNum) {
            const resolvedLen = this._resolveObjNum(lenEntry.v);
            if (resolvedLen.t === "int") streamLen = resolvedLen.v;
          }
        }

        let rawSlice = null;
        if (streamLen >= 0 && dataPos + streamLen <= this._rawBytes.length) {
          // Verify `endstream` follows reasonably closely; otherwise scan for `endstream`
          const tailPos = dataPos + streamLen;
          const checkLex = new Lexer(this._rawBytes, tailPos);
          const endTok = checkLex.nextToken();
          if (endTok.type === T.KEYWORD && (endTok.value === "endstream" || endTok.value === "endobj")) {
            rawSlice = this._rawBytes.subarray(dataPos, tailPos);
          }
        }
        if (rawSlice === null) {
          const endIdx = indexOfAscii(this._rawBytes, "endstream", dataPos);
          let cut = endIdx >= 0 ? endIdx : this._rawBytes.length;
          if (cut > dataPos && this._rawBytes[cut - 1] === 0x0a) cut--;
          if (cut > dataPos && this._rawBytes[cut - 1] === 0x0d) cut--;
          rawSlice = this._rawBytes.subarray(dataPos, Math.max(dataPos, cut));
        }

        const isMetadata = val.lookup("Type").nameValue() === "Metadata";
        const skipCryptFilter =
          val.lookup("Filter").nameValue() === "Crypt" &&
          (val.lookup("DecodeParms").lookup("Name").nameValue() || "Identity") === "Identity";
        const payload =
          shouldDecrypt && !skipCryptFilter && !(isMetadata && !this._security.encryptMetadata)
            ? this._security.decryptStream(objNum, genNum, rawSlice)
            : rawSlice.slice();

        val._hasStream = true;
        val._streamEncoded = payload;
        val._streamDecoded = null;
      } else {
        lex.seek(saved);
      }
    }

    return { objNum, genNum, val };
  }

  /**
   * Unpack header table of a `/Type /ObjStm` stream.
   * @param {number} stmObjNum
   * @param {PdfValue} [stmDict]
   */
  _unpackObjStm(stmObjNum, stmDict = null) {
    const cached = this._objStmCache.get(stmObjNum);
    if (cached) return cached;

    const dict = stmDict || this._resolveObjNum(stmObjNum);
    if (!dict.holdsDictionary() || !dict.hasStream()) {
      return [];
    }
    const n = dict.lookup("N").numberValue() | 0;
    const first = dict.lookup("First").numberValue() | 0;
    const data = dict.decodedBytes().asUint8Array();
    const lex = new Lexer(data, 0);
    /** @type {Array<{ objNum: number, offset: number }> & { data?: Uint8Array, first?: number }} */
    const list = [];
    for (let i = 0; i < n; i++) {
      const idTok = lex.nextToken();
      const offTok = lex.nextToken();
      if (idTok.type !== T.INT || offTok.type !== T.INT) break;
      list.push({ objNum: idTok.value, offset: offTok.value });
    }
    list.data = data;
    list.first = first;
    this._objStmCache.set(stmObjNum, list);
    return list;
  }

  /**
   * Decode stream filters for a stream `PdfValue`.
   * @param {PdfValue} streamDict
   * @param {Uint8Array} encoded
   * @returns {Uint8Array}
   */
  _decodeStreamDict(streamDict, encoded) {
    return decodeStream(encoded, streamDict);
  }

  /**
   * Resolve an indirect reference `PdfValue` with cycle protection.
   * @param {PdfValue} ref
   * @returns {PdfValue}
   */
  _resolveRef(ref) {
    let cur = ref;
    const seen = new Set();
    while (cur && cur.t === "ref") {
      const num = cur.v;
      if (num <= 0 || seen.has(num)) return PdfValue.Null;
      seen.add(num);
      cur = this._resolveObjNum(num);
    }
    return cur || PdfValue.Null;
  }

  /**
   * Load or retrieve indirect object `objNum`.
   * @param {number} objNum
   * @returns {PdfValue}
   */
  _resolveObjNum(objNum) {
    if (objNum <= 0 || this._deleted.has(objNum)) {
      return PdfValue.Null;
    }
    const existing = this._objects.get(objNum);
    if (existing !== undefined) {
      return existing;
    }
    if (this._resolving.has(objNum)) {
      return PdfValue.Null;
    }
    const entry = this._xref.get(objNum);
    if (!entry) {
      return PdfValue.Null;
    }

    this._resolving.add(objNum);
    try {
      if (entry.type === 1) {
        const parsed = this._readIndirectAt(entry.offset, objNum === this._encryptObjNum);
        const val = parsed ? parsed.val : PdfValue.Null;
        this._objects.set(objNum, val);
        return val;
      }
      if (entry.type === 2 && entry.stmObj > 0) {
        const list = this._unpackObjStm(entry.stmObj);
        const slot = list[entry.index];
        if (!slot || !list.data) {
          this._objects.set(objNum, PdfValue.Null);
          return PdfValue.Null;
        }
        const startPos = (list.first || 0) + slot.offset;
        const lex = new Lexer(list.data, startPos);
        const val = parseObject(lex, this, null, 0);
        val._bindOwner(this, objNum);
        this._objects.set(objNum, val);
        return val;
      }
      return PdfValue.Null;
    } finally {
      this._resolving.delete(objNum);
    }
  }

  get bytes() {
    return this._rawBytes;
  }

  get trailer() {
    return this._trailer;
  }

  get security() {
    return this._security;
  }

  get xref() {
    const len = this._maxObjNum + 1;
    const arr = new Array(len);
    arr[0] = { type: "f", gen: 65535, loaded: false, obj: null, data: false };
    for (let num = 1; num < len; num++) {
      if (this._deleted.has(num)) {
        arr[num] = { type: "f", gen: 0, loaded: false, obj: null, data: false };
        continue;
      }
      const xr = this._xref.get(num);
      const hasObj = this._objects.has(num);
      if (!xr && !hasObj) {
        arr[num] = { type: "f", gen: 0, loaded: false, obj: null, data: false };
        continue;
      }
      const obj = hasObj ? this._objects.get(num) : null;
      const type = !xr ? "new" : xr.type === 2 ? "o" : "n";
      const data = Boolean(this._streamDirty.has(num) || (this._dirty.has(num) && obj?._hasStream));
      arr[num] = {
        type,
        gen: xr?.gen || 0,
        loaded: hasObj,
        obj,
        data,
      };
    }
    return arr;
  }

  _ref(num, gen = 0) {
    return this.newIndirect(num, gen);
  }

  _entryObject(num) {
    const v = this._resolveObjNum(num);
    return v === PdfValue.Null ? null : v;
  }

  _isStream(num) {
    const v = this._resolveObjNum(num);
    return v.t === "dict" && Boolean(v._hasStream);
  }

  _encodedStream(num) {
    const v = this._resolveObjNum(num);
    if (v.t !== "dict" || !v._hasStream) return null;
    if (v._streamEncoded !== null) {
      return { bytes: v._streamEncoded, raw: !v.lookup("Filter").isAbsent() };
    }
    if (v._streamDecoded !== null) {
      return { bytes: v._streamDecoded, raw: false };
    }
    return { bytes: new Uint8Array(0), raw: false };
  }

  _writeStream(num, bytes, raw = false) {
    const v = this._resolveObjNum(num);
    if (v.t !== "dict") return;
    const b = asBytes(bytes).slice();
    v._hasStream = true;
    if (raw) {
      v._streamEncoded = b;
      v._streamDecoded = null;
    } else {
      v._streamDecoded = b;
      v._streamEncoded = null;
      v.v.delete("Filter");
      v.v.delete("DecodeParms");
      v.v.delete("DL");
    }
    v.v.set("Length", this.newInteger(b.length));
    this._streamDirty.add(num);
    this._markDirty(num);
  }

  _findStartXref() {
    if (!this._rawBytes) throw new Error("document has no original bytes");
    const bytes = this._rawBytes;
    const pos1 = lastIndexOfAscii(bytes, "startxref", bytes.length, Math.max(0, bytes.length - 8192));
    const sxPos = pos1 >= 0 ? pos1 : lastIndexOfAscii(bytes, "startxref");
    if (sxPos < 0) throw new Error("startxref not found");
    const lex = new Lexer(bytes, sxPos + 9);
    const tok = lex.nextToken();
    if (tok.type !== T.INT || tok.value < 0) throw new Error("invalid startxref offset");
    return tok.value;
  }

  /** @param {number} objNum */
  _markStreamDirty(objNum) {
    if (objNum > 0) this._streamDirty.add(objNum);
  }

  /** @param {number} objNum */
  _markDirty(objNum) {
    this._version++;
    if (objNum > 0) {
      this._dirty.add(objNum);
    }
  }

  /**
   * Replace the value stored at indirect object `objNum`.
   * @param {number} objNum
   * @param {any} newVal
   */
  _replaceObject(objNum, newVal) {
    if (objNum <= 0) return;
    const wrapped = this._toPDFObject(newVal).dereference();
    wrapped._bindOwner(this, objNum);
    this._deleted.delete(objNum);
    this._objects.set(objNum, wrapped);
    this._dirty.add(objNum);
    if (wrapped._hasStream) this._streamDirty.add(objNum);
    this._version++;
    if (objNum > this._maxObjNum) this._maxObjNum = objNum;
  }

  /**
   * Convert a JS value or `PdfValue` into a `PdfValue` bound to this `PdfFile`.
   * @param {any} val
   * @returns {PdfValue}
   */
  _toPDFObject(val) {
    if (val === null || val === undefined) return PdfValue.Null;
    if (val instanceof PdfValue) {
      if (val === PdfValue.Null) return PdfValue.Null;
      if (val._doc && val._doc !== this) {
        return this.importValue(val);
      }
      if (!val._doc) {
        val._bindOwner(this, 0);
      }
      return val;
    }
    return jsToPdfFallback(val, this);
  }

  // ---- Encryption API ----

  /**
   * Returns `true` when the document is encrypted and still requires a password to unlock.
   * @returns {boolean}
   */
  isEncrypted() {
    return Boolean(this._security && !this._security.isAuthenticated());
  }

  /**
   * Authenticate with `password` and return `{ ok, role }`.
   * @param {string} [password=""]
   * @returns {{ ok: boolean, role: "none" | "user" | "owner" }}
   */
  unlock(password = "") {
    if (!this._security) {
      return { ok: true, role: "none" };
    }
    const res = this._security.unlock(password);
    if (res.ok) {
      this._password = password ?? "";
      // Flush any objects parsed prior to unlocking
      this._objects.clear();
      this._objStmCache.clear();
      this._pageRefs = null;
      if (this.pageCount() === 0 && this._bufferContainsPageMarker()) {
        this._repair();
      }
    }
    return res;
  }

  /**
   * Return human-readable cipher summary (e.g. `"AES-256"`, `"AES-128"`, `"RC4-128"`) or `null` if unencrypted.
   * @returns {string | null}
   */
  encryptionSummary() {
    return this._security ? this._security.summary() : null;
  }

  // ---- Object Factory & Mutation ----

  /** @returns {PdfValue} */
  newNull() {
    return PdfValue.Null;
  }

  /** @param {boolean} v */
  newBoolean(v) {
    return new PdfValue("bool", Boolean(v), this);
  }

  /** @param {number} v */
  newInteger(v) {
    const n = Math.trunc(Number(v));
    return new PdfValue("int", n === 0 ? 0 : n, this);
  }

  /** @param {number} v */
  newReal(v) {
    const n = Number(v);
    return new PdfValue("real", n === 0 ? 0 : n, this);
  }

  /** @param {string | PdfValue} s */
  newName(s) {
    if (s instanceof PdfValue && s.t === "name") {
      return new PdfValue("name", s.v, this);
    }
    const str = s instanceof PdfValue ? s.nameValue() : String(s);
    return new PdfValue("name", nameIn(str), this);
  }

  /** @param {string} s */
  newString(s) {
    return new PdfValue("string", encodeTextString(String(s)), this);
  }

  /** @param {Uint8Array | ByteStore | ArrayBuffer | ArrayBufferView | number[] | string} b */
  newByteString(b) {
    return new PdfValue("string", asBytes(b).slice(), this);
  }

  /** @param {number} num @param {number} [gen=0] */
  newIndirect(num, gen = 0) {
    return new PdfValue("ref", Math.trunc(num), this, Math.trunc(gen));
  }

  /** @param {any[]} [items=[]] */
  newArray(items = []) {
    const arr = Array.from(items, (item) => this._toPDFObject(item));
    return new PdfValue("array", arr, this);
  }

  /** @param {Record<string, any> | Map<string, any> | PdfValue} [entries={}] */
  newDictionary(entries = {}) {
    const map = new Map();
    if (entries instanceof PdfValue) {
      if (entries.holdsDictionary()) {
        entries.eachEntry((val, key) => {
          map.set(nameIn(key), this._toPDFObject(val));
        });
      }
    } else if (entries instanceof Map) {
      for (const [k, v] of entries.entries()) {
        if (v !== undefined) map.set(nameIn(k), this._toPDFObject(v));
      }
    } else if (entries && typeof entries === "object") {
      for (const [k, v] of Object.entries(entries)) {
        if (v !== undefined) map.set(nameIn(k), this._toPDFObject(v));
      }
    }
    return new PdfValue("dict", map, this);
  }

  /** @returns {number} */
  countObjects() {
    return this._maxObjNum;
  }

  /**
   * Allocate an empty indirect dictionary slot and return its indirect reference.
   * @returns {PdfValue}
   */
  createObject() {
    return this.addObject(this.newDictionary());
  }

  /**
   * Register `val` as a new indirect object and return its indirect reference.
   * @param {any} val
   * @returns {PdfValue}
   */
  addObject(val) {
    const num = ++this._maxObjNum;
    const wrapped = this._toPDFObject(val).dereference();
    const stored =
      wrapped === PdfValue.Null ? new PdfValue("null", null, this) : wrapped;
    stored._bindOwner(this, num);
    this._objects.set(num, stored);
    this._dirty.add(num);
    this._version++;
    this._deleted.delete(num);
    this._trailer.assign("Size", this.newInteger(this._maxObjNum + 1));
    return this.newIndirect(num, 0);
  }

  /**
   * Create a new stream indirect object storing uncompressed bytes (compressed on save per options).
   * Removes any stale `/Filter` or `/DecodeParms` from `dict`.
   *
   * @param {Uint8Array | ByteStore | ArrayBuffer | ArrayBufferView | number[] | string} decodedBytes
   * @param {Record<string, any> | PdfValue | null} [dict=null]
   * @returns {PdfValue}
   */
  addStream(decodedBytes, dict = null) {
    const d = this.newDictionary(dict || {});
    d.removeEntry("Filter");
    d.removeEntry("DecodeParms");
    d.removeEntry("DL");
    const raw = asBytes(decodedBytes).slice();
    d._hasStream = true;
    d._streamDecoded = raw;
    d._streamEncoded = null;
    d.assign("Length", this.newInteger(raw.length));
    return this.addObject(d);
  }

  /**
   * Create a new stream indirect object with pre-encoded payload bytes, keeping `dict` filter metadata.
   *
   * @param {Uint8Array | ByteStore | ArrayBuffer | ArrayBufferView | number[] | string} encodedBytes
   * @param {Record<string, any> | PdfValue | null} [dict=null]
   * @returns {PdfValue}
   */
  addRawStream(encodedBytes, dict = null) {
    const d = this.newDictionary(dict || {});
    const raw = asBytes(encodedBytes).slice();
    d._hasStream = true;
    d._streamEncoded = raw;
    d._streamDecoded = null;
    d.assign("Length", this.newInteger(raw.length));
    return this.addObject(d);
  }

  /**
   * Mark an indirect object as deleted/free.
   * @param {PdfValue | number} refOrNum
   */
  deleteObject(refOrNum) {
    const num = refOrNum instanceof PdfValue ? refOrNum.objectNumber() : Number(refOrNum);
    if (!Number.isInteger(num) || num <= 0) return;
    this._deleted.add(num);
    this._version++;
    this._objects.delete(num);
    this._xref.delete(num);
    this._dirty.delete(num);
  }

  /** @returns {PdfValue} */
  getTrailer() {
    return this._trailer;
  }

  /** @returns {string} */
  getVersion() {
    return this._pdfVersion;
  }

  /** @returns {PdfValue} */
  getCatalog() {
    return this._trailer.lookup("Root");
  }

  // ---- Page Tree & Navigation ----

  /** @returns {PdfValue[]} */
  _getPageRefs() {
    if (this._pageRefs !== null) return this._pageRefs;
    const refs = [];
    const root = this.getCatalog();
    const pagesRoot = root.lookup("Pages");
    if (!pagesRoot.holdsDictionary()) {
      this._pageRefs = refs;
      return refs;
    }

    const visited = new Set();
    const walk = (nodeOrRef) => {
      const dict = nodeOrRef.dereference();
      if (!dict.holdsDictionary() || visited.has(dict)) return;
      visited.add(dict);
      const kids = dict.lookup("Kids");
      const type = dict.lookup("Type").nameValue();
      if (type === "Page" && !kids.holdsList()) {
        refs.push(nodeOrRef.isReference() ? nodeOrRef : this.addObject(dict));
        return;
      }
      if (kids.holdsList()) {
        const len = kids.length;
        for (let i = 0; i < len; i++) {
          const child = kids.lookup(i);
          const childDict = child.dereference();
          if (!childDict.holdsDictionary()) continue;
          const childType = childDict.lookup("Type").nameValue();
          if (childType === "Pages" || childDict.lookup("Kids").holdsList()) {
            walk(child);
          } else {
            refs.push(child.isReference() ? child : this.addObject(childDict));
          }
        }
      }
    };

    walk(pagesRoot);
    this._pageRefs = refs;
    return refs;
  }

  /**
   * Materialize inherited `/Pages` attributes onto leaf `/Page` dicts and flatten `/Kids` under root `/Pages`.
   * @returns {{ pagesRef: PdfValue, leaves: PdfValue[] }}
   */
  _flattenPageTree() {
    let root = this.getCatalog();
    if (!root.holdsDictionary()) {
      const pagesRef = this.addObject(
        this.newDictionary({ Type: this.newName("Pages"), Kids: this.newArray([]), Count: 0 })
      );
      root = this.addObject(this.newDictionary({ Type: this.newName("Catalog"), Pages: pagesRef }));
      this._trailer.assign("Root", root);
    }
    let pagesRef = root.lookup("Pages");
    if (!pagesRef.holdsDictionary()) {
      pagesRef = this.addObject(
        this.newDictionary({ Type: this.newName("Pages"), Kids: this.newArray([]), Count: 0 })
      );
      root.assign("Pages", pagesRef);
    }
    if (!pagesRef.isReference()) {
      pagesRef = this.addObject(pagesRef);
      root.assign("Pages", pagesRef);
    }

    const leaves = this._getPageRefs().slice();
    const inheritableKeys = ["Resources", "MediaBox", "CropBox", "Rotate"];
    for (const pageRef of leaves) {
      for (const key of inheritableKeys) {
        if (pageRef.lookup(key).isAbsent()) {
          const inh = pageRef.inherited(key);
          if (!inh.isAbsent()) {
            pageRef.assign(key, inh);
          }
        }
      }
      pageRef.assign("Parent", pagesRef);
    }

    pagesRef.assign("Kids", this.newArray(leaves));
    pagesRef.assign("Count", this.newInteger(leaves.length));
    this._pageRefs = leaves;
    return { pagesRef, leaves };
  }

  /** @returns {number} */
  pageCount() {
    return this._getPageRefs().length;
  }

  /**
   * Return a `PageView` for 0-based `index`.
   * @param {number} index
   * @returns {PageView}
   */
  pageRef(index) {
    const refs = this._getPageRefs();
    const idx = Math.trunc(index);
    if (!Number.isFinite(idx) || idx < 0 || idx >= refs.length) {
      throw new Error(`page ${idx + 1} does not exist`);
    }
    return refs[idx];
  }

  page(index) {
    const idx = Math.trunc(index);
    return new PageView(this, this.pageRef(idx), idx);
  }

  /**
   * Find the 0-based page index for an indirect page `PdfValue` (or object number), or `-1`.
   * @param {PdfValue | PageView | number} ref
   * @returns {number}
   */
  pageIndexOf(ref) {
    if (!ref) return -1;
    if (ref instanceof PageView) {
      return this.pageIndexOf(ref.getObject());
    }
    const targetNum = ref instanceof PdfValue ? ref.objectNumber() : Number(ref);
    const refs = this._getPageRefs();
    if (targetNum > 0) {
      for (let i = 0; i < refs.length; i++) {
        if (refs[i].objectNumber() === targetNum) return i;
      }
    }
    if (ref instanceof PdfValue) {
      const resolved = ref.dereference();
      for (let i = 0; i < refs.length; i++) {
        if (refs[i].dereference() === resolved) return i;
      }
    }
    return -1;
  }

  /**
   * Create and append a new `/Page` object, returning its indirect `PdfValue` reference.
   *
   * @param {number[]} [mediaBox=[0, 0, 612, 792]]
   * @param {number} [rotate=0]
   * @param {PdfValue | Record<string, any> | null} [resources=null]
   * @param {PdfValue | Uint8Array | ByteStore | string | null} [content=null]
   * @returns {PdfValue}
   */
  addPage(mediaBox = [0, 0, 612, 792], rotate = 0, resources = null, content = null) {
    const box = Array.isArray(mediaBox) && mediaBox.length >= 4 ? mediaBox.slice(0, 4) : [0, 0, 612, 792];
    const pageDict = this.newDictionary({
      Type: this.newName("Page"),
      MediaBox: this.newArray(box),
      Resources: resources ? this._toPDFObject(resources) : this.newDictionary(),
    });
    const normRot = (((Math.trunc(rotate || 0) % 360) + 360) % 360);
    if (normRot !== 0) {
      pageDict.assign("Rotate", this.newInteger(normRot));
    }
    if (content !== null && content !== undefined) {
      if (content instanceof PdfValue) {
        pageDict.assign("Contents", content);
      } else {
        const stmRef = this.addStream(asBytes(content));
        pageDict.assign("Contents", stmRef);
      }
    }

    return this.addObject(pageDict);
  }

  /**
   * Insert (or reposition) `pageRef` into the `/Pages` tree at `atIndex`
   * (`atIndex < 0` or `>= pageCount` appends to the end).
   *
   * @param {number} atIndex
   * @param {PdfValue | PageView} pageInput
   * @returns {PdfValue}
   */
  insertPage(atIndex, pageInput) {
    const rawVal = pageInput instanceof PageView ? pageInput.getObject() : pageInput;
    const pageRef = rawVal.isReference() ? rawVal : this.addObject(rawVal);
    const { pagesRef, leaves } = this._flattenPageTree();

    const objNum = pageRef.objectNumber();
    const existingIdx = objNum > 0 ? leaves.findIndex((r) => r.objectNumber() === objNum) : -1;
    if (existingIdx >= 0) {
      leaves.splice(existingIdx, 1);
    }

    pageRef.assign("Type", this.newName("Page"));
    pageRef.assign("Parent", pagesRef);
    if (pageRef.lookup("MediaBox").isAbsent()) {
      pageRef.assign("MediaBox", this.newArray([0, 0, 612, 792]));
    }

    const idx = atIndex < 0 || atIndex >= leaves.length ? leaves.length : Math.trunc(atIndex);
    leaves.splice(idx, 0, pageRef);

    pagesRef.assign("Kids", this.newArray(leaves));
    pagesRef.assign("Count", this.newInteger(leaves.length));
    this._pageRefs = leaves;
    return pageRef;
  }

  /**
   * Delete page at 0-based `index` and scrub dangling destinations in `/Outlines` and remaining `/Link` annotations.
   * @param {number} index
   */
  deletePage(index) {
    const { pagesRef, leaves } = this._flattenPageTree();
    const idx = Math.trunc(index);
    if (idx < 0 || idx >= leaves.length) {
      throw new Error(`page ${idx + 1} does not exist`);
    }
    const [removedRef] = leaves.splice(idx, 1);
    const removedObjNum = removedRef.objectNumber();

    pagesRef.assign("Kids", this.newArray(leaves));
    pagesRef.assign("Count", this.newInteger(leaves.length));
    this._pageRefs = leaves;

    if (removedObjNum > 0) {
      this._scrubDanglingPageTargets(removedObjNum);
      this.deleteObject(removedObjNum);
    }
  }

  /**
   * Scrub dangling GoTo/Dest targets pointing to any deleted page references in `gone`.
   * @param {Array<PdfValue | number>} [gone=[]]
   */
  pruneDanglingDestinations(gone = []) {
    if (!Array.isArray(gone)) return;
    const discarded = new Set(gone.map((v) => v instanceof PdfValue ? v.objectNumber() : Number(v)).filter((n) => n > 0));
    if (discarded.size) this._scrubDanglingPageTargets(discarded);
  }

  /**
   * Clean dangling GoTo/Dest links referencing `deletedPageObjNum` across `/Outlines` and `/Annots`.
   * @param {number | Set<number>} deletedPageObjNum
   */
  _scrubDanglingPageTargets(deletedPageObjNum) {
    const removed = deletedPageObjNum instanceof Set ? deletedPageObjNum : new Set([deletedPageObjNum]);
    const destMap = this.readNameTree("Dests");

    /** @param {PdfValue} dest */
    const destPointsToDeleted = (dest) => {
      if (dest.isAbsent()) return false;
      let resolved = dest;
      if (dest.holdsString() || dest.holdsName()) {
        const named = destMap[dest.holdsName() ? dest.nameValue() : dest.stringValue()];
        if (!named) return false;
        resolved = named;
      }
      if (resolved.holdsDictionary()) {
        resolved = resolved.lookup("D");
      }
      if (resolved.holdsList() && resolved.length > 0) {
        const pageTarget = resolved.lookup(0);
        return removed.has(pageTarget.objectNumber());
      }
      return false;
    };

    const lostTarget = (node) => {
      if (destPointsToDeleted(node.lookup("Dest"))) return true;
      const action = node.lookup("A");
      return action.lookup("S").nameValue() === "GoTo" && destPointsToDeleted(action.lookup("D"));
    };

    // Remove dead links from their owning arrays; a Link without a target is still a hit area.
    for (const page of this._getPageRefs()) {
      const annots = page.lookup("Annots");
      if (!annots.holdsList()) continue;
      for (let i = annots.length - 1; i >= 0; i--) {
        const annot = annots.lookup(i);
        if (annot.lookup("Subtype").nameValue() === "Link" && lostTarget(annot)) annots.removeEntry(i);
      }
    }

    // Rebuild only a changed branch. Children of a removed bookmark stay reachable.
    const tree = this.getCatalog().lookup("Outlines"), seen = new Set();
    const relink = (parent, children) => {
      if (!children.length) { parent.removeEntry("First"); parent.removeEntry("Last"); return; }
      parent.assign("First", children[0]);
      parent.assign("Last", children[children.length - 1]);
      for (let i = 0; i < children.length; i++) {
        const node = children[i];
        node.assign("Parent", parent);
        if (i) node.assign("Prev", children[i-1]); else node.removeEntry("Prev");
        if (i + 1 < children.length) node.assign("Next", children[i+1]); else node.removeEntry("Next");
      }
    };
    const visit = (parent, depth) => {
      const children = [];
      let visible = 0, changed = false;
      for (let cur = parent.lookup("First"); depth < 128 && cur.holdsDictionary(); cur = cur.lookup("Next")) {
        const key = cur.dereference();
        if (seen.has(key)) break;
        seen.add(key);
        const sub = visit(cur, depth + 1);
        if (lostTarget(cur)) {
          children.push(...sub.children);
          visible += sub.visible;
          changed = true;
        } else {
          children.push(cur);
          const isOpen = cur.lookup("Count").numberValue() > 0;
          visible += 1 + (isOpen ? sub.visible : 0);
          if (sub.changed) {
            relink(cur, sub.children);
            if (sub.children.length) cur.assign("Count", this.newInteger(isOpen ? sub.visible : -sub.visible));
            else cur.removeEntry("Count");
            changed = true;
          }
        }
      }
      return {children, visible, changed};
    };
    if (tree.holdsDictionary()) {
      const result = visit(tree, 0);
      if (result.changed) {
        relink(tree, result.children);
        tree.assign("Count", this.newInteger(result.visible));
      }
    }
  }

  /**
   * Reorder pages according to 0-based index array `orderArray`.
   * @param {number[]} orderArray
   */
  reorderPages(orderArray) {
    if (!Array.isArray(orderArray)) {
      throw new TypeError("orderArray must be an array of 0-based page indices");
    }
    const { pagesRef, leaves } = this._flattenPageTree();
    const nextLeaves = [];
    for (const rawIdx of orderArray) {
      const idx = Math.trunc(rawIdx);
      if (idx < 0 || idx >= leaves.length) {
        throw new RangeError(`Page index ${rawIdx} out of bounds in reorderPages`);
      }
      nextLeaves.push(leaves[idx]);
    }
    pagesRef.assign("Kids", this.newArray(nextLeaves));
    pagesRef.assign("Count", this.newInteger(nextLeaves.length));
    this._pageRefs = nextLeaves;
    if (nextLeaves.length !== leaves.length || new Set(nextLeaves.map(p => p.objectNumber())).size !== leaves.length) {
      const keep = new Set(nextLeaves.map(p => p.objectNumber()));
      this.pruneDanglingDestinations(leaves.filter(p => !keep.has(p.objectNumber())));
    }
  }

  /**
   * Flatten a PDF Name Tree under `/Catalog /Names /<rootKey>` (plus legacy `/Catalog /Dests` when `rootKey === "Dests"`)
   * into a null-prototype `Record<string, PdfValue>` dictionary.
   *
   * @param {string} rootKey
   * @returns {Record<string, PdfValue>}
   */
  readNameTree(rootKey) {
    /** @type {Record<string, PdfValue>} */
    const out = Object.create(null);
    const catalog = this.getCatalog();
    if (!catalog.holdsDictionary()) return out;

    if (rootKey === "Dests") {
      const legacyDests = catalog.lookup("Dests");
      if (legacyDests.holdsDictionary()) {
        legacyDests.eachEntry((val, key) => {
          out[key] = val;
        });
      }
    }

    const namesRoot = catalog.lookup("Names");
    if (!namesRoot.holdsDictionary()) return out;
    const treeRoot = namesRoot.lookup(rootKey);
    if (!treeRoot.holdsDictionary()) return out;

    const visited = new Set();
    const walk = (node) => {
      const d = node.dereference();
      if (!d.holdsDictionary() || visited.has(d)) return;
      visited.add(d);

      const namesArr = d.lookup("Names");
      if (namesArr.holdsList()) {
        for (let i = 0; i + 1 < namesArr.length; i += 2) {
          const k = namesArr.lookup(i).stringValue();
          const v = namesArr.lookup(i + 1);
          out[k] = v;
        }
      }

      const kidsArr = d.lookup("Kids");
      if (kidsArr.holdsList()) {
        for (let i = 0; i < kidsArr.length; i++) {
          walk(kidsArr.lookup(i));
        }
      }
    };

    walk(treeRoot);
    return out;
  }

  // ---- Metadata & Document Language ----

  /**
   * Read document `/Info` strings.
   * @returns {{ title: string, author: string, subject: string, keywords: string, creator: string, producer: string, creationDate: string, modDate: string }}
   */
  getDocInfo(key) {
    const info = this._trailer.lookup("Info");
    if (typeof key === "string") {
      if (!info.holdsDictionary()) return "";
      const keyLookup = new Map();
      for (const [camel, pascal] of DOC_INFO_KEYS) {
        keyLookup.set(camel, pascal);
        keyLookup.set(pascal, pascal);
      }
      const pdfKey = keyLookup.get(key) || key;
      const val = info.lookup(pdfKey);
      return val.isAbsent() ? "" : val.stringValue();
    }
    const res = {
      title: "",
      author: "",
      subject: "",
      keywords: "",
      creator: "",
      producer: "",
      creationDate: "",
      modDate: "",
    };
    if (!info.holdsDictionary()) return res;
    for (const [prop, pdfKey] of DOC_INFO_KEYS) {
      const val = info.lookup(pdfKey);
      if (!val.isAbsent()) {
        res[prop] = val.stringValue();
      }
    }
    return res;
  }

  setDocInfo(keyOrPatch, value) {
    let patch;
    if (typeof keyOrPatch === "string") {
      patch = { [keyOrPatch]: value };
    } else if (keyOrPatch && typeof keyOrPatch === "object") {
      patch = keyOrPatch;
    } else {
      return;
    }

    let infoRef = this._trailer.lookup("Info");
    if (!infoRef.holdsDictionary()) {
      infoRef = this.addObject(this.newDictionary());
      this._trailer.assign("Info", infoRef);
    }

    const keyLookup = new Map();
    for (const [camel, pascal] of DOC_INFO_KEYS) {
      keyLookup.set(camel, pascal);
      keyLookup.set(pascal, pascal);
    }

    for (const [rawK, v] of Object.entries(patch)) {
      const pdfKey = keyLookup.get(rawK) || rawK;
      if (v === null || v === undefined || v === "") {
        infoRef.removeEntry(pdfKey);
      } else {
        infoRef.assign(pdfKey, this.newString(String(v)));
      }
    }
  }

  /** @returns {string | null} */
  getLanguage() {
    const lang = this.getCatalog().lookup("Lang");
    return lang.isAbsent() ? null : lang.stringValue();
  }

  /** @param {string | null | undefined} lang */
  setLanguage(lang) {
    const cat = this.getCatalog();
    if (!cat.holdsDictionary()) return;
    if (lang === null || lang === undefined || lang === "") {
      cat.removeEntry("Lang");
    } else {
      cat.assign("Lang", this.newString(String(lang)));
    }
  }

  /**
   * Serialize the document into PDF bytes.
   * @param {Parameters<typeof saveDocument>[1]} [options={}]
   * @returns {Uint8Array}
   */
  importer() {
    return new PageImporter(this);
  }

  importValue(arg) {
    return (this._defaultImporter ??= new PageImporter(this)).importValue(arg);
  }

  importPage(arg) {
    return (this._defaultImporter ??= new PageImporter(this)).importPage(arg);
  }

  serialize(options = {}) {
    return new ByteStore(saveDocument(this, options));
  }

  close() {
    for (const fn of closeListeners) {
      try {
        fn(this);
      } catch {}
    }
  }
}

/**
 * Deep-copy indirect objects and pages across two `PdfFile` instances while deduplicating shared resources.
 */
export class PageImporter {
  /**
   * @param {PdfFile} dstDoc
   * @param {PdfFile | null} [srcDoc=null]
   */
  constructor(dstDoc, srcDoc = null) {
    this._dstDoc = dstDoc;
    this._srcDoc = srcDoc;
    /** @type {WeakMap<PdfFile, Map<number, PdfValue>>} */
    this._memoByDoc = new WeakMap();
  }

  /**
   * @param {PdfFile} srcDoc
   * @returns {Map<number, PdfValue>}
   */
  _mapFor(srcDoc) {
    let map = this._memoByDoc.get(srcDoc);
    if (!map) {
      map = new Map();
      this._memoByDoc.set(srcDoc, map);
    }
    return map;
  }

  /**
   * Deep-copy any `PdfValue` from `srcDoc` into `dstDoc`.
   * @param {PdfValue} val
   * @param {PdfFile | null} [srcDoc=this._srcDoc]
   * @returns {PdfValue}
   */
  importValue(arg, srcDoc = this._srcDoc) {
    const val =
      arg && !(arg instanceof PdfValue) && typeof arg === "object" && "value" in arg
        ? arg.value
        : arg;
    if (!val || val.t === "null") return PdfValue.Null;
    const ownerDoc = val._doc || srcDoc;
    const dst = this._dstDoc;
    if (ownerDoc === dst) return val;

    if (val.isReference()) {
      const srcNum = val.objectNumber();
      if (!ownerDoc || srcNum <= 0) return PdfValue.Null;
      const map = this._mapFor(ownerDoc);
      const existing = map.get(srcNum);
      if (existing) return existing;

      const resolved = val.dereference();
      if (resolved.isAbsent()) return PdfValue.Null;

      const placeholderRef = dst.createObject();
      map.set(srcNum, placeholderRef);
      const cloned = this._cloneDirect(resolved, ownerDoc);
      placeholderRef.replaceValue(cloned);
      return placeholderRef;
    }

    return this._cloneDirect(val, ownerDoc);
  }

  /**
   * @param {PdfValue} directVal
   * @param {PdfFile | null} ownerDoc
   * @returns {PdfValue}
   */
  _cloneDirect(directVal, ownerDoc) {
    const dst = this._dstDoc;
    switch (directVal.t) {
      case "null":
        return PdfValue.Null;
      case "bool":
        return dst.newBoolean(directVal.v);
      case "int":
        return dst.newInteger(directVal.v);
      case "real":
        return dst.newReal(directVal.v);
      case "name":
        return new PdfValue("name", directVal.v, dst);
      case "string":
        return dst.newByteString(directVal.v);
      case "array": {
        const items = directVal.v.map((el) => this.importValue(el, ownerDoc));
        return new PdfValue("array", items, dst);
      }
      case "dict": {
        const map = new Map();
        for (const [rawKey, entryVal] of directVal.v.entries()) {
          map.set(rawKey, this.importValue(entryVal, ownerDoc));
        }
        const clonedDict = new PdfValue("dict", map, dst);
        if (directVal._hasStream) {
          clonedDict._hasStream = true;
          if (directVal._streamEncoded !== null) {
            // Note: _readIndirectAt already decrypted _streamEncoded when source was encrypted!
            const enc = directVal._streamEncoded.slice();
            clonedDict._streamEncoded = enc;
            clonedDict._streamDecoded = null;
            clonedDict.v.set("Length", dst.newInteger(enc.length));
          } else {
            const decoded = directVal.decodedBytes().asUint8Array();
            clonedDict._streamDecoded = decoded.slice();
            clonedDict._streamEncoded = null;
            clonedDict.v.delete("Filter");
            clonedDict.v.delete("DecodeParms");
            clonedDict.v.delete("DL");
            clonedDict.v.set("Length", dst.newInteger(decoded.length));
          }
        }
        return clonedDict;
      }
      default:
        return PdfValue.Null;
    }
  }

  /**
   * Import a page (`PageView` or page `PdfValue`) into `dstDoc`, materializing inherited attributes
   * (`Resources`, `MediaBox`, `CropBox`, `Rotate`) and stripping non-portable `/Parent` and `/StructParents`.
   *
   * @param {PageView | PdfValue} srcPage
   * @returns {PdfValue} Indirect reference to the newly imported `/Page` in `dstDoc`.
   */
  importPage(srcPage) {
    let pageVal;
    let ownerDoc = this._srcDoc;
    let insertAt = null;
    let dropAnnots = false;
    if (
      srcPage &&
      !(srcPage instanceof PageView) &&
      !(srcPage instanceof PdfValue) &&
      typeof srcPage === "object" &&
      "source" in srcPage
    ) {
      ownerDoc = srcPage.source;
      pageVal = ownerDoc.pageRef(srcPage.index);
      insertAt = srcPage.at ?? -1;
      dropAnnots = true;
    } else {
      pageVal = srcPage instanceof PageView ? srcPage.getObject() : srcPage;
      ownerDoc = pageVal?._doc || this._srcDoc;
    }
    const pageDict = pageVal.dereference();
    if (!pageDict.holdsDictionary()) {
      throw new TypeError("importPage expects a valid PageView or Page dictionary");
    }

    const dst = this._dstDoc;
    const newPageDict = dst.newDictionary({
      Type: dst.newName("Page"),
    });

    const skipKeys = new Set(["Parent", "StructParents", "Beads"]);
    if (dropAnnots) skipKeys.add("Annots");
    pageDict.eachEntry((entryVal, key) => {
      if (skipKeys.has(key)) return;
      newPageDict.assign(key, this.importValue(entryVal, ownerDoc));
    });

    // Materialize inherited page tree attributes when absent on the leaf page itself
    for (const inhKey of ["Resources", "MediaBox", "CropBox", "BleedBox", "TrimBox", "ArtBox", "Rotate", "UserUnit"]) {
      if (newPageDict.lookup(inhKey).isAbsent()) {
        const inheritedVal = pageDict.inherited(inhKey);
        if (!inheritedVal.isAbsent()) {
          newPageDict.assign(inhKey, this.importValue(inheritedVal, ownerDoc));
        }
      }
    }

    if (newPageDict.lookup("MediaBox").isAbsent()) {
      newPageDict.assign("MediaBox", dst.newArray([0, 0, 612, 792]));
    }
    if (newPageDict.lookup("Resources").isAbsent()) {
      newPageDict.assign("Resources", dst.newDictionary());
    }

    const addedRef = dst.addObject(newPageDict);
    if (insertAt !== null) {
      dst.insertPage(insertAt, addedRef);
    }
    return addedRef;
  }
}

export function openPdf(source) {
  return new PdfFile(source);
}

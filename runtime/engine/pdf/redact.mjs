// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { PdfValue } from "./values.mjs";
import { Affine, normalizeRect, rectContainsRect, rectOverlaps, transformPoint } from "./geometry.mjs";
import { ByteWriter, encodeLatin1, formatReal, latin1 } from "./util.mjs";
import { Interpreter } from "./interpret.mjs";
import { BitmapSource } from "./bitmap.mjs";

const HEX_CHARS = "0123456789ABCDEF";

/**
 * Encode raw glyph bytes as a PDF hex string `<...>`.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function toHexLiteral(bytes) {
  let out = "<";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    out += HEX_CHARS[(b >>> 4) & 0x0f] + HEX_CHARS[b & 0x0f];
  }
  return out + ">";
}

/**
 * Extract PDF user-space redaction rectangles from an annotation's `/QuadPoints` or `/Rect`.
 *
 * @param {PdfValue} annotDict
 * @returns {Array<[number, number, number, number]>}
 */
export function redactionRegions(annotDict) {
  if (!annotDict || !annotDict.holdsDictionary()) return [];
  const qp = annotDict.lookup("QuadPoints");
  if (qp.holdsList() && qp.length >= 8) {
    /** @type {Array<[number, number, number, number]>} */
    const boxes = [];
    for (let i = 0; i + 7 < qp.length; i += 8) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let k = 0; k < 8; k += 2) {
        const x = qp.lookup(i + k).numberValue();
        const y = qp.lookup(i + k + 1).numberValue();
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
      if (maxX > minX && maxY > minY) {
        boxes.push([minX, minY, maxX, maxY]);
      }
    }
    if (boxes.length > 0) return boxes;
  }

  const r = annotDict.lookup("Rect");
  if (r.holdsList() && r.length >= 4) {
    const box = normalizeRect([
      r.lookup(0).numberValue(),
      r.lookup(1).numberValue(),
      r.lookup(2).numberValue(),
      r.lookup(3).numberValue(),
    ]);
    if (box[2] > box[0] && box[3] > box[1]) {
      return [box];
    }
  }
  return [];
}

/**
 * Ensure `ownerDict` owns an independent shallow copy of `/Resources` and `/XObject`
 * so copy-on-write XObject updates never mutate other pages or shared parent dictionaries.
 *
 * @param {import("./file.mjs").PdfFile} doc
 * @param {PdfValue} ownerDict
 * @param {PdfValue} currentResources
 * @returns {{ resources: PdfValue, xobjects: PdfValue }}
 */
function ensurePrivateXObjects(doc, ownerDict, currentResources) {
  const resClone = doc.newDictionary(currentResources && currentResources.holdsDictionary() ? currentResources : {});
  const origXObj = resClone.lookup("XObject");
  const xobjClone = doc.newDictionary(origXObj.holdsDictionary() ? origXObj : {});
  resClone.assign("XObject", xobjClone);
  ownerDict.assign("Resources", resClone);
  return { resources: resClone, xobjects: xobjClone };
}

/**
 * Erase pixels inside `regions` on a decoded copy of `xobjRef` and return a new Image XObject reference.
 *
 * @param {import("./file.mjs").PdfFile} doc
 * @param {PdfValue} xobjRef
 * @param {Affine} userMatrix
 * @param {Array<[number, number, number, number]>} regions
 * @returns {PdfValue | null}
 */
function redactImagePixels(doc, xobjRef, userMatrix, regions, resources = null) {
  let bsrc;
  try {
    bsrc = new BitmapSource(doc, xobjRef, resources);
  } catch {
    return null;
  }
  const width = bsrc.getWidth();
  const height = bsrc.getHeight();
  if (width <= 0 || height <= 0) return null;
  const imageMask = bsrc.getImageMask();
  const pix = bsrc.decodeRaster();
  if (!pix) return null;

  const stride = pix.getStride();
  const n = pix.getNumberOfComponents();
  const hasAlpha = pix.getAlpha();
  const colorComps = hasAlpha ? n - 1 : n;
  const cs = pix.getColorSpace();
  const isCmyk = cs?.n === 4;
  const buf = pix.pixelBytes().slice();

  let modified = false;
  // Note: userMatrix is already IMAGE_UNIT_MATRIX composed with state.ctm ([0..1]x[0..1] top-down -> user space)!
  for (let py = 0; py < height; py++) {
    const uy = (py + 0.5) / height;
    for (let px = 0; px < width; px++) {
      const ux = (px + 0.5) / width;
      const [wx, wy] = transformPoint(ux, uy, userMatrix);
      let hit = false;
      for (let r = 0; r < regions.length; r++) {
        const [rx0, ry0, rx1, ry1] = regions[r];
        if (wx >= rx0 && wx <= rx1 && wy >= ry0 && wy <= ry1) {
          hit = true;
          break;
        }
      }
      if (hit) {
        modified = true;
        const base = py * stride + px * n;
        if (imageMask) {
          buf[base] = 0; // transparent / unpainted stencil mask sample
        } else {
          const fillVal = isCmyk ? 0 : 255;
          for (let c = 0; c < colorComps; c++) buf[base + c] = fillVal;
          if (hasAlpha) buf[base + colorComps] = 255;
        }
      }
    }
  }

  if (!modified) return null;

  const newDict = doc.newDictionary({
    Type: doc.newName("XObject"),
    Subtype: doc.newName("Image"),
    Width: doc.newInteger(width),
    Height: doc.newInteger(height),
  });

  if (imageMask) {
    newDict.assign("ImageMask", doc.newBoolean(true));
    const rowBytes = Math.ceil(width / 8);
    const packed = new Uint8Array(rowBytes * height);
    // Default ImageMask Decode [0 1]: bit 0 paints, bit 1 leaves unpainted
    for (let py = 0; py < height; py++) {
      for (let px = 0; px < width; px++) {
        const painted = buf[py * stride + px * n] >= 128;
        if (!painted) {
          packed[py * rowBytes + (px >>> 3)] |= 0x80 >>> (px & 7);
        }
      }
    }
    newDict.assign("BitsPerComponent", doc.newInteger(1));
    return doc.addStream(packed, newDict);
  }

  const outColor = new Uint8Array(width * height * colorComps);
  const outAlpha = hasAlpha ? new Uint8Array(width * height) : null;
  let anyAlpha = false;
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const si = py * stride + px * n;
      const di = (py * width + px) * colorComps;
      for (let c = 0; c < colorComps; c++) outColor[di + c] = buf[si + c];
      if (hasAlpha) {
        const a = buf[si + colorComps];
        outAlpha[py * width + px] = a;
        if (a < 255) anyAlpha = true;
      }
    }
  }

  newDict.assign(
    "ColorSpace",
    doc.newName(colorComps === 1 ? "DeviceGray" : colorComps === 4 ? "DeviceCMYK" : "DeviceRGB"),
  );
  newDict.assign("BitsPerComponent", doc.newInteger(8));
  if (anyAlpha && outAlpha) {
    const smaskRef = doc.addStream(outAlpha, {
      Type: "XObject",
      Subtype: "Image",
      Width: width,
      Height: height,
      ColorSpace: "DeviceGray",
      BitsPerComponent: 8,
    });
    newDict.assign("SMask", smaskRef);
  }
  return doc.addStream(outColor, newDict);
}

/**
 * Build a replacement text operator string removing glyphs inside `regions` and compensating advances via `TJ`.
 *
 * @param {any} ev
 * @param {Array<[number, number, number, number]>} regions
 * @returns {string | null} `null` if zero glyphs hit `regions`.
 */
function buildRedactedTextOp(ev, regions) {
  let anyHit = false;
  const keptFlags = ev.items.map((item) => {
    if (item.kind !== "glyph") return true;
    const hit = regions.some((r) => rectOverlaps(item.userBBox, r));
    if (hit) anyHit = true;
    return !hit;
  });

  if (!anyHit) return null;

  const fs = ev.fontSize;
  const tc = ev.charSpace;
  const tw = ev.wordSpace;

  /** @type {Array<{ type: "bytes", bytes: number[] } | { type: "kern", val: number }>} */
  const segments = [];

  const pushKern = (k) => {
    if (Math.abs(k) < 1e-6) return;
    const last = segments[segments.length - 1];
    if (last && last.type === "kern") {
      last.val += k;
    } else {
      segments.push({ type: "kern", val: k });
    }
  };

  const pushBytes = (rawBytes) => {
    const last = segments[segments.length - 1];
    if (last && last.type === "bytes") {
      for (let i = 0; i < rawBytes.length; i++) last.bytes.push(rawBytes[i]);
    } else {
      segments.push({ type: "bytes", bytes: Array.from(rawBytes) });
    }
  };

  for (let i = 0; i < ev.items.length; i++) {
    const item = ev.items[i];
    if (item.kind === "kern") {
      pushKern(item.amount);
    } else if (keptFlags[i]) {
      pushBytes(item.rawBytes);
    } else {
      // Compensate advance of erased glyph in thousandths of text space so trailing text stays aligned
      const isSpace = item.rawBytes.length === 1 && item.rawBytes[0] === 0x20;
      const extraEm = Math.abs(fs) > 1e-9 ? (tc + (isSpace ? tw : 0)) / fs : 0;
      const kernCompensation = -1000 * (item.advanceEm + extraEm);
      pushKern(kernCompensation);
    }
  }

  let prefix = "";
  if (ev.op === "'") {
    prefix = "T*\n";
  } else if (ev.op === "\"") {
    prefix = `${formatReal(tw)} Tw ${formatReal(tc)} Tc T*\n`;
  }

  if (segments.length === 0) {
    return prefix;
  }

  const tjParts = [];
  for (const seg of segments) {
    if (seg.type === "kern") {
      if (Math.abs(seg.val) >= 1e-4) {
        tjParts.push(formatReal(seg.val));
      }
    } else if (seg.bytes.length > 0) {
      tjParts.push(toHexLiteral(Uint8Array.from(seg.bytes)));
    }
  }

  if (tjParts.length === 0) return prefix;
  return `${prefix}[${tjParts.join(" ")}] TJ`;
}

/**
 * Rewrite a content stream (page or Form XObject) excising/compensating redacted drawing instructions.
 *
 * @param {import("./file.mjs").PdfFile} doc
 * @param {PdfValue} ownerDict
 * @param {Uint8Array} streamBytes
 * @param {PdfValue} resources
 * @param {Array<[number, number, number, number]>} regions
 * @param {Affine} initialUserMatrix
 * @param {{ images: string, paths: string, glyphs: string }} opts
 * @param {{ counter: number }} naming
 * @returns {{ bytes: Uint8Array, changed: boolean }}
 */
function rewriteStreamForRedaction(doc, ownerDict, streamBytes, resources, regions, initialUserMatrix, opts, naming) {
  /** @type {Array<{ start: number, end: number, text: string }>} */
  const edits = [];
  let privateRes = null;

  const getPrivateXObjDict = () => {
    if (!privateRes) {
      privateRes = ensurePrivateXObjects(doc, ownerDict, resources);
    }
    return privateRes.xobjects;
  };

  const allocateXObjName = (base) => {
    const xobjs = getPrivateXObjDict();
    let candidate;
    do {
      naming.counter++;
      candidate = `${base}_R${naming.counter}`;
    } while (!xobjs.lookup(candidate).isAbsent());
    return candidate;
  };

  const observer = {
    onText(ev) {
      if (opts.glyphs !== "erase") return;
      const replacement = buildRedactedTextOp(ev, regions);
      if (replacement !== null) {
        edits.push({ start: ev.startOffset, end: ev.endOffset, text: replacement });
      }
    },

    onPath(ev) {
      if (opts.paths === "keep") return;
      let remove = false;
      if (opts.paths === "touching") {
        remove = regions.some((r) => rectOverlaps(ev.userBBox, r));
      } else if (opts.paths === "covered") {
        remove = regions.some((r) => rectContainsRect(r, ev.userBBox));
      }
      if (!remove) return;

      if (ev.hadClip) {
        edits.push({ start: ev.startOffset, end: ev.endOffset, text: "n" });
      } else {
        edits.push({ start: ev.pathStartOffset, end: ev.endOffset, text: "" });
      }
    },

    onXObject(ev) {
      if (ev.subtype === "Image") {
        if (opts.images === "keep") return;
        const overlaps = regions.some((r) => rectOverlaps(ev.userBBox, r));
        if (!overlaps) return;

        if (opts.images === "drop") {
          edits.push({ start: ev.startOffset, end: ev.endOffset, text: "" });
        } else if (opts.images === "erasePixels") {
          const newImgRef = redactImagePixels(doc, ev.xobjRef, ev.userMatrix, regions, resources);
          if (newImgRef) {
            const newName = allocateXObjName(ev.name);
            getPrivateXObjDict().assign(newName, newImgRef);
            edits.push({ start: ev.startOffset, end: ev.endOffset, text: `/${newName} Do` });
          }
        }
        return;
      }

      if (ev.subtype === "Form") {
        const overlaps = regions.some((r) => rectOverlaps(ev.userBBox, r));
        if (!overlaps) return false;

        const srcForm = ev.xobjRef.dereference();
        const formClone = doc.newDictionary(srcForm);
        const formRes = srcForm.lookup("Resources").holdsDictionary() ? srcForm.lookup("Resources") : resources;
        const subResult = rewriteStreamForRedaction(
          doc,
          formClone,
          srcForm.decodedBytes().asUint8Array(),
          formRes,
          regions,
          ev.userMatrix,
          opts,
          naming
        );
        if (subResult.changed) {
          const clonedFormRef = doc.addStream(subResult.bytes, formClone);
          const newFormName = allocateXObjName(ev.name);
          getPrivateXObjDict().assign(newFormName, clonedFormRef);
          edits.push({ start: ev.startOffset, end: ev.endOffset, text: `/${newFormName} Do` });
        }
        return false;
      }
      return undefined;
    },
  };

  const interpreter = new Interpreter(doc, null, { observer });
  interpreter.run(streamBytes, resources, initialUserMatrix);

  if (edits.length === 0) {
    return { bytes: streamBytes, changed: false };
  }

  edits.sort((a, b) => a.start - b.start);
  const writer = new ByteWriter(streamBytes.length + 128);
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start < cursor) continue;
    if (edit.start > cursor) {
      writer.writeBytes(streamBytes.subarray(cursor, edit.start));
    }
    if (edit.text.length > 0) {
      writer.writeBytes(encodeLatin1(edit.text));
    }
    cursor = edit.end;
  }
  if (cursor < streamBytes.length) {
    writer.writeBytes(streamBytes.subarray(cursor));
  }

  return { bytes: writer.toUint8Array(), changed: true };
}

/**
 * Prune entries in `ownerDict`'s `/Resources /XObject` that are no longer referenced by any `Do` operator.
 * @param {PdfValue} ownerDict
 * @param {Uint8Array} streamBytes
 */
function pruneOrphanXObjects(ownerDict, streamBytes) {
  const res = ownerDict.lookup("Resources");
  if (!res.holdsDictionary()) return;
  const xobjs = res.lookup("XObject");
  if (!xobjs.holdsDictionary()) return;

  const used = new Set();
  const collectUsed = (bytes, subRes, visited) => {
    const text = latin1(bytes);
    const re = /\/([^\s/[\]()<>%{}+]+)\s+Do(?![a-zA-Z0-9])/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const name = m[1];
      used.add(name);
      if (subRes && subRes.holdsDictionary()) {
        const subX = subRes.lookup("XObject").lookup(name).dereference();
        if (subX.holdsDictionary() && subX.hasStream() && subX.lookup("Subtype").nameValue() === "Form" && !visited.has(subX)) {
          visited.add(subX);
          collectUsed(subX.decodedBytes().asUint8Array(), subX.lookup("Resources"), visited);
        }
      }
    }
  };

  collectUsed(streamBytes, res, new Set());

  const toRemove = [];
  xobjs.eachEntry((_val, key) => {
    if (!used.has(key)) toRemove.push(key);
  });
  for (const k of toRemove) {
    xobjs.removeEntry(k);
  }
}

/**
 * Permanently erase underlying glyphs, image pixels, and/or vector paths inside `regions` (PDF user space)
 * on `page`, optionally painting solid redaction cover boxes afterward.
 *
 * @param {import("./page.mjs").PageView} page
 * @param {Array<number[]>} regions
 * @param {{
 *   cover?: boolean,
 *   boxColor?: number[] | null,
 *   images?: "erasePixels" | "drop" | "keep",
 *   paths?: "keep" | "covered" | "touching",
 *   glyphs?: "erase" | "keep",
 * }} [options={}]
 */
export function redactPage(page, regions, options = {}) {
  const {
    cover = true,
    boxColor = null,
    images = "erasePixels",
    paths = "keep",
    glyphs = "erase",
  } = options;

  if (!Array.isArray(regions) || regions.length === 0) return;
  /** @type {Array<[number, number, number, number]>} */
  const normRegions = [];
  for (const r of regions) {
    if (!Array.isArray(r) || r.length < 4) continue;
    const nr = normalizeRect(r);
    if (nr[2] > nr[0] && nr[3] > nr[1]) normRegions.push(nr);
  }
  if (normRegions.length === 0) return;

  const doc = page.doc;
  const pageRef = page.getObject();
  const origBytes = page.contents().asUint8Array();
  const resources = pageRef.inherited("Resources");
  if (pageRef.lookup("Resources").isAbsent() && resources.holdsDictionary()) {
    pageRef.assign("Resources", doc.newDictionary(resources));
  }

  const naming = { counter: 0 };
  const result = rewriteStreamForRedaction(
    doc,
    pageRef,
    origBytes,
    pageRef.lookup("Resources"),
    normRegions,
    Affine.unit,
    { images, paths, glyphs },
    naming
  );

  const out = new ByteWriter(result.bytes.length + 128);
  if (result.bytes.length > 0) {
    out.writeAscii("q\n");
    out.writeBytes(result.bytes);
    out.writeAscii("\nQ\n");
  }

  if (cover !== false) {
    out.writeAscii("q\n");
    if (!boxColor || boxColor.length === 0) {
      out.writeAscii("0 g\n");
    } else if (boxColor.length === 1) {
      out.writeAscii(`${formatReal(boxColor[0])} g\n`);
    } else if (boxColor.length === 3) {
      out.writeAscii(`${formatReal(boxColor[0])} ${formatReal(boxColor[1])} ${formatReal(boxColor[2])} rg\n`);
    } else if (boxColor.length === 4) {
      out.writeAscii(
        `${formatReal(boxColor[0])} ${formatReal(boxColor[1])} ${formatReal(boxColor[2])} ${formatReal(boxColor[3])} k\n`
      );
    }
    for (const [x0, y0, x1, y1] of normRegions) {
      out.writeAscii(`${formatReal(x0)} ${formatReal(y0)} ${formatReal(x1 - x0)} ${formatReal(y1 - y0)} re f\n`);
    }
    out.writeAscii("Q\n");
  }

  const finalBytes = out.toUint8Array();
  const newContentRef = doc.addStream(finalBytes);
  pageRef.assign("Contents", newContentRef);

  pruneOrphanXObjects(pageRef, finalBytes);
}

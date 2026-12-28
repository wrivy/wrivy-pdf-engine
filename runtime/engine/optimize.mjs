// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Optimize / compress PDF.
// - Images: scaled down to the target DPI from the largest resolution (DPI) at which they are shown on a page; photos are
//   recompressed as JPEG (adjustable quality), line art and screenshots (few colours) stay lossless Flate after scaling
//   to avoid JPEG fringes; a new encoding is used only when it is at least 5% smaller.
// - Embedded fonts are subset (only the glyphs in use are kept; fonts that are already subsets and form default fonts stay complete).
// - Removes unreachable objects, deduplicates streams with identical content, removes page thumbnails (/Thumb, readers make their own).
// - Object streams + cross-reference streams (PDF 1.5).
// Text and vector content are not touched; images are only scaled down when the display resolution is above target DPI x 1.5.
import { Interpreter } from "./pdf/interpret.mjs";
import { CanvasSink } from "./pdf/canvas-sink.mjs";
import { BitmapSource } from "./pdf/bitmap.mjs";
import { ColorModel } from "./pdf/colorspace.mjs";
import { filterList, deflate } from "./pdf/filters.mjs";
import { runAllAppearances } from "./pdf/embed.mjs";
import { encodeJPEG, downsample } from "./jpeg-encode.mjs";

const IDENTITY = [1, 0, 0, 1, 0, 0];
const SKIP_FILTERS = new Set(["JPXDecode", "JBIG2Decode", "CCITTFaxDecode"]);

export const OPTIMIZE_DEFAULTS = {
  imageQuality: 75,
  targetDpi: 150,
  downsampleFactor: 1.5, // Scale down only when the display DPI exceeds targetDpi times this factor
  recompressImages: true,
  subsetFonts: true,
  removeUnused: true,
  objectStreams: true,
  removeThumbnails: true,
  minImageBytes: 8 * 1024,
  maxImagePixels: 40_000_000,
};

const keyOf = (obj) => (obj?.isReference?.() ? obj.objectNumber() : obj?._num || 0);

/** For each image XObject (object number): the largest DPI at which it is shown on a page, and its page */
export function imagePlacements(d) {
  const placed = new Map(); // num -> { dpi, pages:Set }
  let page = 0;
  const take = (image, ctm, asMask = false) => {
    if (image?.kind !== "pdf") return;
    const num = keyOf(image.obj);
    if (!num) return;
    const wPt = Math.hypot(ctm[0], ctm[1]),
      hPt = Math.hypot(ctm[2], ctm[3]);
    if (wPt < 0.01 || hPt < 0.01) return;
    const dpi = Math.max((image.width * 72) / wPt, (image.height * 72) / hPt);
    let e = placed.get(num);
    if (!e) placed.set(num, (e = { dpi: 0, pages: new Set() }));
    e.dpi = Math.max(e.dpi, dpi);
    if (asMask) e.mask = true;
    e.pages.add(page + 1);
  };
  const dev = new CanvasSink({
    paintBitmap: ({ image: img, transform: ctm }) => take(img, ctm),
    paintStencil: ({ image: img, transform: ctm }) => take(img, ctm, true),
    limitToStencil: ({ image: img, transform: ctm }) => take(img, ctm, true),
  });
  const interp = new Interpreter(d, dev, { showAll: true });
  const n = d.pageCount();
  for (page = 0; page < n; page++) {
    const p = d.page(page);
    try {
      interp.run(p.contents(), p.getObject().inherited("Resources"), IDENTITY);
    } catch {
      // Pages that cannot be read: their images stay as they are
    }
    try {
      runAllAppearances(d, p, interp);
    } catch {}
  }
  return placed;
}

/** Few colours (line art, screenshots, charts) -> lossless compression works better */
function looksGraphic(samples, n, count) {
  const step = Math.max(1, Math.floor(count / 65536));
  const seen = new Set();
  for (let i = 0; i < count; i += step) {
    const o = i * n;
    const key = n === 1 ? samples[o] : (samples[o] << 16) | (samples[o + 1] << 8) | samples[o + 2];
    seen.add(key);
    if (seen.size > 512) return false;
  }
  return true;
}

function deviceName(cs) {
  if (cs === ColorModel.gray || cs?.type === "Gray") return "DeviceGray";
  if (cs === ColorModel.rgb || cs?.type === "RGB") return "DeviceRGB";
  return null;
}

/**
 * Processes one image. Returns a report entry (changed=true means the stream was rewritten).
 */
function optimizeImage(d, num, placement, o) {
  const ref = d._ref(num);
  const dict = ref.dereference();
  const rep = { object: num, pages: [...placement.pages].slice(0, 20), dpi: Math.round(placement.dpi) };
  const enc = d._encodedStream(num);
  const before = enc?.bytes?.length ?? 0;
  rep.bytes_before = before;
  const skip = (why) => ({ ...rep, changed: false, skipped: why });
  if (!enc) return skip("not a stream");
  if (dict.lookup("ImageMask").boolValue()) return skip("stencil mask");
  // Images with a soft mask, or that are masks themselves, are left alone (downsampling misaligns the mask and image edges and fades thin lines)
  if (placement.mask) return skip("used as a mask");
  if (!dict.lookup("SMask").isAbsent()) return skip("has a soft mask");
  const filters = filterList(dict).names;
  if (filters.some((f) => SKIP_FILTERS.has(f))) return skip(`${filters.find((f) => SKIP_FILTERS.has(f))} image`);
  if (dict.lookup("Mask").holdsList()) return skip("colour-key mask");
  if (!dict.lookup("Decode").isAbsent()) return skip("decode array");
  if (dict.lookup("Alternates").holdsList()) return skip("alternates");
  const w = dict.lookup("Width").numberValue() | 0,
    h = dict.lookup("Height").numberValue() | 0;
  rep.width = w;
  rep.height = h;
  if (w < 32 || h < 32) return skip("small");
  if (w * h > o.maxImagePixels) return skip("too large to decode");
  if (before < o.minImageBytes) return skip("already small");
  const isDCT = filters.includes("DCTDecode");
  let scale = placement.dpi > o.targetDpi * o.downsampleFactor ? o.targetDpi / placement.dpi : 1;
  if (scale === 1 && isDCT) return skip("JPEG at or below target resolution");
  let img;
  try {
    img = new BitmapSource(d, ref, null);
  } catch {
    return skip("cannot read image");
  }
  img.mask = null; // Only the colour itself (SMask is kept as is)
  let pix = null,
    keepCS = null;
  try {
    pix = img._samples();
    if (pix) {
      // JS decoding: samples are in the original colour space (ICCBased and others keep the original object); indexed colour is
      // converted to the base colour space
      const csObj = dict.lookup("ColorSpace");
      const cs = img.colorspace;
      if (cs?.type === "Indexed") keepCS = deviceName(pix.colorspace);
      else keepCS = csObj.isAbsent() ? deviceName(pix.colorspace) : csObj;
    } else {
      pix = img.decodeRaster(); // Encoded images: the renderer decodes them to DeviceGray / DeviceRGB
      keepCS = deviceName(pix.colorspace);
    }
  } catch {
    return skip("cannot decode image");
  }
  if (!pix || !keepCS) return skip("unsupported colour space");
  const n = pix.colorspace?.n ?? 0;
  if (!(n === 1 || n === 3)) return skip("CMYK / special colour space");
  // Drop the alpha channel (there should be none without a mask)
  let samples = pix.samples;
  if (pix.alpha) {
    const pn = pix.n,
      count = pix.w * pix.h,
      out = new Uint8Array(count * n);
    for (let i = 0; i < count; i++) for (let c = 0; c < n; c++) out[i * n + c] = samples[i * pn + c];
    samples = out;
  }
  let W = pix.w,
    H = pix.h;
  const graphic = looksGraphic(samples, n, W * H);
  // Line art and screenshots: area averaging fades thin lines, so scale down to 300 dpi at most (or the target DPI, whichever is larger)
  if (graphic) scale = Math.min(1, Math.max(o.targetDpi, 300) / placement.dpi);
  if (scale === 1 && graphic) return skip("line art kept lossless");
  if (scale < 1) {
    const nw = Math.max(1, Math.round(W * scale)),
      nh = Math.max(1, Math.round(H * scale));
    samples = downsample(samples, W, H, n, nw, nh);
    W = nw;
    H = nh;
  }
  let bytes, filter;
  if (graphic || !o.recompressImages) {
    if (scale === 1) return skip(graphic ? "line art kept lossless" : "recompression off");
    bytes = deflate(samples instanceof Uint8Array ? samples : new Uint8Array(samples.buffer, samples.byteOffset, samples.length));
    filter = "FlateDecode";
  } else {
    bytes = encodeJPEG(samples, W, H, n, { quality: o.imageQuality });
    filter = "DCTDecode";
  }
  if (bytes.length >= before * 0.95) return skip("no gain");
  // Rewrite: size, 8 bits, colour space, filters; SMask / Intent / OC / Interpolate and the like are kept
  dict.assign("Width", W);
  dict.assign("Height", H);
  dict.assign("BitsPerComponent", 8);
  if (typeof keepCS === "string") dict.assign("ColorSpace", d.newName(keepCS));
  else dict.assign("ColorSpace", keepCS);
  dict.removeEntry("DecodeParms");
  dict.removeEntry("Decode");
  dict.assign("Filter", d.newName(filter));
  d._writeStream(num, bytes, true);
  return { ...rep, changed: true, new_width: W, new_height: H, encoding: filter === "DCTDecode" ? "jpeg" : "flate", bytes_after: bytes.length };
}

/**
 * Optimizes the document in place (does not save). Returns the report; the caller then writes it with save(d, { cleanup: "compact", mergeStreams: true, packObjects: true }).
 */
export function optimizeDocument(d, options = {}) {
  const o = { ...OPTIMIZE_DEFAULTS, ...options };
  o.imageQuality = Math.max(10, Math.min(95, Math.round(o.imageQuality)));
  o.targetDpi = Math.max(36, Math.min(1200, o.targetDpi));
  const report = { images: { total: 0, changed: 0, downsampled: 0, bytes_before: 0, bytes_after: 0, skipped: {}, items: [] }, thumbnails_removed: 0 };
  if (o.recompressImages || o.targetDpi) {
    const placed = imagePlacements(d);
    for (const [num, placement] of placed) {
      let r;
      try {
        r = optimizeImage(d, num, placement, o);
      } catch (e) {
        r = { object: num, changed: false, skipped: `error: ${e?.message || e}` };
      }
      report.images.total++;
      if (r.changed) {
        report.images.changed++;
        if (r.new_width < r.width) report.images.downsampled++;
        report.images.bytes_before += r.bytes_before;
        report.images.bytes_after += r.bytes_after;
      } else report.images.skipped[r.skipped] = (report.images.skipped[r.skipped] || 0) + 1;
      if (report.images.items.length < 60 && (r.changed || r.bytes_before > 65536)) report.images.items.push(r);
    }
  }
  if (o.removeThumbnails) {
    const n = d.pageCount();
    for (let i = 0; i < n; i++) {
      const p = d.pageRef(i);
      if (!p.lookup("Thumb").isAbsent()) {
        p.removeEntry("Thumb");
        report.thumbnails_removed++;
      }
    }
  }
  return { report, options: o };
}

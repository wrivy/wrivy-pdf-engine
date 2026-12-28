// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Loads the engine kernel (runtime/engine/) once per runtime URL and holds the
// helpers every public class shares: error translation, deterministic seeds,
// byte conversion and synchronous font loading in Node.
import { PdfEngineError, errorFor, invalid } from "../errors.mjs";
import { translate } from "./messages.mjs";

export const isNode =
  typeof process !== "undefined" && !!process.versions?.node && typeof window === "undefined";
export const DEFAULT_RUNTIME = new URL("../../runtime/", import.meta.url);

const loaded = new Map();
/** @returns {Promise<Kernel>} */
export function loadKernel(runtimeUrl = DEFAULT_RUNTIME) {
  const key = String(runtimeUrl);
  if (!loaded.has(key))
    loaded.set(
      key,
      (async () => {
        const at = (p) => new URL(p, runtimeUrl).href;
        const [E, G, C, pdf, R, W, F, S, O, PA, FA, CF] = await Promise.all([
          import(at("engine/core.mjs")),
          import(at("engine/glyph-fonts.mjs")),
          import(at("engine/complex-layout.mjs")),
          import(at("engine/pdf/index.mjs")),
          import(at("engine/raster.mjs")),
          import(at("engine/wasm-memory.mjs")),
          import(at("engine/font-base.mjs")),
          import(at("engine/sha256.mjs")),
          import(at("engine/optimize.mjs")),
          import(at("engine/pdfa.mjs")),
          import(at("engine/form-appearance.mjs")),
          import(at("engine/cached-fetch.mjs")),
        ]);
        // allocation failures surface as OUT_OF_MEMORY instead of a trap
        const allocationHook = W.hookMalloc();
        const font = await readAsset(new URL("NotoSansSC.ttf", runtimeUrl), CF.cachedFetch);
        E.setFallback(font);
        if (typeof crypto.randomUUID !== "function") crypto.randomUUID = S.randomUUID;
        return { E, G, C, pdf, R, W, F, O, PA, FA, fallbackFont: font, allocationHook, runtimeUrl: new URL(runtimeUrl) };
      })().catch((e) => {
        loaded.delete(key);
        throw new PdfEngineError("UNSUPPORTED", `The engine runtime could not be loaded from ${key}.`, {
          detail: kernelDetail(e?.message),
        });
      }),
    );
  return loaded.get(key);
}

async function readAsset(url, cachedFetch) {
  if (isNode && url.protocol === "file:") {
    const fs = await import("node:fs/promises");
    return new Uint8Array(await fs.readFile(url));
  }
  // browsers: Cache Storage with ETag revalidation, retries on 429 / 503
  const r = cachedFetch ? await cachedFetch(url.href) : await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return new Uint8Array(await r.arrayBuffer());
}

let nodeFs = null;
if (isNode) nodeFs = await import("node:fs");

/**
 * In Node, load the bundled shaping fonts `text` needs (and the bundled Noto
 * Sans glyph fallback) synchronously from disk. Returns the text that still
 * needs asynchronous preparation (`""` when nothing is missing).
 */
export function loadFontsSync(K, text, runs, { strict = false } = {}) {
  const pending = K.C.pendingShapingFonts(text, runs);
  if (pending.length && !strict && nodeFs) {
    for (const f of pending) {
      const url = K.F.fontUrl(f.file);
      if (url.protocol !== "file:") continue;
      try {
        K.C.registerShapeFont(f.name, new Uint8Array(nodeFs.readFileSync(url)));
      } catch {
        // optional faces (bold) may be absent
      }
    }
  }
  // Same rule as the asynchronous glyph loader (so in-process and worker
  // writes produce identical bytes): any character outside the always
  // available fonts loads the bundled Noto Sans fallback.
  if (!strict && nodeFs && K.E.missingGlyphs(text).length && !K.E.fallbackFontNames().includes("NotoSans-Regular")) {
    const url = K.F.fontUrl("NotoSans-Regular.ttf");
    if (url.protocol === "file:")
      try {
        K.E.addFallbackFont("NotoSans-Regular", new Uint8Array(nodeFs.readFileSync(url)));
      } catch {}
  }
  // Characters laid out by the shaper use the script fonts, not the glyph fallbacks.
  const missing = K.E.missingGlyphs([...text].filter((c) => !K.C.requiresShaping(c)).join(""));
  const still = K.C.pendingShapingFonts(text, runs).filter((f) => !f.optional);
  if (!still.length && !missing.length) return "";
  return still.length ? text : missing.join("");
}

// ---------------------------------------------------------------------------
// Errors

const isFatal = (e) =>
  (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.RuntimeError) ||
  /memory access out of bounds|unreachable|Aborted\(/i.test(e?.message || "");
const isMemory = (e, K) =>
  (K && e instanceof K.W.EngineMemoryError) ||
  /out of memory|malloc.*fail|cannot enlarge memory|allocation failed|invalid (typed )?array( buffer)? length/i.test(
    e?.message || "",
  );

/** Diagnostic detail for a kernel message: its public wording when the table has one, else the message itself. */
export function kernelDetail(message) {
  if (message == null) return undefined;
  const s = String(message);
  return translate(s)?.message ?? s;
}

/**
 * Converts anything the kernel threw into a PdfEngineError.
 * @param {unknown} e
 * @param {{ K?: any, page?: number, fallback?: string, parsing?: boolean }} [ctx]
 */
export function toEngineError(e, ctx = {}) {
  if (e instanceof PdfEngineError) return e;
  // `cause` keeps the underlying engine error (its message is diagnostic: untranslated, not stable)
  const cause = e instanceof Error ? e : new Error(String(e));
  if (isFatal(e)) return errorFor("ENGINE_CRASHED", "The engine crashed (WebAssembly trap); create a new engine or worker.", { cause });
  if (isMemory(e, ctx.K)) return errorFor("OUT_OF_MEMORY", "The engine ran out of memory; caches were released, a retry may work.", { cause });
  const raw = e?.message ?? String(e);
  const t = translate(raw);
  if (t) return errorFor(t.code, t.message, { page: ctx.page, needs: t.code === "FONTS_NOT_READY" ? (ctx.needs ?? "") : undefined, cause });
  if (ctx.parsing) return errorFor("INVALID_PDF", "The data is not a readable PDF file.", { detail: kernelDetail(raw), cause });
  if (e instanceof TypeError || e instanceof RangeError)
    return errorFor("INVALID_ARGUMENT", "Invalid argument.", { detail: kernelDetail(raw), page: ctx.page, cause });
  return errorFor(ctx.fallback ?? "UNSUPPORTED", "The engine could not complete the operation.", {
    detail: kernelDetail(raw),
    page: ctx.page,
    cause,
  });
}

// ---------------------------------------------------------------------------
// Deterministic ids. Identical to the editor's kernel worker (seedOf /
// withSeed), so a step recorded by the editor and replayed through the SDK
// writes the same bytes.

export function seedOf(bytes, method, args) {
  let h = 0x811c9dc5;
  const b = bytes || new Uint8Array();
  for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 16777619);
  let t = "";
  try {
    t = ["objects", "editObject", "objectSprites"].includes(method)
      ? "objunits" + JSON.stringify([args[0], args[1] ?? []])
      : method === "edit"
        ? "edit" + JSON.stringify([args[0]], (k, v) => (ArrayBuffer.isView(v) ? v.byteLength : v))
        : method + JSON.stringify(args, (k, v) => (ArrayBuffer.isView(v) ? v.byteLength : v));
  } catch {
    t = method;
  }
  for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619);
  return (h ^ b.length) >>> 0 || 1;
}

export function withSeed(seed, fn) {
  if (!seed) return fn();
  let s = seed;
  const next = () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
  const saved = crypto.randomUUID;
  crypto.randomUUID = () => {
    const b = new Uint8Array(16);
    for (let i = 0; i < 16; i += 4) {
      const v = next();
      b[i] = v & 255;
      b[i + 1] = (v >>> 8) & 255;
      b[i + 2] = (v >>> 16) & 255;
      b[i + 3] = (v >>> 24) & 255;
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const x = [...b].map((v) => v.toString(16).padStart(2, "0")).join("");
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
  };
  try {
    return fn();
  } finally {
    crypto.randomUUID = saved;
  }
}

// ---------------------------------------------------------------------------
// Small helpers

/** Copies any accepted byte input into a fresh Uint8Array. */
export function copyBytes(data, what = "data") {
  if (data instanceof Uint8Array) return data.slice();
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  throw invalid(`${what} must be a Uint8Array, an ArrayBuffer or a typed array.`);
}

export const runsText = (p) => (p?.runs ? p.runs.map((r) => r?.text ?? "").join("") : (p?.text ?? ""));

export function sameBytes(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  const n = a.length;
  let i = 0;
  if (a.byteOffset % 4 === 0 && b.byteOffset % 4 === 0) {
    const wa = new Uint32Array(a.buffer, a.byteOffset, n >> 2),
      wb = new Uint32Array(b.buffer, b.byteOffset, n >> 2);
    for (let k = 0; k < wa.length; k++) if (wa[k] !== wb[k]) return false;
    i = wa.length << 2;
  }
  for (; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Straight RGBA raster from the kernel's { samples, width, height, n }. */
export function toRgba({ samples, width, height, n }, alpha = false) {
  const count = width * height,
    out = new Uint8ClampedArray(count * 4);
  if (n === 4) out.set(samples.subarray(0, count * 4));
  else if (n === 1)
    for (let i = 0, j = 0; i < count; i++, j += 4) {
      out[j] = out[j + 1] = out[j + 2] = samples[i];
      out[j + 3] = 255;
    }
  else
    for (let i = 0, j = 0, k = 0; i < count; i++, j += 4, k += 3) {
      out[j] = samples[k];
      out[j + 1] = samples[k + 1];
      out[j + 2] = samples[k + 2];
      out[j + 3] = 255;
    }
  void alpha;
  return { pixels: out, width, height };
}

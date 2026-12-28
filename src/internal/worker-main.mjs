// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Worker body of the worker client (src/worker-client.mjs), loaded by
// src/worker.mjs. Runs the in-process API off the main thread, in a Web
// Worker or a Node worker thread.
//
// Requests:  { v: 1, id, target: "engine" | <object id>, method, args, onBytes? }
// Replies:   { id, result } | { id, early: { bytes } } | { id, error } | { notice } | { ready }
import { PdfEngine, PdfDocument, ParagraphDraft, ObjectDraft, FlowDraft, Revision, PdfEngineError } from "../index.mjs";
import { INTERNAL } from "./shared.mjs";
import { toEngineError } from "./kernel.mjs";
import { prepareCall } from "./prepare.mjs";
import {
  PROTOCOL_VERSION,
  ENGINE_METHODS,
  DOCUMENT_METHODS,
  PARAGRAPH_DRAFT_METHODS,
  OBJECT_DRAFT_METHODS,
  FLOW_DRAFT_METHODS,
  REVISION_METHODS,
} from "./protocol.mjs";

let port;
if (typeof self !== "undefined" && typeof self.postMessage === "function" && typeof window === "undefined") {
  port = {
    post: (m, t) => self.postMessage(m, t),
    on: (fn) => (self.onmessage = (e) => fn(e.data)),
    close: () => self.close(),
  };
} else {
  const { parentPort } = await import("node:worker_threads");
  port = {
    post: (m, t) => parentPort.postMessage(m, t),
    on: (fn) => parentPort.on("message", fn),
    close: () => process.exit(1),
  };
}

const ALLOWED = {
  engine: new Set(ENGINE_METHODS),
  document: new Set(DOCUMENT_METHODS),
  paragraphDraft: new Set(PARAGRAPH_DRAFT_METHODS),
  objectDraft: new Set(OBJECT_DRAFT_METHODS),
  flowDraft: new Set(FLOW_DRAFT_METHODS),
  revision: new Set(REVISION_METHODS),
};
/** Methods whose results are fresh buffers that can be transferred. */
const FRESH = new Set([
  "save",
  "saveEncrypted",
  "saveDecrypted",
  "saveIncrementalOver",
  "extractPages",
  "splitDocument",
  "renderPage",
  "renderPageWithoutStamps",
  "renderPageRaster",
  "renderRegion",
  "extractImage",
  "saveAsPdfA",
]);

let engine = null;
let rasterEncoding = "rgba";
const objects = new Map();
let nextDoc = 1;

const kindOf = (o) =>
  o instanceof PdfDocument
    ? "document"
    : o instanceof ParagraphDraft
      ? "paragraphDraft"
      : o instanceof ObjectDraft
        ? "objectDraft"
        : o instanceof FlowDraft
          ? "flowDraft"
          : o instanceof Revision
            ? "revision"
            : null;

/** Replaces SDK objects by remote markers and rasters by BMPs when asked. */
function encode(value, depth = 0) {
  if (value === null || typeof value !== "object" || depth > 8) return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || (typeof Blob !== "undefined" && value instanceof Blob)) return value;
  const kind = kindOf(value);
  if (kind) {
    let id;
    if (kind === "document") {
      id = `d${nextDoc++}`;
      objects.set(id, value);
      return { $remote: kind, id };
    }
    id = value.handle;
    objects.set(id, value);
    if (kind === "paragraphDraft") return { $remote: kind, id, page: value.page, model: value.model };
    if (kind === "revision") return { $remote: kind, id, pages: encode(value.pages, depth + 1) };
    return { $remote: kind, id };
  }
  if (Array.isArray(value)) return value.map((v) => encode(v, depth + 1));
  // Map, Set, Date, … travel as they are (structured clone)
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return value;
  if (rasterEncoding === "bmp" && value.pixels instanceof Uint8ClampedArray && value.width > 0 && value.height > 0) {
    const { pixels, ...rest } = value;
    return { ...rest, bmp: bmp(pixels, value.width, value.height) };
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = encode(v, depth + 1);
  return out;
}
function transferables(value, out = [], depth = 0) {
  if (!value || typeof value !== "object" || depth > 6) return out;
  if (ArrayBuffer.isView(value)) {
    if (value.byteOffset === 0 && value.byteLength === value.buffer.byteLength && !out.includes(value.buffer)) out.push(value.buffer);
    return out;
  }
  if (Array.isArray(value)) for (const v of value) transferables(v, out, depth + 1);
  else for (const v of Object.values(value)) transferables(v, out, depth + 1);
  return out;
}

function bmp(pixels, width, height) {
  const offset = 124,
    buffer = new ArrayBuffer(offset + width * height * 4),
    v = new DataView(buffer);
  v.setUint16(0, 0x4d42, true);
  v.setUint32(2, buffer.byteLength, true);
  v.setUint32(10, offset, true);
  v.setUint32(14, 108, true);
  v.setInt32(18, width, true);
  v.setInt32(22, -height, true);
  v.setUint16(26, 1, true);
  v.setUint16(28, 32, true);
  v.setUint32(30, 3, true);
  v.setUint32(34, width * height * 4, true);
  v.setInt32(38, 2835, true);
  v.setInt32(42, 2835, true);
  v.setUint32(54, 0x00ff0000, true);
  v.setUint32(58, 0x0000ff00, true);
  v.setUint32(62, 0x000000ff, true);
  v.setUint32(66, 0xff000000, true);
  v.setUint32(70, 0x73524742, true);
  const dst = new Uint32Array(buffer, offset),
    src = new Uint32Array(pixels.buffer, pixels.byteOffset, width * height);
  for (let i = 0; i < src.length; i++) {
    const p = src[i];
    dst[i] = (p & 0xff00ff00) | ((p & 0xff) << 16) | ((p >>> 16) & 0xff);
  }
  return new Blob([buffer], { type: "image/bmp" });
}

const isFatal = (e) =>
  (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.RuntimeError) ||
  /memory access out of bounds|unreachable|Aborted\(/i.test(e?.message || "");

function errorPayload(e) {
  const err = e instanceof PdfEngineError ? e : toEngineError(e, engine ? { K: engine[INTERNAL].K } : {});
  return {
    name: err.name,
    code: err.code,
    message: err.message,
    ...(err.detail !== undefined ? { detail: err.detail } : {}),
    ...(err.page !== undefined ? { page: err.page } : {}),
    ...(err.needs !== undefined ? { needs: err.needs } : {}),
    ...(err.cause instanceof Error && err.cause.message ? { cause: err.cause.message } : {}),
  };
}

let queue = Promise.resolve();
port.on((m) => {
  queue = queue.then(() => handle(m));
});

async function handle(m) {
  const { id, target, method } = m ?? {};
  try {
    if (m?.v !== PROTOCOL_VERSION) throw new PdfEngineError("UNSUPPORTED", "Worker protocol version mismatch.");
    let result;
    if (method === "__init") {
      const { rasterEncoding: re, ...options } = m.args?.[0] ?? {};
      rasterEncoding = re === "bmp" ? "bmp" : "rgba";
      engine = await PdfEngine.create({
        ...options,
        fontFetch: options.fontFetch === false ? false : undefined,
        onFontNotice: (notice) => port.post({ notice }),
      });
      result = true;
    } else if (method === "__simulateCrash") {
      throw new WebAssembly.RuntimeError("memory access out of bounds");
    } else if (method === "__load") {
      // reader worker: open a copy of a document under the main worker's id
      const [docId, bytes, password] = m.args;
      objects.get(docId)?.close();
      objects.set(docId, engine.open(bytes, { password }));
      result = true;
    } else {
      if (!engine) throw new PdfEngineError("UNSUPPORTED", "The worker engine is not initialised.");
      const args = Array.isArray(m.args) ? m.args : [];
      let obj, kind;
      if (target === "engine") {
        obj = engine;
        kind = "engine";
      } else {
        obj = objects.get(target);
        kind = obj && kindOf(obj);
        if (!obj) throw new PdfEngineError("DRAFT_CLOSED", "The document, draft or revision is no longer open in the worker.");
      }
      if (!ALLOWED[kind]?.has(method)) throw new PdfEngineError("INVALID_ARGUMENT", `Unknown method ${method}.`);
      if (m.onBytes != null) {
        const opts = args[m.onBytes] && typeof args[m.onBytes] === "object" ? args[m.onBytes] : (args[m.onBytes] = {});
        opts.onBytes = (bytes) => port.post({ id, early: { bytes: bytes.slice() } });
      }
      await prepareCall(engine, engine[INTERNAL].K, method, args);
      result = obj[method](...args);
      if (result instanceof Promise) result = await result;
      if (method === "getBytes") result = result.slice();
      if (method === "close" && kind === "document") objects.delete(target);
      if ((method === "close" || method === "release") && kind !== "document" && kind !== "engine") objects.delete(target);
    }
    const encoded = encode(result);
    port.post({ id, result: encoded }, FRESH.has(method) || method === "getBytes" ? transferables(encoded) : []);
  } catch (e) {
    const fatal = isFatal(e);
    port.post({ id, error: errorPayload(fatal ? new PdfEngineError("ENGINE_CRASHED", "The engine crashed (WebAssembly trap).") : e), fatal });
    if (fatal) port.close();
    else if (e?.code === "OUT_OF_MEMORY" || toEngineError(e).code === "OUT_OF_MEMORY")
      try {
        engine?.[INTERNAL].relieveMemory();
      } catch {}
  }
}

port.post({ ready: true });

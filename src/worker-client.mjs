// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Worker client: the in-process API with every call returning a promise,
// executed in a module Worker (browsers, Deno, Bun) or a Node worker thread.
//
//   import { PdfEngineWorker } from "wrivy-pdf-engine/worker-client";
//   const engine = await PdfEngineWorker.create();
//   const doc = await engine.open(bytes);
//   const page = await doc.analyzePage(0);
import { PdfEngineError, errorFor, invalid } from "./errors.mjs";
import {
  PROTOCOL_VERSION,
  ENGINE_METHODS,
  DOCUMENT_METHODS,
  PARAGRAPH_DRAFT_METHODS,
  OBJECT_DRAFT_METHODS,
  FLOW_DRAFT_METHODS,
  REVISION_METHODS,
  READ_METHODS,
  READER_LANE,
  BROADCAST,
} from "./internal/protocol.mjs";

const isNode = typeof process !== "undefined" && !!process.versions?.node && typeof window === "undefined";
const DEFAULT_WORKER = new URL("./worker.mjs", import.meta.url);

/** Index of the options argument that may carry WriteOptions.onBytes. */
function onBytesIndex(args) {
  for (let i = args.length - 1; i >= 0; i--) {
    const a = args[i];
    if (a && typeof a === "object" && !Array.isArray(a) && !ArrayBuffer.isView(a) && typeof a.onBytes === "function") return i;
  }
  return -1;
}
/** Copies plain arguments, dropping functions and turning proxies into handle references. */
function plain(args) {
  const ref = (v) => (v instanceof Remote ? { handle: v._id } : v);
  return args.map((a) => {
    if (a instanceof Remote) return ref(a);
    if (!a || typeof a !== "object" || Array.isArray(a) || ArrayBuffer.isView(a) || a instanceof ArrayBuffer) return a;
    const out = {};
    for (const [k, v] of Object.entries(a)) if (typeof v !== "function") out[k] = ref(v);
    return out;
  });
}

async function spawn(url) {
  if (typeof Worker !== "undefined") {
    const w = new Worker(url, { type: "module" });
    return {
      post: (m, t) => w.postMessage(m, t),
      onMessage: (fn) => w.addEventListener("message", (e) => fn(e.data)),
      onError: (fn) => w.addEventListener("error", (e) => fn(e?.message || "worker error")),
      terminate: () => w.terminate(),
    };
  }
  if (!isNode) throw new PdfEngineError("UNSUPPORTED", "No Worker implementation is available in this environment.");
  const { Worker: NodeWorker } = await import("node:worker_threads");
  const w = new NodeWorker(url);
  // Keep the process alive only while calls are pending, so a script that
  // forgets terminate() still exits.
  let pending = 0,
    ready = false;
  const settle = () => {
    if (ready && pending <= 0) {
      pending = 0;
      w.unref?.();
    }
  };
  return {
    post: (m, t) => {
      if (pending++ === 0) w.ref?.();
      w.postMessage(m, t);
    },
    onMessage: (fn) =>
      w.on("message", (data) => {
        if (data?.ready) ready = true;
        else if (data && data.id !== undefined && !data.early) pending--;
        fn(data);
        settle();
      }),
    onError: (fn) => {
      w.on("error", (e) => fn(e?.message || String(e)));
      w.on("exit", (code) => code !== 0 && fn(`worker exited with code ${code}`));
    },
    terminate: () => w.terminate(),
  };
}

/** One worker and its request bookkeeping. */
class Lane {
  constructor(url) {
    this.url = url;
    this.seq = 0;
    this.pending = new Map();
    this.dead = null;
    this.onCrash = null;
    this.onNotice = null;
    this.ready = (async () => {
      this.w = await spawn(url);
      await new Promise((resolve, reject) => {
        this.w.onMessage((data) => {
          if (data?.ready) {
            this.started = true;
            return resolve();
          }
          if (data?.initError !== undefined) {
            const err = errorFor("UNSUPPORTED", "The engine worker could not be loaded.", { detail: String(data.initError) });
            reject(err);
            this.#fail(err);
            this.w.terminate();
            return;
          }
          if (data?.notice) return this.onNotice?.(data.notice);
          const p = this.pending.get(data?.id);
          if (!p) return;
          if (data.early) return p.early?.(data.early.bytes);
          this.pending.delete(data.id);
          if (data.error) {
            const { code, message, cause, ...rest } = data.error;
            const err = errorFor(code, message, cause !== undefined ? { ...rest, cause: new Error(cause) } : rest);
            if (data.fatal) this.#fail(err);
            p.reject(err);
          } else p.resolve(data.result);
        });
        this.w.onError((message) => {
          const err = errorFor("ENGINE_CRASHED", `The engine worker failed: ${message}`);
          reject(err);
          this.#fail(err);
        });
      });
    })();
  }
  #fail(err) {
    if (this.dead) return;
    this.dead = err;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    // a worker that never started is not restarted (it would fail the same way)
    if (this.started) this.onCrash?.(err);
  }
  async send(target, method, args, { transfer = [], early } = {}) {
    await this.ready;
    if (this.dead) throw this.dead;
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject, early: early?.fn });
      const msg = { v: PROTOCOL_VERSION, id, target, method, args };
      if (early) msg.onBytes = early.index;
      try {
        this.w.post(msg, transfer);
      } catch (e) {
        this.pending.delete(id);
        reject(errorFor("INVALID_ARGUMENT", "The arguments cannot be sent to the worker.", { detail: e?.message }));
      }
    });
  }
  terminate(reason) {
    this.w?.terminate();
    const err = reason ?? errorFor("WORKER_TERMINATED", "The worker was terminated.");
    this.dead = err;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}

export class PdfEngineWorker {
  #options;
  #main;
  #reader = null;
  #generation = 0;
  #fonts = [];
  #listeners = new Set();
  #terminated = false;
  #docs = new Map();

  /** @private use PdfEngineWorker.create() */
  constructor(options, token) {
    if (token !== CREATE) throw invalid("Use PdfEngineWorker.create() to create a worker engine.");
    this.#options = options;
  }

  /** Starts the worker(s) and loads the engine in them. */
  static async create(options = {}) {
    if (options === null || typeof options !== "object") throw invalid("options must be an object.");
    if (options.fontFetch !== undefined && options.fontFetch !== false) throw invalid("fontFetch: only false can cross the worker boundary.");
    if (options.rasterEncoding !== undefined && options.rasterEncoding !== "rgba" && options.rasterEncoding !== "bmp")
      throw invalid('rasterEncoding must be "rgba" or "bmp".');
    if (options.readerWorkers !== undefined && options.readerWorkers !== 0 && options.readerWorkers !== 1) throw invalid("readerWorkers must be 0 or 1.");
    const e = new PdfEngineWorker({ autoRestart: true, ...options }, CREATE);
    await e.#start();
    return e;
  }

  async #start() {
    const { workerUrl, readerWorkers, autoRestart, trace, onFontNotice, ...rest } = this.#options;
    void autoRestart;
    void trace;
    if (typeof onFontNotice === "function") this.#listeners.add(onFontNotice);
    const url = workerUrl ? new URL(workerUrl, globalThis.location?.href) : DEFAULT_WORKER;
    const init = { ...rest, runtimeUrl: rest.runtimeUrl ? String(new URL(rest.runtimeUrl, globalThis.location?.href)) : undefined };
    const generation = ++this.#generation;
    const main = new Lane(url);
    main.onNotice = (n) => this.#notice(n);
    main.onCrash = (err) => this.#crashed(err, generation);
    this.#main = main;
    await main.send("engine", "__init", [init]);
    if (readerWorkers === 1) {
      const reader = new Lane(url);
      reader.loaded = new Map();
      this.#reader = reader;
      await reader.send("engine", "__init", [init]);
    }
    for (const [method, args] of this.#fonts) {
      await main.send("engine", method, args);
      if (this.#reader) await this.#reader.send("engine", method, args);
    }
  }
  #notice(n) {
    for (const fn of this.#listeners)
      try {
        fn(n);
      } catch {}
  }
  #crashed(err, generation) {
    if (generation !== this.#generation || this.#terminated) return;
    this.#reader?.terminate(err);
    if (this.#options.autoRestart !== false) this.#restart();
  }
  #restarting = null;
  #restart() {
    const p = this.#start()
      .catch(() => {})
      .finally(() => {
        if (this.#restarting === p) this.#restarting = null;
      });
    this.#restarting = p;
    return p;
  }
  /** Waits for a restart in progress; a restart whose worker failed to load is tried again on the next call. */
  async #live() {
    if (this.#terminated) throw errorFor("WORKER_TERMINATED", "The worker was terminated.");
    if (this.#restarting) await this.#restarting;
    const main = this.#main;
    if (main?.dead && !main.started && this.#generation > 1 && this.#options.autoRestart !== false && !this.#terminated) {
      await (this.#restarting ?? this.#restart());
    }
    if (this.#terminated) throw errorFor("WORKER_TERMINATED", "The worker was terminated.");
  }

  // ---- transport (used by the proxies) -------------------------------------

  async _call(target, method, args, generation) {
    await this.#live();
    if (generation !== undefined && generation !== this.#generation)
      throw errorFor("ENGINE_CRASHED", "The worker restarted after a crash; this document, draft or revision was lost. Open the document again.");
    const idx = onBytesIndex(args);
    const early = idx >= 0 ? { index: idx, fn: args[idx].onBytes } : null;
    const sendArgs = plain(args);
    let lane = this.#main;
    if (this.#reader && READER_LANE.has(method) && this.#docs.has(target)) {
      lane = await this.#readerFor(target);
    }
    if (BROADCAST.has(method) && target === "engine") {
      if (method !== "clearCaches") this.#fonts.push([method, sendArgs]);
      if (this.#reader) await this.#reader.send("engine", method, sendArgs);
    }
    const raw = await lane.send(target, method, sendArgs, { early: early ?? undefined });
    if (method === "close" && this.#docs.has(target)) {
      this.#docs.delete(target);
      this.#reader?.loaded?.delete(target);
      return undefined;
    }
    if (!READ_METHODS.has(method)) {
      const doc = this.#docs.get(target);
      if (doc) doc.version++;
    }
    return this.#decode(raw, this.#generation);
  }
  async #readerFor(docId) {
    const info = this.#docs.get(docId);
    const reader = this.#reader;
    if (!info || !reader || reader.dead) return this.#main;
    if (reader.loaded.get(docId) !== info.version) {
      const bytes = await this.#main.send(docId, "getBytes", []);
      await reader.send("engine", "__load", [docId, bytes, info.password], { transfer: [bytes.buffer] });
      reader.loaded.set(docId, info.version);
    }
    return reader;
  }
  #decode(value, generation, depth = 0) {
    if (value === null || typeof value !== "object" || depth > 8) return value;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || (typeof Blob !== "undefined" && value instanceof Blob)) return value;
    if (Array.isArray(value)) return value.map((v) => this.#decode(v, generation, depth + 1));
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return value;
    if (value.$remote) {
      switch (value.$remote) {
        case "document":
          return this.#doc(value.id, generation);
        case "paragraphDraft":
          return new WorkerParagraphDraft(this, value.id, value.page, value.model, generation);
        case "objectDraft":
          return new WorkerObjectDraft(this, value.id, generation);
        case "flowDraft":
          return new WorkerFlowDraft(this, value.id, generation);
        case "revision":
          return new WorkerRevision(this, value.id, this.#decode(value.pages, generation, depth + 1), generation);
      }
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = this.#decode(v, generation, depth + 1);
    return out;
  }
  #doc(id, generation) {
    if (!this.#docs.has(id)) this.#docs.set(id, { version: 0, password: "" });
    return new WorkerDocument(this, id, generation);
  }

  // ---- engine methods --------------------------------------------------------

  async open(data, options = {}) {
    const bytes = toTransfer(data);
    await this.#live();
    const raw = await this.#main.send("engine", "open", [bytes, options ?? {}], { transfer: [bytes.buffer] });
    const doc = this.#decode(raw, this.#generation);
    this.#docs.get(doc.id).password = options?.password ?? "";
    return doc;
  }
  async repair(data, options = {}) {
    const bytes = toTransfer(data);
    await this.#live();
    const raw = await this.#main.send("engine", "repair", [bytes, options ?? {}], { transfer: [bytes.buffer] });
    const result = this.#decode(raw, this.#generation);
    this.#docs.get(result.document.id).password = options?.password ?? "";
    return result;
  }
  /** Subscribes to font notices; returns an unsubscribe function. */
  onFontNotice(listener) {
    if (typeof listener !== "function") throw invalid("listener must be a function.");
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  /** Stops the worker(s); pending calls reject with WORKER_TERMINATED. */
  terminate() {
    if (this.#terminated) return;
    this.#terminated = true;
    this.#main?.terminate();
    this.#reader?.terminate();
  }
  /** Test builds only: simulate a WebAssembly trap in the main worker. */
  __simulateCrash() {
    return this.#main.send("engine", "__simulateCrash", []);
  }
}
const CREATE = Symbol("create");

function toTransfer(data) {
  if (data instanceof Uint8Array) return data.slice();
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  throw invalid("data must be a Uint8Array, an ArrayBuffer or a typed array.");
}

for (const m of ENGINE_METHODS)
  if (!["open", "repair"].includes(m))
    PdfEngineWorker.prototype[m] = function (...args) {
      return this._call("engine", m, args);
    };

class Remote {
  #engine;
  #generation;
  constructor(engine, id, generation) {
    this.#engine = engine;
    this.#generation = generation;
    Object.defineProperty(this, "_id", { value: id });
  }
  _call(method, args) {
    return this.#engine._call(this._id, method, args, this.#generation);
  }
}
function install(cls, methods) {
  for (const m of methods)
    cls.prototype[m] = function (...args) {
      return this._call(m, args);
    };
}

export class WorkerDocument extends Remote {
  get id() {
    return this._id;
  }
  get bytes() {
    return this._call("getBytes", []);
  }
  get pageCount() {
    return this._call("getPageCount", []);
  }
}
install(WorkerDocument, DOCUMENT_METHODS);

export class WorkerParagraphDraft extends Remote {
  #page;
  #model;
  constructor(engine, id, page, model, generation) {
    super(engine, id, generation);
    this.#page = page;
    this.#model = model;
  }
  get handle() {
    return this._id;
  }
  get page() {
    return Promise.resolve(this.#page);
  }
  get model() {
    return Promise.resolve(this.#model);
  }
}
install(WorkerParagraphDraft, PARAGRAPH_DRAFT_METHODS);

export class WorkerObjectDraft extends Remote {
  get handle() {
    return this._id;
  }
}
install(WorkerObjectDraft, OBJECT_DRAFT_METHODS);

export class WorkerFlowDraft extends Remote {
  get handle() {
    return this._id;
  }
}
install(WorkerFlowDraft, FLOW_DRAFT_METHODS);

export class WorkerRevision extends Remote {
  #pages;
  constructor(engine, id, pages, generation) {
    super(engine, id, generation);
    this.#pages = pages;
  }
  get handle() {
    return this._id;
  }
  get pages() {
    return Promise.resolve(this.#pages);
  }
}
install(WorkerRevision, REVISION_METHODS);

export { PdfEngineError } from "./errors.mjs";

// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Content-addressed cache of opened documents (internal).
//
// An interactive host (an editor) keeps the file as bytes and calls the engine
// on whichever version it currently shows, opening a document for each call.
// Opening identical bytes again is served from an already parsed copy, with
// its page analyses and its working-save form, instead of being parsed,
// analysed and re-serialised again. Published revisions live in the same
// cache. Entries are either "kept" (content-cached, evicted first, at most
// KEEP) or revisions (pinned until released or evicted by the byte budget).
import { sameBytes } from "./kernel.mjs";

/** Total bytes of cached files (each entry also holds a fully opened document). */
export const BUDGET = 320 * 1048576;
/** Very large files are neither content-cached nor given a second (normalised) copy. */
export const SHARED_LIMIT = BUDGET / 4;
/** Content-cached (unpinned) entries kept at most. */
export const KEEP = 2;
/** Entries kept at most before the oldest are evicted. */
export const MAX_ENTRIES = 6;

export class ContentCache {
  /** @param {any} K kernel */
  constructor(K) {
    this.K = K;
    /** @type {Map<string, any>} handle → state */
    this.states = new Map();
    /** Output of the last working save (a working save of these bytes re-opened is byte-identical). */
    this.lastWorking = null;
  }
  #size(s) {
    return s.bytes.length + (s.normalized && s.normalized !== s.bytes ? s.normalized.length : 0);
  }
  /** The cached state of exactly these bytes (most recently used last), or null. */
  find(bytes, password = "") {
    if (!bytes?.length) return null;
    for (const [handle, s] of this.states)
      if (!s.retired && s.password === password && s.bytes.length === bytes.length && sameBytes(s.bytes, bytes)) {
        this.states.delete(handle);
        this.states.set(handle, s);
        return s;
      }
    return null;
  }
  /** The cached state of these bytes, opening and caching them when they fit. Throws what open() throws. */
  get(bytes, password = "") {
    const found = this.find(bytes, password);
    if (found || !bytes?.length || bytes.length > SHARED_LIMIT) return found;
    this.trim(bytes.length);
    const s = {
      handle: crypto.randomUUID(),
      doc: this.K.E.open(bytes, password),
      bytes,
      password,
      analyses: new Map(),
      refs: 0,
      retired: false,
      kept: true,
    };
    this.states.set(s.handle, s);
    this.#trimKept();
    return s;
  }
  /** Registers `doc` (an opened copy of `bytes`, ownership passes) as a pinned revision. */
  publish(doc, bytes, password = "") {
    const s = {
      handle: crypto.randomUUID(),
      doc,
      bytes,
      password,
      analyses: new Map(),
      refs: 0,
      retired: false,
      kept: false,
    };
    if (this.lastWorking && sameBytes(this.lastWorking, bytes)) {
      s.normalized = bytes;
      s.normalizedVersion = 0;
    }
    this.lastWorking = null;
    this.trim(bytes.length);
    // content cached for earlier states of the file is superseded
    for (const [handle, entry] of [...this.states]) if (entry.kept) this.retire(handle);
    this.states.set(s.handle, s);
    return s;
  }
  /** Keeps a released revision as a content-cached entry (when it fits), else retires it. */
  keep(handle) {
    const s = this.states.get(handle);
    if (s && !s.retired && s.bytes.length <= SHARED_LIMIT) {
      s.kept = true;
      this.#trimKept();
      return true;
    }
    this.retire(handle);
    return false;
  }
  trim(incoming = 0) {
    let total = incoming;
    for (const s of this.states.values()) total += this.#size(s);
    const order = [...this.states].sort(([, a], [, b]) => (b.kept ? 1 : 0) - (a.kept ? 1 : 0));
    for (const [handle, s] of order) {
      if (this.states.size < MAX_ENTRIES && total <= BUDGET) break;
      total -= this.#size(s);
      this.retire(handle);
    }
  }
  #trimKept() {
    const kept = [...this.states].filter(([, s]) => s.kept);
    for (const [handle] of kept.slice(0, Math.max(0, kept.length - KEEP))) this.retire(handle);
  }
  retire(handle) {
    const s = this.states.get(handle);
    if (!s) return;
    this.states.delete(handle);
    s.retired = true;
    if (!s.refs) s.doc.close();
  }
  /** Drops the content-cached (unpinned) entries. */
  dropKept() {
    for (const [handle, s] of [...this.states]) if (s.kept) this.retire(handle);
  }
  /** After an allocation failure: drops every entry no draft is using. */
  relieve() {
    for (const [handle, s] of [...this.states]) if (!s.refs) this.retire(handle);
  }
  /** Releases everything (engine disposal). */
  clear() {
    for (const [handle, s] of [...this.states]) {
      this.states.delete(handle);
      s.retired = true;
      try {
        s.doc.close();
      } catch {}
    }
  }
}

/** A page analysis of a cached state (LRU of 8 pages). */
export function analysisFor(K, state, page) {
  const cache = state.analyses;
  const analysis = cache.get(page) ?? K.E.analyze(state.doc, page);
  cache.delete(page);
  cache.set(page, analysis);
  if (cache.size > 8) cache.delete(cache.keys().next().value);
  return analysis;
}

/** Working-save form of a draft's document, shared with its revision while unmodified. */
export function normalizedFor(K, context) {
  if (context.normalized) return context.normalized;
  const owner = context.revision,
    version = context.doc._version || 0;
  if (owner?.normalized && owner.normalizedVersion === version) return (context.normalized = owner.normalized);
  context.doc._working = true;
  context.normalized = K.E.save(context.doc, {}, false);
  if (owner && !owner.retired && context.normalized.length <= SHARED_LIMIT) {
    owner.normalized = context.normalized;
    owner.normalizedVersion = context.doc._version || 0;
  }
  return context.normalized;
}

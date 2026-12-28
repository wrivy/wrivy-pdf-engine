// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

// Synchronous access to the engine's static resources (character maps and
// substitute fonts). Paths are relative to runtime/engine/; in Node they are
// read from disk, in a worker with a synchronous request (allowed in
// workers, and the files are small and local). Results are cached.
const cache = new Map();
const isNode = typeof process !== "undefined" && !!process.versions?.node;
let nodeFs = null;
let nodeUrl = null;
if (isNode) {
  nodeFs = await import("node:fs");
  nodeUrl = await import("node:url");
}
const base = new URL("../", import.meta.url);
/**
 * Candidate locations for static engine resources (relative to `runtime/engine/`).
 * Browser hosts that share a single `pdfjs/cmaps/` directory alongside the engine
 * check `../pdfjs/cmaps/` first, falling back to the bundled `cmaps/`.
 */
const locations = {
  "cmaps/": ["../pdfjs/cmaps/", "cmaps/"],
};
const overrides = new Map();

/** Provide resource bytes directly (e.g. data the worker already fetched). */
export function provideResource(path, bytes) {
  overrides.set(path, bytes);
  cache.delete(path);
}

/** Bytes of `path` (relative to runtime/engine/) or null when missing. */
export function loadResource(path) {
  if (overrides.has(path)) return overrides.get(path);
  if (cache.has(path)) return cache.get(path);
  let candidates = null;
  for (const [prefix, alts] of Object.entries(locations))
    if (path.startsWith(prefix)) {
      candidates = alts.map((alt) => new URL(alt + path.slice(prefix.length), base));
      break;
    }
  candidates ??= [new URL(path, base)];
  let bytes = null;
  for (const url of candidates) {
    bytes = read(url);
    if (bytes && plausibleResource(path, bytes)) break;
    bytes = null;
  }
  cache.set(path, bytes);
  return bytes;
}

const tag = (b, at = 0) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
/**
 * Whether `bytes` can be the requested file at all. Servers with a
 * single-page-app fallback (Vite's dev and preview servers) answer *any*
 * unknown path with index.html and status 200; such a page parsed as a
 * binary CMap mapped every character to U+FFFD, or, worse, asked for
 * gigantic tables and took the editing worker down.
 */
export function plausibleResource(path, b) {
  if (!b || b.length < 4) return false;
  const name = path.toLowerCase();
  // bcmap header: only the vertical flag and compression bits are used
  if (name.endsWith(".bcmap")) return b[0] < 8;
  // Foxit*.pfb files in standard_fonts may be PFB (80 01) or bare CFF (01 00 04 xx).
  if (name.endsWith(".pfb")) return (b[0] === 0x80 && b[1] === 1) || (b[0] === 1 && b[1] === 0 && b[2] >= 4);
  if (/\.(ttf|otf|ttc)$/.test(name))
    return ["\0\x01\0\0", "true", "OTTO", "ttcf", "typ1"].includes(tag(b));
  if (name.endsWith(".icc") || name.endsWith(".icm")) return b.length > 40 && tag(b, 36) === "acsp";
  return !isMarkup(b);
}
function isMarkup(b) {
  let i = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
  while (i < b.length && i < 64 && (b[i] === 32 || (b[i] >= 9 && b[i] <= 13))) i++;
  return b[i] === 0x3c; // "<"
}

function read(url) {
  try {
    if (isNode) {
      const file = nodeUrl.fileURLToPath(url);
      if (!nodeFs.existsSync(file)) return null;
      return new Uint8Array(nodeFs.readFileSync(file));
    }
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url.href, false);
    xhr.responseType = "arraybuffer";
    xhr.send();
    if (xhr.status !== 200 && xhr.status !== 0) return null;
    // An HTML page is never one of these resources (see `plausibleResource`).
    if (/text\/html/i.test(xhr.getResponseHeader("Content-Type") || "")) return null;
    return xhr.response ? new Uint8Array(xhr.response) : null;
  } catch {
    return null;
  }
}

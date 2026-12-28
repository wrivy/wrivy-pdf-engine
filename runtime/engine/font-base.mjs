// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Where the engine fetches the fonts it ships (runtime/fonts: the shaping fonts
// such as Noto Naskh Arabic, Noto Sans, glyph-fallback.json). They are static
// files served with the engine, fetched only when a text run needs them (an
// Arabic font only once Arabic text is laid out), never bundled into the
// JS and never fetched from a third-party CDN.
//
// Default: ../fonts/ next to the engine (same origin). A deployment that
// serves the fonts from another path or host of its own sets the base URL:
// the host starts the worker as boot.mjs?fonts=<url>, or calls setFontBase().
//
// Integrity: a file loaded from a configured base that runtime/fonts/SOURCES.json
// lists with a SHA-256 is checked against it. SOURCES.json itself is always read
// from our own origin (the default base, next to the engine), so a static host
// serving a different or corrupted file cannot vouch for itself. On a mismatch
// (or when the configured base fails) the engine warns and loads the file from
// its own origin instead.
import { cachedFetch } from "./cached-fetch.mjs";
import { sha256 } from "./sha256.mjs";
const isNode = typeof process !== "undefined" && !!process.versions?.node;

let base = null;
/** Sets the font base URL ("" / null = default). Must end with "/". */
export function setFontBase(url) {
  if (!url) {
    base = null;
    return;
  }
  const u = new URL(url, globalThis.location?.href);
  if (!/^(https?|file):$/.test(u.protocol))
    throw new Error(`font base URL must be http(s) or file: ${url}`);
  if (!u.pathname.endsWith("/")) u.pathname += "/";
  u.search = "";
  u.hash = "";
  base = u.href;
}
/** The base fonts are fetched from (absolute, ends with "/"). */
export function fontBase() {
  return base || ownBase();
}
/** URL of one font file (or the manifest) under the font base. */
export function fontUrl(file) {
  return new URL(file, fontBase());
}
/** The engine's own font directory (same origin as the engine): ../fonts/. */
function ownBase() {
  return new URL("../fonts/", import.meta.url).href;
}
async function readUrl(url) {
  if (isNode && url.protocol === "file:") {
    const fs = await import("node:fs/promises");
    return new Uint8Array(await fs.readFile(url));
  }
  // Cache Storage + ETag revalidation, retries on 429/503 (cached-fetch.mjs)
  const r = await cachedFetch(url.href);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}
/** Drops a cached copy (cached-fetch.mjs keeps downloads in Cache Storage "wrivy-assets-v1"):
 *  a file that failed its checksum must not be revalidated into use again. */
async function forgetCached(url) {
  if (typeof caches === "undefined") return;
  try {
    await (await caches.open("wrivy-assets-v1")).delete(url);
  } catch {}
}
let sources = null;
/** SHA-256 (hex) SOURCES.json on our own origin records for `file`, or null. */
async function expectedSha(file) {
  sources ??= readUrl(new URL("SOURCES.json", ownBase()))
    .then((b) => JSON.parse(new TextDecoder().decode(b)))
    .catch(() => {
      sources = null;
      return {};
    });
  const sum = (await sources)?.sha256?.[file];
  return typeof sum === "string" && /^[0-9a-f]{64}$/i.test(sum) ? sum.toLowerCase() : null;
}
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
let warn = (msg) => console.warn(msg);
/** Tests: capture the integrity warnings. */
export function onFontWarning(fn) {
  warn = fn || ((msg) => console.warn(msg));
}
/** Bytes of a file under the font base (fs for file: in node, else fetch). */
export async function readFontFile(file) {
  const url = fontUrl(file);
  const own = new URL(file, ownBase());
  if (url.href === own.href) return readUrl(url);
  let bytes = null,
    problem = null;
  const want = await expectedSha(file);
  try {
    bytes = await readUrl(url);
    if (want) {
      const got = hex(new Uint8Array(await sha256(bytes)));
      if (got !== want) problem = `SHA-256 ${got} does not match SOURCES.json ${want}`;
    }
  } catch (e) {
    problem = e?.message || String(e);
  }
  if (!problem) return bytes;
  if (bytes) await forgetCached(url.href);
  warn(`[fonts] ${url.href}: ${problem}; loading ${own.href} instead`);
  return readUrl(own);
}

// Worker started as boot.mjs?fonts=<url> (or this module imported with it).
try {
  const from =
    globalThis.__wrivyFontBase ||
    // only a worker reads its own script URL (boot.mjs?fonts=…), never a page URL
    (typeof WorkerGlobalScope !== "undefined" && self.location
      ? new URL(self.location.href).searchParams.get("fonts")
      : null);
  if (from) setFontBase(from);
} catch {
  base = null;
}

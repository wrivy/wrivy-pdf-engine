// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Glyphs for characters the bundled fonts lack (superscripts, math italics, rare symbols, Hangul, CJK Extension B ideographs, emoji, ...),
// found without asking the user to import a font:
//
//   1. the bundled Noto Sans (runtime/fonts) – Latin/Greek/Cyrillic in full,
//      super- and subscripts, IPA, combining marks;
//   2. a font from runtime/fonts/glyph-fallback.json, fetched on demand:
//      Noto Sans Math, Noto Sans Symbols / Symbols 2, Noto Music, Noto Emoji,
//      Noto Sans KR / JP / TC / HK, the Noto fonts of unshaped scripts and
//      Plangothic for CJK Extensions B–H. Fontsource slices are small (a few
//      dozen KB per slice), so a missing character costs one small download.
//
// Every file is pinned (package version / commit) and checked against its
// SHA-256 before use, whichever mirror served it; mirrors are tried in a
// staggered race (jsDelivr, npmmirror for mainland China, Fastly, unpkg).
// Downloads are kept in Cache Storage, so a character fetched once works
// offline afterwards. Fetched fonts are embedded (subset) like any other
// font when the PDF is saved; all are SIL OFL 1.1.
import * as E from "./core.mjs";
import { sha256 } from "./sha256.mjs";
import { readFontFile } from "./font-base.mjs";

const CACHE = "wrivy-glyph-fonts-v1";
const STAGGER_MS = 1500;
const FILE_TIMEOUT_MS = 12000;
const RETRY_AFTER_MS = 60000;

let fetcher = (url, init) => fetch(url, init);
let notify = () => {};
/** Tests: replace the network (`(url) => Promise<Response>`). */
export function setGlyphFontFetcher(fn) {
  fetcher = fn;
}
/** Progress messages for the user (for example the message shown while glyphs are fetched online). */
export function onGlyphFontNotice(fn) {
  notify = fn;
}

let local = null;
function loadLocal() {
  return (local ??= readFontFile("NotoSans-Regular.ttf")
    .then((data) => {
      E.addFallbackFont("NotoSans-Regular", data);
    })
    .catch((e) => {
      local = null;
      throw e;
    }));
}

/* ------------------------------------------------------------------ */
/* Manifest                                                            */
/* ------------------------------------------------------------------ */
let manifest = null;
function loadManifest() {
  return (manifest ??= readFontFile("glyph-fallback.json")
    .then((bytes) => parseManifest(JSON.parse(new TextDecoder().decode(bytes))))
    .catch((e) => {
      manifest = null;
      throw e;
    }));
}
/** Flattens the manifest into files with numeric ranges, in priority order. */
export function parseManifest(m) {
  const files = [];
  for (const font of m.fonts)
    for (const [path, sha256, ranges] of font.files) {
      const list = [];
      for (const part of ranges.split(",")) {
        const [a, b] = part.split("-").map((h) => parseInt(h, 16));
        if (Number.isFinite(a)) list.push(a, Number.isFinite(b) ? b : a);
      }
      const name = path
        .split("/")
        .pop()
        .replace(/\.(woff2|ttf|otf)$/, "")
        .replace(/-400-normal$/, "");
      files.push({
        key: `${font.pkg}@${font.ver}/${path}`,
        name: fontLabel(name),
        urls: (m.mirrors[font.src] || []).map((t) =>
          t.replace("{pkg}", font.pkg).replace("{ver}", font.ver).replace("{path}", path),
        ),
        sha256,
        woff2: path.endsWith(".woff2"),
        ranges: list,
      });
    }
  return files;
}
/** PDF-friendly font name: "noto-sans-kr-12" → "NotoSansKR-12". */
function fontLabel(name) {
  const parts = name.split("-");
  const tail = /^\d+$/.test(parts.at(-1)) ? "-" + parts.pop() : "";
  const word = (w) => (w.length <= 2 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1));
  return (parts.map(word).join("") + tail).slice(0, 31);
}
/** Files claiming `cp`, in priority order. */
export function filesFor(files, cp) {
  const out = [];
  for (const f of files) {
    const r = f.ranges;
    for (let i = 0; i < r.length; i += 2)
      if (cp >= r[i] && cp <= r[i + 1]) {
        out.push(f);
        break;
      }
  }
  return out;
}
export const fileFor = (files, cp) => filesFor(files, cp)[0] || null;

/* ------------------------------------------------------------------ */
/* Downloads                                                           */
/* ------------------------------------------------------------------ */
const b64 = (buf) => {
  let s = "";
  const u = new Uint8Array(buf);
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
async function digest(bytes) {
  return b64(await sha256(bytes));
}
async function cacheGet(key) {
  if (typeof caches === "undefined") return null;
  try {
    const c = await caches.open(CACHE);
    const r = await c.match("https://glyph-fonts.invalid/" + encodeURIComponent(key));
    return r ? new Uint8Array(await r.arrayBuffer()) : null;
  } catch {
    return null;
  }
}
async function cachePut(key, bytes) {
  if (typeof caches === "undefined") return;
  try {
    const c = await caches.open(CACHE);
    await c.put("https://glyph-fonts.invalid/" + encodeURIComponent(key), new Response(bytes));
  } catch {
    /* quota / private mode: only this session keeps the font */
  }
}
/** First verified response among the mirrors; the next mirror starts when
 * the previous one has not answered within STAGGER_MS (or failed). */
function download(file) {
  return new Promise((resolve, reject) => {
    const controllers = [];
    let next = 0,
      failed = 0,
      done = false,
      timer = 0;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(overall);
      controllers.forEach((c) => c.abort());
      fn(v);
    };
    const overall = setTimeout(() => finish(reject, new Error("Download timed out")), FILE_TIMEOUT_MS);
    const start = () => {
      if (done || next >= file.urls.length) return;
      const url = file.urls[next++],
        ctl = new AbortController();
      controllers.push(ctl);
      clearTimeout(timer);
      timer = setTimeout(start, STAGGER_MS);
      fetcher(url, { signal: ctl.signal, mode: "cors", credentials: "omit" })
        .then(async (r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const bytes = new Uint8Array(await r.arrayBuffer());
          if ((await digest(bytes)) !== file.sha256) throw new Error("Checksum mismatch");
          finish(resolve, bytes);
        })
        .catch(() => {
          if (done) return;
          if (++failed >= file.urls.length) finish(reject, new Error("No mirror is reachable"));
          else start();
        });
    };
    start();
  });
}
let woff2 = null;
async function sfntOf(file, bytes) {
  if (!file.woff2) return bytes;
  woff2 ??= import("./vendor/woff2-decompress.mjs").then((m) => m.default);
  return (await woff2)(bytes);
}
const loads = new Map();
const failures = new Map();
/** Loads one manifest file (see parseManifest) and adds it as a fallback. */
export function loadFile(file) {
  if (!loads.has(file.key))
    loads.set(
      file.key,
      (async () => {
        let bytes = await cacheGet(file.key);
        if (!bytes) {
          bytes = await download(file);
          void cachePut(file.key, bytes);
        }
        if (!E.addFallbackFont(file.name, await sfntOf(file, bytes)))
          throw new Error(`${file.name}: invalid font data`);
      })().catch((e) => {
        loads.delete(file.key);
        failures.set(file.key, Date.now());
        throw e;
      }),
    );
  return loads.get(file.key);
}

/**
 * Makes sure every character of `text` has a glyph in some fallback font,
 * loading bundled and online fonts as needed. Resolves with the characters
 * that are still missing (offline, or no font in the manifest has them);
 * never rejects – the edit itself then reports the missing glyph.
 */
export async function ensureGlyphs(text) {
  let missing = E.missingGlyphs(text);
  if (!missing.length) return missing;
  await loadLocal().catch(() => {});
  missing = E.missingGlyphs(text);
  if (!missing.length) return missing;
  let files;
  try {
    files = await loadManifest();
  } catch {
    return missing;
  }
  // Usually one round; another when the first font claiming a character
  // turns out not to draw it (a slice's unicode-range is only a promise).
  const tried = new Set();
  let slow = 0;
  try {
    for (let round = 0; round < 3 && missing.length; round++) {
      const wanted = new Map();
      for (const ch of missing)
        for (const f of filesFor(files, ch.codePointAt(0))) {
          if (tried.has(f.key)) continue;
          const failedAt = failures.get(f.key);
          if (failedAt && Date.now() - failedAt < RETRY_AFTER_MS) continue;
          wanted.set(f.key, f);
          break;
        }
      if (!wanted.size) break;
      if (!slow) {
        const chars = missing.slice(0, 6).join("");
        slow = setTimeout(() => notify(`Downloading glyphs for "${chars}"…`), 600);
      }
      for (const key of wanted.keys()) tried.add(key);
      await Promise.all([...wanted.values()].map((f) => loadFile(f).catch(() => {})));
      missing = E.missingGlyphs(text);
    }
  } finally {
    clearTimeout(slow);
  }
  return missing;
}

/** All strings inside a job's arguments (payload runs, stamp text …). */
export function textOf(value, out = [], depth = 0) {
  if (depth > 8 || out.length > 20000) return out;
  if (typeof value === "string") {
    if (value.length < 4_000_000) out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) textOf(v, out, depth + 1);
  } else if (value && typeof value === "object" && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)) {
    for (const k in value) textOf(value[k], out, depth + 1);
  }
  return out;
}

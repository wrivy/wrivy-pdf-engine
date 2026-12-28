#!/usr/bin/env node
// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
//
// Regenerates runtime/fonts/glyph-fallback.json: the fonts the engine may
// fetch on demand when a character has no glyph in the bundled fonts.
//
//   node scripts/build-glyph-fallback.mjs
//
// Every entry is a pinned npm package version (Fontsource slices of Google
// Noto fonts, OFL-1.1, and the Plangothic CJK extension font, OFL-1.1); file
// hashes are the SHA-256 digests published by the jsDelivr API, so a file
// from any mirror is verified before use. Coverage = the unicode-range of
// each slice (Fontsource unicode.json), or, for Plangothic, the 256-code
// point block a file is named after.
import { writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Typeface } from "../runtime/engine/pdf/index.mjs";
import decompress from "../runtime/engine/vendor/woff2-decompress.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outPath = path.join(root, "runtime/fonts/glyph-fallback.json");

const FONTSOURCE = [
  // symbols and notation first: they are what Latin/CJK text lacks most
  ["noto-sans-symbols", "5.3.0"],
  ["noto-sans-symbols-2", "5.3.0"],
  ["noto-music", "5.3.0"],
  ["noto-emoji", "5.3.2"],
  // scripts written without shaping (shaped scripts are bundled, see
  // runtime/fonts and runtime/engine/complex-layout.mjs)
  ["noto-sans-armenian", "5.3.0"],
  ["noto-sans-georgian", "5.3.0"],
  ["noto-sans-ethiopic", "5.3.0"],
  ["noto-sans-cherokee", "5.3.0"],
  ["noto-sans-yi", "5.3.0"],
  ["noto-sans-canadian-aboriginal", "5.3.0"],
  ["noto-sans-tifinagh", "5.3.0"],
  ["noto-sans-vai", "5.3.0"],
  ["noto-sans-bamum", "5.3.0"],
  ["noto-sans-lisu", "5.3.0"],
  ["noto-sans-ol-chiki", "5.3.0"],
  ["noto-sans-coptic", "5.3.0"],
  ["noto-sans-glagolitic", "5.3.0"],
  ["noto-sans-gothic", "5.3.0"],
  ["noto-sans-runic", "5.3.0"],
  ["noto-sans-ogham", "5.3.0"],
  ["noto-sans-deseret", "5.3.0"],
  ["noto-sans-osage", "5.3.0"],
  ["noto-sans-linear-b", "5.3.0"],
  ["noto-sans-phoenician", "5.3.0"],
  ["noto-sans-old-italic", "5.3.0"],
  // Hangul and the Han characters of other regions (their slices also carry
  // a few characters of other scripts, hence last)
  ["noto-sans-kr", "5.3.1"],
  ["noto-sans-jp", "5.3.1"],
  ["noto-sans-tc", "5.3.1"],
  ["noto-sans-hk", "5.3.1"],
];
// Subsets the bundled fonts already cover (Liberation, Noto Sans, Noto Sans SC).
const SKIP = new Set(["latin", "latin-ext", "cyrillic", "cyrillic-ext", "greek", "greek-ext", "vietnamese"]);

const api = async (pkg, ver) => {
  const r = await fetch(`https://data.jsdelivr.com/v1/packages/npm/${pkg}@${ver}?structure=flat`);
  if (!r.ok) throw new Error(`${pkg}@${ver}: ${r.status}`);
  return new Map((await r.json()).files.map((f) => [f.name.replace(/^\//, ""), f.hash]));
};
const hex = (a, b) => (a === b ? a.toString(16) : `${a.toString(16)}-${b.toString(16)}`);

/** Code points of `font` as compact hex ranges, optionally limited to `claimed`. */
function coverage(font, claimed) {
  const ranges = [];
  const add = (u) => {
    const last = ranges.at(-1);
    if (last && last[1] === u - 1) last[1] = u;
    else ranges.push([u, u]);
  };
  const spans = claimed
    ? claimed.split(",").map((p) => p.split("-").map((h) => parseInt(h, 16))).map(([a, b]) => [a, b ?? a])
    : [[0x20, 0x10ffff]];
  spans.sort((x, y) => x[0] - y[0]);
  for (const [a, b] of spans)
    for (let u = Math.max(a, 0x20); u <= b; u++) {
      if (u >= 0xd800 && u <= 0xdfff) continue;
      if (font.glyphForCodePoint(u) > 0 && !(ranges.at(-1)?.[1] >= u)) add(u);
    }
  return ranges.map(([a, b]) => hex(a, b)).join(",");
}

// Google's CJK slices are cut from each font's own character set; the
// unicode-range of other subsets ("symbols", "math") is shared by several
// fonts and must be intersected with the font's real coverage.
const EXACT = new Set(["noto-sans-kr", "noto-sans-jp", "noto-sans-tc", "noto-sans-hk"]);
const compact = (css) =>
  css
    .split(",")
    .map((s) => s.trim().replace(/^U\+/i, "").toLowerCase())
    .filter(Boolean)
    .join(",");

const fonts = [];
// Noto Sans Math is not sliced by Fontsource (only its Latin subset is):
// the full font from the Noto project, pinned to a commit.
const GH = [["notofonts/notofonts.github.io", "5c3913063bb189df4edc94b766584dfb4c04a187", "fonts/NotoSansMath/hinted/ttf/NotoSansMath-Regular.ttf"]];
for (const [repo, sha, file] of GH) {
  const bytes = new Uint8Array(await (await fetch(`https://cdn.jsdelivr.net/gh/${repo}@${sha}/${file}`)).arrayBuffer());
  const font = new Typeface("probe", bytes);
  const hash = createHash("sha256").update(bytes).digest("base64");
  fonts.push({ src: "gh", pkg: repo, ver: sha, files: [[file, hash, coverage(font)]] });
  console.log(repo, file, bytes.length);
}
for (const [id, ver] of FONTSOURCE) {
  const pkg = `@fontsource/${id}`;
  const hashes = await api(pkg, ver);
  const unicode = await (await fetch(`https://cdn.jsdelivr.net/npm/${pkg}@${ver}/unicode.json`)).json();
  const files = [];
  for (const [key, ranges] of Object.entries(unicode)) {
    const subset = key.replace(/^\[(\d+)\]$/, "$1");
    if (SKIP.has(subset)) continue;
    const file = `files/${id}-${subset}-400-normal.woff2`;
    if (!hashes.has(file)) {
      console.warn("missing", pkg, file);
      continue;
    }
    let covered = compact(ranges);
    if (!EXACT.has(id)) {
      const woff = new Uint8Array(await (await fetch(`https://cdn.jsdelivr.net/npm/${pkg}@${ver}/${file}`)).arrayBuffer());
      covered = coverage(new Typeface("probe", await decompress(woff)), covered);
      if (!covered) continue;
    }
    files.push([file, hashes.get(file), covered]);
  }
  fonts.push({ src: "npm", pkg, ver, files });
  console.log(pkg, files.length);
}
{
  const pkg = "@free-fonts/plangothic",
    ver = "1.0.0";
  const hashes = await api(pkg, ver);
  const files = [];
  for (const [file, hash] of hashes) {
    const m = /^fonts\/Plangothic(P1|P2)-400-([0-9a-f]{6})\.woff2$/.exec(file);
    if (!m) continue;
    const start = parseInt(m[2], 16);
    // CJK Unified Ideographs Extensions B–H (+ compatibility supplement):
    // everything else is covered by the fonts above.
    if (start < 0x20000) continue;
    files.push([file, hash, `${start.toString(16)}-${(start + 255).toString(16)}`]);
  }
  files.sort((a, b) => a[2].localeCompare(b[2]));
  fonts.push({ src: "npm", pkg, ver, files });
  console.log(pkg, files.length);
}
const manifest = {
  version: 1,
  note: "Generated by scripts/build-glyph-fallback.mjs. files: [path, sha256 (base64), unicode ranges (hex)]",
  mirrors: {
    npm: [
      "https://cdn.jsdelivr.net/npm/{pkg}@{ver}/{path}",
      "https://registry.npmmirror.com/{pkg}/{ver}/files/{path}",
      "https://fastly.jsdelivr.net/npm/{pkg}@{ver}/{path}",
      "https://unpkg.com/{pkg}@{ver}/{path}",
    ],
    gh: [
      "https://cdn.jsdelivr.net/gh/{pkg}@{ver}/{path}",
      "https://fastly.jsdelivr.net/gh/{pkg}@{ver}/{path}",
      "https://raw.githubusercontent.com/{pkg}/{ver}/{path}",
    ],
  },
  fonts,
};
await writeFile(outPath, JSON.stringify(manifest) + "\n");
console.log("written", JSON.stringify(manifest).length, "bytes");

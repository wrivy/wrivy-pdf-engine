// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import * as E from "../../runtime/engine/core.mjs";
import * as pdf from "../../runtime/engine/pdf/index.mjs";
import {
  ensureGlyphs,
  fileFor,
  loadFile,
  parseManifest,
  setGlyphFontFetcher,
  textOf,
} from "../../runtime/engine/glyph-fonts.mjs";

E.setFallback(fs.readFileSync("runtime/NotoSansSC.ttf"));
// Never touch the network from tests.
setGlyphFontFetcher(async () => new Response("offline", { status: 503 }));

const write = (text) => {
  const d = new pdf.PdfFile();
  d.insertPage(-1, d.addPage([0, 0, 600, 700], 0, {}, ""));
  E.writeParagraph(d, 0, {
    x: 50, y: 72, width: 400, height: 20, lineHeight: 18, baseline: 14, angle: 0, align: "left",
    runs: [{ text, style: { font: "Helvetica", size: 12, color: "#000000" } }],
  });
  return E.text(E.open(E.save(d))).text;
};

test("supplementary characters are encoded by code point", () => {
  const font = new pdf.Typeface("Noto Sans SC", fs.readFileSync("runtime/NotoSansSC.ttf"));
  assert.ok(font.glyphForCodePoint("\u{20087}") > 0, "Ext B character present in Noto Sans SC");
  assert.equal(font.glyphForCodePoint("\u{20087}"), font.glyphForCodePoint(0x20087));
  assert.ok(write("\u7532\u{20087}\u4E59").includes("\u{20087}"));
});

test("default-ignorable characters need no glyph", () => {
  assert.deepEqual(E.missingGlyphs("\u4E2D\uFE00\u6587\u200B\u5B57\u2060\uFEFF"), []);
  const out = write("a\u200Bb \u4E2D\uFE0F\u6587");
  assert.match(out, /a\u200B?b/);
  assert.match(out, /\u4E2D\uFE0F?\u6587/);
});

test("superscripts and other Latin extensions come from bundled Noto Sans", async () => {
  assert.deepEqual(E.missingGlyphs("x⁰ ⁴ ꞵ"), ["⁰", "ꞵ"]);
  assert.deepEqual(await ensureGlyphs("x⁰ ⁴ ꞵ"), []);
  assert.ok(E.fallbackFontNames().includes("NotoSans-Regular"));
  assert.ok(write("E = mc² · x⁰ ⁴").includes("x⁰ ⁴"));
});

test("offline: missing glyphs are reported, not thrown, and the edit explains why", async () => {
  assert.deepEqual(await ensureGlyphs("ꀀ"), ["ꀀ"]);
  assert.throws(() => write("ꀀ"), /No available glyph.*online/);
});

test("the manifest maps characters to pinned, hashed fonts", () => {
  const m = JSON.parse(fs.readFileSync("runtime/fonts/glyph-fallback.json", "utf8"));
  const files = parseManifest(m);
  const of = (ch) => fileFor(files, ch.codePointAt(0));
  assert.match(of("𝑥").key, /NotoSansMath-Regular\.ttf$/);
  assert.match(of("⯑").key, /noto-sans-symbols/);
  assert.match(of("\uD55C").key, /noto-sans-kr/);
  assert.match(of("😀").key, /noto-emoji/);
  assert.match(of("Ա").key, /noto-sans-armenian/);
  assert.match(of("ꀀ").key, /noto-sans-yi/);
  assert.match(of("\u{2A6D6}").key, /plangothic|noto-sans-(jp|tc|hk|kr)/);
  assert.match(of("\u{3134A}").key, /plangothic/);
  for (const f of files) {
    assert.equal(Buffer.from(f.sha256, "base64").length, 32, f.key);
    assert.ok(f.urls.length >= 3 && f.urls.every((u) => u.startsWith("https://")), f.key);
    assert.ok(f.ranges.length >= 2, f.key);
  }
  assert.equal(of("\uE000"), null, "private use: no font to fetch");
});

test("downloads fall through failing mirrors and reject tampered files", async () => {
  const bytes = fs.readFileSync("runtime/fonts/NotoSansThai-Regular.ttf");
  const sha256 = createHash("sha256").update(bytes).digest("base64");
  const hits = [];
  setGlyphFontFetcher(async (url) => {
    hits.push(url);
    if (url.includes("a.test")) return new Response("nope", { status: 404 });
    if (url.includes("b.test")) return new Response(new Uint8Array([1, 2, 3]));
    return new Response(bytes);
  });
  try {
    assert.deepEqual(E.missingGlyphs("ก"), ["ก"]);
    await loadFile({
      key: "test/thai",
      name: "TestThai",
      urls: ["https://a.test/f.ttf", "https://b.test/f.ttf", "https://c.test/f.ttf"],
      sha256,
      woff2: false,
      ranges: [0xe00, 0xe7f],
    });
    assert.deepEqual(hits.map((u) => new URL(u).host), ["a.test", "b.test", "c.test"]);
    assert.deepEqual(E.missingGlyphs("ก"), []);
    await assert.rejects(
      loadFile({ key: "test/bad", name: "Bad", urls: ["https://b.test/x"], sha256, woff2: false, ranges: [] }),
      /No mirror/,
    );
  } finally {
    setGlyphFontFetcher(async () => new Response("offline", { status: 503 }));
  }
});

test("job arguments are scanned for text, skipping binary data", () => {
  const strings = textOf([new Uint8Array(4), { runs: [{ text: "x⁰", style: { font: "F1" } }] }, 3]);
  assert.deepEqual(strings, ["x⁰", "F1"]);
});

test("existing supplementary characters survive analysis and editing", () => {
  const d = new pdf.PdfFile();
  d.insertPage(-1, d.addPage([0, 0, 600, 700], 0, {}, ""));
  E.writeParagraph(d, 0, {
    x: 50, y: 72, width: 400, height: 20, lineHeight: 18, baseline: 14, angle: 0, align: "left",
    runs: [{ text: "\u7532\u{20087}\u4E59\u4E19", style: { font: "Helvetica", size: 12, color: "#000000" } }],
  });
  const doc = E.open(E.save(d));
  const p = E.analyze(doc, 0).paragraphs.find((q) => q.text?.includes("\u7532") || q.runs?.some((r) => r.text.includes("\u7532")));
  const text = p.runs.map((r) => r.text).join("");
  assert.equal(text, "\u7532\u{20087}\u4E59\u4E19", "not cut to U+0087");
  const runs = structuredClone(p.runs);
  runs[runs.length - 1].text = runs[runs.length - 1].text.replace("\u4E19", "\u4E01");
  const out = E.open(E.edit(doc, { ...p, runs, page: 0, ids: [p.id], nativeLayout: true }).bytes);
  assert.match(E.text(out).text, /\u7532\u{20087}\u4E59\u4E01/u);
});

test("caches downloaded font via Cache.put", async () => {
  const origCaches = globalThis.caches;
  let putCalled = 0;
  try {
    const bytes = fs.readFileSync("runtime/fonts/NotoSansThai-Regular.ttf");
    const sha256 = createHash("sha256").update(bytes).digest("base64");
    globalThis.caches = {
      async open() {
        return {
          async match() { return undefined; },
          async put(_url, resp) {
            putCalled++;
            assert.ok(resp);
          },
        };
      },
    };
    setGlyphFontFetcher(async () => new Response(bytes));
    await loadFile({
      key: "test/cache-put",
      name: "TestCachePut",
      urls: ["https://c.test/f.ttf"],
      sha256,
      woff2: false,
      ranges: [0xe00, 0xe7f],
    });
    assert.ok(putCalled >= 1, "Expected Web Cache.put() to be called when caching font response");
  } finally {
    globalThis.caches = origCaches;
    setGlyphFontFetcher(async () => new Response("offline", { status: 503 }));
  }
});

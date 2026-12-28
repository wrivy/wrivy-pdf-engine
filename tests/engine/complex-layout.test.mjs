// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as pdf from "../../runtime/engine/pdf/index.mjs";
import * as E from "../../runtime/engine/core.mjs";
import {
  ensureComplexFonts,
  layoutShaped,
  drawingGlyphs,
} from "../../runtime/engine/complex-layout.mjs";
import { parentTree, markedIDs } from "../../runtime/engine/structure-tree.mjs";
E.setFallback(fs.readFileSync("runtime/NotoSansSC.ttf"));
const style = {
  font: "NotoSans",
  size: 20,
  color: "#234567",
  bold: false,
  italic: false,
};
function document() {
  const d = new pdf.PdfFile();
  d.insertPage(
    -1,
    d.addPage([0, 0, 400, 320], 0, {}, "0.94 g 0 0 400 320 re f"),
  );
  d._working = true;
  return d;
}
const norm = (s) => s.replace(/\s/g, "");
const pixels = (d) => Buffer.from(E.render(d, 0, 1));
function payload(text, extra = {}) {
  return {
    page: 0,
    ids: [],
    nativeLayout: true,
    complexLayout: true,
    x: 25,
    y: 25,
    width: 350,
    frameHeight: 270,
    angle: 0,
    baseline: 26,
    lineHeight: 36,
    align: "start",
    runs: [{ text, style }],
    ...extra,
  };
}
for (const text of [
  "office affine ffi",
  "مرحبا بالعالم 123 (English) لا لَا",
  "שלום עולם 123 (English)",
  "हिन्दी क्षि क़ि हिन्दी",
  "বাংলা কো কৌ",
  "தமிழ் கௌ",
  "ภาษาไทยกำลังทดสอบ",
  "ខ្មែរភាសា",
  "မင်္ဂလာပါ",
  "සිංහල භාෂාව",
])
  test(`OpenType shaping, logical Unicode and repeated editing: ${text}`, async () => {
    await ensureComplexFonts(text);
    let d = document();
    const p = payload(text),
      projection = E.project(d, p);
    assert.equal(projection.glyphs.map((g) => g.c).join(""), text);
    const r = E.edit(d, p);
    d.close();
    d = E.open(r.bytes);
    d._working = true;
    assert.equal(E.analyze(d, 0).model.paragraphs[0].text, text);
    assert.ok(norm(E.text(d).text).includes(norm(text)));
    const before = pixels(d),
      model = E.analyze(d, 0).model.paragraphs[0];
    const again = E.edit(d, {
      ...model,
      page: 0,
      ids: [model.id],
      nativeLayout: true,
    });
    d.close();
    d = E.open(again.bytes);
    assert.ok(
      pixels(d).equals(before),
      "an unchanged complex paragraph keeps native pixels",
    );
    assert.equal(E.analyze(d, 0).model.paragraphs[0].text, text);
    d.close();
  });
test("Arabic uses contextual glyphs and logical cells retain RTL positions", async () => {
  const text = "سلام 123";
  await ensureComplexFonts(text);
  const p = layoutShaped([{ text, style }], {
    width: 300,
    baseline: 26,
    lineHeight: 36,
    direction: "rtl",
  });
  assert.equal(p.map((g) => g.c).join(""), text);
  const arabic = p.filter((g) => /[\u0600-\u06ff]/.test(g.c));
  assert.ok(arabic[0].x > arabic.at(-1).x);
  assert.ok(
    arabic.some((g) => g.gid !== g.font.glyphForCodePoint(g.c.codePointAt(0))),
  );
});
for (const writingMode of ["vertical-rl", "vertical-lr"])
  test(`vertical writing keeps CJK upright, Latin sideways, and the original Unicode (${writingMode})`, async () => {
    const text = "\u4E2D\u6587\uFF08\u6D4B\u8BD5\uFF09ABC 123 \u7EB5\u5411\u6587\u5B57\n\u7B2C\u4E8C\u6BB5";
    await ensureComplexFonts(text);
    let d = document();
    const p = payload(text, { writingMode, frameHeight: 130 });
    const plan = layoutShaped(p.runs, p),
      draws = drawingGlyphs(plan);
    assert.ok(draws.some((g) => g.transform?.[1] > 0));
    assert.ok(draws.some((g) => g.transform?.[0] > 0));
    const r = E.edit(d, p);
    d.close();
    d = E.open(r.bytes);
    assert.equal(E.analyze(d, 0).model.paragraphs[0].text, text);
    assert.ok(norm(E.text(d).text).includes(norm(text)));
    d.close();
  });
function assertTags(d) {
  const root = d.getTrailer().lookup("Root", "StructTreeRoot"),
    tree = parentTree(d);
  function check(k) {
    if (k.holdsList()) {
      k.eachEntry(check);
      return;
    }
    if (!k.holdsDictionary()) return;
    if (!k.lookup("S").isAbsent()) {
      check(k.lookup("K"));
      return;
    }
    if (k.lookup("MCID").holdsNumber() && !k.lookup("Stm").isAbsent()) {
      const form = k.lookup("Stm"),
        mcid = k.lookup("MCID").numberValue();
      assert.ok(markedIDs(d, form).includes(mcid));
      assert.ok(
        tree
          .get(form.lookup("StructParents").numberValue())
          ?.lookup(mcid)
          .holdsDictionary(),
      );
    }
  }
  check(root.lookup("K"));
}
test("multi-page multilingual article thread: native text, valid structure, edit/reflow and no retained old story", async () => {
  const text =
    "مرحبا بالعالم 123 English. हिन्दी क्षि বাংলা কো. \u4E2D\u6587\u7EB5\u6A2A\u6392\u7248\u3002\n".repeat(
      10,
    );
  await ensureComplexFonts(text);
  let d = document();
  const r = E.editTextFlow(d, {
    title: "\u591A\u8BED\u79CD\u8FDE\u7EED\u6392\u7248",
    text,
    style,
    frames: [{ page: 0, rect: [20, 20, 300, 140] }],
    autoPages: true,
  });
  assert.ok(r.addedPages > 0);
  d.close();
  d = E.open(r.bytes);
  d._working = true;
  const flow = E.textFlows(d)[0];
  assert.equal(flow.text, text);
  assert.equal(flow.frames.length, r.frames.length);
  assertTags(d);
  const thread = d.getTrailer().lookup("Root", "Threads", 0),
    first = thread.lookup("F");
  assert.equal(first.lookup("N", "V").objectNumber(), first.objectNumber());
  const replacement = "\u65B0\u7684\u6587\u672C\u6D41 हिन्दी \u2014 مرحبا";
  await ensureComplexFonts(replacement);
  const update = E.editTextFlow(d, {
    id: flow.id,
    title: flow.title,
    text: replacement,
    style,
    frames: flow.frames,
    settings: flow.settings,
    autoPages: true,
  });
  d.close();
  d = E.open(update.bytes);
  assert.equal(E.textFlows(d).length, 1);
  assert.equal(E.textFlows(d)[0].text, replacement);
  assert.ok(!E.text(d).text.includes("English"));
  assertTags(d);
  d.close();
});
test("flow overflow is explicit and does not discard unplaced characters or mutate the file", async () => {
  const text =
    "A multilingual line with enough words to overflow a small frame. ".repeat(
      10,
    );
  await ensureComplexFonts(text);
  const d = document(),
    before = pixels(d);
  assert.throws(
    () =>
      E.editTextFlow(d, {
        text,
        style,
        frames: [{ page: 0, rect: [20, 20, 180, 90] }],
        autoPages: false,
      }),
    /do not fit into the text frames/,
  );
  assert.equal(d.pageCount(), 1);
  assert.ok(pixels(d).equals(before));
  d.close();
});
test("encrypted working flow retains password, article links and Unicode after save", async () => {
  const text = "سلام हिन्दी \u4E2D\u6587";
  await ensureComplexFonts(text);
  let d = document();
  const encrypted = E.save(
    d,
    { encryption: "aes-256", ownerPassword: "owner", userPassword: "secret" },
  );
  d.close();
  d = E.open(encrypted, "secret");
  d._working = true;
  const r = E.editTextFlow(d, {
    text,
    style,
    frames: [{ page: 0, rect: [20, 20, 380, 300] }],
    autoPages: true,
  });
  d.close();
  assert.throws(() => E.open(r.bytes), /password/);
  d = E.open(r.bytes, "secret");
  assert.equal(E.textFlows(d)[0].text, text);
  assertTags(d);
  d.close();
});
test("complex bold/italic/underline formatting survives saving and repeated editing", async () => {
  const text = "مرحبا हिन्दी";
  await ensureComplexFonts(text);
  let d = document();
  const p = payload(text);
  p.runs[0].style = { ...style, bold: true, italic: true, underline: true };
  const r = E.edit(d, p);
  d.close();
  d = E.open(r.bytes);
  d._working = true;
  const before = pixels(d),
    m = E.analyze(d, 0).model.paragraphs[0];
  assert.ok(
    m.runs.every((r) => r.style.bold && r.style.italic && r.style.underline),
  );
  const again = E.edit(d, { ...m, page: 0, ids: [m.id], nativeLayout: true });
  d.close();
  d = E.open(again.bytes);
  assert.ok(pixels(d).equals(before));
  d.close();
});

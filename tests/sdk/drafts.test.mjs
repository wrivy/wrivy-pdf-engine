// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { PdfEngine, ParagraphDraft, Revision } from "../../src/index.mjs";
import { engine, richPdf, syntheticPdf, isPng, throwsCode, paragraph, style, HELVETICA } from "./helpers.mjs";

test("ParagraphDraft: model, prepare, preview, layoutGlyphs, renderPreviewRegion, renderBackgroundRegion, close", async () => {
  const doc = (await engine()).open(richPdf());
  const draft = doc.openParagraphDraft(0);
  assert.ok(draft instanceof ParagraphDraft);
  assert.equal(typeof draft.handle, "string");
  assert.equal(draft.page, 0);
  const p = draft.model.paragraphs.find((q) => q.text.includes("first body"));
  const payload = { ...p, page: 0, ids: [p.id], runs: [{ text: "Typed into the draft", style: style(p) }] };
  const region = { scale: 2, clip: [60, 80, 400, 120], variants: ["original", "removed"], ink: true };
  const prepared = draft.prepare(payload, { scale: 0.5, region });
  assert.equal(prepared.background.width, 306);
  assert.ok(isPng(prepared.preview.png));
  assert.ok(prepared.preview.region.pixels.length > 0);
  assert.ok(prepared.backgroundRegions.original && prepared.backgroundRegions.removed);
  assert.ok(isPng(draft.preview(payload).png));
  assert.ok(draft.layoutGlyphs(payload).glyphs.length >= 18);
  const ink = draft.renderPreviewRegion(payload, { scale: 1, clip: [60, 80, 300, 120] });
  assert.ok(ink.width > 0 && ink.width <= 240 && ink.pixels.length === ink.width * ink.height * 4);
  assert.ok(draft.renderBackgroundRegion("removed", { scale: 1, clip: [0, 0, 100, 100] }));
  assert.ok(draft.renderBackgroundRegion("original", { scale: 1, clip: [0, 0, 100, 100] }));
  throwsCode(() => draft.preview({ ...payload, page: 1 }), "INVALID_ARGUMENT");
  // editParagraph reuses the prepared draft automatically
  const r = doc.editParagraph(payload);
  assert.equal(r.changed, true);
  assert.match(doc.extractText({ pages: [0] }), /Typed into the draft/);
  draft.close();
  draft.close();
  throwsCode(() => draft.preview(payload), "DRAFT_CLOSED");
  assert.equal(draft.renderBackgroundRegion("original", { scale: 1, clip: [0, 0, 10, 10] }), null);
});

test("ObjectDraft: preview and close", async () => {
  const doc = (await engine()).open(richPdf());
  const draft = doc.openObjectDraft();
  const pv = draft.preview(0, 3, [{ type: "opacity", opacity: 0.3 }], { scale: 0.5, region: { scale: 1, clip: [60, 180, 160, 240] } });
  assert.ok(isPng(pv.png));
  assert.equal(pv.width, 612);
  assert.ok(pv.region.pixels.length > 0);
  const only = draft.preview(0, 3, [], { region: { scale: 1, clip: [60, 180, 160, 240] }, regionOnly: true });
  assert.equal(only.png, undefined);
  throwsCode(() => draft.preview(0, 99, [{ type: "delete" }]), "NOT_FOUND");
  draft.close();
  throwsCode(() => draft.preview(0, 3, []), "DRAFT_CLOSED");
});

test("FlowDraft: preview, renderRegion, close", async () => {
  const doc = (await engine()).open(syntheticPdf());
  const payload = { frames: [{ page: 0, rect: [72, 300, 300, 400] }], runs: [{ text: "Flow preview text that wraps over lines.", style: HELVETICA }] };
  const draft = doc.openFlowDraft(payload);
  const pv = draft.preview(payload);
  assert.ok(isPng(pv.png));
  assert.equal(pv.page, 0);
  assert.equal(pv.overset, 0);
  assert.ok(draft.renderRegion(payload, { scale: 1, clip: [72, 300, 300, 400] }).pixels.length > 0);
  draft.close();
  throwsCode(() => draft.preview(payload), "DRAFT_CLOSED");
});

test("Revision: pages, renderRegion, openParagraphDraft, warm, release", async () => {
  const doc = (await engine()).open(richPdf());
  const rev = doc.createRevision([0, 1], { scale: 0.5, regions: [{ page: 1, scale: 1, clip: [0, 0, 100, 100] }] });
  assert.ok(rev instanceof Revision);
  assert.deepEqual(rev.pages.map((p) => p.page), [0, 1]);
  assert.ok(isPng(rev.pages[0].image));
  assert.equal(rev.pages[1].region.width, 100);
  assert.equal(rev.pages[0].model.paragraphs[0].text, "Quarterly Report");
  assert.equal(rev.renderRegion(0, { scale: 1, clip: [0, 0, 50, 50] }).width, 50);
  assert.equal(rev.warm({ pages: [0, 1] }), true);
  const d = rev.openParagraphDraft(1);
  assert.equal(d.model.paragraphs.length, 2);
  rev.release();
  assert.equal(rev.renderRegion(0, { scale: 1, clip: [0, 0, 50, 50] }), null, "a released revision answers null");
  assert.equal(rev.warm(), false);
  throwsCode(() => rev.openParagraphDraft(0), "DRAFT_CLOSED");
  assert.ok(isPng(d.preview({ ...d.model.paragraphs[0], ids: [d.model.paragraphs[0].id] }).png), "an open draft outlives its revision");
  d.close();
  // keep: the revision's parse becomes the document's read cache
  const kept = doc.createRevision([0]);
  kept.release({ keep: true });
  assert.equal(doc.analyzePage(0).paragraphs[0].text, "Quarterly Report");
});

test("warmPage and combineParagraphs", async () => {
  const doc = (await engine()).open(richPdf());
  assert.equal(doc.warmPage(1), true);
  assert.equal(doc.warmPage(1, { forEditing: true }), true);
  const rev = doc.createRevision([0]);
  assert.equal(doc.warmPage(1, { revision: rev }), true);
  rev.release();
  assert.equal(doc.warmPage(1, { revision: rev }), false, "a released revision cannot be warmed");
  const ps = doc.analyzePage(0).paragraphs;
  const c = doc.combineParagraphs(0, [ps[1].id, ps[2].id], { scale: 0.5 });
  assert.match(c.paragraph.text, /first body[\s\S]*closes the introduction/);
  assert.ok(isPng(c.original));
});

test("WriteOptions: snapshot publishes a revision, onBytes sees the file first, deterministic replays match", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  const p = paragraph(doc, 0, "first body");
  let seen = null;
  const r = doc.editParagraph(
    { ...p, runs: [{ text: "Snapshot edit", style: style(p) }] },
    { snapshot: { scale: 0.5, regions: [{ page: 0, scale: 1, clip: [0, 0, 100, 100] }] }, onBytes: (b) => (seen = b) },
  );
  assert.equal(seen, doc.bytes);
  assert.ok(r.revision instanceof Revision);
  assert.deepEqual(r.revision.pages.map((x) => x.page), [0]);
  assert.match(JSON.stringify(r.revision.pages[0].model.paragraphs.map((q) => q.text)), /Snapshot edit/);
  r.revision.release();
  const many = doc.rotatePages([0, 1, 2], 90, { snapshot: { scale: 0.3 } });
  assert.equal(many.revision.pages.length, 3);
  many.revision.release();
  const a = e.open(richPdf()),
    b = e.open(richPdf());
  for (const d of [a, b]) {
    const q = paragraph(d, 0, "first body");
    d.editParagraph({ ...q, runs: [{ text: "Replayed edit", style: style(q) }] }, { deterministic: true });
  }
  assert.deepEqual(a.bytes, b.bytes, "deterministic writes are byte-identical");
});

test("at most 16 drafts per engine (LIMIT_EXCEEDED)", async () => {
  const e = await PdfEngine.create({ fontFetch: false });
  const doc = e.open(syntheticPdf());
  const drafts = Array.from({ length: 16 }, () => doc.openObjectDraft());
  throwsCode(() => doc.openParagraphDraft(0), "LIMIT_EXCEEDED");
  drafts[0].close();
  const d = doc.openParagraphDraft(0);
  assert.equal(e.getStats().drafts, 16);
  d.close();
  for (const x of drafts) x.close();
  assert.equal(e.getStats().drafts, 0);
});

test("content cache: identical bytes reuse one parse; revisions serve later opens", async () => {
  const e = await engine();
  const bytes = richPdf();
  e.clearCaches();
  const before = e.getStats().revisions;
  const a = e.open(bytes);
  a.analyzePage(0);
  const b = e.open(bytes);
  b.analyzePage(0);
  assert.equal(e.getStats().revisions, before + 1, "the second open reused the cached parse");
  const p = paragraph(a, 0, "first body");
  const r = a.editParagraph({ ...p, page: 0, runs: [{ text: "Cached edit.", style: style(p) }] }, { snapshot: { scale: 1 } });
  assert.ok(r.revision);
  const c = e.open(a.bytes);
  assert.equal(c.analyzePage(0).paragraphs.some((q) => q.runs.map((x) => x.text).join("").includes("Cached edit.")), true);
  r.revision.release({ keep: true });
  assert.equal(e.open(a.bytes).warmPage(0, { forEditing: true }), true);
  e.clearCaches();
  assert.deepEqual(e.open(bytes).analyzePage(0).paragraphs.length, a.undo() ? e.open(a.bytes).analyzePage(0).paragraphs.length : -1);
});

test("editParagraph reuses a draft opened on another document of the same bytes", async () => {
  const e = await engine();
  const bytes = richPdf();
  const d1 = e.open(bytes);
  const draft = d1.openParagraphDraft(0);
  const p = draft.model.paragraphs.find((q) => q.runs.map((r) => r.text).join("").includes("first body"));
  const payload = { ...p, page: 0, runs: [{ text: "Through a draft.", style: p.runs[0].style }], ids: [p.id], nativeLayout: true };
  draft.prepare(payload, { scale: 0.5 });
  const d2 = e.open(bytes);
  const viaDraft = d2.editParagraph(payload, { draft, substitutions: false });
  assert.equal(viaDraft.changed, true);
  assert.deepEqual(viaDraft.substitutions, []);
  const plain = e.open(bytes).editParagraph(payload);
  assert.equal(plain.changed, true);
  assert.match(e.open(d2.bytes).extractText(), /Through a draft\./);
  draft.close();
});

test("fast snapshots and one-page revisions carry raster page images", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  const one = doc.createRevision([0], { scale: 1 });
  assert.ok(one.pages[0].image.pixels instanceof Uint8ClampedArray);
  const two = doc.createRevision([0, 1], { scale: 1 });
  assert.ok(isPng(two.pages[0].image));
  const fast = doc.createRevision([0, 1], { scale: 2, fast: true, regions: [{ page: 0, scale: 2, clip: [0, 0, 100, 100] }] });
  assert.equal(fast.pages[0].scale, 1, "a page with a sharp region gets a 1x base image");
  assert.ok(fast.pages[1].image.pixels instanceof Uint8ClampedArray);
  for (const r of [one, two, fast]) r.release();
});
